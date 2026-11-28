import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { agentOrganizeRequests, domains, mailboxes } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { deleteFolder, folderUsage, getManagedFolder } from "@/lib/folders/service";
import { deleteLabel, getVisibleLabel } from "@/lib/labels/service";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { hasActiveRuleApplication, startRuleApplication } from "@/lib/rules/apply-existing";
import { createMailboxRule, deleteMailboxRule, getManagedMailboxRule, setMailboxRuleEnabled, updateMailboxRule } from "@/lib/rules/mailbox-rules";
import { newId } from "@/lib/ids";
import { confirmCalendarRequest } from "@/lib/calendar/invitations";
import { confirmBookingRequest } from "@/lib/booking/tools";
import { confirmContactsRequest } from "@/lib/contacts/tools";
import { actorLabel, recordOrganizeAudit } from "./audit";
import { materializeDefinition, previewDefinition, ruleFingerprint, ruleToDefinition } from "./rule-definition";
import type { AppRequestHandler, OrganizeActor, OrganizeRequestKind, OrganizeRequestPayload, PendingOrganizeResult } from "./types";

/**
 * Pending organize changes (CraftGenie fork, #7). A tool records what it wants to do; nothing
 * happens until the signed-in user approves it in the browser (`/agent/organize-review/<id>`),
 * which is the same rule as `request_send`: a model or MCP key can propose, only a person
 * confirms. Approval re-checks access and that the rule did not change since the request.
 */

type RequestRow = typeof agentOrganizeRequests.$inferSelect;

/**
 * How another app approves its own request kinds ("<app>.<change>"); see AppRequestHandler. A
 * function, not a map: those modules import this one, so their handlers do not exist yet while
 * this module loads.
 */
function appRequestHandler(kind: string): AppRequestHandler | null {
	switch (kind.split(".")[0]) {
		case "calendar": return confirmCalendarRequest;
		case "booking": return confirmBookingRequest;
		case "contacts": return confirmContactsRequest;
		default: return null;
	}
}

/** Long enough to approve later in the day; approval re-validates everything anyway. */
const LIFETIME_MS = 24 * 60 * 60 * 1000;

export function organizeReviewPath(requestId: string): string {
	return `/agent/organize-review/${encodeURIComponent(requestId)}`;
}

export async function createOrganizeRequest(
	env: CloudflareEnv,
	input: { user: SessionUser; mailboxId: string | null; actor: OrganizeActor; kind: OrganizeRequestKind; targetId?: string | null; payload: OrganizeRequestPayload; summary: string; matchCount?: number | null },
): Promise<PendingOrganizeResult> {
	const id = newId("orgreq");
	const now = new Date();
	const expiresAt = new Date(now.getTime() + LIFETIME_MS);
	const actor = actorLabel(input.actor);
	await getDb(env).insert(agentOrganizeRequests).values({
		id,
		userId: input.user.id,
		mailboxId: input.mailboxId,
		requestKeyId: input.actor.kind === "mcp" ? input.actor.keyId : null,
		actor,
		kind: input.kind,
		targetId: input.targetId ?? null,
		payload: JSON.stringify(input.payload),
		summary: input.summary,
		matchCount: input.matchCount ?? null,
		status: "pending",
		expiresAt,
		createdAt: now,
	});
	await recordOrganizeAudit(env, { userId: input.user.id, mailboxId: input.mailboxId, action: "organize.request", by: actor, details: { requestId: id, kind: input.kind, summary: input.summary } });
	return {
		status: "pending_approval",
		requestId: id,
		reviewUrl: organizeReviewPath(id),
		summary: input.summary,
		matchCount: input.matchCount ?? null,
		expiresAt: expiresAt.toISOString(),
		message: "Nothing has changed yet. Ask the user to open reviewUrl in Mailflare and approve it.",
	};
}

async function loadOwnRequest(env: CloudflareEnv, user: SessionUser, requestId: string): Promise<RequestRow> {
	const db = getDb(env);
	const [row] = await db.select().from(agentOrganizeRequests).where(and(eq(agentOrganizeRequests.id, requestId), eq(agentOrganizeRequests.userId, user.id))).limit(1);
	if (!row) throw new Error("Request not found");
	if (row.status === "pending" && row.expiresAt.getTime() < Date.now()) {
		await db.update(agentOrganizeRequests).set({ status: "expired", decidedAt: new Date() }).where(and(eq(agentOrganizeRequests.id, row.id), eq(agentOrganizeRequests.status, "pending")));
		return { ...row, status: "expired" };
	}
	return row;
}

