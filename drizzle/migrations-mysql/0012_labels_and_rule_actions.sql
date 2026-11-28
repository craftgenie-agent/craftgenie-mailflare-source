CREATE TABLE `labels` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`name_key` varchar(191) NOT NULL,
	`color` longtext NOT NULL DEFAULT ('#64748b'),
	`sort_order` bigint NOT NULL DEFAULT 0,
	`created_at` bigint NOT NULL,
	CONSTRAINT `labels_id` PRIMARY KEY(`id`),
	CONSTRAINT `labels_user_name_key_idx` UNIQUE(`user_id`,`name_key`)
);
--> statement-breakpoint
CREATE TABLE `message_labels` (
	`message_id` varchar(191) NOT NULL,
	`label_id` varchar(191) NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `message_labels_message_label_idx` UNIQUE(`message_id`,`label_id`)
);
--> statement-breakpoint
CREATE TABLE `rule_jobs` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`mailbox_id` varchar(191) NOT NULL,
	`rule_id` varchar(191) NOT NULL,
	`status` varchar(64) NOT NULL DEFAULT 'queued',
	`total` bigint NOT NULL DEFAULT 0,
	`processed` bigint NOT NULL DEFAULT 0,
	`changed` bigint NOT NULL DEFAULT 0,
	`cursor` longtext,
	`error` longtext,
	`created_at` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	`finished_at` bigint,
	CONSTRAINT `rule_jobs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `label_id` varchar(191);--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `mark_read` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `routing_rules` ADD `mark_starred` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `labels` ADD CONSTRAINT `labels_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `message_labels` ADD CONSTRAINT `message_labels_message_id_messages_id_fk` FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `message_labels` ADD CONSTRAINT `message_labels_label_id_labels_id_fk` FOREIGN KEY (`label_id`) REFERENCES `labels`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `rule_jobs` ADD CONSTRAINT `rule_jobs_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `rule_jobs` ADD CONSTRAINT `rule_jobs_mailbox_id_mailboxes_id_fk` FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `rule_jobs` ADD CONSTRAINT `rule_jobs_rule_id_routing_rules_id_fk` FOREIGN KEY (`rule_id`) REFERENCES `routing_rules`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `labels_user_sort_idx` ON `labels` (`user_id`,`sort_order`);--> statement-breakpoint
CREATE INDEX `message_labels_label_idx` ON `message_labels` (`label_id`);--> statement-breakpoint
CREATE INDEX `rule_jobs_rule_idx` ON `rule_jobs` (`rule_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `rule_jobs_status_idx` ON `rule_jobs` (`status`,`updated_at`);--> statement-breakpoint
ALTER TABLE `routing_rules` ADD CONSTRAINT `routing_rules_label_id_labels_id_fk` FOREIGN KEY (`label_id`) REFERENCES `labels`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `routing_rules_label_idx` ON `routing_rules` (`label_id`);
--> statement-breakpoint
-- Labels are JMAP keywords ($label:<name>): adding, removing or renaming one changes the Email
-- like a flag does. Twins of SQLite migration 0088. MySQL fires no triggers for foreign-key
-- cascades, so deleting a label logs its messages itself (labels_jmap_bd).
CREATE TRIGGER message_labels_jmap_ai AFTER INSERT ON message_labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
	SELECT m.mailbox_id, 1 FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL
	ON DUPLICATE KEY UPDATE revision = revision + 1;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL;
END;--> statement-breakpoint
CREATE TRIGGER message_labels_jmap_ad AFTER DELETE ON message_labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
	SELECT m.mailbox_id, 1 FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id IS NOT NULL
	ON DUPLICATE KEY UPDATE revision = revision + 1;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id IS NOT NULL;
END;--> statement-breakpoint
CREATE TRIGGER labels_jmap_au AFTER UPDATE ON labels FOR EACH ROW
BEGIN
	IF NOT (OLD.name <=> NEW.name) THEN
		INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
		SELECT DISTINCT m.mailbox_id, 1 FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = NEW.id AND m.mailbox_id IS NOT NULL
		ON DUPLICATE KEY UPDATE revision = revision + 1;
		INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
		SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = NEW.id AND m.mailbox_id IS NOT NULL;
	END IF;
END;--> statement-breakpoint
CREATE TRIGGER labels_jmap_bd BEFORE DELETE ON labels FOR EACH ROW
BEGIN
	INSERT INTO jmap_mailbox_revisions (mailbox_id, revision)
	SELECT DISTINCT m.mailbox_id, 1 FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = OLD.id AND m.mailbox_id IS NOT NULL
	ON DUPLICATE KEY UPDATE revision = revision + 1;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, `change`)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = OLD.id AND m.mailbox_id IS NOT NULL;
END;
