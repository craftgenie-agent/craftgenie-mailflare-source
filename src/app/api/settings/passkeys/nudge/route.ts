import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { readJsonBody } from "@/lib/http/request";

/**
 * CraftGenie fork: "Not now" on the post-sign-in passkey prompt. The choice is
 * per account and hides the prompt for 30 days (see nudge-utils.ts).
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const body = await readJsonBody<{ action?: unknown }>(request, 4 * 1024).catch(() => null);
	if (body?.action !== "dismiss") {
		return NextResponse.json({ error: "invalid_request" }, { status: 400 });
	}
	await getDb(env)
		.update(users)
		.set({ passkeyNudgeDismissedAt: new Date() })
		.where(eq(users.id, auth.user.id));
	return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
