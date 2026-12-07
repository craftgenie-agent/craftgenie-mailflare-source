ALTER TABLE "messages" ADD COLUMN "raw_size" bigint;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "storage_quota_bytes" bigint;--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "raw_size_backfilled_at" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "storage_quota_override" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "storage_quota_bytes" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "storage_warning_level" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "app_settings" SET "storage_quota_bytes" = "drive_storage_limit_bytes" WHERE "drive_storage_limit_bytes" > 0;
