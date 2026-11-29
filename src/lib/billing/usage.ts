import { and, asc, eq, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { storageUsage, users } from "@/db/schema";
import { countUsedAccountSeats, getAccountSeatLimit } from "@/lib/licenses/seats";
import { getSendLimitStatus, type SendLimitStatus } from "@/lib/send-limits/service";
import { isInstanceSuspended } from "./suspension";

export type BillingAccountUsage = {
	id: string;
	email: string;
	name: string;
	mailBytes: number;
	driveBytes: number;
	totalBytes: number;
};

export type BillingUsage = {
	suspended: boolean;
	seats: { limit: number | null; used: number };
	/** Enabled accounts: each one is a billable seat. Disabled accounts are not listed. */
	accounts: BillingAccountUsage[];
	/** CraftGenie fork (P1 item 6): the sending pause and today's allowance. */
	sendLimits: SendLimitStatus;
};

/**
 * What the manager reads from `GET /api/v1/billing/usage`: the billable seats (enabled
 * accounts), storage used per account from the `storage_usage` counter the quota triggers
 * keep, the seat limit from `CG_ACCOUNT_SEATS` or the licence, and the suspended state.
 * Read-only.
 */
export async function getBillingUsage(env: CloudflareEnv): Promise<BillingUsage> {
	const db = getDb(env);
	const rows = await db
		.select({
			id: users.id,
			email: users.email,
			name: users.name,
			mailBytes: storageUsage.mailBytes,
			driveBytes: storageUsage.driveBytes,
		})
		.from(users)
		.leftJoin(storageUsage, eq(storageUsage.userId, users.id))
		.where(and(eq(users.disabled, false), isNull(users.deletedAt)))
		.orderBy(asc(users.email));
	const [limit, used] = await Promise.all([getAccountSeatLimit(env), countUsedAccountSeats(env)]);
	const accounts = rows.map((row) => {
		const mailBytes = Number(row.mailBytes ?? 0);
		const driveBytes = Number(row.driveBytes ?? 0);
		return { id: row.id, email: row.email, name: row.name, mailBytes, driveBytes, totalBytes: mailBytes + driveBytes };
	});
	// Per-user usage is read for the first enabled account; the manager's view is about
	// the installation's day and the pause, not one person's allowance.
	const sendLimits = await getSendLimitStatus(env, accounts[0]?.id ?? "");
	return { suspended: isInstanceSuspended(), seats: { limit, used }, accounts, sendLimits };
}
