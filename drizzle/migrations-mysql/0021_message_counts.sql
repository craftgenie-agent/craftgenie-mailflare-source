-- CraftGenie fork: stored per-mailbox folder counters.
--
-- `/api/messages/counts` grouped every message in the accessible mailboxes on each refresh. At the
-- million-message pricing mailbox that is the worst whole-mailbox read left. These triggers keep one
-- `message_counts` row per (mailbox, account, bucket) and custom folder in the same statement that
-- inserts, deletes or moves a message, so the endpoint reads a handful of rows: O(folders).
--
-- `bucket` is a system folder (inbox, snoozed, sent, drafts, archived, spam, trash), `starred`, `all`
-- (the mailbox total) or `folder` with `folder_id` set. A null mailbox or folder id is stored as ''.
-- Only inbound mail is unread. `snoozed` means `snoozed_until IS NOT NULL`; the five-minute wake clears
-- expired snoozes, so a message returns to its folder when its time passes.
--
-- MySQL fires no triggers on a foreign-key cascade, so the code paths that relied on one delete
-- explicitly, as the storage counter does: an account purge deletes its messages and mailboxes, and a
-- folder delete clears `messages.folder_id` before removing the folder. A deleted mailbox's messages
-- are nulled by the storage counter's BEFORE DELETE trigger, which fires this one.
CREATE TABLE `message_counts` (
	`mailbox_id` varchar(191) NOT NULL DEFAULT '',
	`user_id` varchar(191) NOT NULL,
	`bucket` varchar(64) NOT NULL,
	`folder_id` varchar(191) NOT NULL DEFAULT '',
	`total` bigint NOT NULL DEFAULT 0,
	`unread` bigint NOT NULL DEFAULT 0,
	CONSTRAINT `message_counts_mailbox_id_user_id_bucket_folder_id` PRIMARY KEY (`mailbox_id`,`user_id`,`bucket`,`folder_id`),
	CONSTRAINT `message_counts_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX `message_counts_user_idx` ON `message_counts` (`user_id`);
--> statement-breakpoint
-- The snooze wake clears expired snoozes with a range scan instead of a full table scan.
CREATE INDEX `messages_snoozed_idx` ON `messages` (`snoozed_until`);
--> statement-breakpoint
-- A new message adds itself to the mailbox total, its folder, the starred bucket and its custom folder.
CREATE TRIGGER `message_counts_messages_ai` AFTER INSERT ON `messages` FOR EACH ROW
BEGIN
	DECLARE mb VARCHAR(191);
	DECLARE u BIGINT;
	DECLARE b VARCHAR(64);
	SET mb = COALESCE(NEW.`mailbox_id`, '');
	SET u = CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END;
	INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
	VALUES (mb, NEW.`user_id`, 'all', '', 1, u)
	ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + u;
	SET b = CASE
		WHEN NEW.`snoozed_until` IS NOT NULL THEN 'snoozed'
		WHEN NEW.`status` = 'trash' THEN 'trash'
		WHEN NEW.`status` = 'spam' THEN 'spam'
		WHEN NEW.`status` = 'archived' THEN 'archived'
		WHEN NEW.`direction` = 'inbound' AND NEW.`status` = 'received' AND NEW.`folder_id` IS NULL THEN 'inbox'
		WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'sent' THEN 'sent'
		WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'draft' THEN 'drafts'
		ELSE NULL
	END;
	IF b IS NOT NULL THEN
		INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
		VALUES (mb, NEW.`user_id`, b, '', 1, u)
		ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + u;
	END IF;
	IF NEW.`starred` = 1 THEN
		INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
		VALUES (mb, NEW.`user_id`, 'starred', '', 1, u)
		ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + u;
	END IF;
	IF NEW.`folder_id` IS NOT NULL THEN
		INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
		VALUES (mb, NEW.`user_id`, 'folder', NEW.`folder_id`, 1, u)
		ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + u;
	END IF;
END;
--> statement-breakpoint
-- A move, a read/unread change or a flag change takes the row out of the old buckets and adds it to the
-- new ones in the same statement. Buckets the message stays in get -1 then +1, which nets out and
-- adjusts only their unread count.
CREATE TRIGGER `message_counts_messages_au` AFTER UPDATE ON `messages` FOR EACH ROW
BEGIN
	DECLARE old_mb VARCHAR(191);
	DECLARE new_mb VARCHAR(191);
	DECLARE old_u BIGINT;
	DECLARE new_u BIGINT;
	DECLARE b VARCHAR(64);
	IF NOT (OLD.`user_id` <=> NEW.`user_id`)
		OR NOT (OLD.`mailbox_id` <=> NEW.`mailbox_id`)
		OR NOT (OLD.`folder_id` <=> NEW.`folder_id`)
		OR NOT (OLD.`direction` <=> NEW.`direction`)
		OR NOT (OLD.`status` <=> NEW.`status`)
		OR NOT (OLD.`read` <=> NEW.`read`)
		OR NOT (OLD.`starred` <=> NEW.`starred`)
		OR NOT ((OLD.`snoozed_until` IS NULL) <=> (NEW.`snoozed_until` IS NULL)) THEN
		SET old_mb = COALESCE(OLD.`mailbox_id`, '');
		SET new_mb = COALESCE(NEW.`mailbox_id`, '');
		SET old_u = CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END;
		SET new_u = CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END;
		UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - old_u
		WHERE `mailbox_id` = old_mb AND `user_id` = OLD.`user_id` AND `bucket` = 'all' AND `folder_id` = '';
		SET b = CASE
			WHEN OLD.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN OLD.`status` = 'trash' THEN 'trash'
			WHEN OLD.`status` = 'spam' THEN 'spam'
			WHEN OLD.`status` = 'archived' THEN 'archived'
			WHEN OLD.`direction` = 'inbound' AND OLD.`status` = 'received' AND OLD.`folder_id` IS NULL THEN 'inbox'
			WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'sent' THEN 'sent'
			WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END;
		IF b IS NOT NULL THEN
			UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - old_u
			WHERE `mailbox_id` = old_mb AND `user_id` = OLD.`user_id` AND `bucket` = b AND `folder_id` = '';
		END IF;
		IF OLD.`starred` = 1 THEN
			UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - old_u
			WHERE `mailbox_id` = old_mb AND `user_id` = OLD.`user_id` AND `bucket` = 'starred' AND `folder_id` = '';
		END IF;
		IF OLD.`folder_id` IS NOT NULL THEN
			UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - old_u
			WHERE `mailbox_id` = old_mb AND `user_id` = OLD.`user_id` AND `bucket` = 'folder' AND `folder_id` = OLD.`folder_id`;
		END IF;
		INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
		VALUES (new_mb, NEW.`user_id`, 'all', '', 1, new_u)
		ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + new_u;
		SET b = CASE
			WHEN NEW.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN NEW.`status` = 'trash' THEN 'trash'
			WHEN NEW.`status` = 'spam' THEN 'spam'
			WHEN NEW.`status` = 'archived' THEN 'archived'
			WHEN NEW.`direction` = 'inbound' AND NEW.`status` = 'received' AND NEW.`folder_id` IS NULL THEN 'inbox'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'sent' THEN 'sent'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END;
		IF b IS NOT NULL THEN
			INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
			VALUES (new_mb, NEW.`user_id`, b, '', 1, new_u)
			ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + new_u;
		END IF;
		IF NEW.`starred` = 1 THEN
			INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
			VALUES (new_mb, NEW.`user_id`, 'starred', '', 1, new_u)
			ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + new_u;
		END IF;
		IF NEW.`folder_id` IS NOT NULL THEN
			INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
			VALUES (new_mb, NEW.`user_id`, 'folder', NEW.`folder_id`, 1, new_u)
			ON DUPLICATE KEY UPDATE `total` = `total` + 1, `unread` = `unread` + new_u;
		END IF;
	END IF;
END;
--> statement-breakpoint
-- Deleting a message takes it out of every bucket.
CREATE TRIGGER `message_counts_messages_ad` AFTER DELETE ON `messages` FOR EACH ROW
BEGIN
	DECLARE mb VARCHAR(191);
	DECLARE u BIGINT;
	DECLARE b VARCHAR(64);
	SET mb = COALESCE(OLD.`mailbox_id`, '');
	SET u = CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END;
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - u
	WHERE `mailbox_id` = mb AND `user_id` = OLD.`user_id` AND `bucket` = 'all' AND `folder_id` = '';
	SET b = CASE
		WHEN OLD.`snoozed_until` IS NOT NULL THEN 'snoozed'
		WHEN OLD.`status` = 'trash' THEN 'trash'
		WHEN OLD.`status` = 'spam' THEN 'spam'
		WHEN OLD.`status` = 'archived' THEN 'archived'
		WHEN OLD.`direction` = 'inbound' AND OLD.`status` = 'received' AND OLD.`folder_id` IS NULL THEN 'inbox'
		WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'sent' THEN 'sent'
		WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'draft' THEN 'drafts'
		ELSE NULL
	END;
	IF b IS NOT NULL THEN
		UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - u
		WHERE `mailbox_id` = mb AND `user_id` = OLD.`user_id` AND `bucket` = b AND `folder_id` = '';
	END IF;
	IF OLD.`starred` = 1 THEN
		UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - u
		WHERE `mailbox_id` = mb AND `user_id` = OLD.`user_id` AND `bucket` = 'starred' AND `folder_id` = '';
	END IF;
	IF OLD.`folder_id` IS NOT NULL THEN
		UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - u
		WHERE `mailbox_id` = mb AND `user_id` = OLD.`user_id` AND `bucket` = 'folder' AND `folder_id` = OLD.`folder_id`;
	END IF;
END;
--> statement-breakpoint
-- Deleting a mailbox cascades to its folders; their messages lose the custom-folder bucket. The
-- storage counter's own BEFORE DELETE trigger nulls `mailbox_id` (which moves the message to the
-- empty-mailbox rows), and this clears `folder_id` too, in either firing order.
CREATE TRIGGER `message_counts_mailboxes_bd` BEFORE DELETE ON `mailboxes` FOR EACH ROW
BEGIN
	UPDATE `messages` SET `folder_id` = NULL WHERE `folder_id` IN (SELECT f.`id` FROM `folders` f WHERE f.`mailbox_id` = OLD.`id`);
END;
--> statement-breakpoint
-- Fill the counters for mail that exists before this migration.
INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
SELECT COALESCE(m.`mailbox_id`, ''), m.`user_id`, 'all', '', count(*), sum(CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END)
FROM `messages` m
GROUP BY COALESCE(m.`mailbox_id`, ''), m.`user_id`;
--> statement-breakpoint
INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
SELECT t.`mailbox_id`, t.`user_id`, t.`bucket`, '', count(*), sum(t.`unread`)
FROM (
	SELECT COALESCE(m.`mailbox_id`, '') AS `mailbox_id`, m.`user_id` AS `user_id`,
		CASE
			WHEN m.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN m.`status` = 'trash' THEN 'trash'
			WHEN m.`status` = 'spam' THEN 'spam'
			WHEN m.`status` = 'archived' THEN 'archived'
			WHEN m.`direction` = 'inbound' AND m.`status` = 'received' AND m.`folder_id` IS NULL THEN 'inbox'
			WHEN m.`direction` = 'outbound' AND m.`status` = 'sent' THEN 'sent'
			WHEN m.`direction` = 'outbound' AND m.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END AS `bucket`,
		CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END AS `unread`
	FROM `messages` m
) t
WHERE t.`bucket` IS NOT NULL
GROUP BY t.`mailbox_id`, t.`user_id`, t.`bucket`;
--> statement-breakpoint
INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
SELECT t.`mailbox_id`, t.`user_id`, 'starred', '', count(*), sum(t.`unread`)
FROM (
	SELECT COALESCE(m.`mailbox_id`, '') AS `mailbox_id`, m.`user_id` AS `user_id`,
		CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END AS `unread`
	FROM `messages` m
	WHERE m.`starred` = 1
) t
GROUP BY t.`mailbox_id`, t.`user_id`;
--> statement-breakpoint
INSERT INTO `message_counts` (`mailbox_id`,`user_id`,`bucket`,`folder_id`,`total`,`unread`)
SELECT COALESCE(m.`mailbox_id`, ''), m.`user_id`, 'folder', m.`folder_id`, count(*), sum(CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END)
FROM `messages` m
WHERE m.`folder_id` IS NOT NULL
GROUP BY COALESCE(m.`mailbox_id`, ''), m.`user_id`, m.`folder_id`;
