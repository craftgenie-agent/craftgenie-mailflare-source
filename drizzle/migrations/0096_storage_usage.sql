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
	`user_id` text PRIMARY KEY NOT NULL,
	`mail_bytes` integer DEFAULT 0 NOT NULL,
	`drive_bytes` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `message_storage` (
	`message_id` text PRIMARY KEY NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- A new message adds the larger of its original MIME size and its bodies to its owner's mail.
CREATE TRIGGER `storage_usage_messages_ai` AFTER INSERT ON `messages` BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT o.`owner`, max(coalesce(NEW.`raw_size`, 0), coalesce(length(cast(NEW.`text_body` as blob)), 0) + coalesce(length(cast(NEW.`html_body` as blob)), 0)), 0, cast(strftime('%s', 'now') as integer)
	FROM (SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = NEW.`mailbox_id`), NEW.`user_id`) AS `owner`) o
	JOIN `users` u ON u.`id` = o.`owner`
	WHERE true
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
-- A body, raw size, mailbox or owner change moves only the difference. The two adjustments sum to
-- the delta when the owner is the same; when it changed they move the contribution instead.
CREATE TRIGGER `storage_usage_messages_au` AFTER UPDATE OF `raw_size`, `text_body`, `html_body`, `mailbox_id`, `user_id` ON `messages` BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT o.`owner`, -(max(coalesce(OLD.`raw_size`, 0), coalesce(length(cast(OLD.`text_body` as blob)), 0) + coalesce(length(cast(OLD.`html_body` as blob)), 0)) + coalesce((SELECT ms.`bytes` FROM `message_storage` ms WHERE ms.`message_id` = OLD.`id`), 0)), 0, cast(strftime('%s', 'now') as integer)
	FROM (SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = OLD.`mailbox_id`), OLD.`user_id`) AS `owner`) o
	JOIN `users` u ON u.`id` = o.`owner`
	WHERE true
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT o.`owner`, max(coalesce(NEW.`raw_size`, 0), coalesce(length(cast(NEW.`text_body` as blob)), 0) + coalesce(length(cast(NEW.`html_body` as blob)), 0)) + coalesce((SELECT ms.`bytes` FROM `message_storage` ms WHERE ms.`message_id` = NEW.`id`), 0), 0, cast(strftime('%s', 'now') as integer)
	FROM (SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = NEW.`mailbox_id`), NEW.`user_id`) AS `owner`) o
	JOIN `users` u ON u.`id` = o.`owner`
	WHERE true
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
-- Deleting a message subtracts everything it stored: its own bytes plus the row message_storage keeps
-- for attachments that have their own object. A cascade to those attachments is covered here.
CREATE TRIGGER `storage_usage_messages_ad` AFTER DELETE ON `messages` BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT o.`owner`, -(max(coalesce(OLD.`raw_size`, 0), coalesce(length(cast(OLD.`text_body` as blob)), 0) + coalesce(length(cast(OLD.`html_body` as blob)), 0)) + coalesce((SELECT ms.`bytes` FROM `message_storage` ms WHERE ms.`message_id` = OLD.`id`), 0)), 0, cast(strftime('%s', 'now') as integer)
	FROM (SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = OLD.`mailbox_id`), OLD.`user_id`) AS `owner`) o
	JOIN `users` u ON u.`id` = o.`owner`
	WHERE true
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
	DELETE FROM `message_storage` WHERE `message_id` = OLD.`id`;
END;
--> statement-breakpoint
-- An attachment with its own object adds its size; one read from the original MIME adds nothing.
CREATE TRIGGER `storage_usage_attachments_ai` AFTER INSERT ON `message_attachments` WHEN NEW.`r2_key` IS NOT NULL BEGIN
	INSERT INTO `message_storage` (`message_id`, `bytes`) VALUES (NEW.`message_id`, NEW.`size`)
	ON CONFLICT(`message_id`) DO UPDATE SET `bytes` = `message_storage`.`bytes` + excluded.`bytes`;
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`), NEW.`size`, 0, cast(strftime('%s', 'now') as integer)
	FROM `messages` m JOIN `users` u ON u.`id` = coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`)
	WHERE m.`id` = NEW.`message_id`
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
CREATE TRIGGER `storage_usage_attachments_au` AFTER UPDATE OF `size`, `r2_key`, `message_id` ON `message_attachments` BEGIN
	UPDATE `message_storage` SET `bytes` = `bytes` - OLD.`size` WHERE `message_id` = OLD.`message_id` AND OLD.`r2_key` IS NOT NULL;
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`), -OLD.`size`, 0, cast(strftime('%s', 'now') as integer)
	FROM `messages` m JOIN `users` u ON u.`id` = coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`)
	WHERE m.`id` = OLD.`message_id` AND OLD.`r2_key` IS NOT NULL
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
	INSERT INTO `message_storage` (`message_id`, `bytes`)
	SELECT NEW.`message_id`, NEW.`size` WHERE NEW.`r2_key` IS NOT NULL
	ON CONFLICT(`message_id`) DO UPDATE SET `bytes` = `message_storage`.`bytes` + excluded.`bytes`;
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`), NEW.`size`, 0, cast(strftime('%s', 'now') as integer)
	FROM `messages` m JOIN `users` u ON u.`id` = coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`)
	WHERE m.`id` = NEW.`message_id` AND NEW.`r2_key` IS NOT NULL
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
-- Explicit attachment deletes subtract here; a cascade delete is covered by the message trigger, so
-- the parent is gone and both statements match nothing.
CREATE TRIGGER `storage_usage_attachments_ad` AFTER DELETE ON `message_attachments` WHEN OLD.`r2_key` IS NOT NULL BEGIN
	UPDATE `message_storage` SET `bytes` = `bytes` - OLD.`size` WHERE `message_id` = OLD.`message_id` AND EXISTS (SELECT 1 FROM `messages` WHERE `messages`.`id` = OLD.`message_id`);
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`), -OLD.`size`, 0, cast(strftime('%s', 'now') as integer)
	FROM `messages` m JOIN `users` u ON u.`id` = coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`)
	WHERE m.`id` = OLD.`message_id`
	ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = `storage_usage`.`mail_bytes` + excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
