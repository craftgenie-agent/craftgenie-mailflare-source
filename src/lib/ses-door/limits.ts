import { and, eq, gte, lt, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { sesKeySends } from "@/db/schema";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";
import { sesErrors } from "./errors";
import type { SesLimits } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Kept a little past the 24-hour quota window, and long past the 15-minute signature window. */
const KEEP_MS = 2 * DAY_MS;

async function countSince(env: CloudflareEnv, userId: string, since: Date): Promise<number> {
	const [row] = await getDb(env)
		.select({ n: sql<number>`count(*)` })
		.from(sesKeySends)
		.where(and(eq(sesKeySends.userId, userId), gte(sesKeySends.createdAt, since)));
	return Number(row?.n ?? 0);
}

export async function sentLast24Hours(env: CloudflareEnv, userId: string, now: Date): Promise<number> {
	return countSince(env, userId, new Date(now.getTime() - DAY_MS));
}

/** SHA-256 of the signature: a replayed request has the same one, a re-signed retry does not. */
async function signatureKey(signature: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature)));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type SendClaim = { kind: "new"; id: string } | { kind: "replay"; messageId: string | null };

/**
 * Reserves one send for a verified request before anything is sent. A signature already seen means the
 * same signed request again (a replay, or a client re-sending identical bytes): it never sends twice and
 * gets the first answer back. Otherwise the account's 24-hour quota and per-second rate are checked and
 * the send is counted. Counts are taken before the insert, so two requests racing on the last slot can
 * both pass; the limits are a guard, not an exact meter.
 */
export async function claimSend(env: CloudflareEnv, input: { keyId: string; userId: string; signature: string; now: Date; limits: SesLimits }): Promise<SendClaim> {
	const db = getDb(env);
	const signature = await signatureKey(input.signature);
	const replay = async (): Promise<SendClaim | null> => {
		const [seen] = await db.select({ messageId: sesKeySends.messageId }).from(sesKeySends).where(eq(sesKeySends.signature, signature)).limit(1);
		return seen ? { kind: "replay", messageId: seen.messageId ?? null } : null;
	};
	await db.delete(sesKeySends).where(and(eq(sesKeySends.userId, input.userId), lt(sesKeySends.createdAt, new Date(input.now.getTime() - KEEP_MS))));
	const seen = await replay();
	if (seen) return seen;
	if ((await sentLast24Hours(env, input.userId, input.now)) >= input.limits.max24HourSend) throw sesErrors.daily();
	// Timestamps are stored in whole seconds, so the rate window is the current second.
	const second = new Date(Math.floor(input.now.getTime() / 1000) * 1000);
	if ((await countSince(env, input.userId, second)) >= input.limits.maxSendRate) throw sesErrors.rate();
	const id = newId("sessend");
	try {
		await db.insert(sesKeySends).values({ id, keyId: input.keyId, userId: input.userId, signature, createdAt: input.now });
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		return (await replay()) ?? { kind: "replay", messageId: null };
	}
	return { kind: "new", id };
}

export async function completeSend(env: CloudflareEnv, id: string, messageId: string): Promise<void> {
	await getDb(env).update(sesKeySends).set({ messageId }).where(eq(sesKeySends.id, id));
}

/** A send that was refused or failed before it left gives its slot back. */
export async function releaseSend(env: CloudflareEnv, id: string): Promise<void> {
	await getDb(env).delete(sesKeySends).where(eq(sesKeySends.id, id));
}
