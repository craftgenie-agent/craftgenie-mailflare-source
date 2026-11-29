import { and, eq, inArray } from "drizzle-orm";
import { labels, mailboxes, messageLabels } from "@/db/schema";
import { labelNameFromKeyword, labelNameKey } from "@/lib/labels/labels-utils";
import { attachLabelsToMessage, chunks } from "@/lib/labels/service";
import type { JmapContext } from "./types";

/**
 * Labels as JMAP keywords (CraftGenie fork, #6): `$label:<name>` (see labelKeyword). Email/set
 * may add or remove them like any keyword; names that are not a label of the mailbox owner are
 * ignored, as other unknown keywords are.
 */
export type LabelKeywordPatch = { replace?: string[]; add: string[]; remove: string[] };

function unescapeJsonPointer(token: string): string {
	return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

/** The label names a patch sets, adds or removes; null when it touches no label keyword. */
export function labelKeywordPatch(patch: Record<string, unknown>): LabelKeywordPatch | null {
	const result: LabelKeywordPatch = { add: [], remove: [] };
	let touched = false;
	if (patch.keywords && typeof patch.keywords === "object") {
		touched = true;
		result.replace = Object.entries(patch.keywords as Record<string, unknown>)
			.filter(([, value]) => !!value)
			.map(([keyword]) => labelNameFromKeyword(keyword))
			.filter((name): name is string => !!name);
	}
	for (const [key, value] of Object.entries(patch)) {
		if (!key.startsWith("keywords/")) continue;
		const name = labelNameFromKeyword(unescapeJsonPointer(key.slice("keywords/".length)));
		if (!name) continue;
		touched = true;
		(value ? result.add : result.remove).push(name);
	}
	return touched ? result : null;
}

/** Applies a label keyword patch to one message the caller may already write. */
export async function applyLabelKeywordPatch(ctx: JmapContext, message: { id: string; mailboxId: string }, patch: LabelKeywordPatch): Promise<void> {
	const [mailbox] = await ctx.db.select({ userId: mailboxes.userId }).from(mailboxes).where(eq(mailboxes.id, message.mailboxId)).limit(1);
	if (!mailbox) return;
	const owned = await ctx.db.select({ id: labels.id, name: labels.name }).from(labels).where(eq(labels.userId, mailbox.userId));
	const idsFor = (names: string[]) => {
		const keys = new Set(names.map(labelNameKey));
		return owned.filter((label) => keys.has(labelNameKey(label.name))).map((label) => label.id);
	};
	const current = (await ctx.db.select({ labelId: messageLabels.labelId }).from(messageLabels).where(eq(messageLabels.messageId, message.id))).map((row) => row.labelId);
	const wanted = new Set(patch.replace ? idsFor(patch.replace) : current);
	for (const id of idsFor(patch.add)) wanted.add(id);
	for (const id of idsFor(patch.remove)) wanted.delete(id);
	const removed = current.filter((id) => !wanted.has(id));
	await attachLabelsToMessage(ctx.db, message.id, [...wanted].filter((id) => !current.includes(id)));
	// D1 binds at most 100 parameters, so removals go in chunks.
	for (const ids of chunks(removed)) await ctx.db.delete(messageLabels).where(and(eq(messageLabels.messageId, message.id), inArray(messageLabels.labelId, ids)));
}
