/**
 * MCP scopes of the other apps' tools (CraftGenie fork, #28): read and write apart, and none given
 * unless ticked when the key is created. See src/lib/assistant-apps/.
 */
export const APP_MCP_SCOPES = ["mcp:booking-read", "mcp:booking-write", "mcp:contacts-read", "mcp:contacts-write", "mcp:drive-read", "mcp:drive-write"] as const;

export type AppMcpScope = (typeof APP_MCP_SCOPES)[number];

/**
 * Calendar, Booking and reading Drive belong to the user, not to a mailbox, so a key with only those
 * needs none. Saving to Drive takes attachments from a mailbox's mail, so it does.
 */
export function mcpScopeNeedsMailbox(scope: string): boolean {
	return !/^mcp:(calendar-|booking-|drive-read$)/.test(scope);
}
