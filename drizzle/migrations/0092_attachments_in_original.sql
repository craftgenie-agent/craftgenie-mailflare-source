-- CraftGenie fork: received and imported attachments are read from the original MIME instead of a second
-- stored copy, so r2_key becomes nullable and the part's place in the original is recorded.
-- SQLite cannot drop NOT NULL, so the table is rebuilt. It is copied out and back (as 0091 does) rather
-- than renamed. shared_attachment_links references it with ON DELETE CASCADE, so it is copied out and
-- dropped first: dropping message_attachments would otherwise delete every shared link.
-- Not in meta/_journal.json on purpose: the Node runner applies journal entries first and unlisted
-- files after them in name order, and shared_attachment_links comes from the unlisted 0043.
CREATE TABLE `__shared_attachment_links_old` AS SELECT * FROM `shared_attachment_links`;
--> statement-breakpoint
CREATE TABLE `__message_attachments_old` AS SELECT * FROM `message_attachments`;
--> statement-breakpoint
DROP TABLE `shared_attachment_links`;
--> statement-breakpoint
DROP TABLE `message_attachments`;
--> statement-breakpoint
CREATE TABLE `message_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`size` integer NOT NULL,
	`disposition` text DEFAULT 'attachment' NOT NULL,
	`content_id` text,
	`r2_key` text,
	`raw_part` integer,
	`raw_offset` integer,
	`raw_length` integer,
	`raw_encoding` text,
	`trashed_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `message_attachments` (`id`, `message_id`, `filename`, `content_type`, `size`, `disposition`, `content_id`, `r2_key`, `trashed_at`, `created_at`) SELECT `id`, `message_id`, `filename`, `content_type`, `size`, `disposition`, `content_id`, `r2_key`, `trashed_at`, `created_at` FROM `__message_attachments_old`;
--> statement-breakpoint
CREATE UNIQUE INDEX `message_attachments_r2_key_unique` ON `message_attachments` (`r2_key`);
--> statement-breakpoint
CREATE INDEX `message_attachments_message_idx` ON `message_attachments` (`message_id`);
--> statement-breakpoint
CREATE TABLE shared_attachment_links (
	id text PRIMARY KEY NOT NULL,
	attachment_id text NOT NULL UNIQUE REFERENCES message_attachments(id) ON DELETE CASCADE,
	expires_at integer NOT NULL,
	created_at integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `shared_attachment_links` (`id`, `attachment_id`, `expires_at`, `created_at`) SELECT `id`, `attachment_id`, `expires_at`, `created_at` FROM `__shared_attachment_links_old`;
--> statement-breakpoint
DROP TABLE `__message_attachments_old`;
--> statement-breakpoint
DROP TABLE `__shared_attachment_links_old`;
