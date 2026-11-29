import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getDefaultStorageQuota, getStorageQuotaOverride, getStorageStatus, setStorageQuotaOverride } from "@/lib/quota/service";
import { storageQuotaOverrideSchema } from "@/lib/quota/quota-utils";
import { requireTeamAdmin } from "../../utils";
import type { AccountRouteParams } from "../types";
import { selectAccountById } from "../utils";

export const dynamic = "force-dynamic";

async function readStorage(env: CloudflareEnv, id: string, editable: boolean) {
	const [status, override, defaultQuota] = await Promise.all([getStorageStatus(env, id), getStorageQuotaOverride(env, id), getDefaultStorageQuota(env)]);
	return { ...status, override, defaultQuota, editable };
}

/** An account's storage usage and quota override. Only the primary admin may change the quota. */
export async function GET(request: Request, { params }: AccountRouteParams) {
	const access = await requireTeamAdmin(request);
	if (access.error) return access.error;
	const { id } = await params;
	if (!(await selectAccountById(getDb(access.env), id))) return NextResponse.json({ error: "Account not found" }, { status: 404 });
	return NextResponse.json(await readStorage(access.env, id, isPrimaryAdmin(access.user!)), { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: Request, { params }: AccountRouteParams) {
	const access = await requireTeamAdmin(request);
	if (access.error) return access.error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	if (!isPrimaryAdmin(access.user!)) return NextResponse.json({ error: "Only the primary admin can change storage quotas" }, { status: 403 });
	const { id } = await params;
	if (!(await selectAccountById(getDb(access.env), id))) return NextResponse.json({ error: "Account not found" }, { status: 404 });
	const parsed = z.object({ storageQuotaBytes: storageQuotaOverrideSchema }).safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Enter a quota in bytes, null for unlimited, or \"default\"" }, { status: 400 });
	await setStorageQuotaOverride(access.env, id, parsed.data.storageQuotaBytes);
	return NextResponse.json(await readStorage(access.env, id, true));
}
