import type { SendLimitConfig } from "./config";

/** Delivery outcomes in the window, counted from the audit log. */
export type DeliverabilityCounts = {
	/** Sends the provider accepted (the existing `email.send` audit row). */
	sent: number;
	/** Sends the provider refused (an `email.bounce` audit row). */
	bounces: number;
	/** Recipients who marked a message as spam (`email.complaint`). */
	complaints: number;
};

export type DeliverabilityRates = DeliverabilityCounts & {
	/** Bounces as a percentage of all attempts (accepted plus refused). */
	bouncePercent: number;
	/** Complaints as a percentage of accepted sends. */
	complaintPercent: number;
};

export type PauseDecision = {
	paused: boolean;
	/** `bounces` or `complaints` when paused, otherwise null. */
	reason: "bounces" | "complaints" | "bounces_and_complaints" | null;
};

function percentage(part: number, total: number): number {
	return total > 0 ? (part / total) * 100 : 0;
}

export function computeDeliverabilityRates(counts: DeliverabilityCounts): DeliverabilityRates {
	const attempts = counts.sent + counts.bounces;
	return {
		...counts,
		bouncePercent: percentage(counts.bounces, attempts),
		complaintPercent: percentage(counts.complaints, counts.sent),
	};
}

/**
 * The pause decision for one window. The minimum sample keeps one bounced test message
 * from pausing a new instance, and an unset or zero threshold never pauses on that signal.
 * A rate exactly at the threshold pauses, matching "auto-pause at 5%".
 */
export function evaluateDeliverability(counts: DeliverabilityCounts, config: SendLimitConfig): PauseDecision {
	const attempts = counts.sent + counts.bounces;
	if (attempts < config.minSample) return { paused: false, reason: null };
	const rates = computeDeliverabilityRates(counts);
	const bounces = config.bouncePercent > 0 && rates.bouncePercent >= config.bouncePercent;
	const complaints = config.complaintPercent > 0 && rates.complaintPercent >= config.complaintPercent;
	if (bounces && complaints) return { paused: true, reason: "bounces_and_complaints" };
	if (bounces) return { paused: true, reason: "bounces" };
	if (complaints) return { paused: true, reason: "complaints" };
	return { paused: false, reason: null };
}
