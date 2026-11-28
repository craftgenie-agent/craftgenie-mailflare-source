import { and, asc, count, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { mailboxes, messageCounts, messages } from "@/db/schema";
import { isMissingTableError } from "@/lib/database-errors";
import { countMessageContributions, messageCountKeyId } from "./counts-buckets";
import type { MessageCountBucket, MessageCountKey, MessageCountValues, MessageCountsRecountResult } from "./counts-types";

/**
 * The counts recount job (CraftGenie fork). Triggers keep `message_counts` equal to the live grouping,
 * but a missed trigger, a statement that failed between two writes, a MySQL foreign-key cascade or a
 * manual database change can leave it ahead or behind. This compares every mailbox's stored counters
 * with the authoritative grouping, logs each difference and repairs it with a compare-and-swap on the
 * value it read. It runs nightly and on demand from Admin.
 */
const PAGE_SIZE = 100;

type StoredCount = MessageCountValues & { key: MessageCountKey };

function keyOf(row: { mailboxId: string; userId: string; bucket: string; folderId: string }): MessageCountKey {
	return {
		mailboxId: row.mailboxId,
		userId: row.userId,
		bucket: row.bucket as MessageCountBucket,
		folderId: row.folderId,
	};
}

function changedRows(result: unknown): number {
	return Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0);
}

/** The live grouping, turned into the same buckets the triggers maintain. */
async function actualCounts(db: AppDatabase, where: SQL): Promise<Map<string, StoredCount>> {
	const snoozed = sql<number>`case when ${messages.snoozedUntil} is not null then 1 else 0 end`;
	const rows = await db
		.select({
			userId: messages.userId,
			mailboxId: messages.mailboxId,
			folderId: messages.folderId,
			direction: messages.direction,
			status: messages.status,
			read: messages.read,
			starred: messages.starred,
			snoozed,
			n: count(),
		})
		.from(messages)
		.where(where)
		.groupBy(
			messages.userId,
			messages.mailboxId,
			messages.folderId,
			messages.direction,
			messages.status,
			messages.read,
			messages.starred,
			snoozed,
		);
	const actual = new Map<string, StoredCount>();
	for (const row of rows) {
		const contributions = countMessageContributions(
			{
				userId: row.userId,
				mailboxId: row.mailboxId,
				folderId: row.folderId,
				direction: row.direction,
				status: row.status,
				read: Boolean(row.read),
				starred: Boolean(row.starred),
				snoozed: Boolean(Number(row.snoozed)),
			},
			Number(row.n ?? 0),
		);
		for (const contribution of contributions) {
			const id = messageCountKeyId(contribution.key);
			const current = actual.get(id) ?? { key: contribution.key, total: 0, unread: 0 };
			current.total += contribution.total;
			current.unread += contribution.unread;
			actual.set(id, current);
		}
	}
	return actual;
}

function describe(key: MessageCountKey): string {
	return `${key.mailboxId || "(none)"} ${key.userId} ${key.bucket}${key.folderId ? `/${key.folderId}` : ""}`;
}

function counterKeyCondition(key: MessageCountKey): SQL {
	return and(
		eq(messageCounts.mailboxId, key.mailboxId),
		eq(messageCounts.userId, key.userId),
		eq(messageCounts.bucket, key.bucket),
		eq(messageCounts.folderId, key.folderId),
	)!;
}

/**
 * A test seam for the read order: the recount reads the stored counters, then groups the mailbox, and
 * a write landing between the two is exactly the race the compare-and-swap must lose. Production
 * callers pass no hooks.
 */
export type CountsRecountHooks = { afterStoredRead?: () => void | Promise<void> };

/**
 * Compares one mailbox's counters with the live grouping and repairs each difference. The stored
 * counters are read FIRST: a trigger write after that point changes the value, so the repair below
 * only lands if it still holds what was compared, and never overwrites the newer value.
 */
