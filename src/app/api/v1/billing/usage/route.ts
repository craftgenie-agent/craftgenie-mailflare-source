import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { authenticateApiKeyValue, hasScope } from "@/lib/api/key-auth";
import { getBillingUsage } from "@/lib/billing/usage";

/**
 * CraftGenie fork: the manager's read-only billing view. An admin API key with the
 * `billing:read` scope returns the enabled accounts (billable seats), storage used per
 * account from the stored counter, the seat limit and the suspended state. It keeps
 * answering while `CG_SUSPENDED=on`, unlike every other API key use, so the manager can
 * see the state it must restore.
 */
export async function GET(request: Request) {
	const env = getEnv();
	const authorization = request.headers.get("authorization") ?? "";
	const key = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
	// Key auth without the session helpers, so the route stays testable and framework-free.
	const auth = key ? await authenticateApiKeyValue(env, key, { allowSuspended: true }) : null;
	if (!auth || auth.user.role !== "admin" || !hasScope(auth.scopes, "billing:read")) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}
	return NextResponse.json(await getBillingUsage(env));
}
