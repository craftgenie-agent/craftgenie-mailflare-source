import type { MessageCounts, MessageFolder } from "@/hooks/types";
import type {
	CountedMessage,
	MessageCountBucket,
	MessageCountContribution,
	MessageCountKey,
} from "./counts-types";

/**
 * The folder a message counts in (CraftGenie fork). A snooze wins over everything else, matching the
 * counts endpoint's old precedence: snoozed, then trash, spam and archived, then inbox, sent and drafts.
 * Messages in another status (queued, failed, template) have no folder, but still count in `all`.
 */
export function messageFolderBucket(
	message: Pick<CountedMessage, "direction" | "status" | "folderId" | "snoozed">,
): MessageCountBucket | null {
	if (message.snoozed) return "snoozed";
	if (message.status === "trash") return "trash";
	if (message.status === "spam") return "spam";
	if (message.status === "archived") return "archived";
	if (message.direction === "inbound" && message.status === "received" && !message.folderId) return "inbox";
	if (message.direction === "outbound" && message.status === "sent") return "sent";
	if (message.direction === "outbound" && message.status === "draft") return "drafts";
	return null;
}

/** Only inbound mail can be unread. */
export function isMessageUnread(message: Pick<CountedMessage, "direction" | "read">): boolean {
	return message.direction === "inbound" && !message.read;
}

export function messageCountKey(
	message: Pick<CountedMessage, "userId" | "mailboxId">,
	bucket: MessageCountBucket,
	folderId = "",
): MessageCountKey {
	return {
		mailboxId: message.mailboxId ?? "",
		userId: message.userId,
		bucket,
		folderId,
	};
}

/**
 * The counter rows a message adds to: its mailbox total, its folder bucket (one at most), the starred
 * bucket and its custom folder (any status, like the old endpoint). `weight` is -1 when taking a
 * message out. The triggers in the migration keep the same rule.
 */
export function countMessageContributions(message: CountedMessage, weight = 1): MessageCountContribution[] {
	const unread = isMessageUnread(message) ? weight : 0;
	const contributions: MessageCountContribution[] = [
		{ key: messageCountKey(message, "all"), total: weight, unread },
	];
	const folder = messageFolderBucket(message);
	if (folder) contributions.push({ key: messageCountKey(message, folder), total: weight, unread });
	if (message.starred) contributions.push({ key: messageCountKey(message, "starred"), total: weight, unread });
	if (message.folderId) contributions.push({ key: messageCountKey(message, "folder", message.folderId), total: weight, unread });
	return contributions;
}

export function messageCountKeyId(key: MessageCountKey): string {
	return [key.mailboxId, key.userId, key.bucket, key.folderId].join("\u0000");
}

// ---------------------------------------------------------------------------
// Reading the counters

/** One stored counter row, as the counts endpoint reads it. */
export type MessageCountCounterRow = {
	mailboxId: string;
	userId: string;
	bucket: string;
	folderId: string;
	total: number;
	unread: number;
};

export function createEmptyFolderCounts(): MessageCounts["folders"] {
	return {
		inbox: { total: 0, unread: 0 },
		starred: { total: 0, unread: 0 },
		snoozed: { total: 0, unread: 0 },
		sent: { total: 0, unread: 0 },
		scheduled: { total: 0, unread: 0 },
		drafts: { total: 0, unread: 0 },
		archived: { total: 0, unread: 0 },
		spam: { total: 0, unread: 0 },
		trash: { total: 0, unread: 0 },
	};
}

function addFolderCount(target: { total: number; unread: number }, total: number, unread: number) {
	target.total += total;
	target.unread += unread;
}

/**
 * The endpoint's answer from the stored counters. O(number of counter rows) for the accessible
 * mailboxes: a fixed set of buckets plus one row per custom folder. `scheduled` is filled in by the
 * caller, because it is a property of a queued outbound job rather than of the message row.
 */
