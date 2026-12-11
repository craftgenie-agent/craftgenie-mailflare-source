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
CREATE TABLE `message_counts` (
	`mailbox_id` text DEFAULT '' NOT NULL,
	`user_id` text NOT NULL,
	`bucket` text NOT NULL,
	`folder_id` text DEFAULT '' NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`unread` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY (`mailbox_id`, `user_id`, `bucket`, `folder_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `message_counts_user_idx` ON `message_counts` (`user_id`);
--> statement-breakpoint
-- The snooze wake clears expired snoozes with a range scan instead of a full table scan.
CREATE INDEX IF NOT EXISTS `messages_snoozed_idx` ON `messages` (`snoozed_until`);
--> statement-breakpoint
-- A new message adds itself to the mailbox total, its folder, the starred bucket and its custom folder.
CREATE TRIGGER `message_counts_messages_ai` AFTER INSERT ON `messages` BEGIN
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	VALUES (coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`, 'all', '', 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END)
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	SELECT coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`,
		CASE
			WHEN NEW.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN NEW.`status` = 'trash' THEN 'trash'
			WHEN NEW.`status` = 'spam' THEN 'spam'
			WHEN NEW.`status` = 'archived' THEN 'archived'
			WHEN NEW.`direction` = 'inbound' AND NEW.`status` = 'received' AND NEW.`folder_id` IS NULL THEN 'inbox'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'sent' THEN 'sent'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END,
		'', 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END
	WHERE (CASE
			WHEN NEW.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN NEW.`status` = 'trash' THEN 'trash'
			WHEN NEW.`status` = 'spam' THEN 'spam'
			WHEN NEW.`status` = 'archived' THEN 'archived'
			WHEN NEW.`direction` = 'inbound' AND NEW.`status` = 'received' AND NEW.`folder_id` IS NULL THEN 'inbox'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'sent' THEN 'sent'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END) IS NOT NULL
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	SELECT coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`, 'starred', '', 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END
	WHERE NEW.`starred` = 1
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	SELECT coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`, 'folder', NEW.`folder_id`, 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END
	WHERE NEW.`folder_id` IS NOT NULL
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
END;
--> statement-breakpoint
-- A move, a read/unread change or a flag change takes the row out of the old buckets and adds it to the
-- new ones in the same statement. Buckets the message stays in get -1 then +1, which nets out and
-- adjusts only their unread count.
CREATE TRIGGER `message_counts_messages_au`
AFTER UPDATE OF `user_id`, `mailbox_id`, `folder_id`, `direction`, `status`, `read`, `starred`, `snoozed_until` ON `messages`
WHEN OLD.`user_id` IS NOT NEW.`user_id`
	OR OLD.`mailbox_id` IS NOT NEW.`mailbox_id`
	OR OLD.`folder_id` IS NOT NEW.`folder_id`
	OR OLD.`direction` IS NOT NEW.`direction`
	OR OLD.`status` IS NOT NEW.`status`
	OR OLD.`read` IS NOT NEW.`read`
	OR OLD.`starred` IS NOT NEW.`starred`
	OR (OLD.`snoozed_until` IS NULL) IS NOT (NEW.`snoozed_until` IS NULL)
BEGIN
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `bucket` = 'all' AND `folder_id` = '';
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `folder_id` = ''
		AND `bucket` = (CASE
			WHEN OLD.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN OLD.`status` = 'trash' THEN 'trash'
			WHEN OLD.`status` = 'spam' THEN 'spam'
			WHEN OLD.`status` = 'archived' THEN 'archived'
			WHEN OLD.`direction` = 'inbound' AND OLD.`status` = 'received' AND OLD.`folder_id` IS NULL THEN 'inbox'
			WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'sent' THEN 'sent'
			WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END);
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `bucket` = 'starred' AND `folder_id` = '' AND OLD.`starred` = 1;
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `bucket` = 'folder' AND `folder_id` = OLD.`folder_id`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	VALUES (coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`, 'all', '', 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END)
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	SELECT coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`,
		CASE
			WHEN NEW.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN NEW.`status` = 'trash' THEN 'trash'
			WHEN NEW.`status` = 'spam' THEN 'spam'
			WHEN NEW.`status` = 'archived' THEN 'archived'
			WHEN NEW.`direction` = 'inbound' AND NEW.`status` = 'received' AND NEW.`folder_id` IS NULL THEN 'inbox'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'sent' THEN 'sent'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END,
		'', 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END
	WHERE (CASE
			WHEN NEW.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN NEW.`status` = 'trash' THEN 'trash'
			WHEN NEW.`status` = 'spam' THEN 'spam'
			WHEN NEW.`status` = 'archived' THEN 'archived'
			WHEN NEW.`direction` = 'inbound' AND NEW.`status` = 'received' AND NEW.`folder_id` IS NULL THEN 'inbox'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'sent' THEN 'sent'
			WHEN NEW.`direction` = 'outbound' AND NEW.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END) IS NOT NULL
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	SELECT coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`, 'starred', '', 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END
	WHERE NEW.`starred` = 1
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
	INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
	SELECT coalesce(NEW.`mailbox_id`, ''), NEW.`user_id`, 'folder', NEW.`folder_id`, 1, CASE WHEN NEW.`direction` = 'inbound' AND NEW.`read` = 0 THEN 1 ELSE 0 END
	WHERE NEW.`folder_id` IS NOT NULL
	ON CONFLICT(`mailbox_id`, `user_id`, `bucket`, `folder_id`) DO UPDATE SET `total` = `message_counts`.`total` + excluded.`total`, `unread` = `message_counts`.`unread` + excluded.`unread`;
