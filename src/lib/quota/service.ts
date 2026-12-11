import { and, asc, eq, gt, inArray, isNotNull, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { schemaDialect } from "@/db/dialect";
import { greatest } from "@/db/sql";
import { appSettings, mailboxes, messageAttachments, messages, storageUsage, users } from "@/db/schema";
import { getDriveStorageUsed } from "@/lib/drive/storage";
import { isMissingColumnError, isMissingTableError } from "@/lib/database-errors";
import { resolveInboundAddress, type RoutingDecision } from "@/lib/email/routing";
import { sendStorageNotice } from "./notifications";
import { effectiveQuota, MAILBOX_FULL, overrideColumns, quotaLevel, quotaPercent } from "./quota-utils";
import type { StorageQuotaOverride, StorageStatus, StorageUsage } from "./quota-types";
import { installationDefaultQuota } from "./platform-default";

/**
 * CraftGenie per-user storage quota: mail and Drive together, against the installation default in
 * app_settings or the account's own override. Usage is computed live (see docs in FORK.md for the
 * measured cost), so deleting mail or emptying Trash frees space at once.
 */

const dialect = schemaDialect();
/** Mailbox ids per usage query; D1 allows 100 bound parameters per statement. */
const MAILBOX_ID_BATCH = 90;

export const databaseFor = (env: CloudflareEnv): AppDatabase => getDb(env);

/** Stored byte length of a text column: SQLite's length() counts characters unless given a blob. */
function byteLength(column: AnyColumn): SQL<number> {
	return dialect === "sqlite" ? sql<number>`coalesce(length(cast(${column} as blob)), 0)` : sql<number>`coalesce(octet_length(${column}), 0)`;
}

/**
 * The quota counts what is stored. Each message counts the larger of its original MIME size
 * (`raw_size`, 0 when there is none) and its bodies, plus the attachments that have an object of their
 * own (`r2_key`):
 * - received and imported mail keeps its attachments only inside the original (CraftGenie fork), so it
 *   counts its original once; its bodies are a decoded copy of part of it, kept for search and display;
 * - composer drafts and sent copies have no original: they count their bodies and their own files;
 * - an imported draft edited in the composer counts its original plus the files added since.
 * A message whose original is missing (the backfill recorded 0) or not sized yet counts its bodies.
 */
const rawBytes = sql<number>`coalesce(${messages.rawSize}, 0)`;
const bodyBytes = sql<number>`(${byteLength(messages.textBody)} + ${byteLength(messages.htmlBody)})`;

function sumMessages(db: AppDatabase, where: SQL) {
	return db.select({ total: sql<number>`coalesce(sum(${greatest(rawBytes, bodyBytes)}), 0)` }).from(messages).where(where);
}

function sumAttachments(db: AppDatabase, where: SQL) {
	return db
		.select({ total: sql<number>`coalesce(sum(${messageAttachments.size}), 0)` })
		.from(messageAttachments)
		.innerJoin(messages, eq(messages.id, messageAttachments.messageId))
		.where(and(where, isNotNull(messageAttachments.r2Key)));
}

/**
 * Mail counts every message in a mailbox the user owns (shared ones too) and their own messages whose
 * mailbox was deleted; Drive counts the files they own. This is the slow, authoritative sum: the
 * triggers keep `storage_usage` equal to it, and the recount job compares the two.
 */
export async function computeStorageUsage(env: CloudflareEnv, userId: string): Promise<StorageUsage> {
	const db = getDb(env);
	const owned = (await db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.userId, userId))).map((row) => row.id);
	const orphaned = and(isNull(messages.mailboxId), eq(messages.userId, userId))!;
	// D1 binds at most 100 values per statement, and an account may own any number of mailboxes.
	const batches: SQL[] = [];
	for (let start = 0; start < owned.length; start += MAILBOX_ID_BATCH) batches.push(inArray(messages.mailboxId, owned.slice(start, start + MAILBOX_ID_BATCH)));
	const totals = await Promise.all([
		...batches.flatMap((inOwned) => [sumMessages(db, inOwned), sumAttachments(db, inOwned)]),
		sumMessages(db, orphaned),
		sumAttachments(db, orphaned),
	]);
	const mail = totals.reduce((sum, [row]) => sum + Number(row?.total ?? 0), 0);
	const drive = await getDriveStorageUsed(db, userId);
	return { mail, drive, total: mail + drive };
}

/**
 * The account's usage, read from the counter the triggers maintain: one indexed row, so the quota
 * check on every inbound message does not touch the mailbox. A database that has not applied the
 * counter migration yet falls back to the authoritative sum.
 */
export async function getStorageUsage(env: CloudflareEnv, userId: string): Promise<StorageUsage> {
	try {
		const [row] = await getDb(env)
			.select({ mail: storageUsage.mailBytes, drive: storageUsage.driveBytes })
			.from(storageUsage)
			.where(eq(storageUsage.userId, userId))
			.limit(1);
		const mail = Number(row?.mail ?? 0);
		const drive = Number(row?.drive ?? 0);
		return { mail, drive, total: mail + drive };
	} catch (error) {
		if (isMissingTableError(error) || isMissingColumnError(error)) return computeStorageUsage(env, userId);
		throw error;
	}
}

