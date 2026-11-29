import { NextResponse } from "next/server";
import { authorizeDrive } from "@/lib/drive/auth";
import { findSavedAttachmentItem, saveAttachmentToDrive, savedAttachmentKey } from "@/lib/drive/save-attachment";
import { findAttachmentForUser } from "@/lib/email/attachments";
import type { SaveToDriveRouteParams } from "./types";

/** Whether this attachment is already in the user's Drive, so the viewer can disable the button. */
export async function GET(request: Request, { params }: SaveToDriveRouteParams) {
	const auth = await authorizeDrive(request, false);
	if (auth.error) return auth.error;
	const { env, db, user } = auth;

	const { attachmentId, messageId } = await params;
	const result = await findAttachmentForUser(env, user, messageId, attachmentId);
	if (!result) return NextResponse.json({ error: "Not found" }, { status: 404 });
	const row = await findSavedAttachmentItem(db, user.id, result.attachment.r2Key ?? savedAttachmentKey(user.id, result.attachment.id));
	if (!row || row.trashedAt) return NextResponse.json({ saved: false });
	return NextResponse.json({ saved: true, itemId: row.id });
}

/**
 * Adds an attachment to the user's own Drive at the root. One with its own object is not copied: the
 * Drive item points at the attachment's stored object, so one file backs both. One kept inside its
 * message's original MIME (CraftGenie fork) gets its own Drive copy, so it outlives the message. The object is only removed once
 * neither the email attachment nor a Drive item uses it (see `deleteUnreferencedObjects`), so
 * deleting either side never breaks the other. Saving again returns the existing item, and a copy
 * the user trashed is restored.
 */
export async function POST(request: Request, { params }: SaveToDriveRouteParams) {
	const auth = await authorizeDrive(request, true);
	if (auth.error) return auth.error;
	const { env, user } = auth;

	const { attachmentId, messageId } = await params;
	// CraftGenie fork (#28): the same save as the assistant's save_attachments_to_drive.
	const saved = await saveAttachmentToDrive(env, user, messageId, attachmentId);
	if (!saved.ok) return NextResponse.json({ error: saved.error }, { status: saved.status });
	return NextResponse.json(saved.alreadySaved ? { item: saved.item, alreadySaved: true } : { item: saved.item });
}
