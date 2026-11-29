import type { SessionUser } from "@/lib/auth/types";
import { APP_TOOLS, appEnabledFor, runAppTool } from "./registry";

/**
 * The app tools in the shape the assistant's model call takes (CraftGenie fork, #28), acting as
 * "assistant" in the mailbox the assistant is open on. Apps switched off for the user are left out.
 */
export function assistantAppTools(context: { env: CloudflareEnv; user: SessionUser; mailboxId: string; timeZone?: string }) {
	const toolContext = { env: context.env, user: context.user, mailboxId: context.mailboxId, timeZone: context.timeZone, actor: { kind: "assistant" as const } };
	return Object.fromEntries(APP_TOOLS.filter((tool) => appEnabledFor(context.user, tool.app)).map((tool) => [tool.name, {
		description: tool.description,
		inputSchema: tool.schema,
		execute: async (input: unknown) => runAppTool(toolContext, tool, input),
	}]));
}
