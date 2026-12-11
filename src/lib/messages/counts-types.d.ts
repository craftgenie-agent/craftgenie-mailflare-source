/** The stored folder counters (CraftGenie fork). Kept in step with the triggers in the migration. */
export type MessageCountBucket =
	| "all"
	| "inbox"
	| "starred"
	| "snoozed"
	| "sent"
	| "drafts"
	| "archived"
	| "spam"
	| "trash"
	| "folder";

/** The fields of a message that decide which buckets it counts in. */
export type CountedMessage = {
	userId: string;
	mailboxId: string | null;
	folderId: string | null;
	direction: string;
	status: string;
	read: boolean;
	starred: boolean;
	/** `snoozed_until IS NOT NULL`; the five-minute wake clears a snooze when its time passes. */
	snoozed: boolean;
};

/** Identifies one counter row. Null mailbox and folder ids are stored as the empty string. */
export type MessageCountKey = {
	mailboxId: string;
	userId: string;
	bucket: MessageCountBucket;
	folderId: string;
};

export type MessageCountContribution = {
	key: MessageCountKey;
	total: number;
	unread: number;
};

export type MessageCountValues = {
	total: number;
	unread: number;
};

export type MessageCountsRecountResult = {
	checked: number;
	repaired: number;
};
