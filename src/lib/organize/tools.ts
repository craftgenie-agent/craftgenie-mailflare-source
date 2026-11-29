import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, type AppDatabase } from "@/db";
import { folders, labels, messageLabels, messages, routingRules } from "@/db/schema";
import { createFolder, deleteFolder, findFolderByName, folderUsage, getManagedFolder, listMailboxFolders, moveMessagesToFolder, renameFolder } from "@/lib/folders/service";
import { changeLabelOnMessages, createLabel, deleteLabel, getVisibleLabel, listMailboxLabels, updateLabel } from "@/lib/labels/service";
import { labelNameKey, normalizeLabelName } from "@/lib/labels/labels-utils";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { getManagedMailboxRule, listMailboxRules } from "@/lib/rules/mailbox-rules";
import { actorLabel, recordOrganizeAudit } from "./audit";
import { describeMatchCount, describeRule, quote } from "./describe-utils";
import { createOrganizeRequest, getOrganizeRequestStatus } from "./requests";
import { describeDefinition, previewDefinition, resolveRuleDefinition, ruleFingerprint, ruleToDefinition } from "./rule-definition";
import type { RuleDefinitionInput } from "./rule-definition";
import type { OrganizeToolContext, OrganizeToolName } from "./types";

/**
 * Tools that manage labels, folders and mailbox rules (CraftGenie fork, #7). Defined once here and
 * served to the built-in assistant (`organizeAgentTools`, from chat.ts) and to MCP keys with the
 * `mcp:organize-settings` scope (`registerOrganizeMcpTools`). Small actions on messages the user
 * named run at once; rule changes, applying a rule to existing mail and deleting a label or
 * folder that is in use become pending requests the user approves in the browser.
 */

export const ORGANIZE_SCOPE = "mcp:organize-settings";

const id = z.string().min(1).max(160);
const emailIds = z.array(id).min(1).max(20).describe("IDs of the emails the user named, from list_emails or search_emails; at most 20.");
const ruleSchema = z.object({
	matchField: z.enum(["email", "title", "content"]).optional().describe("email: the sender or recipient address (default); title: the subject; content: the message text."),
	matchOperator: z.enum(["contains", "exact"]).optional().describe("Default contains."),
	matchValue: z.string().trim().min(1).max(500).optional().describe("The address, part of an address (such as @example.com), or text to match."),
	destination: z.enum(["keep", "archive", "spam", "trash", "folder"]).optional().describe("Where matching mail goes: keep (stays in the inbox), archive, spam, trash, or folder (with folderId or folderName). Default keep."),
	folderId: id.nullish(),
	folderName: z.string().trim().min(1).max(80).nullish().describe("A folder of this mailbox by name; created on approval if it does not exist."),
	labelId: id.nullish(),
	labelName: z.string().trim().min(1).max(64).nullish().describe("A label by name; created on approval if it does not exist."),
	markRead: z.boolean().optional(),
	markStarred: z.boolean().optional(),
	priority: z.number().int().min(-1000).max(1000).optional().describe("Higher runs first. Default 10."),
});

export const organizeToolSchemas = {
	manage_labels: z.object({
		action: z.enum(["list", "create", "rename", "delete"]),
		labelId: id.optional().describe("For rename and delete."),
		name: z.string().max(64).optional().describe("For create and rename."),
		color: z.string().max(7).optional().describe("#rrggbb, for create and rename."),
	}),
	manage_folders: z.object({
		action: z.enum(["list", "create", "rename", "delete"]),
		folderId: id.optional().describe("For rename and delete."),
		name: z.string().max(80).optional().describe("For create and rename."),
	}),
	manage_rules: z.object({
		action: z.enum(["list", "create", "update", "enable", "disable", "delete"]),
		ruleId: id.optional().describe("For update, enable, disable and delete."),
		rule: ruleSchema.optional().describe("For create: the whole rule. For update: only the fields that change."),
		applyToExisting: z.boolean().optional().describe("For create and update: once approved, also apply the rule to the existing mail it matches."),
		scope: z.enum(["mailbox", "domain"]).optional().describe("Only mailbox rules can be managed here."),
	}),
	label_emails: z.object({
		emailIds,
		labelId: id.optional(),
		labelName: z.string().trim().min(1).max(64).optional().describe("An existing label by name."),
		operation: z.enum(["add", "remove"]).default("add"),
	}),
	move_emails_to_folder: z.object({
		emailIds,
		folderId: id.optional(),
		folderName: z.string().trim().min(1).max(80).optional().describe("An existing folder of this mailbox by name."),
	}),
	preview_rule: z.object({
		ruleId: id.optional().describe("An existing rule."),
		rule: ruleSchema.optional().describe("Or a rule that is not saved yet."),
	}),
	apply_rule_to_existing: z.object({ ruleId: id }),
	get_organize_request: z.object({ requestId: id }),
} as const;

