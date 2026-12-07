-- CraftGenie fork (P1 item 6): the automatic sending pause is a single directly addressed
-- row rather than a marker found by scanning the audit log. Null means not paused.
ALTER TABLE "app_settings" ADD COLUMN "send_paused_at" bigint;
--> statement-breakpoint
ALTER TABLE "app_settings" ADD COLUMN "send_pause_reason" text;
