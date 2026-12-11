import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { labels } from "@/db/schema";
import type { routingRules } from "@/db/schema";
import type { routingRuleSchema } from "@/lib/validators";
import type { z } from "zod";

type RuleRow = typeof routingRules.$inferSelect;
export type RuleExtras = { labelId: string | null; markRead: boolean; markStarred: boolean };

/**
 * CraftGenie fork (#6): the label, star and read actions of a mailbox rule. Fields left out
 * keep the stored rule's values, so clients that predate them do not clear them. The label must
 * belong to the mailbox's owner, the only labels its mail can carry. Forwarding rules act before
 * delivery and take none of these.
 */
export async function resolveRuleExtras(
	db: AppDatabase,
	mailboxOwnerId: string,
	input: z.infer<typeof routingRuleSchema>,
	target: { action: string; folderId: string | null },
	existing?: RuleRow,
): Promise<RuleExtras | { error: string; status: number }> {
	const extras: RuleExtras = {
		labelId: input.labelId === undefined ? existing?.labelId ?? null : input.labelId ?? null,
		markRead: input.markRead ?? existing?.markRead ?? false,
		markStarred: input.markStarred ?? existing?.markStarred ?? false,
	};
	const any = !!extras.labelId || extras.markRead || extras.markStarred;
	if (target.action === "forward") {
		if (any) return { error: "Forwarding rules cannot label, star or mark read", status: 400 };
		return extras;
	}
	if (target.action === "store" && !target.folderId && !any) return { error: "Choose what the rule does", status: 400 };
	if (extras.labelId) {
		const [label] = await db.select({ id: labels.id }).from(labels).where(and(eq(labels.id, extras.labelId), eq(labels.userId, mailboxOwnerId))).limit(1);
		if (!label) return { error: "Label not found", status: 404 };
	}
	return extras;
}
