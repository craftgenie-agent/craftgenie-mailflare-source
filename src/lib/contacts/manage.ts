import { and, asc, eq, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { contacts } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { normalizeEmailAddress } from "@/lib/email/address";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { getPersonalIdentityForAddress, syncPersonalIdentity } from "@/lib/profile/sync";
import { parseAddress } from "@/lib/utils";
import { importGravatarAvatar } from "./gravatar";
import { escapeLike, insensitiveLike } from "@/db/sql";
import { getContactId } from "@/lib/contacts/utils";

type Db = ReturnType<typeof getDb>;

export const CONTACTS_LIST_MAX_LIMIT = 500;
export const CONTACTS_LIST_DEFAULT_LIMIT = 200;

export function parseContactsLimit(value: string | null): number {
	if (value === null) return CONTACTS_LIST_DEFAULT_LIMIT;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) return CONTACTS_LIST_DEFAULT_LIMIT;
	return Math.min(parsed, CONTACTS_LIST_MAX_LIMIT);
}

export async function getContactByEmail(db: Db, userId: string, email: string) {
	const [contact] = await db
		.select()
		.from(contacts)
		.where(and(eq(contacts.userId, userId), eq(contacts.email, email)))
		.limit(1);
	return contact ?? null;
}

export async function listContacts(db: Db, input: { userId: string; query: string; limit: number }) {
	const pattern = `%${escapeLike(input.query)}%`;
	const conditions = [eq(contacts.userId, input.userId)];
	if (input.query) {
		conditions.push(
			or(
				insensitiveLike(contacts.email, pattern),
				insensitiveLike(contacts.displayName, pattern),
			)!,
		);
	}
	return db
		.select()
		.from(contacts)
		.where(and(...conditions))
		// Name-less contacts sort by address; lower() keeps ordering consistent across dialects.
		.orderBy(
			asc(sql`lower(coalesce(${contacts.displayName}, ${contacts.email}))`),
			asc(contacts.email),
		)
		.limit(input.limit);
}

export function toContactDetails(contact: Awaited<ReturnType<typeof getContactByEmail>>) {
	if (!contact) return null;
	const { avatarKey, ...details } = contact;
	return { ...details, hasAvatar: !!avatarKey };
}

export async function saveManualContact(
	db: Db,
	input: { userId: string; email: string; displayName?: string | null },
) {
	const existing = await getContactByEmail(db, input.userId, input.email);
	if (existing) {
		const displayName = input.displayName === undefined ? existing.displayName : input.displayName;
		await db
			.update(contacts)
			.set({ displayName, source: "manual" })
			.where(eq(contacts.id, existing.id));
		return { ...existing, displayName, source: "manual" as const };
	}

	const id = getContactId(input.userId, input.email);
	await db.insert(contacts).values({
		id,
		userId: input.userId,
		email: input.email,
		displayName: input.displayName ?? null,
		source: "manual",
	});
	return getContactByEmail(db, input.userId, input.email);
}

export type SaveMailboxContactResult =
	| { ok: true; contact: NonNullable<ReturnType<typeof toContactDetails>>; created: boolean }
	| { ok: false; status: 400 | 403 | 404; error: string };

/**
 * Adds a contact to, or renames it in, the contacts of a mailbox's owner (CraftGenie fork, #28: the
 * logic of `POST` and `PATCH /api/contacts`, shared with the assistant's tools). Needs full access
 * to the mailbox. An address that is one of the user's own accounts renames that account too; one
 * of another user's accounts is left alone (`ignore`) or refused (`refuse`, as `PATCH` does).
 * Without a name the contact's name is cleared, as `POST` does, unless `keepExistingName`.
 */
export async function saveMailboxContact(
	env: CloudflareEnv,
	user: Pick<SessionUser, "id" | "role">,
	input: { mailboxId: string; address: string; displayName: string | null },
	options: { requireName?: boolean; otherAccount?: "ignore" | "refuse"; keepExistingName?: boolean } = {},
): Promise<SaveMailboxContactResult> {
	const email = normalizeEmailAddress(input.address ?? "");
	const displayName = input.displayName?.trim() || null;
	if (!input.mailboxId || !email || !parseAddress(email) || (displayName && displayName.length > 100) || (options.requireName && !displayName)) {
		return { ok: false, status: 400, error: options.requireName ? "A valid contact name is required" : "A valid contact is required" };
	}
	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, input.mailboxId);
	if (!access?.canManage) return { ok: false, status: 404, error: "Mailbox not found" };
	const ownerId = access.mailbox.userId;
	const account = await getPersonalIdentityForAddress(db, ownerId, email);
	if (account && account.userId !== user.id && options.otherAccount === "refuse") return { ok: false, status: 403, error: "Only the account owner can change this contact" };
	if (account && account.userId === user.id && displayName) {
		await syncPersonalIdentity(db, { userId: account.userId, name: displayName, avatarKey: account.avatarKey });
	}
	const existing = await getContactByEmail(db, ownerId, email);
	const saved = await saveManualContact(db, { userId: ownerId, email, displayName: options.keepExistingName && !displayName ? undefined : displayName });
	if (!saved) return { ok: false, status: 400, error: "A valid contact is required" };
	if (!existing) {
		const avatarKey = await importGravatarAvatar(env, ownerId, email);
		if (avatarKey) {
			await db.update(contacts).set({ avatarKey }).where(eq(contacts.id, saved.id));
			return { ok: true, contact: { ...toContactDetails(saved)!, hasAvatar: true }, created: true };
		}
	}
	return { ok: true, contact: toContactDetails(saved)!, created: !existing };
}
