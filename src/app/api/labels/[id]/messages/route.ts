import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { changeLabelOnMessages } from "@/lib/labels/service";
import { labelErrorResponse, readJson, stringList } from "../../utils";
import type { LabelRouteParams } from "../types";

/** Bulk add or remove: `{ messageIds, action: "add" | "remove" }`. */
export async function POST(request: Request, { params }: LabelRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const body = await readJson(request);
	const messageIds = stringList(body.messageIds);
	if (!messageIds || (body.action !== "add" && body.action !== "remove")) return labelErrorResponse("invalid");
	const result = await changeLabelOnMessages(getDb(env), user, id, messageIds, body.action);
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ changed: result.changed });
}
