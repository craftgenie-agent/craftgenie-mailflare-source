import { eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getDb } from "@/db";
import { apiKeys } from "@/db/schema";
import type { McpPrincipal } from "@/lib/mcp/types";
import { ORGANIZE_SCOPE, ORGANIZE_TOOL_NAMES, organizeToolDescriptions, organizeToolSchemas, runOrganizeTool } from "./tools";
import type { OrganizeActor, OrganizeToolName } from "./types";

const READ_ONLY: ReadonlySet<OrganizeToolName> = new Set(["preview_rule", "get_organize_request"]);

function output(value: unknown, isError = false) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError };
}

/**
 * Registers the organize tools (CraftGenie fork, #7) on a mail MCP key's server. Every call needs
 * the `mcp:organize-settings` scope and a mailbox the key was given; the tool itself then checks
 * the key owner's current access. A pending change's reviewUrl is made absolute, as request_send's.
 */
/** The key as the audit log and approval page name it ("MCP key <name>"); its name is read once per server. */
export function mcpKeyActor(env: CloudflareEnv, principal: McpPrincipal): () => Promise<OrganizeActor> {
	let keyName: Promise<string> | null = null;
	return async () => ({ kind: "mcp", keyId: principal.keyId, keyName: await (keyName ??= getDb(env).select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, principal.keyId)).limit(1).then(([row]) => row?.name ?? principal.keyId)) });
}

/** A pending result's reviewUrl made absolute, so an MCP client can hand it to the user. */
export function absoluteReviewUrl(env: CloudflareEnv, baseUrl: string, result: unknown): unknown {
	if (result && typeof result === "object" && typeof (result as { reviewUrl?: unknown }).reviewUrl === "string") {
		const pending = result as { reviewUrl: string };
		return { ...pending, reviewUrl: new URL(pending.reviewUrl, env.APP_URL || baseUrl).toString() };
	}
	return result;
}

export function registerOrganizeMcpTools(server: McpServer, env: CloudflareEnv, principal: McpPrincipal, baseUrl: string) {
	const actor = mcpKeyActor(env, principal);
	for (const name of ORGANIZE_TOOL_NAMES) {
		server.registerTool(name, {
			description: organizeToolDescriptions[name],
			inputSchema: z.object({ mailboxId: z.string().min(1), ...organizeToolSchemas[name].shape }),
			annotations: { readOnlyHint: READ_ONLY.has(name), destructiveHint: false, openWorldHint: false },
		}, async (args: { mailboxId: string } & Record<string, unknown>) => {
			if (!principal.scopes.includes(ORGANIZE_SCOPE) || !principal.mailboxIds.includes(args.mailboxId)) return output({ error: "Permission denied" }, true);
			console.info(JSON.stringify({ audit: "mcp", tool: name, userId: principal.user.id, mailboxId: args.mailboxId }));
			try {
				const { mailboxId, ...input } = args;
				const result = await runOrganizeTool({ env, user: principal.user, mailboxId, actor: await actor() }, name, input);
				return output(absoluteReviewUrl(env, baseUrl, result));
			} catch (error) {
				return output({ error: error instanceof z.ZodError ? `Invalid input: ${error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}` : error instanceof Error ? error.message : "Tool failed" }, true);
			}
		});
	}
}
