import { createAuditLog } from "@/lib/mailboxes/audit";
import type { OrganizeActor } from "./types";

/** How the audit log names who made a change: "assistant" or "MCP key <name>". */
export function actorLabel(actor: OrganizeActor): string {
	return actor.kind === "assistant" ? "assistant" : `MCP key ${actor.keyName}`;
}

/**
 * One audit row per change made through the organize tools (CraftGenie fork, #7). `by` names the
 * assistant or MCP key; for an approved change `approvedBy` is the user who approved it.
 */
export async function recordOrganizeAudit(
	env: CloudflareEnv,
	input: { userId: string; mailboxId: string | null; action: string; by: string; details?: Record<string, unknown> },
): Promise<void> {
	await createAuditLog(env, {
		actorUserId: input.userId,
		mailboxId: input.mailboxId,
		action: input.action,
		metadata: { by: input.by, ...input.details },
	});
}