const PENDING_NOTE = "This only proposes the change: the result has status pending_approval and a reviewUrl, and nothing changes until the user approves it there. Give the user the reviewUrl; do not say it is done.";

export const organizeToolDescriptions: Record<OrganizeToolName, string> = {
	manage_labels: `List, create, rename or delete the labels of this mailbox (several labels can be on one email, beside its folder). Create and rename happen at once. Deleting a label that is on emails or used by a rule is proposed for approval: ${PENDING_NOTE}`,
	manage_folders: `List, create, rename or delete the folders of this mailbox. Create and rename happen at once. Deleting a folder that holds emails (they go back to the inbox) or that a rule files into is proposed for approval: ${PENDING_NOTE}`,
	manage_rules: `List, create, update, enable, disable or delete this mailbox's rules, which act on new mail as it arrives: match the sender or recipient address, subject or text, then label, star, mark read, and archive, file in a folder, spam or trash. Every change except list is proposed for approval: ${PENDING_NOTE} For "label mail from X as Taxes and archive it", call create once with rule { matchField: "email", matchValue: X, labelName: "Taxes", destination: "archive" } (and applyToExisting: true when the user wants existing mail handled too); labels and folders named in a rule are created on approval. Forwarding rules and domain rules cannot be managed here.`,
	label_emails: "Add a label to, or remove it from, up to 20 emails the user named. This happens at once.",
	move_emails_to_folder: "File up to 20 emails the user named into one of this mailbox's folders. This happens at once. For inbox, archive, spam or trash use move_emails.",
	preview_rule: "Count the existing emails a rule matches (an existing rule, or one not saved yet) and show the newest 10. Changes nothing.",
	apply_rule_to_existing: `Run an existing rule once over the existing mail it matches (inbox and archive). ${PENDING_NOTE}`,
	get_organize_request: "Read whether a proposed change (by requestId) is still pending, approved, rejected, expired or failed.",
};

export const ORGANIZE_TOOL_NAMES = Object.keys(organizeToolSchemas) as OrganizeToolName[];

type Input = { [K in OrganizeToolName]: z.infer<(typeof organizeToolSchemas)[K]> };

async function mailboxFor(context: OrganizeToolContext, manage: boolean) {
	const access = await getMailboxAccessLevel(getDb(context.env), context.user, context.mailboxId);
	if (!access?.canRead || (manage && !access.canManage)) throw new Error("Mailbox not found or permission denied");
	return { id: access.mailbox.id, userId: access.mailbox.userId };
}

function audit(context: OrganizeToolContext, action: string, details: Record<string, unknown>) {
	return recordOrganizeAudit(context.env, { userId: context.user.id, mailboxId: context.mailboxId, action, by: actorLabel(context.actor), details });
}

/** A label messages of this mailbox can carry (its owner's), by id or exact name. */
async function mailboxLabel(db: AppDatabase, ownerId: string, labelId?: string, labelName?: string) {
	if (labelId) {
		const [label] = await db.select().from(labels).where(and(eq(labels.id, labelId), eq(labels.userId, ownerId))).limit(1);
		if (label) return label;
	} else if (labelName) {
		const name = normalizeLabelName(labelName);
		const [label] = name ? await db.select().from(labels).where(and(eq(labels.userId, ownerId), eq(labels.nameKey, labelNameKey(name)))).limit(1) : [];
		if (label) return label;
	} else {
		throw new Error("Pass labelId or labelName");
	}
	throw new Error("Label not found");
}

