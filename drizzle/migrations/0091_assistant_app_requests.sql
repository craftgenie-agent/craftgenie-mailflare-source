-- Makes mailbox_id nullable. SQLite cannot drop NOT NULL, so the table is rebuilt; it is copied out
-- and back rather than renamed, because ALTER TABLE ... RENAME re-checks every trigger in the
-- schema, and an older upstream trigger names a table that some databases do not have.
CREATE TABLE `__agent_organize_requests_old` AS SELECT * FROM `agent_organize_requests`;
--> statement-breakpoint
DROP TABLE `agent_organize_requests`;
--> statement-breakpoint
CREATE TABLE `agent_organize_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mailbox_id` text,
	`request_key_id` text,
	`actor` text NOT NULL,
	`kind` text NOT NULL,
	`target_id` text,
	`payload` text NOT NULL,
	`summary` text NOT NULL,
	`match_count` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`error` text,
	`expires_at` integer NOT NULL,
	`decided_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`request_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `agent_organize_requests` (`id`, `user_id`, `mailbox_id`, `request_key_id`, `actor`, `kind`, `target_id`, `payload`, `summary`, `match_count`, `status`, `error`, `expires_at`, `decided_at`, `created_at`) SELECT `id`, `user_id`, `mailbox_id`, `request_key_id`, `actor`, `kind`, `target_id`, `payload`, `summary`, `match_count`, `status`, `error`, `expires_at`, `decided_at`, `created_at` FROM `__agent_organize_requests_old`;
--> statement-breakpoint
DROP TABLE `__agent_organize_requests_old`;
--> statement-breakpoint
CREATE INDEX `agent_organize_requests_user_idx` ON `agent_organize_requests` (`user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `agent_organize_requests_mailbox_idx` ON `agent_organize_requests` (`mailbox_id`);
--> statement-breakpoint
CREATE INDEX `agent_organize_requests_key_idx` ON `agent_organize_requests` (`request_key_id`);
