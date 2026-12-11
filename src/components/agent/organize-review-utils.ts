import type { TranslationKey } from "@/lib/i18n/types";

/**
 * What the review page says after an approval that did not do everything: a rule saved but not run,
 * invitations not delivered, or (any other app) the handler's `partial` message.
 */
export function approvalNotice(result: { applyError?: string; sendError?: string; partial?: string }): { key: TranslationKey; error: string } | null {
	if (result.applyError) return { key: "agent.organizeReview.notApplied", error: result.applyError };
	if (result.sendError) return { key: "agent.organizeReview.notSent", error: result.sendError };
	if (result.partial) return { key: "agent.organizeReview.partial", error: result.partial };
	return null;
}

/** The review page's heading for a request kind ("<app>.<change>"; CraftGenie fork, #7 and #28). */
export function reviewTitleKey(kind: string | undefined): TranslationKey {
	const app = kind?.split(".")[0];
	if (app === "calendar") return "agent.organizeReview.titleCalendar";
	if (app === "booking") return "agent.organizeReview.titleBooking";
	if (app === "contacts") return "agent.organizeReview.titleContacts";
	return "agent.organizeReview.title";
}