/** What the review page shows: the request and, while it is pending, a fresh preview of the mail it touches. */
export async function getOrganizeRequest(env: CloudflareEnv, user: SessionUser, requestId: string) {
	const row = await loadOwnRequest(env, user, requestId);
	const db = getDb(env);
	const [mailbox] = row.mailboxId ? await db.select({ localPart: mailboxes.localPart, hostname: domains.hostname }).from(mailboxes).innerJoin(domains, eq(domains.id, mailboxes.domainId)).where(eq(mailboxes.id, row.mailboxId)).limit(1) : [];
	const payload = JSON.parse(row.payload) as OrganizeRequestPayload;
	let preview: Awaited<ReturnType<typeof previewDefinition>> | null = null;
	if (row.status === "pending" && row.mailboxId && (await getMailboxAccessLevel(db, user, row.mailboxId))?.canManage) {
		try {
			const mailboxId = row.mailboxId;
			if (payload.rule && (row.kind === "rule.create" || row.kind === "rule.update")) preview = await previewDefinition(db, mailboxId, payload.rule);
			else if (row.kind === "rule.apply" && payload.ruleId) {
				const rule = await getManagedMailboxRule(db, user, payload.ruleId);
				if (rule) preview = await previewDefinition(db, mailboxId, ruleToDefinition(rule));
			}
		} catch {
			preview = null;
		}
	}
	return {
		id: row.id,
		status: row.status,
		kind: row.kind as OrganizeRequestKind,
		summary: row.summary,
		actor: row.actor,
		mailboxId: row.mailboxId,
		mailboxAddress: mailbox ? `${mailbox.localPart}@${mailbox.hostname}` : null,
		applyToExisting: !!payload.applyToExisting,
		matchCount: preview?.count ?? row.matchCount,
		sample: preview?.sample ?? [],
		error: row.error,
		expiresAt: row.expiresAt.toISOString(),
		createdAt: row.createdAt.toISOString(),
		decidedAt: row.decidedAt?.toISOString() ?? null,
	};
}

/** The status an MCP key or the assistant may read back: only for the mailbox (and key) that asked. */
export async function getOrganizeRequestStatus(env: CloudflareEnv, user: SessionUser, requestId: string, scope: { mailboxId: string | null; keyId: string | null }) {
	const row = await loadOwnRequest(env, user, requestId);
	if (row.mailboxId !== scope.mailboxId || (scope.keyId && row.requestKeyId !== scope.keyId)) throw new Error("Request not found");
	return { requestId: row.id, status: row.status, kind: row.kind, summary: row.summary, error: row.error, expiresAt: row.expiresAt.toISOString(), decidedAt: row.decidedAt?.toISOString() ?? null };
}

/** Claims the pending request for this user, so a double click or a second tab cannot run it twice. */
async function claim(env: CloudflareEnv, user: SessionUser, requestId: string): Promise<RequestRow> {
	const row = await loadOwnRequest(env, user, requestId);
	if (row.status !== "pending") throw new Error(`This request is ${row.status}, not pending`);
	const db = getDb(env);
	const claimed = await db.update(agentOrganizeRequests).set({ status: "processing" }).where(and(eq(agentOrganizeRequests.id, row.id), eq(agentOrganizeRequests.status, "pending"))).returning({ id: agentOrganizeRequests.id });
	if (!claimed.length) throw new Error("This request is already being processed");
	return row;
}

async function finish(env: CloudflareEnv, row: RequestRow, status: "approved" | "failed" | "rejected", error: string | null = null) {
	await getDb(env).update(agentOrganizeRequests).set({ status, error, decidedAt: new Date() }).where(eq(agentOrganizeRequests.id, row.id));
}

const failure = (result: { ok: false; error: string }) => new Error(result.error);

