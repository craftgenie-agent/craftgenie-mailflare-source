import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { folders, labels, routingRules } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { createFolder, findFolderByName } from "@/lib/folders/service";
import { createLabel } from "@/lib/labels/service";
import { labelNameKey, normalizeLabelName } from "@/lib/labels/labels-utils";
import { summarizeRuleMatches } from "@/lib/rules/apply-existing";
import type { RuleMatchSummary } from "@/lib/rules/types";
import { routingRuleSchema } from "@/lib/validators";
import { describeRule, quote } from "./describe-utils";
import type { RuleDefinition } from "./types";

type RuleRow = typeof routingRules.$inferSelect;

/** What the model may pass for a rule; every field is optional so an update can name only what changes. */
export type RuleDefinitionInput = Partial<Omit<RuleDefinition, "folderId" | "folderName" | "labelId" | "labelName">> & {
	folderId?: string | null;
	folderName?: string | null;
	labelId?: string | null;
	labelName?: string | null;
};

/** A stored mailbox rule in tool form. Forwarding rules are not the agent's to change. */
export function ruleToDefinition(rule: RuleRow): RuleDefinition {
	if (rule.action === "forward" || rule.action === "reject") throw new Error("Forwarding rules can only be changed by the user in Settings");
	const destination = rule.action === "spam" || rule.action === "trash" || rule.action === "archive" ? rule.action : rule.folderId ? "folder" : "keep";
	return {
		matchField: rule.matchField === "title" || rule.matchField === "content" ? rule.matchField : "email",
		matchOperator: rule.matchOperator === "exact" ? "exact" : "contains",
		matchValue: rule.matchValue || rule.pattern,
		destination,
		folderId: destination === "folder" ? rule.folderId : null,
		folderName: null,
		labelId: rule.labelId,
		labelName: null,
		markRead: rule.markRead,
		markStarred: rule.markStarred,
		priority: rule.priority,
	};
}

/** The columns approval compares, so a change requested against an older rule is not applied. */
export function ruleFingerprint(rule: RuleRow): string {
	const { matchField, matchOperator, matchValue, action, folderId, labelId, markRead, markStarred, enabled, priority, forwardTo } = rule;
	return JSON.stringify([matchField, matchOperator, matchValue, action, folderId, labelId, !!markRead, !!markStarred, !!enabled, priority, forwardTo]);
}

/**
 * Merges the input over `base`, then checks it against the mailbox: a named folder or label must
 * be the mailbox's (or, by name, is created on approval), and the rule must do something.
 */
export async function resolveRuleDefinition(db: AppDatabase, mailbox: { id: string; userId: string }, input: RuleDefinitionInput, base?: RuleDefinition): Promise<RuleDefinition> {
	const matchValue = (input.matchValue ?? base?.matchValue ?? "").trim();
	if (!matchValue) throw new Error("The rule needs a matchValue: the address, subject text or message text to match");
	const destination = input.destination ?? base?.destination ?? "keep";
	const definition: RuleDefinition = {
		matchField: input.matchField ?? base?.matchField ?? "email",
		matchOperator: input.matchOperator ?? base?.matchOperator ?? "contains",
		matchValue,
		destination,
		folderId: null,
		folderName: null,
		labelId: null,
		labelName: null,
		markRead: input.markRead ?? base?.markRead ?? false,
		markStarred: input.markStarred ?? base?.markStarred ?? false,
		priority: input.priority ?? base?.priority ?? 10,
	};

	if (destination === "folder") {
		const folderId = input.folderId !== undefined || input.folderName !== undefined ? input.folderId : base?.folderId;
		const folderName = input.folderId !== undefined || input.folderName !== undefined ? input.folderName : null;
		if (folderId) {
			const [folder] = await db.select().from(folders).where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailbox.id))).limit(1);
			if (!folder) throw new Error("Folder not found in this mailbox");
			definition.folderId = folder.id;
			definition.folderName = folder.name;
		} else if (folderName?.trim()) {
			const folder = await findFolderByName(db, mailbox.id, folderName);
			definition.folderId = folder?.id ?? null;
			definition.folderName = folder?.name ?? folderName.trim().slice(0, 80);
		} else {
			throw new Error('A rule with destination "folder" needs folderId or folderName');
		}
	}

	const labelChanged = input.labelId !== undefined || input.labelName !== undefined;
	const labelId = labelChanged ? input.labelId : base?.labelId;
	const labelName = labelChanged ? input.labelName : null;
	if (labelId) {
		const [label] = await db.select().from(labels).where(and(eq(labels.id, labelId), eq(labels.userId, mailbox.userId))).limit(1);
		if (!label) throw new Error("Label not found for this mailbox");
		definition.labelId = label.id;
		definition.labelName = label.name;
	} else if (labelName) {
		const name = normalizeLabelName(labelName);
		if (!name) throw new Error("Invalid label name");
		const [label] = await db.select().from(labels).where(and(eq(labels.userId, mailbox.userId), eq(labels.nameKey, labelNameKey(name)))).limit(1);
		definition.labelId = label?.id ?? null;
		definition.labelName = label?.name ?? name;
	}

	if (definition.destination === "keep" && !definition.labelName && !definition.markRead && !definition.markStarred) {
		throw new Error("This rule does nothing: choose a destination, a label, markRead or markStarred");
	}
	return definition;
}

