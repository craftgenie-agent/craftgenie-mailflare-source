/**
 * CraftGenie fork (P1 item 6, ADR 0002 D17): per-instance sending limits and the
 * automatic pause that protects the shared sending reputation.
 *
 * Every value comes from the environment because the platform sets it per instance and
 * per plan: a trial gets one number, a paid company another. Unset limits are unlimited,
 * which is upstream's behaviour. Read from process.env, which both runtimes populate, so a
 * pure helper decides before any database query.
 */
export type SendPauseMode = "auto" | "on" | "off";

export type SendLimitConfig = {
	/** Messages the whole installation may send in one UTC day; null is unlimited. */
	companyDaily: number | null;
	/** Messages one account may send in one UTC day; null is unlimited. */
	userDaily: number | null;
	/** Pause sending at this bounce percentage over the window. */
	bouncePercent: number;
	/** Pause sending at this complaint percentage over the window. */
	complaintPercent: number;
	/** How far back the deliverability rate looks. */
	windowHours: number;
	/** Sends needed before a rate can pause the instance, so one bad address is not enough. */
	minSample: number;
	/**
	 * `on` forces a pause and `off` forces sending to continue (the operator's unpause);
	 * `auto` is the normal protective behaviour.
	 */
	pauseMode: SendPauseMode;
};

function wholeNumber(raw: string | undefined): number | null {
	const value = Number(raw?.trim() || NaN);
	return Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveNumber(raw: string | undefined): number | null {
	const value = Number(raw?.trim() || NaN);
	return Number.isFinite(value) && value > 0 ? value : null;
}

function pauseMode(raw: string | undefined): SendPauseMode {
	const value = raw?.trim().toLowerCase();
	if (value === "on") return "on";
	if (value === "off") return "off";
	return "auto";
}

/**
 * D17's published figures are the platform's to set: a 14-day trial sends 50 a day
 * (`CG_SEND_DAILY_COMPANY=50`, `CG_SEND_DAILY_USER=50`), a paid company 300 a day with
 * 100 per user, and a larger plan 2000. The defaults below are the protective rates,
 * which do not depend on the plan.
 */
export function getSendLimitConfig(env: Record<string, string | undefined> = process.env): SendLimitConfig {
	return {
		companyDaily: wholeNumber(env.CG_SEND_DAILY_COMPANY),
		userDaily: wholeNumber(env.CG_SEND_DAILY_USER),
		bouncePercent: positiveNumber(env.CG_SEND_BOUNCE_PAUSE_PERCENT) ?? 5,
		complaintPercent: positiveNumber(env.CG_SEND_COMPLAINT_PAUSE_PERCENT) ?? 0.1,
		windowHours: positiveNumber(env.CG_SEND_RATE_WINDOW_HOURS) ?? 24,
		minSample: wholeNumber(env.CG_SEND_MIN_SAMPLE) ?? 20,
		pauseMode: pauseMode(env.CG_SEND_PAUSE),
	};
}

/** The start of the UTC day that contains `now`; daily limits reset at midnight UTC. */
export function startOfUtcDay(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** The start of the deliverability window that ends at `now`. */
export function startOfRateWindow(now: Date, windowHours: number): Date {
	return new Date(now.getTime() - windowHours * 60 * 60 * 1000);
}
