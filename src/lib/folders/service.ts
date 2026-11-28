import { and, asc, count, eq, inArray, notInArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { folders, messages, routingRules } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_VALUES } from "@/lib/folders/colors";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import type { FolderResult, FolderRow } from "./service-types";

/**
 * User folders of a mailbox (CraftGenie fork, #7): create, rename, delete and file messages,
 * with the access checks `/api/folders` applies, so that route and the agent tools share them.
 * Managing needs full access to the mailbox; the folders belong to the mailbox's owner.
 */

type FolderUser = Pick<SessionUser, "id" | "role">;

export const FOLDER_NAME_MAX_LENGTH = 80;

function normalizeFolderName(value: string): string | null {
	const name = value.trim();
	return name && name.length <= FOLDER_NAME_MAX_LENGTH ? name : null;
}

async function managedMailbox(db: AppDatabase, user: FolderUser, mailboxId: string) {
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	return access?.canManage ? access.mailbox : null;
}

export async function listMailboxFolders(db: AppDatabase, user: FolderUser, mailboxId: string): Promise<FolderRow[] | null> {
	if (!(await getMailboxAccessLevel(db, user, mailboxId))?.canRead) return null;
	return db.select().from(folders).where(eq(folders.mailboxId, mailboxId)).orderBy(asc(folders.name));
}

/** The folder, when it is in this mailbox and the user may manage the mailbox. */
export async function getManagedFolder(db: AppDatabase, user: FolderUser, mailboxId: string, folderId: string): Promise<FolderRow | null> {
	if (!(await managedMailbox(db, user, mailboxId))) return null;
	const [folder] = await db.select().from(folders).where(and(eq(folders.id, folderId), eq(folders.mailboxId, mailboxId))).limit(1);
	return folder ?? null;
}

export async function findFolderByName(db: AppDatabase, mailboxId: string, name: string): Promise<FolderRow | null> {
	const wanted = normalizeFolderName(name)?.toLocaleLowerCase("en-US");
	if (!wanted) return null;
	const rows = await db.select().from(folders).where(eq(folders.mailboxId, mailboxId));
	return rows.find((row) => row.name.toLocaleLowerCase("en-US") === wanted) ?? null;
}

export async function createFolder(db: AppDatabase, user: FolderUser, input: { mailboxId: string; name: string; color?: string }): Promise<FolderResult> {
	const mailbox = await managedMailbox(db, user, input.mailboxId);
	if (!mailbox) return { ok: false, error: "Mailbox not found", status: 404 };
	const name = normalizeFolderName(input.name);
	const color = input.color ?? DEFAULT_FOLDER_COLOR;
	if (!name || !(FOLDER_COLOR_VALUES as readonly string[]).includes(color)) return { ok: false, error: "Invalid folder", status: 400 };
	const [existing] = await db.select({ id: folders.id }).from(folders).where(and(eq(folders.mailboxId, mailbox.id), eq(folders.name, name))).limit(1);
	if (existing) return { ok: false, error: "Folder already exists", status: 409 };
	const row: FolderRow = { id: newId("fld"), userId: mailbox.userId, mailboxId: mailbox.id, name, color, createdAt: new Date() };
	await db.insert(folders).values(row);
	return { ok: true, folder: row };
}

export async function renameFolder(db: AppDatabase, user: FolderUser, mailboxId: string, folderId: string, newName: string): Promise<FolderResult> {
	const folder = await getManagedFolder(db, user, mailboxId, folderId);
	if (!folder) return { ok: false, error: "Folder not found", status: 404 };
	const name = normalizeFolderName(newName);
	if (!name) return { ok: false, error: "Invalid folder", status: 400 };
	const [existing] = await db.select({ id: folders.id }).from(folders).where(and(eq(folders.mailboxId, mailboxId), eq(folders.name, name))).limit(1);
	if (existing && existing.id !== folder.id) return { ok: false, error: "Folder already exists", status: 409 };
	await db.update(folders).set({ name }).where(eq(folders.id, folder.id));
	return { ok: true, folder: { ...folder, name } };
}

/** Messages filed in the folder (any status), and the rules that file into it. */
export async function folderUsage(db: AppDatabase, folderId: string): Promise<{ messages: number; rules: number }> {
	const [filed] = await db.select({ n: count() }).from(messages).where(eq(messages.folderId, folderId));
	const [ruled] = await db.select({ n: count() }).from(routingRules).where(eq(routingRules.folderId, folderId));
	return { messages: Number(filed?.n ?? 0), rules: Number(ruled?.n ?? 0) };
}

/**
 * Deletes the folder. Its messages go back to the inbox (they are not trashed); rules that filed
 * into it keep their other actions, as the folder reference is cleared.
 */
export async function deleteFolder(db: AppDatabase, user: FolderUser, mailboxId: string, folderId: string): Promise<{ ok: true; movedToInbox: number } | { ok: false; error: string; status: number }> {
	const folder = await getManagedFolder(db, user, mailboxId, folderId);
	if (!folder) return { ok: false, error: "Folder not found", status: 404 };
	const { messages: filed } = await folderUsage(db, folder.id);
	await db.update(messages).set({ folderId: null }).where(eq(messages.folderId, folder.id));
	// Not every dialect enforces the ON DELETE SET NULL of routing_rules.folder_id (D1 may not).
	await db.update(routingRules).set({ folderId: null }).where(eq(routingRules.folderId, folder.id));
	await db.delete(folders).where(eq(folders.id, folder.id));
	return { ok: true, movedToInbox: filed };
}

/**
 * Files messages of the mailbox into one of its folders, as the bulk "move to folder" action does.
 * Drafts, sent and scheduled mail cannot be filed; ids outside the mailbox are refused.
 */
export async function moveMessagesToFolder(db: AppDatabase, user: FolderUser, mailboxId: string, folderId: string, messageIds: string[]): Promise<{ ok: true; moved: number } | { ok: false; error: string; status: number }> {
	const folder = await getManagedFolder(db, user, mailboxId, folderId);
	if (!folder) return { ok: false, error: "Folder not found", status: 404 };
	const ids = [...new Set(messageIds)];
	const rows = ids.length ? await db.select({ id: messages.id, status: messages.status }).from(messages).where(and(inArray(messages.id, ids), eq(messages.mailboxId, mailboxId))) : [];
	if (rows.length !== ids.length) return { ok: false, error: "Message not found", status: 404 };
	if (rows.some((row) => !["received", "archived", "spam", "trash"].includes(row.status))) return { ok: false, error: "Only received mail can be filed in a folder", status: 400 };
	await db
		.update(messages)
		.set({ status: "received", folderId: folder.id, snoozedUntil: null })
		.where(and(inArray(messages.id, ids), eq(messages.mailboxId, mailboxId), notInArray(messages.status, ["draft", "sent", "queued", "template"])));
	return { ok: true, moved: rows.length };
}
