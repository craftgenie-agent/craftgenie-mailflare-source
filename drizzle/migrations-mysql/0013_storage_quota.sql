ALTER TABLE `messages` ADD `raw_size` bigint;--> statement-breakpoint
ALTER TABLE `app_settings` ADD `storage_quota_bytes` bigint;--> statement-breakpoint
ALTER TABLE `app_settings` ADD `raw_size_backfilled_at` bigint;--> statement-breakpoint
ALTER TABLE `users` ADD `storage_quota_override` boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE `users` ADD `storage_quota_bytes` bigint;--> statement-breakpoint
ALTER TABLE `users` ADD `storage_warning_level` bigint NOT NULL DEFAULT 0;--> statement-breakpoint
UPDATE `app_settings` SET `storage_quota_bytes` = `drive_storage_limit_bytes` WHERE `drive_storage_limit_bytes` > 0;
