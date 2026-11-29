import { and, count, eq, gte } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings, auditLogs } from "@/db/schema";
import { newId } from "@/lib/ids";
import { getSendLimitConfig, startOfRateWindow, startOfUtcDay, type SendLimitConfig } from "./config";
import { evaluateDeliverability, type DeliverabilityCounts, type PauseDecision } from "./rates";

/** The existing per-send audit row is the "accepted by the provider" event. */
export const SEND_ACTION = "email.send";
export const BOUNCE_ACTION = "email.bounce";
export const COMPLAINT_ACTION = "email.complaint";
/** The single app_settings row the pause latch lives on. */
const APP_SETTINGS_ID = "default";

export type DeliveryEventKind = "bounce" | "complaint";

export const SEND_PAUSED_ERROR =
	"Sending is paused because too many recent messages bounced or were marked as spam. An administrator can resume sending.";
export const SEND_DAILY_LIMIT_ERROR = "The daily sending limit for this account has been reached. Try again tomorrow.";
export const SEND_COMPANY_LIMIT_ERROR = "The daily sending limit for this installation has been reached. Try again tomorrow.";

/**
 * A send this server refuses on purpose (paused, or past the daily allowance), as opposed
 * to a provider failure. Callers use the type so a refusal is not counted as a bounce.
 */
export class SendingRefusedError extends Error {
	constructor(message: string, public readonly reason: "paused" | "daily_limit") {
		super(message);
		this.name = "SendingRefusedError";
	}
}

export type SendPauseState = {
	paused: boolean;
	/** `manual` (CG_SEND_PAUSE=on), the automatic reason, or null. */
	reason: "manual" | "bounces" | "complaints" | "bounces_and_complaints" | null;
};

function actionFor(kind: DeliveryEventKind): string {
	return kind === "bounce" ? BOUNCE_ACTION : COMPLAINT_ACTION;
}

async function countEvents(env: CloudflareEnv, action: string, since: Date, userId?: string): Promise<number> {
	const db = getDb(env);
	const [row] = await db
		.select({ total: count() })
		.from(auditLogs)
		.where(and(
			eq(auditLogs.action, action),
			gte(auditLogs.createdAt, since),
			...(userId ? [eq(auditLogs.actorUserId, userId)] : []),
		));
	return Number(row?.total ?? 0);
}

/** Sends already made today, for the whole installation and for one account. */
export async function getDailySendUsage(env: CloudflareEnv, userId: string, now = new Date()): Promise<{ company: number; user: number }> {
	const since = startOfUtcDay(now);
	const [company, user] = await Promise.all([
		countEvents(env, SEND_ACTION, since),
		countEvents(env, SEND_ACTION, since, userId),
	]);
	return { company, user };
}

/**
 * The refusal for one more send, or null when it fits the day's allowance. `sendEmail`
 * checks this before queueing and `deliverEmail` checks it again, so a scheduled send
 * that would cross the limit is refused at delivery too. A check-then-send race can let
 * a little over the limit through; the limit is a guardrail, not billing.
 */
export async function getSendLimitFailure(env: CloudflareEnv, userId: string, now = new Date(), config = getSendLimitConfig()): Promise<string | null> {
	if (config.companyDaily === null && config.userDaily === null) return null;
	const usage = await getDailySendUsage(env, userId, now);
	if (config.companyDaily !== null && usage.company >= config.companyDaily) return SEND_COMPANY_LIMIT_ERROR;
	if (config.userDaily !== null && usage.user >= config.userDaily) return SEND_DAILY_LIMIT_ERROR;
	return null;
}

/** Counts in the deliverability window, for the rates and for the admin status. */
export async function getDeliverabilityCounts(env: CloudflareEnv, now = new Date(), config = getSendLimitConfig()): Promise<DeliverabilityCounts> {
	const since = startOfRateWindow(now, config.windowHours);
	const [sent, bounces, complaints] = await Promise.all([
		countEvents(env, SEND_ACTION, since),
		countEvents(env, BOUNCE_ACTION, since),
		countEvents(env, COMPLAINT_ACTION, since),
	]);
	return { sent, bounces, complaints };
}

/**
 * Records a provider outcome. A `sent` event is not recorded here: `deliverEmail` already
 * writes the `email.send` audit row on success. Kept as a small separate write so a
 * provider webhook and an inline provider error share one path.
 */
export async function recordDeliveryEvent(
	env: CloudflareEnv,
	input: { userId: string; kind: DeliveryEventKind; messageId?: string | null; providerMessageId?: string | null; error?: string },
): Promise<void> {
	await getDb(env).insert(auditLogs).values({
		id: newId("aud"),
		actorUserId: input.userId,
		messageId: input.messageId ?? null,
		action: actionFor(input.kind),
		metadata: JSON.stringify({
			providerMessageId: input.providerMessageId ?? null,
			...(input.error ? { error: input.error } : {}),
		}),
	});
}

