import { join } from "node:path";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { passwordResetTokens, users } from "@/db/schema";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { hasAdminAccount } from "@/lib/auth/setup";
import { hashPassword } from "@/lib/auth/password";
import { hashSessionToken } from "@/lib/auth/session";
import { getBranding } from "@/lib/branding/service";
import { sendSystemEmail } from "@/lib/email/system-mail";
import { adminInviteTexts } from "@/lib/i18n/system-texts";
import { newId } from "@/lib/ids";
import { writePrivateFile } from "./private-file";

/** The invitation link works for a week; a reset link is shorter because it is requested. */
export const FIRST_ADMIN_INVITE_DAYS = 7;

export type FirstAdminTarget = { accountEmail: string; inviteEmail: string };

/** Enough to reject an obvious mistake; the account row is not a mail address validator. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;

export function isFirstAdminInviteDisabled(value: string | undefined = process.env.CG_DISABLE_FIRST_ADMIN_INVITE): boolean {
	return value?.trim().toLowerCase() === "on";
}

/**
 * The invited administrator's addresses. `CG_ADMIN_INVITE_EMAIL` is where the link is sent;
 * `CG_ADMIN_EMAIL` is the account (and later mailbox) address, defaulting to the invite
 * address when the platform wants both to be the same.
 */
export function firstAdminTarget(
	account: string | undefined = process.env.CG_ADMIN_EMAIL,
	invite: string | undefined = process.env.CG_ADMIN_INVITE_EMAIL,
): FirstAdminTarget | null {
	const inviteEmail = invite?.trim().toLowerCase();
	if (!inviteEmail || !EMAIL_PATTERN.test(inviteEmail)) return null;
	const accountEmail = account?.trim().toLowerCase() || inviteEmail;
	if (!EMAIL_PATTERN.test(accountEmail)) return null;
	return { accountEmail, inviteEmail };
}

/** The file the host reads when no sending domain exists yet to deliver the invitation. */
export function firstAdminInviteLinkPath(dataDir: string, configured: string | undefined = process.env.CG_ADMIN_INVITE_LINK_FILE): string {
	const path = configured?.trim();
	return path || join(dataDir, "first-admin-invite-link");
}

export type FirstAdminInviteInput = {
	dataDir: string;
	origin?: string;
	/** Tests replace delivery; the default is system mail. */
	deliver?: (input: { to: string; subject: string; text: string; link: string }) => Promise<boolean>;
};

export type FirstAdminInviteResult =
	| { created: false; reason: "disabled" | "no-target" | "exists" }
	| { created: true; email: string; sent: boolean; linkPath: string | null };

async function deliverBySystemMail(env: CloudflareEnv, input: { to: string; subject: string; text: string }): Promise<boolean> {
	return sendSystemEmail(env, { to: input.to, subject: input.subject, text: input.text });
}

/**
 * CraftGenie fork (P1 item 6, ADR 0002): the first administrator is created from an
 * invitation, never from a password the operator knows. The account is inserted with a
 * random password that is never written anywhere, and a one-time link lets the recipient
 * set their own password (and add a passkey) on the instance.
 *
 * The invitation is mailed when a sending domain already exists. Before one does, the
 * link is written to `<DATA_DIR>/first-admin-invite-link` (0600) for the host to deliver,
 * because the instance cannot send mail yet. Either way the link is never logged.
 */
export async function ensureFirstAdminInvite(env: CloudflareEnv, input: FirstAdminInviteInput): Promise<FirstAdminInviteResult> {
	if (isFirstAdminInviteDisabled()) return { created: false, reason: "disabled" };
	const target = firstAdminTarget();
	if (!target) return { created: false, reason: "no-target" };
	if (await hasAdminAccount(env)) return { created: false, reason: "exists" };

	const db = getDb(env);
	const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, target.accountEmail)).limit(1);
	if (existing) return { created: false, reason: "exists" };

	const userId = newId("usr");
	// A random password nobody is told: the account can only be opened through the link.
	try {
		await db.insert(users).values({
			id: userId,
			email: target.accountEmail,
			resetEmail: target.inviteEmail,
			passwordHash: hashPassword(newId("invite")),
			name: target.accountEmail.split("@")[0] || target.accountEmail,
			role: "admin",
			isPrimaryAdmin: true,
			remoteContentMode: "ask",
		});
	} catch (error) {
		// Two processes starting at once: the loser sees the winner's row and does nothing.
		if (isUniqueConstraintError(error)) return { created: false, reason: "exists" };
		throw error;
	}

	const token = newId("prt");
	try {
		await db.insert(passwordResetTokens).values({
			id: newId(),
			userId,
			tokenHash: await hashSessionToken(token),
			expiresAt: new Date(Date.now() + FIRST_ADMIN_INVITE_DAYS * 24 * 60 * 60 * 1000),
		});
	} catch (error) {
		await db.delete(users).where(eq(users.id, userId)).catch(() => undefined);
		throw error;
	}

	const origin = (input.origin ?? env.APP_URL ?? "").replace(/\/$/, "");
	const link = `${origin}/reset-password?token=${encodeURIComponent(token)}`;
	// Branding is cosmetic here; a lookup failure must not strand a half-made administrator.
	const { appName } = await getBranding(env).catch(() => ({ appName: "Mailflare" }));
	const texts = adminInviteTexts(process.env.CG_ADMIN_LOCALE);
	const deliver = input.deliver ?? ((mail: { to: string; subject: string; text: string }) => deliverBySystemMail(env, mail));
	const sent = await deliver({
		to: target.inviteEmail,
		subject: texts.subject(appName),
		text: texts.text(appName, link, FIRST_ADMIN_INVITE_DAYS),
		link,
	}).catch(() => false);

	let linkPath: string | null = null;
	if (!sent) {
		linkPath = firstAdminInviteLinkPath(input.dataDir);
		try {
			writePrivateFile(linkPath, `${link}\n`);
		} catch (error) {
			// No link reaches anyone: remove the account so the next start invites again.
			await db.delete(users).where(eq(users.id, userId)).catch(() => undefined);
			throw error;
		}
	}
	return { created: true, email: target.accountEmail, sent, linkPath };
}
