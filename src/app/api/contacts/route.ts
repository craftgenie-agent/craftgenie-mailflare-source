import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { contacts } from "@/db/schema";
import { requireUser } from "@/lib/auth/cookies";
import { deleteAvatarImages } from "@/lib/avatar-images";
import { getEnv } from "@/lib/cloudflare";
import { normalizeEmailAddress } from "@/lib/email/address";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { getPersonalIdentityForAddress } from "@/lib/profile/sync";
import type { ContactRequestInput } from "./types";
import { getContactByEmail, listContacts, parseContactsLimit, saveMailboxContact, toContactDetails } from "./utils";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	const email = normalizeEmailAddress(url.searchParams.get("address") ?? "");
	if (!mailboxId) {
		return NextResponse.json({ error: "Mailbox and contact are required" }, { status: 400 });
	}

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canRead) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}

	// No address means a listing: the search box on the Contacts page and the
	// composer's suggestions both read this shape.
	if (!email) {
		const rows = await listContacts(db, {
			userId: access.mailbox.userId,
			query: (url.searchParams.get("q") ?? "").trim(),
			limit: parseContactsLimit(url.searchParams.get("limit")),
		});
		return NextResponse.json({
			contacts: rows.map((contact) => toContactDetails(contact)),
		});
	}

	const storedContact = toContactDetails(await getContactByEmail(db, access.mailbox.userId, email));
	const account = await getPersonalIdentityForAddress(db, access.mailbox.userId, email);
	const contact = account
		? {
				...(storedContact ?? {}),
				email,
				displayName: account.name,
				hasAvatar: !!account.avatarKey,
				source: "manual" as const,
				blocked: storedContact?.blocked ?? false,
				lastSeenAt: storedContact?.lastSeenAt ?? null,
			}
		: storedContact;
	return NextResponse.json({
		contact: contact ?? {
			email,
			displayName: null,
			hasAvatar: false,
			source: null,
			blocked: false,
			lastSeenAt: null,
		},
	});
}

export async function POST(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = (await request.json()) as ContactRequestInput;
	// CraftGenie fork (#28): the same save as the assistant's contact tools.
	const result = await saveMailboxContact(env, user, { mailboxId: body.mailboxId ?? "", address: body.address ?? "", displayName: body.displayName ?? null });
	return result.ok ? NextResponse.json({ contact: result.contact }) : NextResponse.json({ error: result.error }, { status: result.status });
}

export async function PATCH(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const body = (await request.json()) as ContactRequestInput;
	const result = await saveMailboxContact(env, user, { mailboxId: body.mailboxId ?? "", address: body.address ?? "", displayName: body.displayName ?? null }, { requireName: true, otherAccount: "refuse" });
	return result.ok ? NextResponse.json({ contact: result.contact }) : NextResponse.json({ error: result.error }, { status: result.status });
}

export async function DELETE(request: Request) {
	const env = getEnv();
	const user = await requireUser(env, request);
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	const email = normalizeEmailAddress(url.searchParams.get("address") ?? "");
	if (!mailboxId || !email) {
		return NextResponse.json({ error: "Mailbox and contact are required" }, { status: 400 });
	}

	const db = getDb(env);
	const access = await getMailboxAccessLevel(db, user, mailboxId);
	if (!access?.canManage) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}

	const existing = await getContactByEmail(db, access.mailbox.userId, email);
	if (existing?.avatarKey) {
		await deleteAvatarImages(env.BUCKET, existing.avatarKey);
	}
	await db
		.delete(contacts)
		.where(and(eq(contacts.userId, access.mailbox.userId), eq(contacts.email, email)));
	return NextResponse.json({ ok: true });
}