function parseReason(value: string | null): SendPauseState["reason"] {
	if (value === "bounces" || value === "complaints" || value === "bounces_and_complaints") return value;
	return "bounces_and_complaints";
}

/**
 * Whether sending is paused, and why. `CG_SEND_PAUSE=on` is the operator's manual pause
 * and `off` is the operator's unpause, which overrides a latched automatic pause without
 * changing it. In `auto` mode the latch is one directly addressed `app_settings` row, so
 * this read is a primary-key lookup and never scans the audit history.
 */
export async function getSendPauseState(env: CloudflareEnv, config = getSendLimitConfig()): Promise<SendPauseState> {
	if (config.pauseMode === "on") return { paused: true, reason: "manual" };
	if (config.pauseMode === "off") return { paused: false, reason: null };
	const [row] = await getDb(env)
		.select({ pausedAt: appSettings.sendPausedAt, reason: appSettings.sendPauseReason })
		.from(appSettings)
		.where(eq(appSettings.id, APP_SETTINGS_ID))
		.limit(1);
	return row?.pausedAt ? { paused: true, reason: parseReason(row.reason) } : { paused: false, reason: null };
}

/**
 * Whether the primary admin's Resume control can do anything. A manual pause comes from
 * `CG_SEND_PAUSE=on`, which clearing the database latch cannot undo, so the operator has
 * to change the environment instead.
 */
export function canResumeSendPause(state: SendPauseState, isPrimaryAdmin: boolean): boolean {
	return isPrimaryAdmin && state.reason !== "manual";
}

/** Latches an automatic pause when the window's rates cross a threshold. Idempotent. */
export async function maybeAutoPause(env: CloudflareEnv, now = new Date(), config = getSendLimitConfig()): Promise<PauseDecision> {
	if (config.pauseMode !== "auto") return { paused: false, reason: null };
	if ((await getSendPauseState(env, config)).paused) return { paused: true, reason: null };
	const counts = await getDeliverabilityCounts(env, now, config);
	const decision = evaluateDeliverability(counts, config);
	if (!decision.paused) return decision;
	const pausedAt = new Date();
	await getDb(env)
		.insert(appSettings)
		.values({ id: APP_SETTINGS_ID, sendPausedAt: pausedAt, sendPauseReason: decision.reason, updatedAt: pausedAt })
		.onConflictDoUpdate({
			target: appSettings.id,
			set: { sendPausedAt: pausedAt, sendPauseReason: decision.reason, updatedAt: pausedAt },
		});
	return decision;
}

/** Removes the latched automatic pause so sending resumes at once. */
export async function clearSendPause(env: CloudflareEnv): Promise<void> {
	await getDb(env)
		.update(appSettings)
		.set({ sendPausedAt: null, sendPauseReason: null, updatedAt: new Date() })
		.where(eq(appSettings.id, APP_SETTINGS_ID));
}

/**
 * Throws for a send that must not go out: the instance is paused, or this account (or the
 * installation) has used the day's allowance. `sendEmail` and `deliverEmail` call it.
 */
export async function assertSendingAllowed(env: CloudflareEnv, userId: string, now = new Date()): Promise<void> {
	const config = getSendLimitConfig();
	if ((await getSendPauseState(env, config)).paused) throw new SendingRefusedError(SEND_PAUSED_ERROR, "paused");
	const failure = await getSendLimitFailure(env, userId, now, config);
	if (failure) throw new SendingRefusedError(failure, "daily_limit");
}

export type SendLimitStatus = SendPauseState & {
	limits: Pick<SendLimitConfig, "companyDaily" | "userDaily" | "bouncePercent" | "complaintPercent" | "windowHours" | "minSample" | "pauseMode">;
	today: { company: number; user: number };
	window: DeliverabilityCounts;
};

/** Everything the notice and the manager's endpoint show. Read-only. */
export async function getSendLimitStatus(env: CloudflareEnv, userId: string, now = new Date()): Promise<SendLimitStatus> {
	const config = getSendLimitConfig();
	const [pause, today, window] = await Promise.all([
		getSendPauseState(env, config),
		getDailySendUsage(env, userId, now),
		getDeliverabilityCounts(env, now, config),
	]);
	return {
		...pause,
		limits: {
			companyDaily: config.companyDaily,
			userDaily: config.userDaily,
			bouncePercent: config.bouncePercent,
			complaintPercent: config.complaintPercent,
			windowHours: config.windowHours,
			minSample: config.minSample,
			pauseMode: config.pauseMode,
		},
		today,
		window,
	};
}