const LABEL_ERRORS: Record<string, string> = {
	invalid: "Invalid label name or colour (#rrggbb)",
	duplicate: "A label with that name already exists",
	forbidden: "Mailbox not found or permission denied",
	not_found: "Label not found",
};

async function manageLabels(context: OrganizeToolContext, input: Input["manage_labels"]) {
	const db = getDb(context.env);
	if (input.action === "list") {
		await mailboxFor(context, false);
		const rows = await listMailboxLabels(db, context.user, context.mailboxId);
		if (!rows) throw new Error("Mailbox not found or permission denied");
		return { labels: rows.map(({ id, name, color, total, unread }) => ({ id, name, color, emails: total, unread })) };
	}
	if (input.action === "create") {
		if (!input.name?.trim()) throw new Error("Give the name of the label to create");
		await mailboxFor(context, true);
		const result = await createLabel(db, context.user, { name: input.name, color: input.color, mailboxId: context.mailboxId });
		if (!result.ok) throw new Error(LABEL_ERRORS[result.error]);
		await audit(context, "organize.label.create", { labelId: result.label.id, name: result.label.name });
		return { label: { id: result.label.id, name: result.label.name, color: result.label.color } };
	}
	if (!input.labelId) throw new Error(`labelId is required to ${input.action} a label`);
	const mailbox = await mailboxFor(context, true);
	const label = await getVisibleLabel(db, context.user, input.labelId);
	if (!label || label.userId !== mailbox.userId) throw new Error("Label not found");
	if (input.action === "rename") {
		if (input.name === undefined && input.color === undefined) throw new Error("Give the new name (or color) of the label");
		const result = await updateLabel(db, context.user, label.id, { name: input.name, color: input.color });
		if (!result.ok) throw new Error(LABEL_ERRORS[result.error]);
		await audit(context, "organize.label.rename", { labelId: label.id, from: label.name, name: result.label.name, color: result.label.color });
		return { label: { id: result.label.id, name: result.label.name, color: result.label.color } };
	}
	const [carried] = await db.select({ n: count() }).from(messageLabels).where(eq(messageLabels.labelId, label.id));
	const [ruled] = await db.select({ n: count() }).from(routingRules).where(eq(routingRules.labelId, label.id));
	const emails = Number(carried?.n ?? 0);
	const rules = Number(ruled?.n ?? 0);
	if (emails || rules) {
		const usage = [emails ? `${emails} ${emails === 1 ? "message carries" : "messages carry"} it` : null, rules ? `${rules} ${rules === 1 ? "rule uses" : "rules use"} it (they keep their other actions)` : null].filter(Boolean).join("; ");
		return createOrganizeRequest(context.env, {
			user: context.user, mailboxId: context.mailboxId, actor: context.actor, kind: "label.delete", targetId: label.id,
			payload: { labelId: label.id }, summary: `Delete the label ${quote(label.name)}. ${usage}; the messages themselves stay where they are.`, matchCount: emails,
		});
	}
	const deleted = await deleteLabel(db, context.user, label.id);
	if (!deleted.ok) throw new Error(LABEL_ERRORS[deleted.error]);
	await audit(context, "organize.label.delete", { labelId: label.id, name: label.name });
	return { deleted: true, labelId: label.id };
}

