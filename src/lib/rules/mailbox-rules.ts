import { and, asc, desc, eq } from "drizzle-orm";
import type { z } from "zod";
import type { AppDatabase } from "@/db";
import { routingRules } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import type { routingRuleSchema } from "@/lib/validators";
import { resolveRuleTarget } from "@/app/api/routing-rules/utils";
import { resolveRuleExtras } from "./rule-actions";
import type { MailboxRuleResult } from "./types";

/**
 * Mailbox-scope rules (CraftGenie fork, #7): create, change, enable and delete, with the access
 * checks the `/api/routing-rules` handlers had inline, so those handlers and the agent and MCP
 * tools share one implementation. Domain-scope rules are never returned or changed here.
 */

type RuleUser = Pick<SessionUser, "id" | "role">;
type RuleRow = typeof routingRules.$inferSelect;
type RuleInput = z.infer<typeof routingRuleSchema>;

const ruleNotFound = { ok: false, error: "Rule not found", status: 404 } as const;

/** The mailbox rule, when the user may manage its mailbox; domain rules count as missing. */
export async function getManagedMailboxRule(db: AppDatabase, user: RuleUser, ruleId: string): Promise<RuleRow | null> {
	const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, ruleId)).limit(1);
	if (rule?.scope !== "mailbox" || !rule.mailboxId) return null;
	return (await getMailboxAccessLevel(db, user, rule.mailboxId))?.canManage ? rule : null;
}

/** A mailbox's rules in evaluation order; null without manage access. */
export async function listMailboxRules(db: AppDatabase, user: RuleUser, mailboxId: string): Promise<RuleRow[] | null> {
	if (!(await getMailboxAccessLevel(db, user, mailboxId))?.canManage) return null;
	return db
		.select()
		.from(routingRules)
		.where(and(eq(routingRules.mailboxId, mailboxId), eq(routingRules.scope, "mailbox")))
		.orderBy(desc(routingRules.priority), asc(routingRules.createdAt));
}

export async function createMailboxRule(db: AppDatabase, user: RuleUser, input: RuleInput): Promise<MailboxRuleResult> {
	const access = await getMailboxAccessLevel(db, user, input.mailboxId);
	if (!access?.canManage) return { ok: false, error: "Mailbox not found", status: 404 };
	const mailbox = access.mailbox;
	const target = await resolveRuleTarget(db, mailbox.id, input);
	if ("error" in target) return { ok: false, ...target };
	const extras = await resolveRuleExtras(db, mailbox.userId, input, target);
	if ("error" in extras) return { ok: false, ...extras };

	const id = newId("rule");
	await db.insert(routingRules).values({
		id,
		userId: user.id,
		domainId: mailbox.domainId,
		scope: "mailbox",
		pattern: input.matchValue.trim(),
		matchField: input.matchField,
		matchOperator: input.matchOperator,
		matchValue: input.matchValue.trim(),
		action: target.action,
		mailboxId: mailbox.id,
		folderId: target.folderId,
		forwardTo: target.forwardTo,
		keepCopy: target.keepCopy,
		priority: input.priority,
		...extras,
	});
	const [rule] = await db.select().from(routingRules).where(eq(routingRules.id, id)).limit(1);
	return { ok: true, rule, extras };
}

/** Replaces a rule's match and actions; `input.mailboxId` must be the rule's mailbox. */
export async function updateMailboxRule(db: AppDatabase, user: RuleUser, ruleId: string, input: RuleInput): Promise<MailboxRuleResult> {
	const rule = await getManagedMailboxRule(db, user, ruleId);
	if (!rule || rule.mailboxId !== input.mailboxId) return ruleNotFound;
	const access = await getMailboxAccessLevel(db, user, rule.mailboxId!);
	if (!access?.canManage) return ruleNotFound;
	const target = await resolveRuleTarget(db, rule.mailboxId!, input);
	if ("error" in target) return { ok: false, ...target };
	const extras = await resolveRuleExtras(db, access.mailbox.userId, input, target, rule);
	if ("error" in extras) return { ok: false, ...extras };

	await db
		.update(routingRules)
		.set({
			pattern: input.matchValue.trim(),
			matchField: input.matchField,
			matchOperator: input.matchOperator,
			matchValue: input.matchValue.trim(),
			action: target.action,
			folderId: target.folderId,
			forwardTo: target.forwardTo,
			keepCopy: target.keepCopy,
			priority: input.priority,
			...extras,
		})
		.where(eq(routingRules.id, rule.id));
	const [updated] = await db.select().from(routingRules).where(eq(routingRules.id, rule.id)).limit(1);
	return { ok: true, rule: updated, extras };
}

export async function setMailboxRuleEnabled(db: AppDatabase, user: RuleUser, ruleId: string, enabled: boolean): Promise<MailboxRuleResult> {
	const rule = await getManagedMailboxRule(db, user, ruleId);
	if (!rule) return ruleNotFound;
	await db.update(routingRules).set({ enabled }).where(eq(routingRules.id, rule.id));
	return { ok: true, rule: { ...rule, enabled }, extras: { labelId: rule.labelId, markRead: rule.markRead, markStarred: rule.markStarred } };
}

export async function deleteMailboxRule(db: AppDatabase, user: RuleUser, ruleId: string): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
	const rule = await getManagedMailboxRule(db, user, ruleId);
	if (!rule) return ruleNotFound;
	await db.delete(routingRules).where(eq(routingRules.id, rule.id));
	return { ok: true };
}
