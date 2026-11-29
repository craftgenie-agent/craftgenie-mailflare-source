import { and, asc, count, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { labels, mailboxes, messageLabels, messages } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel, hasMailboxPermission, listAccessibleMailboxes } from "@/lib/mailboxes/access";
import { DEFAULT_LABEL_COLOR, isLabelColor, labelNameKey, normalizeLabelName } from "./labels-utils";
import type { BulkLabelResult, LabelChip, LabelInput, LabelResult, LabelSummary, MailboxLabelSummary, MessageLabelsResult } from "./types";

/**
 * Labels on messages (CraftGenie fork, #6). Labels belong to a user; a message can carry the
 * labels of its mailbox's owner. So a shared mailbox's labels are its owner's, visible to
 * everyone who can read the mailbox, and managed by the owner and the mailbox's full-access
 * members (who can also create folders there). Applying a label needs read access to the
 * message, as starring does. These functions hold every rule, so route handlers, the agent
 * and MCP tools share them.
 */

type LabelUser = Pick<SessionUser, "id" | "email" | "role">;
type LabelRow = typeof labels.$inferSelect;

/** D1 binds at most 100 parameters per statement. */
const ID_CHUNK = 90;

export function chunks<T>(items: T[], size = ID_CHUNK): T[][] {
	const result: T[][] = [];
	for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
	return result;
}

function sortLabels<T extends { sortOrder: number; name: string }>(rows: T[]): T[] {
	return [...rows].sort((a, b) => a.sortOrder - b.sortOrder || labelNameKey(a.name).localeCompare(labelNameKey(b.name)));
}

/** Whose labels the user can see, and whose they can manage. */
async function labelOwners(db: AppDatabase, user: LabelUser): Promise<{ visible: Set<string>; manageable: Set<string> }> {
	const visible = new Set([user.id]);
	const manageable = new Set([user.id]);
	for (const mailbox of await listAccessibleMailboxes(db, user)) {
		if (!mailbox.userId) continue;
		visible.add(mailbox.userId);
		if (hasMailboxPermission(mailbox.permission, "full_access")) manageable.add(mailbox.userId);
	}
	return { visible, manageable };
}

function toSummary(row: LabelRow, manageable: Set<string>): LabelSummary {
	return { id: row.id, userId: row.userId, name: row.name, color: row.color, sortOrder: row.sortOrder, canManage: manageable.has(row.userId) };
}

/**
 * The label view's filter (`/label/<id>`): messages carrying the label, wherever they are filed,
 * outside Trash, Spam and drafts; with a `status`, that status replaces the exclusion. The list
 * and its previous/next navigation both use it, so they always agree.
 */
export function labelViewConditions(db: AppDatabase, labelId: string, status?: string | null): SQL[] {
	return [
		inArray(messages.id, db.select({ id: messageLabels.messageId }).from(messageLabels).where(eq(messageLabels.labelId, labelId))),
		status ? eq(messages.status, status) : notInArray(messages.status, ["trash", "spam", "draft", "template"]),
	];
}

/** Every label the user can see: their own and those of the owners of mailboxes shared with them. */
export async function listVisibleLabels(db: AppDatabase, user: LabelUser): Promise<LabelSummary[]> {
	const { visible, manageable } = await labelOwners(db, user);
	const rows = await db.select().from(labels).where(inArray(labels.userId, [...visible])).orderBy(asc(labels.sortOrder), asc(labels.name));
	return sortLabels(rows.map((row) => toSummary(row, manageable)));
}

/** The labels messages of one mailbox can carry (its owner's), with counts in that mailbox; null without read access. */
export async function listMailboxLabels(db: AppDatabase, user: LabelUser, mailboxId: string): Promise<MailboxLabelSummary[] | null> {
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canRead) return null;
	const ownerId = access.mailbox.userId;
	const { manageable } = await labelOwners(db, user);
	const rows = await db.select().from(labels).where(eq(labels.userId, ownerId));
	if (rows.length === 0) return [];
	const counts = await db
		.select({
			labelId: messageLabels.labelId,
			total: count(),
			unread: sql<number>`sum(case when ${messages.read} then 0 else 1 end)`,
		})
		.from(messageLabels)
		.innerJoin(messages, eq(messages.id, messageLabels.messageId))
		.where(and(eq(messages.mailboxId, mailboxId), notInArray(messages.status, ["trash", "spam", "template"])))
		.groupBy(messageLabels.labelId);
	const byLabel = new Map(counts.map((row) => [row.labelId, row]));
	return sortLabels(rows.map((row) => ({
		...toSummary(row, manageable),
		total: Number(byLabel.get(row.id)?.total ?? 0),
		unread: Number(byLabel.get(row.id)?.unread ?? 0),
	})));
}

async function findOwnedLabelByName(db: AppDatabase, userId: string, name: string, exceptId?: string): Promise<LabelRow | undefined> {
	const rows = await db.select().from(labels).where(and(eq(labels.userId, userId), eq(labels.nameKey, labelNameKey(name))));
	return rows.find((row) => row.id !== exceptId);
}

