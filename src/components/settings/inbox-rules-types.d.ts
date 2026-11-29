export type RuleFolder = {
	id: string;
	name: string;
};

export type InboxRule = {
	id: string;
	pattern: string;
	matchField: "email" | "content" | "title";
	matchOperator: "contains" | "exact";
	matchValue: string;
	action: "store" | "forward" | "reject" | "spam" | "trash" | "archive";
	folderId: string | null;
	forwardTo: string | null;
	keepCopy: boolean;
	priority: number;
	/** CraftGenie fork (#6): actions besides the move. */
	labelId?: string | null;
	markRead?: boolean;
	markStarred?: boolean;
};

export type InboxRuleInput = {
	mailboxId: string;
	matchField: "email" | "content" | "title";
	matchOperator: "contains" | "exact";
	matchValue: string;
	destination: string;
	forwardTo?: string;
	keepCopy?: boolean;
	priority: number;
	labelId?: string | null;
	markRead?: boolean;
	markStarred?: boolean;
};

export type InboxRulesResponse = {
	rules: InboxRule[];
	error?: string;
};

export type RuleFoldersResponse = {
	folders: RuleFolder[];
	error?: string;
};
