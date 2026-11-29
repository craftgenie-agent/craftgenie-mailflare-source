import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { sendSystemEmail } from "@/lib/email/system-mail";
import { storageNoticeTexts } from "@/lib/i18n/system-texts";
import { formatStorageBytes } from "./quota-utils";
import type { StorageStatus } from "./quota-types";

/**
 * The notice for a warning level the user just crossed. Notices go to the account's recovery address
 * when it has one: at 100% the user's own mailbox refuses mail, including this notice.
 */
export async function sendStorageNotice(env: CloudflareEnv, userId: string, status: StorageStatus): Promise<void> {
	const db = getDb(env);
	const [user] = await db.select({ email: users.email, resetEmail: users.resetEmail, name: users.name, locale: users.locale }).from(users).where(eq(users.id, userId)).limit(1);
	if (!user || status.quota === null) return;
	// Worded in the account's language (CraftGenie fork); English when it has none.
	const texts = storageNoticeTexts(user.locale);
	const used = texts.used(formatStorageBytes(status.total), formatStorageBytes(status.quota));
	const breakdown = texts.breakdown(formatStorageBytes(status.mail), formatStorageBytes(status.drive));
	const full = status.level === 100;
	// The two sends are independent: the level is already claimed, so a failed user notice that
	// skipped the admin alert would never be retried.
	const sent = await sendSystemEmail(env, {
		to: user.resetEmail || user.email,
		subject: full ? texts.fullSubject : texts.warnSubject(status.level),
		text: full ? texts.fullText(user.email, used, breakdown) : texts.warnText(user.email, used, status.level, breakdown),
	}).catch((error) => {
		console.error(`Storage notice for ${user.email} failed`, error);
		return true;
	});
	if (!sent) console.warn(`Storage notice for ${user.email} not sent: no domain can send system mail`);
	if (full) await alertAdminOverQuota(env, user.email, status);
}

/**
 * Tells the primary admin that an account is full. Mail through SMTP and Cloudflare Email Routing is
 * now bounced; Resend and SES cannot refuse after accepting, so their mail is stored above the quota.
 */
async function alertAdminOverQuota(env: CloudflareEnv, account: string, status: StorageStatus): Promise<void> {
	const [admin] = await getDb(env).select({ email: users.email, resetEmail: users.resetEmail, locale: users.locale }).from(users).where(eq(users.isPrimaryAdmin, true)).limit(1);
	if (!admin) return;
	// The admin's own language, which may differ from the account's.
	const texts = storageNoticeTexts(admin.locale);
	const used = texts.used(formatStorageBytes(status.total), formatStorageBytes(status.quota ?? 0));
	const breakdown = texts.breakdown(formatStorageBytes(status.mail), formatStorageBytes(status.drive));
	await sendSystemEmail(env, {
		to: admin.resetEmail || admin.email,
		subject: texts.adminSubject(account),
		text: texts.adminText(account, used, breakdown),
	});
}
