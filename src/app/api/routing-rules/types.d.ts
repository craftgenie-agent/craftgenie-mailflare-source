export type RuleTarget = {
	action: "store" | "forward" | "spam" | "trash" | "archive";
	folderId: string | null;
	forwardTo: string | null;
	keepCopy: boolean;
};
