/**
 * CraftGenie fork: the gentle passkey prompt shown once after a password sign-in.
 *
 * The login response writes {@link PASSKEY_NUDGE_COOKIE} as a one-shot marker;
 * the client reads and removes it, so the prompt never appears twice for the
 * same sign-in. "Not now" is stored per account in
 * `users.passkey_nudge_dismissed_at` and hides the prompt for 30 days.
 */

export const PASSKEY_NUDGE_COOKIE = "ep_passkey_nudge";
/** The marker only has to survive the redirect from the sign-in page. */
export const PASSKEY_NUDGE_COOKIE_MAX_AGE = 10 * 60;
export const PASSKEY_NUDGE_DISMISS_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** True while a "Not now" choice is still in its 30-day quiet period. */
export function isPasskeyNudgeDismissed(dismissedAt: Date | null | undefined, now: Date = new Date()): boolean {
	if (!dismissedAt) return false;
	return now.getTime() < dismissedAt.getTime() + PASSKEY_NUDGE_DISMISS_DAYS * DAY_MS;
}

export type PasskeyNudgeConditions = {
	/** Kept current by the passkey_credentials triggers. */
	passkeyCount: number;
	/** The prompt follows a password sign-in, never a passkey sign-in. */
	passwordSignIn: boolean;
	dismissedAt?: Date | null;
	/** A machine the app knows is shared between people. */
	sharedDevice?: boolean;
	/** A machine the app knows runs as a kiosk. */
	kiosk?: boolean;
	/** An administrator step-up dialog is on screen. */
	inStepUp?: boolean;
	/** The prompt was already shown for this sign-in. */
	alreadyShownThisSignIn?: boolean;
	now?: Date;
};

/** Decides whether a sign-in should carry the one-shot prompt marker. */
export function shouldOfferPasskeyNudge(conditions: PasskeyNudgeConditions): boolean {
	if (!conditions.passwordSignIn) return false;
	if (conditions.passkeyCount > 0) return false;
	if (conditions.sharedDevice || conditions.kiosk || conditions.inStepUp || conditions.alreadyShownThisSignIn) return false;
	return !isPasskeyNudgeDismissed(conditions.dismissedAt, conditions.now);
}

/** Reads the one-shot marker from a `Cookie` header or `document.cookie`. */
export function hasPasskeyNudgeCookie(cookieHeader: string | null | undefined): boolean {
	if (!cookieHeader) return false;
	return cookieHeader.split(";").some((part) => {
		const [name, value] = part.trim().split("=");
		return name === PASSKEY_NUDGE_COOKIE && value === "1";
	});
}