/** The rule's description, saying which folder or label approval would create. */
export function describeDefinition(definition: RuleDefinition): string {
	let text = describeRule(definition);
	const created = [
		definition.labelName && !definition.labelId ? `the label ${quote(definition.labelName)}` : null,
		definition.destination === "folder" && !definition.folderId ? `the folder ${quote(definition.folderName ?? "")}` : null,
	].filter(Boolean);
	if (created.length) text += ` Approving also creates ${created.join(" and ")}.`;
	return text;
}

/** Counts and samples the existing mail a definition would match in the mailbox. */
export function previewDefinition(db: AppDatabase, mailboxId: string, definition: RuleDefinition): Promise<RuleMatchSummary> {
	const rule = {
		mailboxId,
		scope: "mailbox",
		pattern: definition.matchValue,
		matchValue: definition.matchValue,
		matchField: definition.matchField,
		matchOperator: definition.matchOperator,
		action: "store",
	} as RuleRow;
	return summarizeRuleMatches(db, rule);
}

/**
 * At approval: creates the folder and label the definition names but that do not exist yet, and
 * returns the `/api/routing-rules` input for it plus what was created (for the audit log).
 */
export async function materializeDefinition(db: AppDatabase, user: SessionUser, mailbox: { id: string; userId: string }, definition: RuleDefinition) {
	const mailboxId = mailbox.id;
	const created: { labelId?: string; labelName?: string; folderId?: string; folderName?: string } = {};
	let folderId = definition.folderId;
	if (definition.destination === "folder" && !folderId) {
		const existing = await findFolderByName(db, mailboxId, definition.folderName ?? "");
		if (existing) folderId = existing.id;
		else {
			const result = await createFolder(db, user, { mailboxId, name: definition.folderName ?? "" });
			if (!result.ok) throw new Error(result.error);
			folderId = result.folder.id;
			created.folderId = folderId;
			created.folderName = result.folder.name;
		}
	}
	let labelId = definition.labelId;
	if (!labelId && definition.labelName) {
		const result = await createLabel(db, user, { name: definition.labelName, mailboxId });
		if (result.ok) {
			labelId = result.label.id;
			created.labelId = labelId;
			created.labelName = result.label.name;
		} else if (result.error === "duplicate") {
			// Created since the request (by the user or another rule): use it.
			const [label] = await db.select({ id: labels.id }).from(labels).where(and(eq(labels.userId, mailbox.userId), eq(labels.nameKey, labelNameKey(definition.labelName)))).limit(1);
			if (!label) throw new Error("Invalid label");
			labelId = label.id;
		} else {
			throw new Error(result.error === "forbidden" || result.error === "not_found" ? "Mailbox not found or permission denied" : "Invalid label");
		}
	}
	const input = routingRuleSchema.parse({
		mailboxId,
		matchField: definition.matchField,
		matchOperator: definition.matchOperator,
		matchValue: definition.matchValue,
		destination: definition.destination === "folder" ? `folder:${folderId}` : definition.destination,
		labelId: labelId ?? null,
		markRead: definition.markRead,
		markStarred: definition.markStarred,
		priority: definition.priority,
	});
	return { input, created };
}
