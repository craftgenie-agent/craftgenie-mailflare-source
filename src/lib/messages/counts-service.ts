import { and, count, eq, inArray, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messageCounts, messages } from "@/db/schema";
import { matchNothing } from "@/db/sql";
import { isMissingTableError } from "@/lib/database-errors";
import { scheduledMessageCondition } from "@/lib/email/scheduled";
import type { MessageCounts } from "@/hooks/types";
import { buildCountsFromCounters, buildMessageCounts } from "./counts-buckets";

/**
 * Which mail the counts cover (CraftGenie fork), matching the endpoint's three scopes: one mailbox,
 * every accessible mailbox, or (when the account has none) every message it owns.
 */
export type MessageCountsScope =
	| { kind: "mailbox"; mailboxId: string }
	| { kind: "mailboxes"; mailboxIds: string[] }
	| { kind: "user"; userId: string };

function messageConditions(scope: MessageCountsScope): SQL[] {
	if (scope.kind === "mailbox") return [eq(messages.mailboxId, scope.mailboxId)];
	if (scope.kind === "mailboxes") return scope.mailboxIds.length ? [inArray(messages.mailboxId, scope.mailboxIds)] : [matchNothing];
	return [eq(messages.userId, scope.userId)];
}

function counterCondition(scope: MessageCountsScope): SQL {
	if (scope.kind === "mailbox") return eq(messageCounts.mailboxId, scope.mailboxId);
	if (scope.kind === "mailboxes") return inArray(messageCounts.mailboxId, scope.mailboxIds);
	return eq(messageCounts.userId, scope.userId);
}

/**
 * Scheduled sends are a property of `outbound_jobs`, not of the message row, and there are only as
 * many queued sends as the account scheduled. Counting them stays a small indexed query (the
 * `(mailbox_id, status, ...)` index narrows to queued messages) instead of another stored counter.
 */
async function countScheduledMessages(db: AppDatabase, scope: MessageCountsScope): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(messages)
		.where(and(...messageConditions(scope), scheduledMessageCondition(db)));
	return Number(row?.n ?? 0);
}

/** The old grouping, used until the counter migration is applied and as the tests' reference. */
async function liveMessageCounts(db: AppDatabase, scope: MessageCountsScope): Promise<MessageCounts> {
	const rows = await db
		.select({
			mailboxId: messages.mailboxId,
			folderId: messages.folderId,
			direction: messages.direction,
			status: messages.status,
			read: messages.read,
			starred: messages.starred,
			snoozedUntil: messages.snoozedUntil,
			total: count(),
		})
		.from(messages)
		.where(and(...messageConditions(scope)))
		.groupBy(
			messages.mailboxId,
			messages.folderId,
			messages.direction,
			messages.status,
			messages.read,
			messages.starred,
			messages.snoozedUntil,
		);
	return buildMessageCounts(rows);
}

/**
 * The counts endpoint's answer: one indexed read of the stored counters, O(folders) whatever the
 * mailbox size, plus the small scheduled query above. On a database that has not applied the counter
 * migration it falls back to the old whole-mailbox grouping.
 */
export async function readMessageCounts(db: AppDatabase, scope: MessageCountsScope): Promise<MessageCounts> {
	const scheduled = await countScheduledMessages(db, scope);
	let counts: MessageCounts;
	try {
		const rows = await db
			.select({
				mailboxId: messageCounts.mailboxId,
				userId: messageCounts.userId,
				bucket: messageCounts.bucket,
				folderId: messageCounts.folderId,
				total: messageCounts.total,
				unread: messageCounts.unread,
			})
			.from(messageCounts)
			.where(counterCondition(scope));
		counts = buildCountsFromCounters(rows);
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
		counts = await liveMessageCounts(db, scope);
	}
	counts.folders.scheduled.total = scheduled;
	return counts;
}

/** Exposed for the recount and tests: the live grouping without the scheduled query. */
export async function computeLiveMessageCounts(db: AppDatabase, scope: MessageCountsScope): Promise<MessageCounts> {
	return liveMessageCounts(db, scope);
}
