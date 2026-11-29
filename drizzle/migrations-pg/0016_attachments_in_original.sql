ALTER TABLE "message_attachments" ALTER COLUMN "r2_key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "message_attachments" ADD COLUMN "raw_part" bigint;--> statement-breakpoint
ALTER TABLE "message_attachments" ADD COLUMN "raw_offset" bigint;--> statement-breakpoint
ALTER TABLE "message_attachments" ADD COLUMN "raw_length" bigint;--> statement-breakpoint
ALTER TABLE "message_attachments" ADD COLUMN "raw_encoding" text;
