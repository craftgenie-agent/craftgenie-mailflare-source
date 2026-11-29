import { NextResponse } from "next/server";
import { assertAdmin } from "@/lib/auth/admin";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { runMessageCountsRecount } from "@/lib/messages/counts-recount";

/**
 * Compares every mailbox's stored folder counters with the live grouping and repairs differences
 * (CraftGenie fork). The same job runs nightly; this is the on-demand version for admins.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	try {
		assertAdmin(auth.user);
	} catch {
		return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	}
	return NextResponse.json(await runMessageCountsRecount(env));
}
