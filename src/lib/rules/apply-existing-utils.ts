import { matchesRule } from "@/lib/email/routing";
import { splitEmailAddressList } from "@/lib/email/address";
import type { RuleApplyJobMessage, RuleMessageInput } from "./types";

/** Statuses "apply to existing mail" looks at: delivered mail the user has not thrown away. */
export const RULE_APPLY_STATUSES = ["received", "archived"] as const;

export function isRuleApplyJobMessage(payload: unknown): payload is RuleApplyJobMessage {
	return (
		typeof payload === "object" &&
		payload !== null &&
		(payload as { kind?: unknown }).kind === "rules.apply" &&
		typeof (payload as { jobId?: unknown }).jobId === "string"
	);
}

type MatchableRule = Parameters<typeof matchesRule>[0];

/**
 * Whether a stored message matches a mailbox rule, as it would have on delivery. Delivery
 * matched the envelope recipient; a stored message only has its To header, so each address
 * in it is tried. Content is the same text the delivery pipeline matched (bodies and snippet).
 */
export function storedMessageMatchesRule(rule: MatchableRule, message: RuleMessageInput): boolean {
	const content = [message.textBody, message.htmlBody, message.snippet].filter(Boolean).join(" ");
	const recipients = splitEmailAddressList(message.toAddr);
	return (recipients.length ? recipients : [message.toAddr]).some((toAddress) =>
		matchesRule(rule, { toAddress, fromAddress: message.fromAddr, subject: message.subject, content }),
	);
}
