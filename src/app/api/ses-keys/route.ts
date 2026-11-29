import { NextResponse } from "next/server";
import { z } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { SesKeyInputError, createSesKey, deleteSesKey, listSesKeys } from "@/lib/ses-door/keys";

// CraftGenie fork: access keys for the SES-style send API (docs/api.md, "Amazon SES-compatible sending").
const createSchema = z.object({
	name: z.string().trim().min(1).max(100),
	mailboxId: z.string().min(1),
	allowedFrom: z.array(z.string().trim().min(3).max(320)).max(50).optional(),
});

export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	return NextResponse.json({ sesKeys: await listSesKeys(env, user.id) });
}

export async function POST(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = createSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	try {
		const { key, secretAccessKey } = await createSesKey(env, user, parsed.data);
		return NextResponse.json({ sesKey: key, secretAccessKey });
	} catch (cause) {
		if (cause instanceof SesKeyInputError) return NextResponse.json({ error: cause.message }, { status: cause.status });
		throw cause;
	}
}

export async function DELETE(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const id = new URL(request.url).searchParams.get("id");
	if (!id) return NextResponse.json({ error: "Key required" }, { status: 400 });
	if (!(await deleteSesKey(env, user.id, id))) return NextResponse.json({ error: "Key not found" }, { status: 404 });
	return NextResponse.json({ ok: true });
}