async function manageFolders(context: OrganizeToolContext, input: Input["manage_folders"]) {
	const db = getDb(context.env);
	if (input.action === "list") {
		await mailboxFor(context, false);
		const rows = await listMailboxFolders(db, context.user, context.mailboxId);
		if (!rows) throw new Error("Mailbox not found or permission denied");
		return { folders: rows.map(({ id, name, color }) => ({ id, name, color })) };
	}
	if (input.action === "create") {
		if (!input.name?.trim()) throw new Error("Give the name of the folder to create");
		await mailboxFor(context, true);
		const result = await createFolder(db, context.user, { mailboxId: context.mailboxId, name: input.name });
		if (!result.ok) throw new Error(result.status === 404 ? "Mailbox not found or permission denied" : result.error);
		await audit(context, "organize.folder.create", { folderId: result.folder.id, name: result.folder.name });
		return { folder: { id: result.folder.id, name: result.folder.name, color: result.folder.color } };
	}
	if (!input.folderId) throw new Error(`folderId is required to ${input.action} a folder`);
	await mailboxFor(context, true);
	const folder = await getManagedFolder(db, context.user, context.mailboxId, input.folderId);
	if (!folder) throw new Error("Folder not found");
	if (input.action === "rename") {
		if (!input.name?.trim()) throw new Error("Give the new name of the folder");
		const result = await renameFolder(db, context.user, context.mailboxId, folder.id, input.name);
		if (!result.ok) throw new Error(result.error);
		await audit(context, "organize.folder.rename", { folderId: folder.id, from: folder.name, name: result.folder.name });
		return { folder: { id: result.folder.id, name: result.folder.name, color: result.folder.color } };
	}
	const usage = await folderUsage(db, folder.id);
	if (usage.messages || usage.rules) {
		const parts = [usage.messages ? `its ${usage.messages} ${usage.messages === 1 ? "message goes" : "messages go"} back to the inbox` : null, usage.rules ? `${usage.rules} ${usage.rules === 1 ? "rule files" : "rules file"} into it and will no longer move mail` : null].filter(Boolean).join("; ");
		return createOrganizeRequest(context.env, {
			user: context.user, mailboxId: context.mailboxId, actor: context.actor, kind: "folder.delete", targetId: folder.id,
			payload: { folderId: folder.id }, summary: `Delete the folder ${quote(folder.name)}: ${parts}.`, matchCount: usage.messages,
		});
	}
	const deleted = await deleteFolder(db, context.user, context.mailboxId, folder.id);
	if (!deleted.ok) throw new Error(deleted.error);
	await audit(context, "organize.folder.delete", { folderId: folder.id, name: folder.name, movedToInbox: 0 });
	return { deleted: true, folderId: folder.id };
}

/** The mailbox rule the tool names; domain rules, and rules of other mailboxes, do not exist here. */
async function contextRule(context: OrganizeToolContext, ruleId: string) {
	const rule = await getManagedMailboxRule(getDb(context.env), context.user, ruleId);
	if (!rule || rule.mailboxId !== context.mailboxId) throw new Error("Rule not found");
	return rule;
}

/** The stored rule in tool form, with its folder and label names for descriptions. */
async function namedDefinition(db: AppDatabase, mailbox: { id: string; userId: string }, rule: typeof routingRules.$inferSelect) {
	const base = ruleToDefinition(rule);
	return resolveRuleDefinition(db, mailbox, {}, base).catch(() => base);
}

