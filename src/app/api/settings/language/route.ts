import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { parseLanguageUpdate } from "./utils";

// CraftGenie fork: the interface language is saved on the account, so it follows the user to every
// browser and device; the cookie only remembers it per browser.
export async function PATCH(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const input = parseLanguageUpdate(await request.json().catch(() => null));
	if (!input) return NextResponse.json({ error: "Choose a supported language" }, { status: 400 });
	await getDb(env).update(users).set({ locale: input.locale }).where(eq(users.id, user.id));
	return NextResponse.json({ locale: input.locale });
}
