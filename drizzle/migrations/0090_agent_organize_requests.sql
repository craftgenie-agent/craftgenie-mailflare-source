CREATE TABLE `agent_organize_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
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
CREATE INDEX `agent_organize_requests_user_idx` ON `agent_organize_requests` (`user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `agent_organize_requests_mailbox_idx` ON `agent_organize_requests` (`mailbox_id`);
--> statement-breakpoint
CREATE INDEX `agent_organize_requests_key_idx` ON `agent_organize_requests` (`request_key_id`);
--> statement-breakpoint
ALTER TABLE `rule_jobs` ADD `rule_snapshot` text;