function parseSortOrder(value: unknown): number | null | undefined {
	if (value === undefined) return undefined;
	return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= 1_000_000 ? value : null;
}

export async function createLabel(db: AppDatabase, user: LabelUser, input: LabelInput): Promise<LabelResult> {
	const name = normalizeLabelName(input.name);
	const color = input.color === undefined || input.color === null ? DEFAULT_LABEL_COLOR : input.color;
	const sortOrder = parseSortOrder(input.sortOrder);
	if (!name || !isLabelColor(color) || sortOrder === null) return { ok: false, error: "invalid" };

	let ownerId = user.id;
	if (input.mailboxId !== undefined && input.mailboxId !== null) {
		if (typeof input.mailboxId !== "string") return { ok: false, error: "invalid" };
		const access = await getMailboxAccessLevel(db, user, input.mailboxId);
		if (!access?.canRead) return { ok: false, error: "not_found" };
		if (!access.canManage) return { ok: false, error: "forbidden" };
		ownerId = access.mailbox.userId;
	}
	if (await findOwnedLabelByName(db, ownerId, name)) return { ok: false, error: "duplicate" };

	const row: LabelRow = { id: newId("lbl"), userId: ownerId, name, nameKey: labelNameKey(name), color: color.toLowerCase(), sortOrder: sortOrder ?? 0, createdAt: new Date() };
	try {
		await db.insert(labels).values(row);
	} catch (error) {
		if (isUniqueConstraintError(error)) return { ok: false, error: "duplicate" };
		throw error;
	}
	const { manageable } = await labelOwners(db, user);
	return { ok: true, label: toSummary(row, manageable.add(ownerId)) };
}

/** The label if the user can see it; `canManage` says whether they may change it. */
export async function getVisibleLabel(db: AppDatabase, user: LabelUser, labelId: string): Promise<LabelSummary | null> {
	const [row] = await db.select().from(labels).where(eq(labels.id, labelId)).limit(1);
	if (!row) return null;
	const { visible, manageable } = await labelOwners(db, user);
	return visible.has(row.userId) ? toSummary(row, manageable) : null;
}

export async function updateLabel(db: AppDatabase, user: LabelUser, labelId: string, input: LabelInput): Promise<LabelResult> {
	const label = await getVisibleLabel(db, user, labelId);
	if (!label) return { ok: false, error: "not_found" };
	if (!label.canManage) return { ok: false, error: "forbidden" };
	const set: Partial<LabelRow> = {};
	if (input.name !== undefined) {
		const name = normalizeLabelName(input.name);
		if (!name) return { ok: false, error: "invalid" };
		if (await findOwnedLabelByName(db, label.userId, name, label.id)) return { ok: false, error: "duplicate" };
		if (name !== label.name) {
			set.name = name;
			set.nameKey = labelNameKey(name);
		}
	}
	if (input.color !== undefined) {
		if (!isLabelColor(input.color)) return { ok: false, error: "invalid" };
		set.color = input.color.toLowerCase();
	}
	const sortOrder = parseSortOrder(input.sortOrder);
	if (sortOrder === null) return { ok: false, error: "invalid" };
	if (sortOrder !== undefined) set.sortOrder = sortOrder;
	if (Object.keys(set).length > 0) {
		try {
			await db.update(labels).set(set).where(eq(labels.id, label.id));
		} catch (error) {
			if (isUniqueConstraintError(error)) return { ok: false, error: "duplicate" };
			throw error;
		}
	}
	return { ok: true, label: { ...label, name: set.name ?? label.name, color: set.color ?? label.color, sortOrder: set.sortOrder ?? label.sortOrder } };
}

/** Deleting a label removes it from every message (the rows cascade) and from rules that set it. */
export async function deleteLabel(db: AppDatabase, user: LabelUser, labelId: string): Promise<{ ok: true } | { ok: false; error: "not_found" | "forbidden" }> {
	const label = await getVisibleLabel(db, user, labelId);
	if (!label) return { ok: false, error: "not_found" };
	if (!label.canManage) return { ok: false, error: "forbidden" };
	await db.delete(labels).where(eq(labels.id, label.id));
	return { ok: true };
}

/** Labels carried by each of the given messages, in display order. Messages without labels are absent. */
export async function loadMessageLabels(db: AppDatabase, messageIds: string[]): Promise<Map<string, LabelChip[]>> {
	const result = new Map<string, Array<LabelChip & { sortOrder: number }>>();
	for (const ids of chunks([...new Set(messageIds)])) {
		const rows = await db
			.select({ messageId: messageLabels.messageId, id: labels.id, name: labels.name, color: labels.color, sortOrder: labels.sortOrder })
			.from(messageLabels)
			.innerJoin(labels, eq(labels.id, messageLabels.labelId))
			.where(inArray(messageLabels.messageId, ids));
		for (const { messageId, ...label } of rows) {
			const list = result.get(messageId) ?? [];
			list.push(label);
			result.set(messageId, list);
		}
	}
	return new Map([...result].map(([messageId, list]) => [messageId, sortLabels(list).map(({ id, name, color }) => ({ id, name, color }))]));
}

