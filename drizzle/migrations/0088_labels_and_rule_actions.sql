CREATE TABLE `labels` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`color` text DEFAULT '#64748b' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `labels_user_name_key_idx` ON `labels` (`user_id`,`name_key`);
--> statement-breakpoint
CREATE INDEX `labels_user_sort_idx` ON `labels` (`user_id`,`sort_order`);
--> statement-breakpoint
CREATE TABLE `message_labels` (
	`message_id` text NOT NULL,
	`label_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`label_id`) REFERENCES `labels`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_labels_message_label_idx` ON `message_labels` (`message_id`,`label_id`);
--> statement-breakpoint
CREATE INDEX `message_labels_label_idx` ON `message_labels` (`label_id`);
--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `label_id` text REFERENCES `labels`(`id`) ON DELETE set null;
--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `mark_read` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `mark_starred` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE INDEX `routing_rules_label_idx` ON `routing_rules` (`label_id`);
--> statement-breakpoint
CREATE TABLE `rule_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`rule_id` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`processed` integer DEFAULT 0 NOT NULL,
	`changed` integer DEFAULT 0 NOT NULL,
	`cursor` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`rule_id`) REFERENCES `routing_rules`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `rule_jobs_rule_idx` ON `rule_jobs` (`rule_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `rule_jobs_status_idx` ON `rule_jobs` (`status`,`updated_at`);
--> statement-breakpoint
-- Labels are JMAP keywords ($label:<name>), so adding or removing one changes the Email the
-- same way a flag does: bump the mailbox revision and log an `updated` change (twins of 0042/0064).
CREATE TRIGGER `jmap_changes_message_labels_ai` AFTER INSERT ON `message_labels` BEGIN
	INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
	SELECT mailbox_id, 1 FROM messages WHERE id = NEW.message_id AND mailbox_id IS NOT NULL
	ON CONFLICT(mailbox_id) DO UPDATE SET revision = revision + 1;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT mailbox_id, 'email', id, coalesce(thread_id, id), 'updated' FROM messages WHERE id = NEW.message_id AND mailbox_id IS NOT NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `jmap_changes_message_labels_ad` AFTER DELETE ON `message_labels` BEGIN
	INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
	SELECT mailbox_id, 1 FROM messages WHERE id = OLD.message_id AND mailbox_id IS NOT NULL
	ON CONFLICT(mailbox_id) DO UPDATE SET revision = revision + 1;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT mailbox_id, 'email', id, coalesce(thread_id, id), 'updated' FROM messages WHERE id = OLD.message_id AND mailbox_id IS NOT NULL;
END;
--> statement-breakpoint
-- Renaming a label renames the keyword on every message carrying it.
CREATE TRIGGER `jmap_changes_labels_au_name` AFTER UPDATE OF name ON `labels`
WHEN OLD.name IS NOT NEW.name BEGIN
	INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
	SELECT DISTINCT m.mailbox_id, 1 FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = NEW.id AND m.mailbox_id IS NOT NULL
	ON CONFLICT(mailbox_id) DO UPDATE SET revision = revision + 1;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = NEW.id AND m.mailbox_id IS NOT NULL;
END;
