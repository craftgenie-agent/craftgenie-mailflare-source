import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { requireUser } from "@/lib/auth/cookies";
import { routingRuleSchema } from "@/lib/validators";
import { createMailboxRule, listMailboxRules } from "@/lib/rules/mailbox-rules";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	if (!mailboxId) {
		return NextResponse.json({ rules: [] });
	}

	const rows = await listMailboxRules(getDb(env), user, mailboxId);
	if (!rows) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}
	return NextResponse.json({ rules: rows });
}

export async function POST(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const parsed = routingRuleSchema.safeParse(await request.json());
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	// CraftGenie fork (#7): the checks and insert live in src/lib/rules/mailbox-rules.ts, shared with the agent tools.
	const result = await createMailboxRule(getDb(env), user, parsed.data);
	if (!result.ok) {
		return NextResponse.json({ error: result.error }, { status: result.status });
	}
	return NextResponse.json({ id: result.rule.id, ...parsed.data, ...result.extras });
}
