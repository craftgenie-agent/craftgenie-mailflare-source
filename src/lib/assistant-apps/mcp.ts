import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { McpPrincipal } from "@/lib/mcp/types";
import { absoluteReviewUrl, mcpKeyActor } from "@/lib/organize/mcp";
import { APP_TOOLS, appEnabledFor, appToolScope, invalidInputMessage, runAppTool } from "./registry";

function output(value: unknown, isError = false) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError };
}

/** Contact names, booking notes and file names come from third parties; say so in the data. */
function untrusted(value: unknown) {
	return value && typeof value === "object" && !Array.isArray(value) ? { contentTrust: "untrusted_third_party_content", ...value } : value;
}

/**
 * Registers the Booking, Contacts and Drive tools (CraftGenie fork, #28) on a mail MCP key's server.
 * Each call needs its app's scope (`mcp:<app>-read` or `-write`), and a mailbox tool one of the
 * key's mailboxes; the tool then checks the key owner's current access. Review URLs are absolute.
 */
export function registerAppMcpTools(server: McpServer, env: CloudflareEnv, principal: McpPrincipal, baseUrl: string) {
	const actor = mcpKeyActor(env, principal);
	const origin = new URL(env.APP_URL || baseUrl).origin;
	for (const tool of APP_TOOLS) {
		if (!appEnabledFor(principal.user, tool.app)) continue;
		const inputSchema = tool.mailbox ? z.object({ mailboxId: z.string().min(1), ...tool.schema.shape }) : tool.schema;
		server.registerTool(tool.name, {
			description: tool.description,
			inputSchema,
			annotations: { readOnlyHint: tool.access === "read", destructiveHint: false, openWorldHint: false },
		}, async (args: Record<string, unknown>) => {
			const mailboxId = typeof args.mailboxId === "string" ? args.mailboxId : null;
			if (!principal.scopes.includes(appToolScope(tool)) || (tool.mailbox && (!mailboxId || !principal.mailboxIds.includes(mailboxId)))) return output({ error: "Permission denied" }, true);
			console.info(JSON.stringify({ audit: "mcp", tool: tool.name, userId: principal.user.id, mailboxId: tool.mailbox ? mailboxId : undefined }));
			try {
				const input = Object.fromEntries(Object.entries(args).filter(([key]) => !tool.mailbox || key !== "mailboxId"));
				const result = await runAppTool({ env, user: principal.user, mailboxId: tool.mailbox ? mailboxId : null, actor: await actor(), origin }, tool, input);
				return output(untrusted(absoluteReviewUrl(env, baseUrl, result)));
			} catch (error) {
				return output({ error: invalidInputMessage(error) }, true);
			}
		});
	}
}
