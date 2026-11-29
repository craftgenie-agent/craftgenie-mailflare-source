import { and, asc, desc, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { folders, labels, mailboxes, messages, routingRules, ruleJobs } from "@/db/schema";
import { escapeLike, LIKE_ESCAPE } from "@/db/sql";
import type { SessionUser } from "@/lib/auth/types";
import { getEmailAddress } from "@/lib/email/address";
import { newId } from "@/lib/ids";
import { attachLabelsToMessage } from "@/lib/labels/service";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { RULE_APPLY_STATUSES, storedMessageMatchesRule } from "./apply-existing-utils";
import type { RuleApplyJobMessage, RuleJobSummary, RuleMatchSummary, RulePreviewResult, RuleStartResult } from "./types";

/**
 * "Apply to existing mail" for mailbox rules (CraftGenie fork, #6): run a rule once over the
 * delivered mail already in its mailbox. The request counts the matches and creates a
 * `rule_jobs` row; `processRuleApplyJob` then works through the mailbox in chunks from the
 * outbound queue, like import jobs, and each chunk queues the next. Only inbound mail in the
 * inbox, a folder or the archive is considered: sent mail, drafts, spam and trash are left alone.
 */

type RuleRow = typeof routingRules.$inferSelect;
type JobRow = typeof ruleJobs.$inferSelect;
type RuleUser = Pick<SessionUser, "id" | "role">;

const DEFAULT_CHUNK_SIZE = 200;
/** A job not touched for this long lost its queue message; a new run may replace it. */
const STALE_AFTER_MS = 30 * 60 * 1000;
const ACTIVE = ["queued", "running"] as const;

export { isRuleApplyJobMessage } from "./apply-existing-utils";

export function toRuleJobSummary(row: JobRow): RuleJobSummary {
	return {
		id: row.id,
		ruleId: row.ruleId,
		mailboxId: row.mailboxId,
		status: row.status,
		total: row.total,
		processed: row.processed,
		changed: row.changed,
		error: row.error,
		createdAt: row.createdAt.toISOString(),
		finishedAt: row.finishedAt?.toISOString() ?? null,
	};
}

/**
 * A superset of the rule's matches that the database can find with LIKE, so a scan does not
 * read every message: the rule's value appears in the column whenever the rule matches. Regex
 * rules and content rules (matched against several joined body columns) are checked in full.
 */
function prefilter(rule: RuleRow): SQL | undefined {
	const raw = (rule.matchValue || rule.pattern).trim();
	if (raw === "*" || rule.matchOperator === "regex" || rule.matchField === "content") return undefined;
	const term = rule.matchField === "title" ? raw.toLowerCase() : getEmailAddress(raw).trim().toLowerCase();
	// SQLite folds case for ASCII only, so a non-ASCII value is matched in full rather than prefiltered.
	// eslint-disable-next-line no-control-regex
	if (!term || /[^\x00-\x7f]/.test(term)) return undefined;
	const pattern = `%${escapeLike(term)}%`;
	// `escape` must be declared: SQLite has no default escape character, and PostgreSQL and MySQL
	// default to a backslash, so without it an escaped `_`, `%` or `!` in the rule matches nothing.
	const insensitiveLike = (column: AnyColumn, value: string) => sql`lower(${column}) like ${value} escape ${sql.raw(`'${LIKE_ESCAPE}'`)}`;
	switch (rule.matchField) {
		case "title":
			return insensitiveLike(messages.subject, pattern);
		case "sender":
			return insensitiveLike(messages.fromAddr, pattern);
		case "recipient":
			return insensitiveLike(messages.toAddr, pattern);
		default:
			return or(insensitiveLike(messages.fromAddr, pattern), insensitiveLike(messages.toAddr, pattern));
	}
}

function candidates(rule: RuleRow, afterId: string | null): SQL {
	return and(
		eq(messages.mailboxId, rule.mailboxId!),
		eq(messages.direction, "inbound"),
		inArray(messages.status, [...RULE_APPLY_STATUSES]),
		afterId ? gt(messages.id, afterId) : undefined,
		prefilter(rule),
	)!;
}

/** One page of candidates in id order, and those of them the rule matches. */
async function scanPage(db: AppDatabase, rule: RuleRow, afterId: string | null, limit: number) {
	const withBodies = rule.matchField === "content";
	const rows = await db
		.select({
			id: messages.id,
			fromAddr: messages.fromAddr,
			toAddr: messages.toAddr,
			subject: messages.subject,
			snippet: messages.snippet,
			status: messages.status,
			folderId: messages.folderId,
			read: messages.read,
			starred: messages.starred,
			createdAt: messages.createdAt,
			...(withBodies ? { textBody: messages.textBody, htmlBody: messages.htmlBody } : {}),
		})
		.from(messages)
		.where(candidates(rule, afterId))
		.orderBy(asc(messages.id))
		.limit(limit);
	return { rows, matches: rows.filter((row) => storedMessageMatchesRule(rule, row)) };
}

export async function countRuleMatches(db: AppDatabase, rule: RuleRow): Promise<number> {
	let total = 0;
	let afterId: string | null = null;
	for (;;) {
		const page = await scanPage(db, rule, afterId, 500);
		total += page.matches.length;
		if (page.rows.length < 500) return total;
		afterId = page.rows[page.rows.length - 1].id;
	}
}

/**
 * The rule's matches among existing mail, counted the same way a run counts them, with the first
 * `sampleSize` (newest first) for a preview (CraftGenie fork, #7). The rule need not be saved yet.
 */
export async function summarizeRuleMatches(db: AppDatabase, rule: RuleRow, sampleSize = 10): Promise<RuleMatchSummary> {
	let count = 0;
	let sample: RuleMatchSummary["sample"] = [];
	let afterId: string | null = null;
	for (;;) {
		const page = await scanPage(db, rule, afterId, 500);
		count += page.matches.length;
		// Ids are not time-ordered; keep the newest matches, which the user recognises.
		sample = [...sample, ...page.matches.map((row) => ({ id: row.id, subject: row.subject ?? "", from: row.fromAddr, receivedAt: row.createdAt.toISOString() }))]
			.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
			.slice(0, sampleSize);
		if (page.rows.length < 500) return { count, sample };
		afterId = page.rows[page.rows.length - 1].id;
	}
}

/** The mailbox rule, if the user may manage its mailbox. */
async function loadManagedRule(db: AppDatabase, user: RuleUser, ruleId: string): Promise<RuleRow | null> {
	const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, ruleId)).limit(1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId) return null;
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId);
	return access?.canManage ? rule : null;
}

