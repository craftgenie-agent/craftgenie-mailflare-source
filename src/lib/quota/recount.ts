import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { schemaDialect } from "@/db/dialect";
import { storageUsage, users } from "@/db/schema";
import { isMissingTableError } from "@/lib/database-errors";
import { computeStorageUsage } from "./service";

/**
 * The recount job (CraftGenie fork). Triggers keep the storage counter equal to the stored bytes, but
 * a missed trigger, a failed statement between two writes, or a manual database change can leave it
 * ahead or behind. This compares every account's counter with the authoritative sum, logs each
 * difference and repairs it. It runs nightly and on demand from Admin.
 */
export type StorageRecountResult = { checked: number; repaired: number };

const PAGE_SIZE = 100;

export async function runStorageRecount(
	env: CloudflareEnv,
	options: { userId?: string; pageSize?: number } = {},
): Promise<StorageRecountResult> {
	const db = getDb(env);
	const pageSize = options.pageSize ?? PAGE_SIZE;
	let checked = 0;
	let repaired = 0;
	let after = "";

	for (;;) {
		const page = options.userId
			? await db.select({ id: users.id }).from(users).where(eq(users.id, options.userId)).limit(1)
			: await db
					.select({ id: users.id })
					.from(users)
					.where(and(gt(users.id, after), isNull(users.deletedAt)))
					.orderBy(asc(users.id))
					.limit(pageSize);
		for (const user of page) {
			checked += 1;
			try {
				// Read the counter first, then the sum: a concurrent trigger write moves the counter, so the
				// repair below only lands if it still holds the value the sum was compared against.
				const [stored] = await db
					.select({ mail: storageUsage.mailBytes, drive: storageUsage.driveBytes })
					.from(storageUsage)
					.where(eq(storageUsage.userId, user.id))
					.limit(1);
				if (!stored) {
					// Give the account a row of zeros; a concurrent writer that wins this race is left alone
					// by the conditional update below because its value no longer equals 0.
					const zero = { mailBytes: 0, driveBytes: 0, updatedAt: new Date() };
					await db.insert(storageUsage).values({ userId: user.id, ...zero }).onConflictDoNothing();
				}
				const mail = Number(stored?.mail ?? 0);
				const drive = Number(stored?.drive ?? 0);
				const actual = await computeStorageUsage(env, user.id);
				if (mail === actual.mail && drive === actual.drive) continue;
				// Compare-and-swap on the value read above. If intake changed the counter while the sum was
				// running, this matches nothing and the next run re-checks; it never overwrites a newer value.
				const result = await db.run(sql`UPDATE storage_usage SET mail_bytes = ${actual.mail}, drive_bytes = ${actual.drive}, updated_at = ${Math.floor(Date.now() / 1000)}
					WHERE user_id = ${user.id} AND mail_bytes = ${mail} AND drive_bytes = ${drive}`);
				if (Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0) === 0) continue;
				console.warn(
					`Storage usage drift for ${user.id}: counter mail=${mail} drive=${drive}, actual mail=${actual.mail} drive=${actual.drive}; repaired`,
				);
				repaired += 1;
			} catch (error) {
				// One account's failure must not stop the others.
				console.error(`Storage recount failed for ${user.id}`, error);
			}
		}
		if (options.userId || page.length < pageSize) break;
		after = page[page.length - 1].id;
	}

	// A delete that bypasses triggers (a cascaded user purge on MySQL, which fires no triggers) can
	// leave attachment-byte rows behind. They cost nothing until then; drop them now.
	try {
		// MySQL rejects a correlated subquery on the table being deleted, so it uses a join.
		const prune =
			schemaDialect() === "mysql"
				? sql`DELETE ms FROM message_storage ms LEFT JOIN messages m ON m.id = ms.message_id WHERE m.id IS NULL`
				: sql`DELETE FROM message_storage WHERE NOT EXISTS (SELECT 1 FROM messages WHERE messages.id = message_storage.message_id)`;
		await db.run(prune);
	} catch (error) {
		if (!isMissingTableError(error)) console.error("Storage recount could not prune message_storage", error);
	}

	return { checked, repaired };
}
