/** A label as lists and messages show it. */
export type LabelChip = {
	id: string;
	name: string;
	color: string;
};

export type LabelSummary = LabelChip & {
	/** The account the label belongs to; messages of that account's mailboxes can carry it. */
	userId: string;
	sortOrder: number;
	/** Whether the current user may rename, recolour or delete it. */
	canManage: boolean;
};

export type MailboxLabelSummary = LabelSummary & {
	/** Messages in the mailbox carrying the label, outside Trash and Spam. */
	total: number;
	unread: number;
};

export type LabelInput = {
	name?: unknown;
	color?: unknown;
	sortOrder?: unknown;
	/** Create the label for this mailbox's owner (a full-access member of a shared mailbox). */
	mailboxId?: unknown;
};

export type LabelError = "invalid" | "duplicate" | "forbidden" | "not_found";

export type LabelResult = { ok: true; label: LabelSummary } | { ok: false; error: LabelError };

export type MessageLabelsResult = { ok: true; labels: LabelChip[] } | { ok: false; error: "not_found" | "invalid_label" };

export type BulkLabelResult = { ok: true; changed: number } | { ok: false; error: "not_found" };
