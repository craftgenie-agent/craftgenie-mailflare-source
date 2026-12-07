import type { RuleDestination, RuleMatchField, RuleMatchOperator } from "./types";

/**
 * Plain-language text for mailbox rules and pending changes (CraftGenie fork, #7): what the user
 * reads before approving. Pure, so the exact wording is tested.
 */

export type RuleDescriptionInput = {
	matchField: RuleMatchField;
	matchOperator?: RuleMatchOperator;
	matchValue: string;
	destination: RuleDestination;
	folderName?: string | null;
	labelName?: string | null;
	markRead?: boolean;
	markStarred?: boolean;
};

const FIELD_TEXT: Record<RuleMatchField, string> = {
	email: "the sender or recipient address",
	title: "the subject",
	content: "the message text",
};

/** Quotes a user- or model-supplied value so it reads as data, never as part of the sentence. */
export function quote(value: string): string {
	return JSON.stringify(value.replace(/\s+/g, " ").trim().slice(0, 200));
}

export function describeRuleCondition(rule: Pick<RuleDescriptionInput, "matchField" | "matchOperator" | "matchValue">): string {
	const verb = rule.matchOperator === "exact" ? "is" : "contains";
	return `When ${FIELD_TEXT[rule.matchField] ?? "the message"} ${verb} ${quote(rule.matchValue)}`;
}

export function describeRuleActions(rule: RuleDescriptionInput): string[] {
	const actions: string[] = [];
	if (rule.labelName) actions.push(`add the label ${quote(rule.labelName)}`);
	if (rule.destination === "archive") actions.push("archive it");
	else if (rule.destination === "spam") actions.push("move it to Spam");
	else if (rule.destination === "trash") actions.push("move it to Trash");
	else if (rule.destination === "folder") actions.push(`move it to the folder ${quote(rule.folderName ?? "?")}`);
	if (rule.markStarred) actions.push("star it");
	if (rule.markRead) actions.push("mark it read");
	return actions;
}

export function describeRule(rule: RuleDescriptionInput): string {
	const actions = describeRuleActions(rule);
	return `${describeRuleCondition(rule)}: ${actions.length ? actions.join(", ") : "do nothing"}.`;
}

export function describeMatchCount(count: number): string {
	return `${count} existing ${count === 1 ? "message" : "messages"}`;
}