async function manageRules(context: OrganizeToolContext, input: Input["manage_rules"]) {
	if (input.scope === "domain") throw new Error("Domain rules (forwarding or rejecting mail during delivery) are managed by an administrator; these tools manage mailbox rules only");
	const db = getDb(context.env);
	const mailbox = await mailboxFor(context, true);
	if (input.action === "list") {
		const rows = await listMailboxRules(db, context.user, context.mailboxId);
		if (!rows) throw new Error("Mailbox not found or permission denied");
		const folderNames = new Map((await db.select({ id: folders.id, name: folders.name }).from(folders).where(eq(folders.mailboxId, context.mailboxId))).map((row) => [row.id, row.name]));
		const labelNames = new Map((await db.select({ id: labels.id, name: labels.name }).from(labels).where(eq(labels.userId, mailbox.userId))).map((row) => [row.id, row.name]));
		return {
			rules: rows.map((rule) => {
				const forwarding = rule.action === "forward" || rule.action === "reject";
				const definition = forwarding ? null : ruleToDefinition(rule);
				return {
					id: rule.id, enabled: rule.enabled, priority: rule.priority,
					matchField: rule.matchField, matchOperator: rule.matchOperator, matchValue: rule.matchValue || rule.pattern,
					destination: definition?.destination ?? "forward", folderId: rule.folderId, labelId: rule.labelId, markRead: rule.markRead, markStarred: rule.markStarred,
					description: definition
						? describeRule({ ...definition, folderName: rule.folderId ? folderNames.get(rule.folderId) ?? "?" : null, labelName: rule.labelId ? labelNames.get(rule.labelId) ?? null : null })
						: `Forwards matching mail to ${quote(rule.forwardTo ?? "")}. Only the user can change forwarding rules, in Settings.`,
				};
			}),
		};
	}
	if (input.action === "create") {
		if (!input.rule) throw new Error("Pass rule to create a rule");
		const definition = await resolveRuleDefinition(db, mailbox, input.rule as RuleDefinitionInput);
		const preview = await previewDefinition(db, context.mailboxId, definition);
		const summary = `Create a rule: ${describeDefinition(definition)} It matches ${describeMatchCount(preview.count)}${input.applyToExisting ? ", and approving also applies it to them." : "; existing mail is left as it is."}`;
		return createOrganizeRequest(context.env, {
			user: context.user, mailboxId: context.mailboxId, actor: context.actor, kind: "rule.create",
			payload: { rule: definition, applyToExisting: !!input.applyToExisting }, summary, matchCount: preview.count,
		});
	}
	if (!input.ruleId) throw new Error(`ruleId is required to ${input.action} a rule`);
	const rule = await contextRule(context, input.ruleId);
	const before = await namedDefinition(db, mailbox, rule);
	const fingerprint = ruleFingerprint(rule);
	if (input.action === "update") {
		if (!input.rule) throw new Error("Pass rule with the fields to change");
		const definition = await resolveRuleDefinition(db, mailbox, input.rule as RuleDefinitionInput, ruleToDefinition(rule));
		const preview = await previewDefinition(db, context.mailboxId, definition);
		const summary = `Change a rule.\nNow: ${describeRule(before)}\nAfter approval: ${describeDefinition(definition)}\nIt matches ${describeMatchCount(preview.count)}${input.applyToExisting ? ", and approving also applies it to them." : "; existing mail is left as it is."}`;
		return createOrganizeRequest(context.env, {
			user: context.user, mailboxId: context.mailboxId, actor: context.actor, kind: "rule.update", targetId: rule.id,
			payload: { ruleId: rule.id, rule: definition, applyToExisting: !!input.applyToExisting, fingerprint }, summary, matchCount: preview.count,
		});
	}
	const verb = input.action === "enable" ? "Turn on" : input.action === "disable" ? "Turn off" : "Delete";
	return createOrganizeRequest(context.env, {
		user: context.user, mailboxId: context.mailboxId, actor: context.actor, kind: `rule.${input.action}`, targetId: rule.id,
		payload: { ruleId: rule.id, fingerprint }, summary: `${verb} the rule: ${describeRule(before)}`,
	});
}

async function labelEmails(context: OrganizeToolContext, input: Input["label_emails"]) {
	const db = getDb(context.env);
	const mailbox = await mailboxFor(context, false);
	const label = await mailboxLabel(db, mailbox.userId, input.labelId, input.labelName);
	const ids = [...new Set(input.emailIds)];
	const found = await db.select({ id: messages.id }).from(messages).where(and(inArray(messages.id, ids), eq(messages.mailboxId, context.mailboxId)));
	if (found.length !== ids.length) throw new Error("Email not found in this mailbox");
	const result = await changeLabelOnMessages(db, context.user, label.id, ids, input.operation);
	if (!result.ok) throw new Error("Label not found");
	await audit(context, "organize.messages.label", { labelId: label.id, name: label.name, operation: input.operation, emailIds: ids, changed: result.changed });
	return { labelId: label.id, label: label.name, operation: input.operation, emailIds: ids, changed: result.changed };
}