/** The user's quota in bytes, or null for unlimited. A database not yet migrated has no quota. */
export async function getStorageQuota(env: CloudflareEnv, userId: string): Promise<number | null> {
	const db = getDb(env);
	try {
		const [[settings], [account]] = await Promise.all([
			db.select({ bytes: appSettings.storageQuotaBytes }).from(appSettings).where(eq(appSettings.id, "default")).limit(1),
			db.select({ storageQuotaOverride: users.storageQuotaOverride, storageQuotaBytes: users.storageQuotaBytes }).from(users).where(eq(users.id, userId)).limit(1),
		]);
		const stored = settings?.bytes === null || settings?.bytes === undefined ? null : Number(settings.bytes);
		const quota = effectiveQuota(installationDefaultQuota(stored), account);
		return quota === null ? null : Number(quota);
	} catch (error) {
		if (isMissingColumnError(error)) return null;
		throw error;
	}
}

export async function getStorageStatus(env: CloudflareEnv, userId: string): Promise<StorageStatus> {
	const [usage, quota] = await Promise.all([getStorageUsage(env, userId), getStorageQuota(env, userId)]);
	return { ...usage, quota, percent: quotaPercent(usage.total, quota), level: quotaLevel(usage.total, quota) };
}

/** True once usage reaches the quota. Usage is not computed at all for unlimited users. */
export async function isOverStorageQuota(env: CloudflareEnv, userId: string): Promise<boolean> {
	const quota = await getStorageQuota(env, userId);
	if (quota === null) return false;
	return (await getStorageUsage(env, userId)).total >= quota;
}

/** Whether storing `additionalBytes` more would take the user past their quota (Drive uploads). */
export async function exceedsStorageQuota(env: CloudflareEnv, userId: string, additionalBytes: number): Promise<boolean> {
	const quota = await getStorageQuota(env, userId);
	if (quota === null) return false;
	return (await getStorageUsage(env, userId)).total + additionalBytes > quota;
}

/** The user whose quota an inbound routing decision would store into, or null when nothing is stored. */
export function inboundQuotaOwner(decision: RoutingDecision | null): string | null {
	if (!decision?.mailbox || decision.action === "reject") return null;
	if (decision.action === "forward" && !decision.keepCopy) return null;
	return decision.mailbox.userId;
}

/**
 * The reject reason for an inbound message whose recipient's owner is over quota, or null to accept.
 * Fails open: a quota lookup error must never turn into lost or bounced mail.
 */
export async function inboundQuotaRejection(env: CloudflareEnv, decision: RoutingDecision | null): Promise<string | null> {
	const owner = inboundQuotaOwner(decision);
	if (!owner) return null;
	try {
		return (await isOverStorageQuota(env, owner)) ? MAILBOX_FULL : null;
	} catch (error) {
		console.error(`Storage quota check failed for ${owner}; accepting the message`, error);
		return null;
	}
}

/**
 * inboundQuotaRejection for an envelope recipient, for the SMTP listener's RCPT stage. Resolves the
 * address without recording rule matches or applying subject-based mailbox forwards (no message yet),
 * so a full mailbox is refused even when such a rule might have forwarded the message elsewhere.
 */
export async function recipientQuotaRejection(env: CloudflareEnv, to: string, from: string | null): Promise<string | null> {
	let decision: RoutingDecision | null;
	try {
		decision = await resolveInboundAddress(getDb(env), to, from);
	} catch (error) {
		console.error(`Storage quota routing lookup failed for ${to}; accepting the recipient`, error);
		return null;
	}
	return inboundQuotaRejection(env, decision);
}

/**
 * Warnings come from one periodic sweep (runStorageWarningSweep) rather than from every path that
 * changes stored bytes: mail, imports, Drive, sending, the backfill, deletions and whatever upstream
 * adds later all show up in the next sweep. Enforcement above stays live. A warning can therefore lag
 * by one sweep interval (a minute self-hosted, five on Workers).
 *
 * One account's step. The stored level is read before usage is computed, and both raising and
 * lowering are conditional on it still holding that value: when another run changed it in between,
 * this run's view is stale and its update does nothing. So overlapping sweeps send each notice once,
 * and a lower reading taken before a newer claim cannot undo it.
 */
async function applyStorageWarning(env: CloudflareEnv, userId: string, previous: number, quota: number | null): Promise<boolean> {
	const db = getDb(env);
	const unchanged = and(eq(users.id, userId), eq(users.storageWarningLevel, previous));
	if (quota === null) {
		// Unlimited: nothing to warn about, but re-arm any level left from a quota it had.
		if (previous > 0) await db.update(users).set({ storageWarningLevel: 0 }).where(unchanged);
		return false;
	}
	const usage = await getStorageUsage(env, userId);
	const level = quotaLevel(usage.total, quota);
	if (level < previous) await db.update(users).set({ storageWarningLevel: level }).where(unchanged);
	if (level <= previous) return false;
	const claimed = await db.update(users).set({ storageWarningLevel: level }).where(unchanged).returning({ id: users.id });
	if (!claimed.length) return false;
	const status: StorageStatus = { ...usage, quota, percent: quotaPercent(usage.total, quota), level };
	await sendStorageNotice(env, userId, status).catch((error) => console.error(`Storage notice failed for ${userId}`, error));
	return true;
}

