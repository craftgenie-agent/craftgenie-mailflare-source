import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { rejectOrganizeRequest } from "@/lib/organize/requests";
import type { OrganizeRequestRouteParams } from "../types";

export async function POST(request: Request, { params }: OrganizeRequestRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	try { return Response.json(await rejectOrganizeRequest(env, user, (await params).id)); }
	catch (error) { return Response.json({ error: error instanceof Error ? error.message : "The request could not be rejected" }, { status: 409 }); }
}