-- A deleted mailbox orphans its messages. Null the column here, while the mailbox row still exists, so the
-- message trigger above can move each message's accounting (and its attachment bytes) from the mailbox
-- owner to the account the message belongs to. The foreign key's own SET NULL then finds nothing to do.
CREATE TRIGGER `storage_usage_mailboxes_bd` BEFORE DELETE ON `mailboxes` BEGIN
	UPDATE `messages` SET `mailbox_id` = NULL WHERE `mailbox_id` = OLD.`id`;
END;
--> statement-breakpoint
-- Drive files count their size (folders are 0).
CREATE TRIGGER `storage_usage_drive_ai` AFTER INSERT ON `drive_items` BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT NEW.`owner_id`, 0, NEW.`size`, cast(strftime('%s', 'now') as integer)
	FROM `users` u WHERE u.`id` = NEW.`owner_id`
	ON CONFLICT(`user_id`) DO UPDATE SET `drive_bytes` = `storage_usage`.`drive_bytes` + excluded.`drive_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
CREATE TRIGGER `storage_usage_drive_au` AFTER UPDATE OF `size`, `owner_id` ON `drive_items` BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT OLD.`owner_id`, 0, -OLD.`size`, cast(strftime('%s', 'now') as integer)
	FROM `users` u WHERE u.`id` = OLD.`owner_id`
	ON CONFLICT(`user_id`) DO UPDATE SET `drive_bytes` = `storage_usage`.`drive_bytes` + excluded.`drive_bytes`, `updated_at` = excluded.`updated_at`;
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT NEW.`owner_id`, 0, NEW.`size`, cast(strftime('%s', 'now') as integer)
	FROM `users` u WHERE u.`id` = NEW.`owner_id`
	ON CONFLICT(`user_id`) DO UPDATE SET `drive_bytes` = `storage_usage`.`drive_bytes` + excluded.`drive_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
CREATE TRIGGER `storage_usage_drive_ad` AFTER DELETE ON `drive_items` BEGIN
	INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
	SELECT OLD.`owner_id`, 0, -OLD.`size`, cast(strftime('%s', 'now') as integer)
	FROM `users` u WHERE u.`id` = OLD.`owner_id`
	ON CONFLICT(`user_id`) DO UPDATE SET `drive_bytes` = `storage_usage`.`drive_bytes` + excluded.`drive_bytes`, `updated_at` = excluded.`updated_at`;
END;
--> statement-breakpoint
-- Fill the per-message attachment bytes for mail stored before this migration, then the counters.
INSERT INTO `message_storage` (`message_id`, `bytes`)
SELECT `message_id`, sum(`size`) FROM `message_attachments` WHERE `r2_key` IS NOT NULL GROUP BY `message_id`
ON CONFLICT(`message_id`) DO UPDATE SET `bytes` = excluded.`bytes`;
--> statement-breakpoint
INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
SELECT o.`owner`, sum(o.`mail`), 0, cast(strftime('%s', 'now') as integer)
FROM (
	SELECT coalesce((SELECT mb.`user_id` FROM `mailboxes` mb WHERE mb.`id` = m.`mailbox_id`), m.`user_id`) AS `owner`,
		max(coalesce(m.`raw_size`, 0), coalesce(length(cast(m.`text_body` as blob)), 0) + coalesce(length(cast(m.`html_body` as blob)), 0)) + coalesce((SELECT ms.`bytes` FROM `message_storage` ms WHERE ms.`message_id` = m.`id`), 0) AS `mail`
	FROM `messages` m
) o
GROUP BY o.`owner`
ON CONFLICT(`user_id`) DO UPDATE SET `mail_bytes` = excluded.`mail_bytes`, `updated_at` = excluded.`updated_at`;
--> statement-breakpoint
INSERT INTO `storage_usage` (`user_id`, `mail_bytes`, `drive_bytes`, `updated_at`)
SELECT `owner_id`, 0, sum(`size`), cast(strftime('%s', 'now') as integer)
FROM `drive_items`
GROUP BY `owner_id`
ON CONFLICT(`user_id`) DO UPDATE SET `drive_bytes` = excluded.`drive_bytes`, `updated_at` = excluded.`updated_at`;
