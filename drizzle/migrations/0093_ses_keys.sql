CREATE TABLE `ses_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`name` text NOT NULL,
	`access_key_id` text NOT NULL,
	`secret_ciphertext` text NOT NULL,
	`allowed_from` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailboxes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ses_keys_access_key_idx` ON `ses_keys` (`access_key_id`);
--> statement-breakpoint
CREATE INDEX `ses_keys_user_idx` ON `ses_keys` (`user_id`);
--> statement-breakpoint
CREATE INDEX `ses_keys_mailbox_idx` ON `ses_keys` (`mailbox_id`);
--> statement-breakpoint
CREATE TABLE `ses_key_sends` (
	`id` text PRIMARY KEY NOT NULL,
	`key_id` text,
	`user_id` text NOT NULL,
	`signature` text NOT NULL,
	`message_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`key_id`) REFERENCES `ses_keys`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ses_key_sends_signature_idx` ON `ses_key_sends` (`signature`);
--> statement-breakpoint
CREATE INDEX `ses_key_sends_user_idx` ON `ses_key_sends` (`user_id`,`created_at`);
