import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { createLabel, listMailboxLabels, listVisibleLabels } from "@/lib/labels/service";
import { labelErrorResponse, readJson } from "./utils";

/** Labels the user can see; with `mailboxId`, the ones its messages can carry, with counts. */
export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const db = getDb(env);
	const mailboxId = new URL(request.url).searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ labels: await listVisibleLabels(db, user) });
	const labels = await listMailboxLabels(db, user, mailboxId);
	if (!labels) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	return NextResponse.json({ labels });
}

export async function POST(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const result = await createLabel(getDb(env), user, await readJson(request));
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ label: result.label }, { status: 201 });
}
