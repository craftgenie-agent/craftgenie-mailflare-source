-- CraftGenie fork: when the account chose "Not now" on the post-sign-in passkey prompt.
ALTER TABLE `users` ADD `passkey_nudge_dismissed_at` bigint;
