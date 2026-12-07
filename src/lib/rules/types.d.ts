export type RuleApplyJobMessage = { kind: "rules.apply"; jobId: string };

export type RuleJobSummary = {
	id: string;
	ruleId: string;
	mailboxId: string;
	status: "queued" | "running" | "completed" | "failed" | "cancelled";
	/** Matching messages counted when the run was requested. */
	total: number;
	/** Matching messages handled so far. */
	processed: number;
	/** Messages the run actually changed (some may already have had the label, star or read state). */
	changed: number;
	error: string | null;
	createdAt: string;
	finishedAt: string | null;
};

export type RulePreviewResult = { ok: true; count: number; job: RuleJobSummary | null } | { ok: false; error: "not_found" | "unsupported" };

export type RuleStartResult = { ok: true; job: RuleJobSummary } | { ok: false; error: "not_found" | "unsupported" | "already_running" };

export type RuleMessageInput = {
	fromAddr: string;
	toAddr: string;
	subject: string | null;
	textBody?: string | null;
	htmlBody?: string | null;
	snippet?: string | null;
};

/** Outcome of creating or changing a mailbox rule (CraftGenie fork, #7); `status` is the HTTP status for errors. */
export type MailboxRuleResult =
	| { ok: true; rule: typeof import("@/db/schema").routingRules.$inferSelect; extras: import("./rule-actions").RuleExtras }
	| { ok: false; error: string; status: number };

/** How many existing messages a rule matches, and the newest of them (CraftGenie fork, #7). */
export type RuleMatchSummary = {
	count: number;
	sample: { id: string; subject: string; from: string; receivedAt: string }[];
};