/**
 * Adds labels to a message without any access check: for the delivery pipeline and rules,
 * which have already decided the message and the labels belong to the same owner.
 */
export async function attachLabelsToMessage(db: AppDatabase, messageId: string, labelIds: string[]): Promise<number> {
	let added = 0;
	const createdAt = new Date();
	// 30 labels at a time: the lookup binds 31 parameters and the insert three per row, under D1's 100.
	for (const wanted of chunks([...new Set(labelIds)], 30)) {
		// No RETURNING: MySQL emulates it by primary key, and message_labels has only a unique pair.
		// What is already there is read first; the insert still ignores a concurrent duplicate.
		const present = new Set(
			(await db.select({ labelId: messageLabels.labelId }).from(messageLabels).where(and(eq(messageLabels.messageId, messageId), inArray(messageLabels.labelId, wanted)))).map((row) => row.labelId),
		);
		const missing = wanted.filter((labelId) => !present.has(labelId));
		if (missing.length === 0) continue;
		await db.insert(messageLabels).values(missing.map((labelId) => ({ messageId, labelId, createdAt }))).onConflictDoNothing();
		added += missing.length;
	}
	return added;
}

/** A readable message's labels; null when the message is missing or not readable. */
export async function getMessageLabels(db: AppDatabase, user: LabelUser, messageId: string): Promise<LabelChip[] | null> {
	const [message] = await db.select({ id: messages.id, mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message?.mailboxId || !(await getMailboxAccessLevel(db, user, message.mailboxId))?.canRead) return null;
	return (await loadMessageLabels(db, [message.id])).get(message.id) ?? [];
}

/** Replaces a message's labels (`PUT /api/messages/[id]/labels`). */
export async function setMessageLabels(db: AppDatabase, user: LabelUser, messageId: string, labelIds: string[]): Promise<MessageLabelsResult> {
	const [message] = await db.select({ id: messages.id, mailboxId: messages.mailboxId }).from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message?.mailboxId) return { ok: false, error: "not_found" };
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	if (!access?.canRead) return { ok: false, error: "not_found" };

	const wanted = [...new Set(labelIds)];
	const rows: Array<{ id: string; userId: string }> = [];
	for (const ids of chunks(wanted)) rows.push(...(await db.select({ id: labels.id, userId: labels.userId }).from(labels).where(inArray(labels.id, ids))));
	if (rows.length !== wanted.length || rows.some((row) => row.userId !== access.mailbox.userId)) return { ok: false, error: "invalid_label" };

	const current = (await db.select({ labelId: messageLabels.labelId }).from(messageLabels).where(eq(messageLabels.messageId, message.id))).map((row) => row.labelId);
	// Added before removed, so a failure part-way never leaves the message with fewer labels than either state.
	await attachLabelsToMessage(db, message.id, wanted.filter((id) => !current.includes(id)));
	for (const removed of chunks(current.filter((id) => !wanted.includes(id)))) {
		await db.delete(messageLabels).where(and(eq(messageLabels.messageId, message.id), inArray(messageLabels.labelId, removed)));
	}
	return { ok: true, labels: (await loadMessageLabels(db, [message.id])).get(message.id) ?? [] };
}

/**
 * Adds a label to, or removes it from, many messages (bulk actions). Messages the user cannot
 * read, or whose mailbox owner is not the label's owner, are skipped. `changed` counts the
 * messages whose labels actually changed.
 */
export async function changeLabelOnMessages(
	db: AppDatabase,
	user: LabelUser,
	labelId: string,
	messageIds: string[],
	operation: "add" | "remove",
): Promise<BulkLabelResult> {
	const label = await getVisibleLabel(db, user, labelId);
	if (!label) return { ok: false, error: "not_found" };

	const readable = new Map<string, boolean>();
	const eligible: string[] = [];
	for (const ids of chunks([...new Set(messageIds)])) {
		const rows = await db
			.select({ id: messages.id, mailboxId: messages.mailboxId, ownerId: mailboxes.userId })
			.from(messages)
			.innerJoin(mailboxes, eq(mailboxes.id, messages.mailboxId))
			.where(inArray(messages.id, ids));
		for (const row of rows) {
			if (!row.mailboxId || row.ownerId !== label.userId) continue;
			if (!readable.has(row.mailboxId)) readable.set(row.mailboxId, !!(await getMailboxAccessLevel(db, user, row.mailboxId))?.canRead);
			if (readable.get(row.mailboxId)) eligible.push(row.id);
		}
	}

	let changed = 0;
	for (const ids of chunks(eligible)) {
		const existing = new Set(
			(await db.select({ messageId: messageLabels.messageId }).from(messageLabels).where(and(eq(messageLabels.labelId, label.id), inArray(messageLabels.messageId, ids)))).map((row) => row.messageId),
		);
		if (operation === "add") {
			for (const id of ids.filter((id) => !existing.has(id))) changed += await attachLabelsToMessage(db, id, [label.id]);
		} else if (existing.size > 0) {
			await db.delete(messageLabels).where(and(eq(messageLabels.labelId, label.id), inArray(messageLabels.messageId, [...existing])));
			changed += existing.size;
		}
	}
	return { ok: true, changed };
}
