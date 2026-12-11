import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { requireUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { routingRuleSchema } from "@/lib/validators";
import { deleteMailboxRule, updateMailboxRule } from "@/lib/rules/mailbox-rules";
import type { RoutingRuleRouteParams } from "./types";

// CraftGenie fork (#7): the checks and writes live in src/lib/rules/mailbox-rules.ts, shared with the agent tools.
export async function PATCH(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const parsed = routingRuleSchema.safeParse(await request.json());
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	const result = await updateMailboxRule(getDb(env), user, id, parsed.data);
	if (!result.ok) {
		return NextResponse.json({ error: result.error }, { status: result.status });
	}
	return NextResponse.json({ ok: true });
}

export async function DELETE(request: Request, { params }: RoutingRuleRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	const result = await deleteMailboxRule(getDb(env), user, id);
	if (!result.ok) {
		return NextResponse.json({ error: result.error }, { status: result.status });
	}
	return NextResponse.json({ ok: true });
}
