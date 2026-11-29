import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { ACCOUNTS_COOKIE, rememberLogin } from "@/lib/auth/accounts";
import { createSession, SESSION_COOKIE } from "@/lib/auth/session";
import { recordAuthActivity } from "@/lib/auth/activity";
import type { AuthActivityAction } from "@/lib/auth/activity-types";
import { isInstanceSuspended, signInSuspensionError } from "@/lib/billing/suspension";
import { authError } from "@/lib/http/auth-error";
import { PASSKEY_NUDGE_COOKIE, PASSKEY_NUDGE_COOKIE_MAX_AGE } from "@/lib/auth/webauthn/nudge-utils";

/**
 * The one place a verified sign-in turns into a session: cookie, Bearer token
 * for the client, account switcher entry, and audit log.
 */
export async function completeLogin(
	env: CloudflareEnv,
	request: Request,
	userId: string,
	options: { activity?: AuthActivityAction; body?: Record<string, unknown>; passkeyNudge?: boolean } = {},
): Promise<NextResponse> {
	// CraftGenie fork: a suspended instance refuses sign-in before a session exists, except
	// for the primary admin, who lands on the billing notice page.
	let redirect = "/inbox";
	if (isInstanceSuspended()) {
		const [user] = await getDb(env)
			.select({ role: users.role, isPrimaryAdmin: users.isPrimaryAdmin })
			.from(users)
			.where(eq(users.id, userId))
			.limit(1);
		if (signInSuspensionError(user)) return authError("account_suspended", 403);
		redirect = "/billing";
	}
	const token = await createSession(env, userId);
	await recordAuthActivity(env, { action: options.activity ?? "auth.login", userId, request });
	const response = NextResponse.json({
		ok: true,
		token,
		redirect,
		...options.body,
	});
	response.headers.set("Cache-Control", "no-store");
	response.cookies.set(SESSION_COOKIE, token, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge: 60 * 60 * 24 * 30,
	});
	const accountsJar = await cookies();
	await rememberLogin(env, response, accountsJar.get(ACCOUNTS_COOKIE)?.value, token, accountsJar.get(SESSION_COOKIE)?.value);
	// One-shot marker for the gentle post-sign-in prompt. It is readable by the
	// client on purpose: the prompt component removes it immediately, so the
	// prompt cannot appear twice for the same sign-in. A sign-in that must not
	// show the prompt expires any marker left by an earlier account or session.
	response.cookies.set(PASSKEY_NUDGE_COOKIE, options.passkeyNudge ? "1" : "", {
		httpOnly: false,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge: options.passkeyNudge ? PASSKEY_NUDGE_COOKIE_MAX_AGE : 0,
	});
	return response;
}
