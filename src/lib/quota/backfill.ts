import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings, messages } from "@/db/schema";
import { isMissingColumnError } from "@/lib/database-errors";

const BATCH_SIZE = 200;
/** Batches per run: the cron calls this every five minutes, so one run stays well inside a Worker invocation. */
const MAX_BATCHES = 10;
const HEAD_CONCURRENCY = 8;

/**
 * Sets messages.raw_size for messages stored before it existed, from the object's size in the bucket.
 * Runs from the scheduled handler (Worker cron, Node scheduler). It is resumable by construction: every
 * batch writes its rows before the next starts, and the next run picks up the rows still null. A
 * missing object is recorded as 0 so it is not retried forever. Once a run finds nothing left it marks
 * app_settings, and later runs return without scanning the messages table.
 *
 * Each update fires the messages triggers, so JMAP clients see every backfilled message as updated once.
 */
export async function runRawSizeBackfill(
	env: CloudflareEnv,
	options: { batchSize?: number; maxBatches?: number } = {},
): Promise<{ updated: number; done: boolean }> {
	const db = getDb(env);
	const batchSize = options.batchSize ?? BATCH_SIZE;
	const maxBatches = options.maxBatches ?? MAX_BATCHES;
	try {
		const [settings] = await db.select({ finished: appSettings.rawSizeBackfilledAt }).from(appSettings).where(eq(appSettings.id, "default")).limit(1);
		if (settings?.finished) return { updated: 0, done: true };
	} catch (error) {
		// Before the migration there is nothing to fill.
		if (isMissingColumnError(error)) return { updated: 0, done: false };
		throw error;
	}

	let updated = 0;
	for (let batch = 0; batch < maxBatches; batch += 1) {
		const rows = await db
			.select({ id: messages.id, key: messages.rawR2Key })
			.from(messages)
			.where(and(isNull(messages.rawSize), isNotNull(messages.rawR2Key)))
			.orderBy(asc(messages.id))
			.limit(batchSize);
		if (!rows.length) {
			const values = { rawSizeBackfilledAt: new Date(), updatedAt: new Date() };
			await db.insert(appSettings).values({ id: "default", ...values }).onConflictDoUpdate({ target: appSettings.id, set: { rawSizeBackfilledAt: values.rawSizeBackfilledAt } });
			return { updated, done: true };
		}
		for (let start = 0; start < rows.length; start += HEAD_CONCURRENCY) {
			await Promise.all(rows.slice(start, start + HEAD_CONCURRENCY).map(async (row) => {
				const object = await env.BUCKET.head(row.key!);
				await db.update(messages).set({ rawSize: object?.size ?? 0 }).where(and(eq(messages.id, row.id), isNull(messages.rawSize)));
				updated += 1;
			}));
		}
	}
	return { updated, done: false };
}
