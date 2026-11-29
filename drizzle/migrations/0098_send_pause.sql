-- CraftGenie fork (P1 item 6): the automatic sending pause is a single directly addressed
-- row rather than a marker found by scanning the audit log. Null means not paused.
ALTER TABLE `app_settings` ADD `send_paused_at` integer;
ALTER TABLE `app_settings` ADD `send_pause_reason` text;
