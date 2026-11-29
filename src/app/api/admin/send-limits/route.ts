import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { canResumeSendPause, clearSendPause, getSendLimitStatus } from "@/lib/send-limits/service";

/** CraftGenie fork (P1 item 6): the administrator's view of sending limits and the pause. */
export async function GET(request: Request) {
	const env = getEnv();
	const access = await requireSessionUser(env, request);
	if (access.error) return access.error;
	const user = access.user!;
	if (!isPrimaryAdmin(user)) return NextResponse.json({ error: "Only the primary admin can view sending limits" }, { status: 403 });
	const status = await getSendLimitStatus(env, user.id);
	return NextResponse.json({ ...status, canResume: canResumeSendPause(status, true) }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Resumes sending after an automatic pause. The operator can also do this from outside
 * with `CG_SEND_PAUSE=off`, which overrides the latch without touching the database; this
 * endpoint clears the latch itself so normal automatic protection returns afterwards.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const access = await requireSessionUser(env, request);
	if (access.error) return access.error;
	const user = access.user!;
	if (!isPrimaryAdmin(user)) return NextResponse.json({ error: "Only the primary admin can resume sending" }, { status: 403 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	await clearSendPause(env);
	return NextResponse.json({ ok: true });
}
