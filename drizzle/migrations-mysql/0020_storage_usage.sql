-- CraftGenie fork: a stored per-account storage usage counter.
--
-- Until now the quota summed a whole mailbox on every inbound message (docs/storage-quota.md).
-- These triggers keep `storage_usage` equal to the stored bytes in the same statement that changes
-- them, so the check is one indexed read.
--
-- `message_storage` holds the bytes a message stores outside its original MIME (the attachments that
-- have their own object). It is deliberately not a column on `messages`: updating `messages` from a
-- trigger would fire the JMAP change log and make every delivery look updated twice. The message
-- delete trigger reads the row back and removes it, so deleting mail returns every byte.
CREATE TABLE `storage_usage` (
	`user_id` varchar(191) NOT NULL,
	`mail_bytes` bigint NOT NULL DEFAULT 0,
	`drive_bytes` bigint NOT NULL DEFAULT 0,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `storage_usage_user_id` PRIMARY KEY (`user_id`),
	CONSTRAINT `storage_usage_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE `message_storage` (
	`message_id` varchar(191) NOT NULL,
	`bytes` bigint NOT NULL DEFAULT 0,
	CONSTRAINT `message_storage_message_id` PRIMARY KEY (`message_id`)
);
--> statement-breakpoint
-- A new message adds the larger of its original MIME size and its bodies to its owner's mail.
CREATE TRIGGER `storage_usage_messages_ai` AFTER INSERT ON `messages` FOR EACH ROW
BEGIN
	DECLARE own BIGINT;
	DECLARE owner_id VARCHAR(191);
	SET own = GREATEST(COALESCE(NEW.`raw_size`, 0), COALESCE(OCTET_LENGTH(NEW.`text_body`), 0) + COALESCE(OCTET_LENGTH(NEW.`html_body`), 0));
	SET owner_id = COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = NEW.`mailbox_id`), NEW.`user_id`);
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT owner_id, own, 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = owner_id
	ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
END;
--> statement-breakpoint
-- A body, raw size, mailbox or owner change moves only the difference.
CREATE TRIGGER `storage_usage_messages_au` AFTER UPDATE ON `messages` FOR EACH ROW
BEGIN
	DECLARE old_own BIGINT;
	DECLARE new_own BIGINT;
	DECLARE extra BIGINT;
	DECLARE old_owner VARCHAR(191);
	DECLARE new_owner VARCHAR(191);
	-- Compare the byte contributions, not the text: an accent-insensitive collation (utf8mb4_general_ci)
	-- can report 'a' equal to 'á' even though the stored bytes grew.
	SET old_own = GREATEST(COALESCE(OLD.`raw_size`, 0), COALESCE(OCTET_LENGTH(OLD.`text_body`), 0) + COALESCE(OCTET_LENGTH(OLD.`html_body`), 0));
	SET new_own = GREATEST(COALESCE(NEW.`raw_size`, 0), COALESCE(OCTET_LENGTH(NEW.`text_body`), 0) + COALESCE(OCTET_LENGTH(NEW.`html_body`), 0));
	IF NOT (old_own <=> new_own) OR NOT (OLD.`mailbox_id` <=> NEW.`mailbox_id`) OR NOT (OLD.`user_id` <=> NEW.`user_id`) THEN
		SET old_owner = COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = OLD.`mailbox_id`), OLD.`user_id`);
		SET new_owner = COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = NEW.`mailbox_id`), NEW.`user_id`);
		IF NOT (old_own <=> new_own) OR NOT (old_owner <=> new_owner) THEN
			-- The attachment bytes move with the message when its effective owner changes.
			SET extra = COALESCE((SELECT `bytes` FROM `message_storage` WHERE `message_id` = OLD.`id`), 0);
			INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
			SELECT old_owner, -(old_own + extra), 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = old_owner
			ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
			INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
			SELECT new_owner, new_own + extra, 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = new_owner
			ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
		END IF;
	END IF;
END;
--> statement-breakpoint
-- Deleting a message subtracts everything it stored, attachments included, and drops its row.
CREATE TRIGGER `storage_usage_messages_ad` AFTER DELETE ON `messages` FOR EACH ROW
BEGIN
	DECLARE own BIGINT;
	DECLARE extra BIGINT;
	DECLARE owner_id VARCHAR(191);
	SET own = GREATEST(COALESCE(OLD.`raw_size`, 0), COALESCE(OCTET_LENGTH(OLD.`text_body`), 0) + COALESCE(OCTET_LENGTH(OLD.`html_body`), 0));
	SET extra = COALESCE((SELECT `bytes` FROM `message_storage` WHERE `message_id` = OLD.`id`), 0);
	SET owner_id = COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = OLD.`mailbox_id`), OLD.`user_id`);
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT owner_id, -(own + extra), 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = owner_id
	ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
	DELETE FROM `message_storage` WHERE `message_id` = OLD.`id`;
END;
--> statement-breakpoint
-- An attachment with its own object adds its size; one read from the original MIME adds nothing.
CREATE TRIGGER `storage_usage_attachments_ai` AFTER INSERT ON `message_attachments` FOR EACH ROW
BEGIN
	DECLARE owner_id VARCHAR(191);
	IF NEW.`r2_key` IS NOT NULL THEN
		INSERT INTO `message_storage` (`message_id`, `bytes`) VALUES (NEW.`message_id`, NEW.`size`)
		ON DUPLICATE KEY UPDATE `bytes` = `bytes` + VALUES(`bytes`);
		SET owner_id = (SELECT COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`) FROM `messages` m WHERE m.`id` = NEW.`message_id`);
		IF owner_id IS NOT NULL THEN
			INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
			SELECT owner_id, NEW.`size`, 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = owner_id
			ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
		END IF;
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER `storage_usage_attachments_au` AFTER UPDATE ON `message_attachments` FOR EACH ROW
BEGIN
	DECLARE old_contribution BIGINT;
	DECLARE new_contribution BIGINT;
	DECLARE old_owner VARCHAR(191);
	DECLARE new_owner VARCHAR(191);
	IF NOT (OLD.`size` <=> NEW.`size`) OR NOT (OLD.`r2_key` <=> NEW.`r2_key`) OR NOT (OLD.`message_id` <=> NEW.`message_id`) THEN
		SET old_contribution = CASE WHEN OLD.`r2_key` IS NULL THEN 0 ELSE OLD.`size` END;
		SET new_contribution = CASE WHEN NEW.`r2_key` IS NULL THEN 0 ELSE NEW.`size` END;
		IF old_contribution <> 0 THEN
			UPDATE `message_storage` SET `bytes` = `bytes` - old_contribution WHERE `message_id` = OLD.`message_id`;
			SET old_owner = (SELECT COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`) FROM `messages` m WHERE m.`id` = OLD.`message_id`);
			IF old_owner IS NOT NULL THEN
				INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
				SELECT old_owner, -old_contribution, 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = old_owner
				ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
			END IF;
		END IF;
		IF new_contribution <> 0 THEN
			INSERT INTO `message_storage` (`message_id`, `bytes`) VALUES (NEW.`message_id`, new_contribution)
			ON DUPLICATE KEY UPDATE `bytes` = `bytes` + VALUES(`bytes`);
			SET new_owner = (SELECT COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`) FROM `messages` m WHERE m.`id` = NEW.`message_id`);
			IF new_owner IS NOT NULL THEN
				INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
				SELECT new_owner, new_contribution, 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = new_owner
				ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
			END IF;
		END IF;
	END IF;
