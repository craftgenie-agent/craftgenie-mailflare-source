import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getOrganizeRequest } from "@/lib/organize/requests";
import type { OrganizeRequestRouteParams } from "./types";

/** A pending label, folder or rule change an assistant or MCP key proposed (CraftGenie fork, #7). */
export async function GET(request: Request, { params }: OrganizeRequestRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try { return Response.json(await getOrganizeRequest(env, user, (await params).id)); }
	catch { return Response.json({ error: "Request not found" }, { status: 404 }); }
}
