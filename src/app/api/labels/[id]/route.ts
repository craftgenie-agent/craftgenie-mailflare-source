import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { deleteLabel, updateLabel } from "@/lib/labels/service";
import { labelErrorResponse, readJson } from "../utils";
import type { LabelRouteParams } from "./types";

export async function PATCH(request: Request, { params }: LabelRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const body = await readJson(request);
	const result = await updateLabel(getDb(env), user, id, { name: body.name, color: body.color, sortOrder: body.sortOrder });
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ label: result.label });
}

export async function DELETE(request: Request, { params }: LabelRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const result = await deleteLabel(getDb(env), user, id);
	if (!result.ok) return labelErrorResponse(result.error);
	return NextResponse.json({ ok: true });
}
