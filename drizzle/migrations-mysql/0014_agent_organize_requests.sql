CREATE TABLE `agent_organize_requests` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`mailbox_id` varchar(191) NOT NULL,
	`request_key_id` varchar(191),
	`actor` longtext NOT NULL,
	`kind` longtext NOT NULL,
	`target_id` longtext,
	`payload` longtext NOT NULL,
	`summary` longtext NOT NULL,
	`match_count` bigint,
	`status` varchar(64) NOT NULL DEFAULT 'pending',
	`error` longtext,
	`expires_at` bigint NOT NULL,
	`decided_at` bigint,
	`created_at` bigint NOT NULL,
	CONSTRAINT `agent_organize_requests_id` PRIMARY KEY(`id`)
);--> statement-breakpoint
ALTER TABLE `agent_organize_requests` ADD CONSTRAINT `agent_organize_requests_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_organize_requests` ADD CONSTRAINT `agent_organize_requests_mailbox_id_mailboxes_id_fk` FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_organize_requests` ADD CONSTRAINT `agent_organize_requests_request_key_id_api_keys_id_fk` FOREIGN KEY (`request_key_id`) REFERENCES `api_keys`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `agent_organize_requests_user_idx` ON `agent_organize_requests` (`user_id`,`status`);--> statement-breakpoint
CREATE INDEX `agent_organize_requests_mailbox_idx` ON `agent_organize_requests` (`mailbox_id`);--> statement-breakpoint
CREATE INDEX `agent_organize_requests_key_idx` ON `agent_organize_requests` (`request_key_id`);--> statement-breakpoint
ALTER TABLE `rule_jobs` ADD `rule_snapshot` longtext;