export async function reconcileMailboxCounters(
	db: AppDatabase,
	mailboxId: string,
	hooks: CountsRecountHooks = {},
): Promise<number> {
	const storedRows = await db
		.select({
			mailboxId: messageCounts.mailboxId,
			userId: messageCounts.userId,
			bucket: messageCounts.bucket,
			folderId: messageCounts.folderId,
			total: messageCounts.total,
			unread: messageCounts.unread,
		})
		.from(messageCounts)
		.where(eq(messageCounts.mailboxId, mailboxId));
	const stored = new Map<string, StoredCount>();
	for (const row of storedRows) {
		const key = keyOf(row);
		stored.set(messageCountKeyId(key), { key, total: Number(row.total), unread: Number(row.unread) });
	}

	await hooks.afterStoredRead?.();
	const actual = await actualCounts(db, mailboxId === "" ? isNull(messages.mailboxId) : eq(messages.mailboxId, mailboxId));

	let repaired = 0;
	for (const id of new Set([...stored.keys(), ...actual.keys()])) {
		const before = stored.get(id);
		const after = actual.get(id);
		const key = (after ?? before)!.key;

		if (after && (!before || before.total !== after.total || before.unread !== after.unread)) {
			if (!before) {
				// The MySQL RETURNING shim needs a single-column primary key and this table has a composite
				// one, so prove the insert with a read instead. A concurrent writer that won the insert with a
				// newer value makes this skip; it is never overwritten.
				await db
					.insert(messageCounts)
					.values({
						mailboxId: key.mailboxId,
						userId: key.userId,
						bucket: key.bucket,
						folderId: key.folderId,
						total: after.total,
						unread: after.unread,
					})
					.onConflictDoNothing();
				const [current] = await db
					.select({ total: messageCounts.total, unread: messageCounts.unread })
					.from(messageCounts)
					.where(counterKeyCondition(key))
					.limit(1);
				if (!current || Number(current.total) !== after.total || Number(current.unread) !== after.unread) continue;
			} else {
				// Compare-and-swap on the value read above. If intake changed the counter while the grouping
				// ran, this matches nothing and the next run re-checks; it never overwrites a newer value.
				const result = await db.run(sql`UPDATE message_counts SET total = ${after.total}, unread = ${after.unread}
					WHERE mailbox_id = ${key.mailboxId} AND user_id = ${key.userId} AND bucket = ${key.bucket} AND folder_id = ${key.folderId}
					AND total = ${before.total} AND unread = ${before.unread}`);
				if (changedRows(result) === 0) continue;
			}
			console.warn(
				`Message counts drift for ${describe(key)}: counter ${before ? `${before.total}/${before.unread}` : "missing"}, actual ${after.total}/${after.unread}; repaired`,
			);
			repaired += 1;
			continue;
		}

		if (!after && before) {
			const result = await db.run(sql`DELETE FROM message_counts
				WHERE mailbox_id = ${key.mailboxId} AND user_id = ${key.userId} AND bucket = ${key.bucket} AND folder_id = ${key.folderId}
				AND total = ${before.total} AND unread = ${before.unread}`);
			if (changedRows(result) === 0) continue;
			console.warn(`Message counts drift for ${describe(key)}: counter ${before.total}/${before.unread}, actual none; repaired`);
			repaired += 1;
		}
	}
	return repaired;
}

export async function runMessageCountsRecount(
	env: CloudflareEnv,
	options: { mailboxId?: string; pageSize?: number } = {},
): Promise<MessageCountsRecountResult> {
	const db = getDb(env);
	const pageSize = options.pageSize ?? PAGE_SIZE;
	let checked = 0;
	let repaired = 0;
	try {
		if (options.mailboxId) {
			checked = 1;
			repaired = await reconcileMailboxCounters(db, options.mailboxId);
			return { checked, repaired };
		}

		let after = "";
		for (;;) {
			const page = await db
				.select({ id: mailboxes.id })
				.from(mailboxes)
				.where(gt(mailboxes.id, after))
				.orderBy(asc(mailboxes.id))
				.limit(pageSize);
			for (const mailbox of page) {
				checked += 1;
				try {
					repaired += await reconcileMailboxCounters(db, mailbox.id);
				} catch (error) {
					// One mailbox's failure must not stop the others.
					console.error(`Message counts recount failed for mailbox ${mailbox.id}`, error);
				}
			}
			if (page.length < pageSize) break;
			after = page[page.length - 1].id;
		}

		// Messages whose mailbox was deleted are counted under the empty mailbox id.
		checked += 1;
		repaired += await reconcileMailboxCounters(db, "");

		// Rows for a mailbox that no longer exists were not visited above; they cost nothing until then.
		await db.run(sql`DELETE FROM message_counts WHERE mailbox_id <> '' AND mailbox_id NOT IN (SELECT id FROM mailboxes)`);
	} catch (error) {
		if (!isMissingTableError(error)) throw error;
	}
	return { checked, repaired };
}
