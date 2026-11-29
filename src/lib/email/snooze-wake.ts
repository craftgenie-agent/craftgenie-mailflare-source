import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import { messageCounts } from "@/db/schema";
import { isMissingTableError } from "@/lib/database-errors";

/**
 * Clears snoozes whose time has passed (CraftGenie fork). The stored folder counters treat a non-null
 * `snoozed_until` as snoozed, so without this a message would stay in the Snoozed badge after its time.
 * Clearing the column fires the counters trigger, which returns the message to its folder. Runs from
 * the five-minute cron (and the Node scheduler every minute). The index on `snoozed_until` keeps the
 * range scan off the heap.
 *
 * Before the counter migration is applied there is no index and no counter to fix, so it does nothing:
 * a sweep without the index would scan the whole table every five minutes.
 */
export async function runSnoozeWake(env: CloudflareEnv, now = new Date()): Promise<number> {
	const db = getDb(env);
	try {
		await db.select({ mailboxId: messageCounts.mailboxId }).from(messageCounts).limit(1);
	} catch (error) {
		if (isMissingTableError(error)) return 0;
		throw error;
	}
	const seconds = Math.floor(now.getTime() / 1000);
	const result = await db.run(
		sql`UPDATE messages SET snoozed_until = NULL WHERE snoozed_until IS NOT NULL AND snoozed_until <= ${seconds}`,
	);
	return Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0);
}
