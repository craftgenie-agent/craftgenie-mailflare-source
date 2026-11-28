import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { mailboxes, sesKeys, users } from "@/db/schema";
import { normalizeEmailAddress } from "@/lib/email/address";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { decryptSecret, encryptSecret, generateAccessKeyId, generateSecretAccessKey } from "./crypto";
import { sesDoorSettings } from "./settings";
import type { SesKeyRecord } from "./types";

export const MAX_SES_KEYS_PER_USER = 20;

type KeyRow = typeof sesKeys.$inferSelect;

export class SesKeyInputError extends Error {
	constructor(message: string, readonly status = 400) {
		super(message);
	}
}

function parseAllowedFrom(json: string): string[] {
	try {
		const parsed = JSON.parse(json) as unknown;
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

function toRecord(row: KeyRow): SesKeyRecord {
	return { id: row.id, userId: row.userId, mailboxId: row.mailboxId, name: row.name, accessKeyId: row.accessKeyId, allowedFrom: parseAllowedFrom(row.allowedFrom), createdAt: row.createdAt, lastUsedAt: row.lastUsedAt ?? null };
}

/** Every address the mailbox may send as (its own, aliases, and other domains when it uses all of them). */
export async function mailboxSendingAddresses(env: CloudflareEnv, mailboxId: string): Promise<string[]> {
	const db = getDb(env);
	const [mailbox] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId)).limit(1);
	return mailbox ? getMailboxDomainAddresses(db, mailbox) : [];
}

/**
 * Issues a key for one mailbox the user may send from. `allowedFrom` narrows it to some of the mailbox's
 * addresses; empty allows all of them. The secret is returned once and stored only encrypted.
 */
export async function createSesKey(
	env: CloudflareEnv,
	user: { id: string; role: "admin" | "user" },
	input: { name: string; mailboxId: string; allowedFrom?: string[] },
): Promise<{ key: SesKeyRecord; secretAccessKey: string }> {
	if (!sesDoorSettings().encryptionKey) throw new SesKeyInputError("SES keys need CG_SES_ENCRYPTION_KEY on the server. Ask the administrator to set it.", 503);
	const db = getDb(env);
	const name = input.name.trim();
	if (!name || name.length > 100) throw new SesKeyInputError("Give the key a name of up to 100 characters.");
	const access = await getMailboxAccessLevel(db, user, input.mailboxId);
	if (!access?.canSendOnBehalf) throw new SesKeyInputError("Mailbox not found", 403);
	const existing = await db.select({ id: sesKeys.id }).from(sesKeys).where(eq(sesKeys.userId, user.id));
	if (existing.length >= MAX_SES_KEYS_PER_USER) throw new SesKeyInputError(`You can have at most ${MAX_SES_KEYS_PER_USER} SES keys.`);
	const permitted = new Set(await mailboxSendingAddresses(env, input.mailboxId));
	const allowedFrom = [...new Set((input.allowedFrom ?? []).map((address) => normalizeEmailAddress(address)).filter(Boolean))];
	for (const address of allowedFrom) {
		if (!permitted.has(address)) throw new SesKeyInputError(`${address} is not an address of this mailbox.`);
	}
	const accessKeyId = generateAccessKeyId();
	const secretAccessKey = generateSecretAccessKey();
	const row = {
		id: newId("seskey"),
		userId: user.id,
		mailboxId: input.mailboxId,
		name,
		accessKeyId,
		secretCiphertext: await encryptSecret(accessKeyId, secretAccessKey),
		allowedFrom: JSON.stringify(allowedFrom),
		createdAt: new Date(),
	};
	await db.insert(sesKeys).values(row);
	return { key: toRecord({ ...row, lastUsedAt: null }), secretAccessKey };
}

export async function listSesKeys(env: CloudflareEnv, userId: string): Promise<SesKeyRecord[]> {
	const rows = await getDb(env).select().from(sesKeys).where(eq(sesKeys.userId, userId));
	return rows.map(toRecord).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

export async function deleteSesKey(env: CloudflareEnv, userId: string, id: string): Promise<boolean> {
	const db = getDb(env);
	const [row] = await db.select({ id: sesKeys.id }).from(sesKeys).where(and(eq(sesKeys.id, id), eq(sesKeys.userId, userId))).limit(1);
	if (!row) return false;
	await db.delete(sesKeys).where(eq(sesKeys.id, row.id));
	return true;
}

/**
 * The key and its secret for checking a signature, or null when the key does not exist, its owner is
 * disabled, or the secret cannot be opened (for example after the encryption key changed).
 */
export async function findSesKeyForSigning(env: CloudflareEnv, accessKeyId: string): Promise<{ key: SesKeyRecord; secret: string; user: typeof users.$inferSelect } | null> {
	const db = getDb(env);
	const [row] = await db.select().from(sesKeys).where(eq(sesKeys.accessKeyId, accessKeyId)).limit(1);
	if (!row) return null;
	const [user] = await db.select().from(users).where(eq(users.id, row.userId)).limit(1);
	if (!user || user.disabled) return null;
	const secret = await decryptSecret(row.accessKeyId, row.secretCiphertext);
	if (secret === null) {
		console.error(`SES key ${row.id} cannot be decrypted; is CG_SES_ENCRYPTION_KEY unset or changed? Create the key again.`);
		return null;
	}
	return { key: toRecord(row), secret, user };
}

export async function touchSesKey(env: CloudflareEnv, id: string, now: Date): Promise<void> {
	await getDb(env).update(sesKeys).set({ lastUsedAt: now }).where(eq(sesKeys.id, id));
}
