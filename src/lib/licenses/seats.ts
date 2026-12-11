import { count, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { getLicenseEntitlements } from "./service";

/**
 * CraftGenie fork: `CG_ACCOUNT_SEATS=<n>` is the most enabled accounts the instance may
 * have, independent of a Paymug licence (`CG_ALL_FEATURES=true` leaves the licence limit
 * unlimited). Unset or invalid keeps today's behaviour, the licence's seat limit.
 * Disabled accounts are not counted, and neither are shared mailboxes: Mailflare's seat
 * check counts accounts, so a shared mailbox adds no seat.
 */
export const PAID_SEATS_ERROR = "All paid seats are in use. Add a seat in billing.";
export const PAID_SEATS_ERROR_CODE = "account_seats_full";

/** The configured seat limit, or null when `CG_ACCOUNT_SEATS` is unset or not a whole number. */
export function configuredAccountSeatLimit(): number | null {
	const raw = process.env.CG_ACCOUNT_SEATS?.trim();
	if (!raw) return null;
	const value = Number(raw);
	return Number.isInteger(value) && value >= 0 ? value : null;
}

/** Enabled accounts occupy a seat; the primary admin is one of them. */
export async function countUsedAccountSeats(env: CloudflareEnv): Promise<number> {
	const [row] = await getDb(env).select({ total: count() }).from(users).where(eq(users.disabled, false));
	return row?.total ?? 0;
}

/** The effective seat limit: `CG_ACCOUNT_SEATS` when set, else the licence's. Null is unlimited. */
export async function getAccountSeatLimit(env: CloudflareEnv): Promise<number | null> {
	const configured = configuredAccountSeatLimit();
	if (configured !== null) return configured;
	return (await getLicenseEntitlements(env)).accountSeatLimit;
}

export type AccountSeatFailure = { error: string; code?: string };

/**
 * The refusal for one more enabled account, or null when a seat is free. Creating or
 * enabling an account past the limit gets this same failure from the session admin UI
 * and the admin API. The paid-seat message carries a code the UI translates; the
 * licence's own message stays upstream's.
 */
export async function getAccountSeatFailure(env: CloudflareEnv): Promise<AccountSeatFailure | null> {
	const configured = configuredAccountSeatLimit();
	const limit = configured ?? (await getLicenseEntitlements(env)).accountSeatLimit;
	if (limit === null) return null;
	const used = await countUsedAccountSeats(env);
	if (used < limit) return null;
	if (configured !== null) return { error: PAID_SEATS_ERROR, code: PAID_SEATS_ERROR_CODE };
	return { error: `All ${limit} account seats of this license are in use. Disable an account or add seats to your license` };
}

/** Returns an error message when no seat is free for one more enabled account, otherwise null. */
export async function getAccountSeatError(env: CloudflareEnv): Promise<string | null> {
	return (await getAccountSeatFailure(env))?.error ?? null;
}
