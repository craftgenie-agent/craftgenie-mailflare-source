import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMessageLabels, setMessageLabels } from "@/lib/labels/service";
import { labelErrorResponse, readJson, stringList } from "@/app/api/labels/utils";

export async function GET(request: Request, { params }: { params: Promise<{ messageId: string }> }) {
	const { messageId } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const labels = await getMessageLabels(getDb(env), user, messageId);
	if (!labels) return labelErrorResponse("not_found");
	return NextResponse.json({ labels });
}

/** Replaces the message's labels: `{ labelIds }`. Needs read access to the message, as starring does. */
export async function PUT(request: Request, { params }: { params: Promise<{ messageId: string }> }) {
	const { messageId } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const labelIds = stringList((await readJson(request)).labelIds, 100);
	if (!labelIds) return labelErrorResponse("invalid");
	const result = await setMessageLabels(getDb(env), user, messageId, labelIds);
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ labels: result.labels });
}
