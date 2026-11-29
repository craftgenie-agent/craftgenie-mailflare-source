import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { getStorageStatus } from "@/lib/quota/service";

export const dynamic = "force-dynamic";

/** The signed-in user's storage usage and quota, for Settings > Storage and the dashboard banner. */
export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	// Live usage; the warning emails come from the scheduled sweep.
	const status = await getStorageStatus(env, auth.user.id);
	return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
}
