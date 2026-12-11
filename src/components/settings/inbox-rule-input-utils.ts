import type { InboxRuleInput } from "./inbox-rules-types";

type RuleForm = Omit<InboxRuleInput, "forwardTo" | "keepCopy" | "labelId" | "markRead" | "markStarred"> & {
	forwardTo: string;
	keepCopy: boolean;
	labelId: string;
	markRead: boolean;
	markStarred: boolean;
};

/**
 * The request body for saving a mailbox rule from the dialog. The rule API keeps fields a client
 * leaves out (CraftGenie fork, #6), so a forwarding rule sends its label, star and read actions
 * cleared rather than omitted; otherwise turning a labelling rule into a forward would keep them
 * and be rejected.
 */
export function buildInboxRuleInput(form: RuleForm): InboxRuleInput {
	const { forwardTo, keepCopy, labelId, markRead, markStarred, ...rest } = form;
	if (rest.destination === "forward") {
		return { ...rest, forwardTo: forwardTo.trim(), keepCopy, labelId: null, markRead: false, markStarred: false };
	}
	return { ...rest, labelId: labelId || null, markRead, markStarred };
}