async function latestJob(db: AppDatabase, ruleId: string): Promise<JobRow | null> {
	const [row] = await db.select().from(ruleJobs).where(eq(ruleJobs.ruleId, ruleId)).orderBy(desc(ruleJobs.createdAt), desc(ruleJobs.id)).limit(1);
	return row ?? null;
}

/** How many existing messages the rule would change, and the latest run, for the confirmation dialog. */
export async function previewRuleApplication(db: AppDatabase, user: RuleUser, ruleId: string): Promise<RulePreviewResult> {
	const rule = await loadManagedRule(db, user, ruleId);
	if (!rule) return { ok: false, error: "not_found" };
	if (rule.action === "forward" || rule.action === "reject") return { ok: false, error: "unsupported" };
	const job = await latestJob(db, rule.id);
	return { ok: true, count: await countRuleMatches(db, rule), job: job ? toRuleJobSummary(job) : null };
}

/**
 * Whether a run of the rule is queued or running and still alive (CraftGenie fork, #7), the same
 * test startRuleApplication applies, so a caller can check before changing the rule.
 */
export async function hasActiveRuleApplication(db: AppDatabase, ruleId: string): Promise<boolean> {
	const cutoff = new Date(Date.now() - STALE_AFTER_MS);
	const [active] = await db.select({ id: ruleJobs.id }).from(ruleJobs).where(and(eq(ruleJobs.ruleId, ruleId), inArray(ruleJobs.status, [...ACTIVE]), gte(ruleJobs.updatedAt, cutoff))).limit(1);
	return !!active;
}

export async function startRuleApplication(env: CloudflareEnv, user: RuleUser, ruleId: string): Promise<RuleStartResult> {
	const db = getDb(env);
	const rule = await loadManagedRule(db, user, ruleId);
	if (!rule) return { ok: false, error: "not_found" };
	if (rule.action === "forward" || rule.action === "reject") return { ok: false, error: "unsupported" };

	const now = new Date();
	await db
		.update(ruleJobs)
		.set({ status: "failed", error: "The run stopped responding", finishedAt: now, updatedAt: now })
		.where(and(eq(ruleJobs.ruleId, rule.id), inArray(ruleJobs.status, [...ACTIVE]), lt(ruleJobs.updatedAt, new Date(now.getTime() - STALE_AFTER_MS))));
	const [active] = await db.select({ id: ruleJobs.id }).from(ruleJobs).where(and(eq(ruleJobs.ruleId, rule.id), inArray(ruleJobs.status, [...ACTIVE]))).limit(1);
	if (active) return { ok: false, error: "already_running" };

	const row: JobRow = {
		id: newId("rjob"),
		userId: user.id,
		mailboxId: rule.mailboxId!,
		ruleId: rule.id,
		status: "queued",
		total: await countRuleMatches(db, rule),
		processed: 0,
		changed: 0,
		cursor: null,
		ruleSnapshot: JSON.stringify(ruleSnapshot(rule)),
		error: null,
		createdAt: now,
		updatedAt: now,
		finishedAt: null,
	};
	await db.insert(ruleJobs).values(row);
	try {
		await env.OUTBOUND_QUEUE.send({ kind: "rules.apply", jobId: row.id } satisfies RuleApplyJobMessage as never);
	} catch (error) {
		await db.delete(ruleJobs).where(eq(ruleJobs.id, row.id));
		throw error;
	}
	return { ok: true, job: toRuleJobSummary(row) };
}

