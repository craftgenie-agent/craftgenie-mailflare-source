import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { canResumeSendPause, getSendLimitStatus } from "@/lib/send-limits/service";

/**
 * CraftGenie fork (P1 item 6): the sending state and today's usage for the signed-in user.
 * The notice reads this so it costs no query on pages nobody looks at; the primary admin's
 * extra flag shows the resume control.
 */
export async function GET(request: Request) {
	const env = getEnv();
	const access = await requireSessionUser(env, request);
	if (access.error) return access.error;
	const user = access.user!;
	const status = await getSendLimitStatus(env, user.id);
	return NextResponse.json({ ...status, canResume: canResumeSendPause(status, isPrimaryAdmin(user)) }, { headers: { "Cache-Control": "no-store" } });
}
