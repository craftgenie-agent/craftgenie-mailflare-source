/**
 * CraftGenie fork: `CG_SUSPENDED=on` pauses an instance whose invoice is unpaid or
 * suspended. Receiving and storing mail always continues; sign-in (except the primary
 * admin, who reaches the billing notice page), JMAP, the SES door, API keys and sending
 * stop. Turning the switch off restores everything with no data change.
 *
 * Read from process.env, which both runtimes populate, so a pure helper decides before
 * any database query.
 */
export function isInstanceSuspended(): boolean {
	return process.env.CG_SUSPENDED?.trim().toLowerCase() === "on";
}

export const SUSPENSION_NOTICE_EN = "This mail account is paused because of an unpaid invoice. Incoming mail is kept. Pay to restore.";
// Capital Вие form (Вашият), no em dashes (the house rules the Bulgarian catalog is checked against).
export const SUSPENSION_NOTICE_BG = "Вашият пощенски акаунт е спрян заради неплатена фактура. Входящата поща се запазва. Платете, за да го възстановите.";

/** The notice in the reader's language; anything but Bulgarian reads English. */
export function suspensionNotice(locale: string | null | undefined): string {
	return locale?.split("-")[0].toLowerCase() === "bg" ? SUSPENSION_NOTICE_BG : SUSPENSION_NOTICE_EN;
}

/** Raised by every outbound path while the instance is suspended. */
export const SUSPENDED_SEND_ERROR = "Sending is paused because of an unpaid invoice. Pay to restore.";

type SignInUser = { role?: string | null; isPrimaryAdmin?: boolean | null };

/**
 * Why this account may not sign in while suspended, or null when it may. Only the
 * primary admin (the instance admin) passes, so they can reach the billing notice page.
 */
export function signInSuspensionError(user: SignInUser | null | undefined): string | null {
	if (!isInstanceSuspended()) return null;
	return user?.role === "admin" && user.isPrimaryAdmin ? null : SUSPENSION_NOTICE_EN;
}

/** The stable code API keys, JMAP and the sign-in routes answer with while suspended. */
export const SUSPENDED_ERROR_CODE = "account_suspended";