/** Brings one account's warning level up to date now (after its quota changed). */
export async function updateStorageWarning(env: CloudflareEnv, userId: string): Promise<void> {
	try {
		const [account] = await getDb(env).select({ level: users.storageWarningLevel }).from(users).where(eq(users.id, userId)).limit(1);
		if (account) await applyStorageWarning(env, userId, Number(account.level), await getStorageQuota(env, userId));
	} catch (error) {
		if (!isMissingColumnError(error)) console.error(`Storage warning update failed for ${userId}`, error);
	}
}

const SWEEP_PAGE = 100;

/**
 * Compares every account's usage with its quota and notifies once per upward crossing of 80, 95 and
 * 100 percent (the last one to the primary admin too); a level that dropped is re-armed. Runs from the
 * scheduled handler (Worker cron, Node scheduler). Accounts are read a page at a time by id; unlimited
 * accounts already at level 0 cost no usage query. Idempotent: a second run finds nothing to send.
 */
export async function runStorageWarningSweep(env: CloudflareEnv, options: { pageSize?: number } = {}): Promise<{ checked: number; notified: number }> {
	const db = getDb(env);
	const pageSize = options.pageSize ?? SWEEP_PAGE;
	let defaultQuota: number | null;
	try {
		defaultQuota = await getDefaultStorageQuota(env);
	} catch (error) {
		// Before the migration there is nothing to sweep.
		if (isMissingColumnError(error)) return { checked: 0, notified: 0 };
		throw error;
	}
	let checked = 0;
	let notified = 0;
	let after = "";
	for (;;) {
		const page = await db
			.select({ id: users.id, level: users.storageWarningLevel, storageQuotaOverride: users.storageQuotaOverride, storageQuotaBytes: users.storageQuotaBytes })
			.from(users)
			.where(and(gt(users.id, after), isNull(users.deletedAt)))
			.orderBy(asc(users.id))
			.limit(pageSize);
		for (const account of page) {
			const raw = effectiveQuota(defaultQuota, account);
			const quota = raw === null ? null : Number(raw);
			const previous = Number(account.level);
			if (quota === null && previous === 0) continue;
			checked += 1;
			try {
				if (await applyStorageWarning(env, account.id, previous, quota)) notified += 1;
			} catch (error) {
				// One account's failure must not stop the others.
				console.error(`Storage warning sweep failed for ${account.id}`, error);
			}
		}
		if (page.length < pageSize) break;
		after = page[page.length - 1].id;
	}
	return { checked, notified };
}

/**
 * Sets an account's quota and brings its warning level up to date at once: lowered below usage, its
 * mail starts bouncing and it is told now rather than at the next sweep.
 */
export async function setStorageQuotaOverride(env: CloudflareEnv, userId: string, value: StorageQuotaOverride): Promise<void> {
	await getDb(env).update(users).set(overrideColumns(value)).where(eq(users.id, userId));
	await updateStorageWarning(env, userId);
}

export async function getStorageQuotaOverride(env: CloudflareEnv, userId: string): Promise<StorageQuotaOverride> {
	const [account] = await getDb(env).select({ override: users.storageQuotaOverride, bytes: users.storageQuotaBytes }).from(users).where(eq(users.id, userId)).limit(1);
	if (!account?.override) return "default";
	return account.bytes === null ? null : Number(account.bytes);
}

export async function getDefaultStorageQuota(env: CloudflareEnv): Promise<number | null> {
	const [settings] = await getDb(env).select({ bytes: appSettings.storageQuotaBytes }).from(appSettings).where(eq(appSettings.id, "default")).limit(1);
	return installationDefaultQuota(settings?.bytes === null || settings?.bytes === undefined ? null : Number(settings.bytes));
}

export async function setDefaultStorageQuota(env: CloudflareEnv, bytes: number | null): Promise<void> {
	const values = { storageQuotaBytes: bytes, updatedAt: new Date() };
	await getDb(env).insert(appSettings).values({ id: "default", ...values }).onConflictDoUpdate({ target: appSettings.id, set: values });
	// Every account following the default is brought up to date by the next warning sweep.
}

/** A job error for an import into a mailbox whose owner is over quota, or null to go on. */
export async function importQuotaError(env: CloudflareEnv, mailboxId: string): Promise<string | null> {
	const [mailbox] = await getDb(env).select({ userId: mailboxes.userId }).from(mailboxes).where(eq(mailboxes.id, mailboxId)).limit(1);
	if (!mailbox || !(await isOverStorageQuota(env, mailbox.userId))) return null;
	return "The mailbox owner's storage quota is full. Free up space or ask an administrator for more, then resume the import.";
}