END;
--> statement-breakpoint
-- Deleting a message takes it out of every bucket. NULL-locals never match, so a message with no folder
-- or an unstarred one skips those statements.
CREATE TRIGGER `message_counts_messages_ad` AFTER DELETE ON `messages` BEGIN
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `bucket` = 'all' AND `folder_id` = '';
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `folder_id` = ''
		AND `bucket` = (CASE
			WHEN OLD.`snoozed_until` IS NOT NULL THEN 'snoozed'
			WHEN OLD.`status` = 'trash' THEN 'trash'
			WHEN OLD.`status` = 'spam' THEN 'spam'
			WHEN OLD.`status` = 'archived' THEN 'archived'
			WHEN OLD.`direction` = 'inbound' AND OLD.`status` = 'received' AND OLD.`folder_id` IS NULL THEN 'inbox'
			WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'sent' THEN 'sent'
			WHEN OLD.`direction` = 'outbound' AND OLD.`status` = 'draft' THEN 'drafts'
			ELSE NULL
		END);
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `bucket` = 'starred' AND `folder_id` = '' AND OLD.`starred` = 1;
	UPDATE `message_counts` SET `total` = `total` - 1, `unread` = `unread` - (CASE WHEN OLD.`direction` = 'inbound' AND OLD.`read` = 0 THEN 1 ELSE 0 END)
	WHERE `mailbox_id` = coalesce(OLD.`mailbox_id`, '') AND `user_id` = OLD.`user_id` AND `bucket` = 'folder' AND `folder_id` = OLD.`folder_id`;
END;
--> statement-breakpoint
-- Deleting a mailbox cascades to its folders; their messages lose the custom-folder bucket. The
-- storage counter's own BEFORE DELETE trigger nulls `mailbox_id` (which moves the message to the
-- empty-mailbox rows), and this clears `folder_id` too, in either firing order.
CREATE TRIGGER `message_counts_mailboxes_bd` BEFORE DELETE ON `mailboxes` BEGIN
	UPDATE `messages` SET `folder_id` = NULL WHERE `folder_id` IN (SELECT `id` FROM `folders` WHERE `mailbox_id` = OLD.`id`);
END;
--> statement-breakpoint
-- Fill the counters for mail that exists before this migration.
INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
SELECT coalesce(m.`mailbox_id`, ''), m.`user_id`, 'all', '', count(*), sum(CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END)
FROM `messages` m
GROUP BY coalesce(m.`mailbox_id`, ''), m.`user_id`;
--> statement-breakpoint
INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
SELECT t.`mailbox_id`, t.`user_id`, t.`bucket`, '', count(*), sum(t.`unread`)
FROM (
	SELECT coalesce(m.`mailbox_id`, '') AS `mailbox_id`, m.`user_id` AS `user_id`,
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
INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
SELECT t.`mailbox_id`, t.`user_id`, 'starred', '', count(*), sum(t.`unread`)
FROM (
	SELECT coalesce(m.`mailbox_id`, '') AS `mailbox_id`, m.`user_id` AS `user_id`,
		CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END AS `unread`
	FROM `messages` m
	WHERE m.`starred` = 1
) t
GROUP BY t.`mailbox_id`, t.`user_id`;
--> statement-breakpoint
INSERT INTO `message_counts` (`mailbox_id`, `user_id`, `bucket`, `folder_id`, `total`, `unread`)
SELECT coalesce(m.`mailbox_id`, ''), m.`user_id`, 'folder', m.`folder_id`, count(*), sum(CASE WHEN m.`direction` = 'inbound' AND m.`read` = 0 THEN 1 ELSE 0 END)
FROM `messages` m
WHERE m.`folder_id` IS NOT NULL
GROUP BY coalesce(m.`mailbox_id`, ''), m.`user_id`, m.`folder_id`;