async function moveToFolder(context: OrganizeToolContext, input: Input["move_emails_to_folder"]) {
	const db = getDb(context.env);
	await mailboxFor(context, true);
	const folder = input.folderId
		? await getManagedFolder(db, context.user, context.mailboxId, input.folderId)
		: input.folderName ? await findFolderByName(db, context.mailboxId, input.folderName) : null;
	if (!input.folderId && !input.folderName) throw new Error("Pass folderId or folderName");
	if (!folder) throw new Error("Folder not found");
	const ids = [...new Set(input.emailIds)];
	const result = await moveMessagesToFolder(db, context.user, context.mailboxId, folder.id, ids);
	if (!result.ok) throw new Error(result.error);
	await audit(context, "organize.messages.move", { folderId: folder.id, name: folder.name, emailIds: ids, moved: result.moved });
	return { folderId: folder.id, folder: folder.name, emailIds: ids, moved: result.moved };
}

async function previewRule(context: OrganizeToolContext, input: Input["preview_rule"]) {
	const db = getDb(context.env);
	const mailbox = await mailboxFor(context, true);
	let definition;
	if (input.ruleId) definition = await namedDefinition(db, mailbox, await contextRule(context, input.ruleId));
	else if (input.rule) definition = await resolveRuleDefinition(db, mailbox, input.rule as RuleDefinitionInput);
	else throw new Error("Pass ruleId or rule to preview");
	const preview = await previewDefinition(db, context.mailboxId, definition);
	return { description: describeDefinition(definition), count: preview.count, sample: preview.sample };
}

async function applyRuleToExisting(context: OrganizeToolContext, input: Input["apply_rule_to_existing"]) {
	const db = getDb(context.env);
	const mailbox = await mailboxFor(context, true);
	const rule = await contextRule(context, input.ruleId);
	const definition = await namedDefinition(db, mailbox, rule);
	const preview = await previewDefinition(db, context.mailboxId, definition);
	return createOrganizeRequest(context.env, {
		user: context.user, mailboxId: context.mailboxId, actor: context.actor, kind: "rule.apply", targetId: rule.id,
		payload: { ruleId: rule.id, fingerprint: ruleFingerprint(rule) },
		summary: `Apply this rule to the ${describeMatchCount(preview.count)} it matches in the inbox and archive: ${describeRule(definition)}`,
		matchCount: preview.count,
	});
}

export async function runOrganizeTool(context: OrganizeToolContext, name: OrganizeToolName, rawInput: unknown): Promise<unknown> {
	const schema = organizeToolSchemas[name];
	if (!schema) throw new Error("Unknown tool");
	const input = schema.parse(rawInput ?? {});
	switch (name) {
		case "manage_labels": return manageLabels(context, input as Input["manage_labels"]);
		case "manage_folders": return manageFolders(context, input as Input["manage_folders"]);
		case "manage_rules": return manageRules(context, input as Input["manage_rules"]);
		case "label_emails": return labelEmails(context, input as Input["label_emails"]);
		case "move_emails_to_folder": return moveToFolder(context, input as Input["move_emails_to_folder"]);
		case "preview_rule": return previewRule(context, input as Input["preview_rule"]);
		case "apply_rule_to_existing": return applyRuleToExisting(context, input as Input["apply_rule_to_existing"]);
		case "get_organize_request":
			await mailboxFor(context, false);
			return getOrganizeRequestStatus(context.env, context.user, (input as Input["get_organize_request"]).requestId, { mailboxId: context.mailboxId, keyId: context.actor.kind === "mcp" ? context.actor.keyId : null });
	}
}

/** The organize tools in the shape the assistant's model call takes, acting as "assistant". */
export function organizeAgentTools(context: Pick<OrganizeToolContext, "env" | "user" | "mailboxId">) {
	const toolContext: OrganizeToolContext = { env: context.env, user: context.user, mailboxId: context.mailboxId, actor: { kind: "assistant" } };
	return Object.fromEntries(ORGANIZE_TOOL_NAMES.map((name) => [name, {
		description: organizeToolDescriptions[name],
		inputSchema: organizeToolSchemas[name],
		execute: async (input: unknown) => runOrganizeTool(toolContext, name, input),
	}]));
}
