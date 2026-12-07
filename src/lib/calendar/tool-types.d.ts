import type { SessionUser } from "@/lib/auth/types";
import type { OrganizeActor } from "@/lib/organize/types";

export type CalendarToolContext = {
	env: CloudflareEnv;
	user: SessionUser;
	timeZone?: string;
	/** Set only by the in-app confirmation endpoint after the signed-in user approved this exact change. */
	confirmed?: boolean;
	/** CraftGenie fork (#28): the assistant's mailbox; invitations go out from it. */
	mailboxId?: string;
	/** CraftGenie fork (#28): the mailboxes an MCP key was given; invitations go out from one of them. */
	mailboxIds?: string[];
	/** False for an MCP key without mcp:request-send: it cannot propose invitations. */
	canSendInvitations?: boolean;
	actor?: OrganizeActor;
};
export type CalendarToolName = "get_schedule" | "search_events" | "get_event" | "create_event" | "update_events" | "delete_events" | "find_free_time" | "get_calendars";