/** The fields of a rule that decide what a run matches and does (CraftGenie fork, #7). */
function ruleSnapshot(rule: RuleRow) {
	const { scope, mailboxId, matchField, matchOperator, matchValue, pattern, action, folderId, labelId, markRead, markStarred } = rule;
	return { scope, mailboxId, matchField, matchOperator, matchValue, pattern, action, folderId, labelId, markRead, markStarred };
}

/** What applying the rule changes on one message; null when nothing would change. */
function plannedChange(
	rule: RuleRow,
	message: { status: string; folderId: string | null; read: boolean; starred: boolean },
	folderId: string | null,
): Partial<typeof messages.$inferInsert> | null {
	const set: Partial<typeof messages.$inferInsert> = {};
	if (rule.action === "spam" || rule.action === "trash") {
		if (message.status !== rule.action) set.status = rule.action;
		if (message.folderId !== null) set.folderId = null;
	} else if (rule.action === "archive") {
		if (message.status !== "archived") set.status = "archived";
		if (message.folderId !== null) set.folderId = null;
	} else if (folderId) {
		if (message.status !== "received") set.status = "received";
		if (message.folderId !== folderId) set.folderId = folderId;
	}
	if (rule.markRead && !message.read) set.read = true;
	if (rule.markStarred && !message.starred) set.starred = true;
	return Object.keys(set).length ? set : null;
}

/** Handles one chunk of a run and queues the next one. */
export async function processRuleApplyJob(env: CloudflareEnv, message: RuleApplyJobMessage, options: { chunkSize?: number } = {}): Promise<void> {
	const db = getDb(env);
	const chunkSize = Math.max(1, options.chunkSize ?? DEFAULT_CHUNK_SIZE);
	const [job] = await db.select().from(ruleJobs).where(eq(ruleJobs.id, message.jobId)).limit(1);
	if (!job || (job.status !== "queued" && job.status !== "running")) return;
	const finish = async (set: Partial<JobRow>) => {
		const now = new Date();
		await db.update(ruleJobs).set({ ...set, finishedAt: now, updatedAt: now }).where(and(eq(ruleJobs.id, job.id), inArray(ruleJobs.status, [...ACTIVE])));
	};

	const [live] = await db.select().from(routingRules).where(eq(routingRules.id, job.ruleId)).limit(1);
	if (!live || live.scope !== "mailbox" || live.mailboxId !== job.mailboxId) {
		await finish({ status: "failed", error: "The rule no longer exists" });
		return;
	}
	// CraftGenie fork (#7): the rule as it was when the run started, whatever was edited since.
	const rule: RuleRow = job.ruleSnapshot ? { ...live, ...(JSON.parse(job.ruleSnapshot) as Partial<RuleRow>), mailboxId: live.mailboxId, scope: live.scope } : live;
	if (job.status === "queued") {
		await db.update(ruleJobs).set({ status: "running", updatedAt: new Date() }).where(and(eq(ruleJobs.id, job.id), eq(ruleJobs.status, "queued")));
	}

	let processed = 0;
	let changed = 0;
	let page: Awaited<ReturnType<typeof scanPage>>;
	try {
		// The folder and label are checked once per chunk: either may have been deleted since.
		const [folder] = rule.folderId && rule.action === "store"
			? await db.select({ id: folders.id }).from(folders).where(and(eq(folders.id, rule.folderId), eq(folders.mailboxId, job.mailboxId))).limit(1)
			: [];
		const [label] = rule.labelId
			? await db.select({ id: labels.id }).from(labels).innerJoin(mailboxes, eq(mailboxes.userId, labels.userId)).where(and(eq(labels.id, rule.labelId), eq(mailboxes.id, job.mailboxId))).limit(1)
			: [];
		page = await scanPage(db, rule, job.cursor, chunkSize);
		for (const match of page.matches) {
			let touched = false;
			const set = plannedChange(rule, match, folder?.id ?? null);
			if (set) {
				await db.update(messages).set(set).where(eq(messages.id, match.id));
				touched = true;
			}
			if (label && (await attachLabelsToMessage(db, match.id, [label.id])) > 0) touched = true;
			processed += 1;
			if (touched) changed += 1;
		}
	} catch (error) {
		await finish({ status: "failed", error: error instanceof Error ? error.message.slice(0, 300) : "Applying the rule failed" });
		return;
	}

	const done = page.rows.length < chunkSize;
	const now = new Date();
	const recorded = await db
		.update(ruleJobs)
		.set({
			processed: job.processed + processed,
			changed: job.changed + changed,
			cursor: page.rows.at(-1)?.id ?? job.cursor,
			updatedAt: now,
			...(done ? { status: "completed" as const, finishedAt: now } : {}),
		})
		.where(and(eq(ruleJobs.id, job.id), inArray(ruleJobs.status, [...ACTIVE])))
		.returning({ id: ruleJobs.id });
	if (recorded.length && !done) await env.OUTBOUND_QUEUE.send({ kind: "rules.apply", jobId: job.id } satisfies RuleApplyJobMessage as never);
}