/** Runs the change the request describes. Throws (and marks the request failed) when it no longer applies. */
export async function confirmOrganizeRequest(env: CloudflareEnv, user: SessionUser, requestId: string) {
	const row = await claim(env, user, requestId);
	const db = getDb(env);
	const payload = JSON.parse(row.payload) as OrganizeRequestPayload;
	const audit = (action: string, details: Record<string, unknown> = {}) =>
		recordOrganizeAudit(env, { userId: user.id, mailboxId: row.mailboxId, action, by: row.actor, details: { requestId: row.id, approvedBy: user.id, ...details } });
	try {
		// CraftGenie fork (#28): other apps' changes (calendar invitations, booking pages, contacts)
		// check their own access, which is not mailbox management.
		const appHandler = appRequestHandler(row.kind);
		if (appHandler) {
			const outcome = await appHandler(env, user, row, payload, audit);
			await finish(env, row, "approved", outcome.partial);
			// What did not happen is returned too, so the approval page can say so at once.
			return { requestId: row.id, status: "approved" as const, ...outcome.result, ...(outcome.partial ? { partial: outcome.partial } : {}) };
		}
		if (!row.mailboxId) throw new Error("Unknown request");
		const mailboxId = row.mailboxId;
		const access = await getMailboxAccessLevel(db, user, mailboxId);
		if (!access?.canManage) throw new Error("Mailbox not found or permission denied");
		const mailbox = { id: access.mailbox.id, userId: access.mailbox.userId };
		/** The rule the request names, unchanged since the request. */
		const currentRule = async () => {
			const rule = payload.ruleId ? await getManagedMailboxRule(db, user, payload.ruleId) : null;
			if (!rule || rule.mailboxId !== mailboxId) throw new Error("Rule not found");
			if (payload.fingerprint && ruleFingerprint(rule) !== payload.fingerprint) throw new Error("The rule changed since this was requested; ask the assistant again");
			return rule;
		};
		const result: Record<string, unknown> = {};
		const materialize = async () => {
			const { input, created } = await materializeDefinition(db, user, mailbox, payload.rule!);
			if (created.labelId) await audit("organize.label.create", { labelId: created.labelId, name: created.labelName });
			if (created.folderId) await audit("organize.folder.create", { folderId: created.folderId, name: created.folderName });
			return input;
		};
		const applyToExisting = async (ruleId: string) => {
			const started = await startRuleApplication(env, user, ruleId);
			if (!started.ok) throw new Error(started.error === "already_running" ? "The rule is already being applied to existing mail" : "The rule cannot be applied to existing mail");
			await audit("organize.rule.apply", { ruleId, jobId: started.job.id, total: started.job.total });
			result.job = started.job;
		};
		/**
		 * After the rule itself is saved, a run that cannot start must not report the whole request
		 * as failed: the rule change is live. The request is approved and says what did not happen.
		 */
		let partial: string | null = null;
		const applyAfterSaving = async (ruleId: string) => {
			try {
				await applyToExisting(ruleId);
			} catch (error) {
				result.applyError = error instanceof Error ? error.message : "Applying the rule failed";
				partial = `The rule was saved but not applied to existing mail: ${result.applyError}`;
			}
		};
		switch (row.kind as OrganizeRequestKind) {
			case "rule.create": {
				const created = await createMailboxRule(db, user, await materialize());
				if (!created.ok) throw failure(created);
				await audit("organize.rule.create", { ruleId: created.rule.id, summary: row.summary });
				result.ruleId = created.rule.id;
				if (payload.applyToExisting) await applyAfterSaving(created.rule.id);
				break;
			}
			case "rule.update": {
				const rule = await currentRule();
				// Checked first: a run in progress would otherwise go on with the changed rule.
				if (payload.applyToExisting && (await hasActiveRuleApplication(db, rule.id))) throw new Error("The rule is already being applied to existing mail; try again when that run has finished");
				const updated = await updateMailboxRule(db, user, rule.id, await materialize());
				if (!updated.ok) throw failure(updated);
				await audit("organize.rule.update", { ruleId: rule.id, summary: row.summary });
				result.ruleId = rule.id;
				if (payload.applyToExisting) await applyAfterSaving(rule.id);
				break;
			}
			case "rule.enable":
			case "rule.disable": {
				const rule = await currentRule();
				const enabled = row.kind === "rule.enable";
				const changed = await setMailboxRuleEnabled(db, user, rule.id, enabled);
				if (!changed.ok) throw failure(changed);
				await audit(`organize.rule.${enabled ? "enable" : "disable"}`, { ruleId: rule.id });
				result.ruleId = rule.id;
				break;
			}
			case "rule.delete": {
				const rule = await currentRule();
				const deleted = await deleteMailboxRule(db, user, rule.id);
				if (!deleted.ok) throw failure(deleted);
				await audit("organize.rule.delete", { ruleId: rule.id, summary: row.summary });
				result.ruleId = rule.id;
				break;
			}
			case "rule.apply": {
				const rule = await currentRule();
				await applyToExisting(rule.id);
				result.ruleId = rule.id;
				break;
			}
			case "label.delete": {
				const label = payload.labelId ? await getVisibleLabel(db, user, payload.labelId) : null;
				if (!label || label.userId !== mailbox.userId) throw new Error("Label not found");
				const deleted = await deleteLabel(db, user, label.id);
				if (!deleted.ok) throw new Error(deleted.error === "forbidden" ? "Permission denied" : "Label not found");
				await audit("organize.label.delete", { labelId: label.id, name: label.name });
				result.labelId = label.id;
				break;
			}
			case "folder.delete": {
				const folder = payload.folderId ? await getManagedFolder(db, user, mailboxId, payload.folderId) : null;
				if (!folder) throw new Error("Folder not found");
				const usage = await folderUsage(db, folder.id);
				const deleted = await deleteFolder(db, user, mailboxId, folder.id);
				if (!deleted.ok) throw failure(deleted);
				await audit("organize.folder.delete", { folderId: folder.id, name: folder.name, movedToInbox: deleted.movedToInbox, rules: usage.rules });
				result.folderId = folder.id;
				result.movedToInbox = deleted.movedToInbox;
				break;
			}
			default:
				throw new Error("Unknown request");
		}
		await finish(env, row, "approved", partial);
		return { requestId: row.id, status: "approved" as const, ...result };
	} catch (error) {
		const message = error instanceof Error ? error.message : "The change could not be applied";
		await finish(env, row, "failed", message.slice(0, 500));
		throw error;
	}
}

export async function rejectOrganizeRequest(env: CloudflareEnv, user: SessionUser, requestId: string) {
	const row = await claim(env, user, requestId);
	await finish(env, row, "rejected");
	await recordOrganizeAudit(env, { userId: user.id, mailboxId: row.mailboxId, action: "organize.request.reject", by: row.actor, details: { requestId: row.id, rejectedBy: user.id, kind: row.kind } });
	return { requestId: row.id, status: "rejected" as const };
}