export function buildCountsFromCounters(rows: MessageCountCounterRow[]): MessageCounts {
	const counts: MessageCounts = {
		folders: createEmptyFolderCounts(),
		customFolders: {},
		mailboxes: [],
	};
	const mailboxes = new Map<string, { mailboxId: string; total: number; unread: number; inbox: number }>();
	// A message whose mailbox was deleted is stored under the empty mailbox id; it still counts in the
	// folder buckets (the old endpoint did the same) but belongs to no mailbox row.
	const stored = (mailboxId: string) => mailboxId !== "";
	for (const row of rows) {
		const total = Number(row.total) || 0;
		const unread = Number(row.unread) || 0;
		// An emptied bucket keeps a zero row until the nightly recount prunes it. Counting it would
		// invent a mailbox or folder entry that no message backs.
		if (total <= 0) continue;
		if (row.bucket === "all") {
			if (!stored(row.mailboxId)) continue;
			const mailbox = mailboxes.get(row.mailboxId) ?? { mailboxId: row.mailboxId, total: 0, unread: 0, inbox: 0 };
			mailbox.total += total;
			mailbox.unread += unread;
			mailboxes.set(row.mailboxId, mailbox);
			continue;
		}
		if (row.bucket === "folder") {
			if (!row.folderId) continue;
			const folder = counts.customFolders[row.folderId] ?? { total: 0, unread: 0 };
			addFolderCount(folder, total, unread);
			counts.customFolders[row.folderId] = folder;
			continue;
		}
		const folder = counts.folders[row.bucket as MessageFolder];
		if (!folder) continue;
		addFolderCount(folder, total, unread);
		if (row.bucket === "inbox" && stored(row.mailboxId)) {
			const mailbox = mailboxes.get(row.mailboxId) ?? { mailboxId: row.mailboxId, total: 0, unread: 0, inbox: 0 };
			mailbox.inbox += total;
			mailboxes.set(row.mailboxId, mailbox);
		}
	}
	counts.mailboxes = [...mailboxes.values()];
	return counts;
}

// ---------------------------------------------------------------------------
// The live grouping, used before the counter migration is applied and by the tests as the truth.

/** A message row grouped by the fields that decide its counters. */
export type MessageCountSourceRow = {
	mailboxId: string | null;
	folderId: string | null;
	direction: string;
	status: string;
	read: boolean;
	starred: boolean;
	snoozedUntil: Date | string | null;
	/** How many messages this row stands for; a single row from a plain select has no total. */
	total?: number;
};

function rowIsSnoozed(row: MessageCountSourceRow): boolean {
	if (!row.snoozedUntil) return false;
	return new Date(row.snoozedUntil).getTime() > Date.now();
}

export function getMessageFolder(row: MessageCountSourceRow): MessageFolder | null {
	const bucket = messageFolderBucket({
		direction: row.direction,
		status: row.status,
		folderId: row.folderId,
		snoozed: rowIsSnoozed(row),
	});
	return bucket && bucket !== "all" && bucket !== "starred" && bucket !== "folder" ? bucket : null;
}

export function buildMessageCounts(rows: MessageCountSourceRow[]): MessageCounts {
	const folders = createEmptyFolderCounts();
	const customFolders: MessageCounts["customFolders"] = {};
	const mailboxMap = new Map<string, { mailboxId: string; total: number; unread: number; inbox: number }>();

	for (const row of rows) {
		const weight = row.total ?? 1;
		const folder = getMessageFolder(row);
		const unread = isMessageUnread({ direction: row.direction, read: row.read });
		if (row.starred) {
			folders.starred.total += weight;
			if (unread) folders.starred.unread += weight;
		}
		if (folder) {
			folders[folder].total += weight;
			if (unread) folders[folder].unread += weight;
		}

		if (row.folderId) {
			const folderCount = customFolders[row.folderId] ?? { total: 0, unread: 0 };
			folderCount.total += weight;
			if (unread) folderCount.unread += weight;
			customFolders[row.folderId] = folderCount;
		}

		if (!row.mailboxId) continue;

		const mailboxCount = mailboxMap.get(row.mailboxId) ?? {
			mailboxId: row.mailboxId,
			total: 0,
			unread: 0,
			inbox: 0,
		};
		mailboxCount.total += weight;
		if (unread) mailboxCount.unread += weight;
		if (folder === "inbox") mailboxCount.inbox += weight;
		mailboxMap.set(row.mailboxId, mailboxCount);
	}

	return {
		folders,
		customFolders,
		mailboxes: Array.from(mailboxMap.values()),
	};
}

export function getFolderLabelCount(folder: MessageFolder, counts: MessageCounts["folders"]) {
	return counts[folder].unread;
}
