ALTER TABLE `messages` ADD `raw_size` integer;--> statement-breakpoint
ALTER TABLE `app_settings` ADD `storage_quota_bytes` integer;--> statement-breakpoint
ALTER TABLE `app_settings` ADD `raw_size_backfilled_at` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `storage_quota_override` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `storage_quota_bytes` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `storage_warning_level` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `app_settings` SET `storage_quota_bytes` = `drive_storage_limit_bytes` WHERE `drive_storage_limit_bytes` > 0;
