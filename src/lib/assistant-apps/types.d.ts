import type { z } from "zod";
import type { SessionUser } from "@/lib/auth/types";
import type { OrganizeActor } from "@/lib/organize/types";

export type AssistantApp = "booking" | "contacts" | "drive";

export type AppToolContext = {
	env: CloudflareEnv;
	user: SessionUser;
	/** The assistant's mailbox, or the one an MCP call named; null for a mailbox-less MCP key. */
	mailboxId: string | null;
	actor: OrganizeActor;
	timeZone?: string;
	/** Where in-app links point; the assistant keeps them relative, MCP makes them absolute. */
	origin?: string;
};

/**
 * One tool of another app (CraftGenie fork, #28), defined once for the assistant and MCP. Its MCP
 * scope is `mcp:<app>-<access>`; a `mailbox` tool works in one mailbox (MCP: one of the key's).
 */
export type AppToolDefinition = {
	name: string;
	app: AssistantApp;
	access: "read" | "write";
	mailbox: boolean;
	description: string;
	schema: z.ZodObject<z.ZodRawShape>;
	run: (context: AppToolContext, input: never) => Promise<unknown>;
};
