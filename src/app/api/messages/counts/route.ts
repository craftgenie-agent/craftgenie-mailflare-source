import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMailboxAccessLevel, listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { readMessageCounts, type MessageCountsScope } from "@/lib/messages/counts-service";

/**
 * Folder and mailbox counts for the nav. Reads the stored counters (CraftGenie fork), so the cost is
 * O(folders) whatever the mailbox size; the scheduled count stays a small query over queued sends.
 */
export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	const db = getDb(env);

	let scope: MessageCountsScope;
	if (mailboxId) {
		const access = await getMailboxAccessLevel(db, user, mailboxId);
		if (!access?.canRead) {
			return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
		}
		scope = { kind: "mailbox", mailboxId };
	} else {
		const accessibleMailboxIds = await listAccessibleMailboxIds(db, user);
		scope = accessibleMailboxIds.length > 0
			? { kind: "mailboxes", mailboxIds: accessibleMailboxIds }
			: { kind: "user", userId: user.id };
	}

	const counts = await readMessageCounts(db, scope);
	return NextResponse.json({ counts });
}