END;
--> statement-breakpoint
-- Explicit attachment deletes subtract here; a cascade delete is covered by the message trigger, so
-- the parent row is gone and this finds nothing.
CREATE TRIGGER `storage_usage_attachments_ad` AFTER DELETE ON `message_attachments` FOR EACH ROW
BEGIN
	DECLARE owner_id VARCHAR(191);
	IF OLD.`r2_key` IS NOT NULL THEN
		UPDATE `message_storage` SET `bytes` = `bytes` - OLD.`size` WHERE `message_id` = OLD.`message_id` AND EXISTS (SELECT 1 FROM `messages` WHERE `messages`.`id` = OLD.`message_id`);
		SET owner_id = (SELECT COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`) FROM `messages` m WHERE m.`id` = OLD.`message_id`);
		IF owner_id IS NOT NULL THEN
			INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
			SELECT owner_id, -OLD.`size`, 0, UNIX_TIMESTAMP() FROM `users` WHERE `id` = owner_id
			ON DUPLICATE KEY UPDATE `mail_bytes` = `mail_bytes` + VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
		END IF;
	END IF;
END;
--> statement-breakpoint
-- A deleted mailbox orphans its messages. Null the column here, while the mailbox row still exists, so the
-- message trigger above can move each message's accounting (and its attachment bytes) from the mailbox
-- owner to the account the message belongs to. The foreign key's own SET NULL then finds nothing to do.
CREATE TRIGGER `storage_usage_mailboxes_bd` BEFORE DELETE ON `mailboxes` FOR EACH ROW
BEGIN
	UPDATE `messages` SET `mailbox_id` = NULL WHERE `mailbox_id` = OLD.`id`;
END;
--> statement-breakpoint
-- Drive files count their size (folders are 0).
CREATE TRIGGER `storage_usage_drive_ai` AFTER INSERT ON `drive_items` FOR EACH ROW
BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT NEW.`owner_id`, 0, NEW.`size`, UNIX_TIMESTAMP() FROM `users` WHERE `id` = NEW.`owner_id`
	ON DUPLICATE KEY UPDATE `drive_bytes` = `drive_bytes` + VALUES(`drive_bytes`), `updated_at` = VALUES(`updated_at`);
END;
--> statement-breakpoint
CREATE TRIGGER `storage_usage_drive_au` AFTER UPDATE ON `drive_items` FOR EACH ROW
BEGIN
	IF NOT (OLD.`size` <=> NEW.`size`) OR NOT (OLD.`owner_id` <=> NEW.`owner_id`) THEN
		INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
		SELECT OLD.`owner_id`, 0, -OLD.`size`, UNIX_TIMESTAMP() FROM `users` WHERE `id` = OLD.`owner_id`
		ON DUPLICATE KEY UPDATE `drive_bytes` = `drive_bytes` + VALUES(`drive_bytes`), `updated_at` = VALUES(`updated_at`);
		INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
		SELECT NEW.`owner_id`, 0, NEW.`size`, UNIX_TIMESTAMP() FROM `users` WHERE `id` = NEW.`owner_id`
		ON DUPLICATE KEY UPDATE `drive_bytes` = `drive_bytes` + VALUES(`drive_bytes`), `updated_at` = VALUES(`updated_at`);
	END IF;
END;
--> statement-breakpoint
CREATE TRIGGER `storage_usage_drive_ad` AFTER DELETE ON `drive_items` FOR EACH ROW
BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT OLD.`owner_id`, 0, -OLD.`size`, UNIX_TIMESTAMP() FROM `users` WHERE `id` = OLD.`owner_id`
	ON DUPLICATE KEY UPDATE `drive_bytes` = `drive_bytes` + VALUES(`drive_bytes`), `updated_at` = VALUES(`updated_at`);
END;
--> statement-breakpoint
-- Fill the per-message attachment bytes for mail stored before this migration, then the counters.
INSERT INTO `message_storage` (`message_id`, `bytes`)
SELECT `message_id`, sum(`size`) FROM `message_attachments` WHERE `r2_key` IS NOT NULL GROUP BY `message_id`
ON DUPLICATE KEY UPDATE `bytes` = VALUES(`bytes`);
--> statement-breakpoint
INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
SELECT o.`owner`, sum(o.`mail`), 0, UNIX_TIMESTAMP()
FROM (
	SELECT COALESCE((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`) AS `owner`,
		GREATEST(COALESCE(m.`raw_size`, 0), COALESCE(OCTET_LENGTH(m.`text_body`), 0) + COALESCE(OCTET_LENGTH(m.`html_body`), 0)) + COALESCE((SELECT ms.`bytes` FROM `message_storage` ms WHERE ms.`message_id` = m.`id`), 0) AS `mail`
	FROM `messages` m
) o
GROUP BY o.`owner`
ON DUPLICATE KEY UPDATE `mail_bytes` = VALUES(`mail_bytes`), `updated_at` = VALUES(`updated_at`);
--> statement-breakpoint
INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
SELECT `owner_id`, 0, sum(`size`), UNIX_TIMESTAMP()
FROM `drive_items`
GROUP BY `owner_id`
ON DUPLICATE KEY UPDATE `drive_bytes` = VALUES(`drive_bytes`), `updated_at` = VALUES(`updated_at`);
