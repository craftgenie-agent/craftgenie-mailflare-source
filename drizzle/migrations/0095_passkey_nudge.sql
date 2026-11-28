-- CraftGenie fork: when the account chose "Not now" on the post-sign-in passkey prompt.
-- Null means never; the prompt is hidden for 30 days after this instant.
ALTER TABLE `users` ADD `passkey_nudge_dismissed_at` integer;
