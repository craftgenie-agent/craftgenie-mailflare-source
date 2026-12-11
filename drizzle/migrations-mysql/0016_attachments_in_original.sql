ALTER TABLE `message_attachments` MODIFY COLUMN `r2_key` varchar(512);--> statement-breakpoint
ALTER TABLE `message_attachments` ADD `raw_part` bigint;--> statement-breakpoint
ALTER TABLE `message_attachments` ADD `raw_offset` bigint;--> statement-breakpoint
ALTER TABLE `message_attachments` ADD `raw_length` bigint;--> statement-breakpoint
ALTER TABLE `message_attachments` ADD `raw_encoding` longtext;
