import type { SessionUser } from "@/lib/auth/types";
import type { BookingEventInput } from "@/lib/booking/types";

/** Who asked for a change: the built-in assistant, or an MCP key (by name, for the audit log). */
export type OrganizeActor = { kind: "assistant" } | { kind: "mcp"; keyId: string; keyName: string };

export type OrganizeToolContext = {
	env: CloudflareEnv;
	user: SessionUser;
	/** The mailbox the assistant is open on, or the one the MCP call named. */
	mailboxId: string;
	actor: OrganizeActor;
};

export type OrganizeToolName =
	| "manage_labels"
	| "manage_folders"
	| "manage_rules"
	| "label_emails"
	| "move_emails_to_folder"
	| "preview_rule"
	| "apply_rule_to_existing"
	| "get_organize_request";

export type RuleMatchField = "email" | "title" | "content";
export type RuleMatchOperator = "contains" | "exact";
export type RuleDestination = "keep" | "archive" | "spam" | "trash" | "folder";

/**
 * A mailbox rule as the tools describe it. A folder or label named but not yet existing
 * (`folderId`/`labelId` null, name set) is created when the user approves the rule.
 */
export type RuleDefinition = {
	matchField: RuleMatchField;
	matchOperator: RuleMatchOperator;
	matchValue: string;
	destination: RuleDestination;
	folderId: string | null;
	folderName: string | null;
	labelId: string | null;
	labelName: string | null;
	markRead: boolean;
	markStarred: boolean;
	priority: number;
};

export type OrganizeRequestKind =
	| "rule.create"
	| "rule.update"
	| "rule.enable"
	| "rule.disable"
	| "rule.delete"
	| "rule.apply"
	| "label.delete"
	| "folder.delete"
	// CraftGenie fork (#28): calendar changes that email invitations (src/lib/calendar/invitations.ts).
	| "calendar.create"
	| "calendar.update"
	| "booking.update"
	| "contacts.save";

export type OrganizeRequestPayload = {
	ruleId?: string;
	rule?: RuleDefinition;
	applyToExisting?: boolean;
	/** The rule as it was when the change was requested; approval refuses if it changed since. */
	fingerprint?: string;
	labelId?: string;
	folderId?: string;
	/** A calendar change with invitations: the tool, its input, the sender and, for updates, each event as it was. */
	calendar?: { tool: "create_event" | "update_events"; input: Record<string, unknown>; from: string; fingerprint?: Record<string, string> };
	/** A booking page's new settings, and the page as it was when the change was proposed. */
	booking?: { eventId: string; input: BookingEventInput; fingerprint: string };
	/** Contacts to add or rename in the mailbox owner's contacts. */
	contacts?: { address: string; displayName: string | null }[];
};

/**
 * Approves a request of another app (CraftGenie fork, #28): checks that app's own access, makes the
 * change and audits it. `partial` is set when the change was made but part of it did not happen.
 */
export type AppRequestHandler = (
	env: CloudflareEnv,
	user: SessionUser,
	row: { id: string; kind: string; mailboxId: string | null },
	payload: OrganizeRequestPayload,
	audit: (action: string, details?: Record<string, unknown>) => Promise<void>,
) => Promise<{ result: Record<string, unknown>; partial: string | null }>;

export type PendingOrganizeResult = {
	status: "pending_approval";
	requestId: string;
	reviewUrl: string;
	summary: string;
	matchCount: number | null;
	expiresAt: string;
	message: string;
};
