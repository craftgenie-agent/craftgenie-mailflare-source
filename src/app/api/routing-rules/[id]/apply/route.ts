import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { previewRuleApplication, startRuleApplication } from "@/lib/rules/apply-existing";
import { labelErrorResponse } from "@/app/api/labels/utils";
import type { RoutingRuleRouteParams } from "../types";

/** How many existing messages the rule matches, and its latest "apply to existing" run. */
export async function GET(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const result = await previewRuleApplication(getDb(env), user, id);
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ count: result.count, job: result.job });
}

/** Starts a background run of the rule over the mailbox's existing mail. */
export async function POST(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const result = await startRuleApplication(env, user, id);
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ job: result.job }, { status: 202 });
}
