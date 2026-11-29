CREATE TABLE `ses_keys` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`mailbox_id` varchar(191) NOT NULL,
	`name` longtext NOT NULL,
	`access_key_id` varchar(191) NOT NULL,
	`secret_ciphertext` longtext NOT NULL,
	`allowed_from` longtext NOT NULL DEFAULT ('[]'),
	`created_at` bigint NOT NULL,
	`last_used_at` bigint,
	CONSTRAINT `ses_keys_id` PRIMARY KEY(`id`),
	CONSTRAINT `ses_keys_access_key_idx` UNIQUE(`access_key_id`)
);--> statement-breakpoint
CREATE TABLE `ses_key_sends` (
	`id` varchar(191) NOT NULL,
	`key_id` varchar(191),
	`user_id` varchar(191) NOT NULL,
	`signature` varchar(191) NOT NULL,
	`message_id` longtext,
	`created_at` bigint NOT NULL,
	CONSTRAINT `ses_key_sends_id` PRIMARY KEY(`id`),
	CONSTRAINT `ses_key_sends_signature_idx` UNIQUE(`signature`)
);--> statement-breakpoint
ALTER TABLE `ses_keys` ADD CONSTRAINT `ses_keys_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ses_keys` ADD CONSTRAINT `ses_keys_mailbox_id_mailboxes_id_fk` FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ses_key_sends` ADD CONSTRAINT `ses_key_sends_key_id_ses_keys_id_fk` FOREIGN KEY (`key_id`) REFERENCES `ses_keys`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `ses_key_sends` ADD CONSTRAINT `ses_key_sends_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `ses_keys_user_idx` ON `ses_keys` (`user_id`);--> statement-breakpoint
CREATE INDEX `ses_keys_mailbox_idx` ON `ses_keys` (`mailbox_id`);--> statement-breakpoint
CREATE INDEX `ses_key_sends_user_idx` ON `ses_key_sends` (`user_id`,`created_at`);
