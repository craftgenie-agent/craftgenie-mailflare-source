import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { driveItems } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { findAttachmentForUser } from "@/lib/email/attachments";
import { readAttachmentContent } from "@/lib/email/attachment-content";
import { newId } from "@/lib/ids";
import { exceedsStorageQuota } from "@/lib/quota/service";
import { toDriveItemDtos } from "./access";
import { DRIVE_MAX_FILE_BYTES, normalizeDriveName } from "./utils";
import type { DriveRow } from "./types";

/**
 * Saving an email attachment to Drive (CraftGenie fork, #28): what `POST
 * /api/messages/[messageId]/attachments/[attachmentId]/save-to-drive` did inline, shared with the
 * assistant's `save_attachments_to_drive`. An attachment with its own object (composer drafts and sent
 * copies) is shared: the Drive item points at that object. An attachment kept inside its message's
 * original MIME (received and imported mail) has no object to point at, so the Drive item gets its own
 * copy (`savedAttachmentKey`), which outlives the message. Either way it counts towards the storage
 * quota, which is checked first.
 */

type Db = ReturnType<typeof getDb>;

/** Where a user's Drive copy of an attachment kept inside an original MIME is stored. */
export function savedAttachmentKey(ownerId: string, attachmentId: string): string {
	return `drive/${ownerId}/saved-${attachmentId}`;
}

/** The user's Drive item that already points at this attachment's object, if any. */
export async function findSavedAttachmentItem(db: Db, ownerId: string, r2Key: string): Promise<DriveRow | null> {
	const [row] = await db.select().from(driveItems).where(and(eq(driveItems.ownerId, ownerId), eq(driveItems.r2Key, r2Key), eq(driveItems.kind, "file"))).limit(1);
	return row ?? null;
}

export type SaveAttachmentResult =
	| { ok: true; item: Awaited<ReturnType<typeof toDriveItemDtos>>[number]; alreadySaved: boolean }
	| { ok: false; status: 404 | 413; error: string };

/**
 * Adds an attachment the user can read to their own Drive, in `parentId` (one of their own folders,
 * checked by the caller) or at the top. Saving again returns the existing item, and one the user
 * trashed is restored.
 */
export async function saveAttachmentToDrive(env: CloudflareEnv, user: SessionUser, messageId: string, attachmentId: string, parentId: string | null = null): Promise<SaveAttachmentResult> {
	const db = getDb(env);
	const found = await findAttachmentForUser(env, user, messageId, attachmentId);
	if (!found) return { ok: false, status: 404, error: "Not found" };
	const { attachment, rawR2Key } = found;
	const key = attachment.r2Key ?? savedAttachmentKey(user.id, attachment.id);

	const existing = await findSavedAttachmentItem(db, user.id, key);
	if (existing) {
		let row = existing;
		if (existing.trashedAt) {
			row = { ...existing, trashedAt: null, updatedAt: new Date() };
			await db.update(driveItems).set({ trashedAt: null, updatedAt: row.updatedAt }).where(eq(driveItems.id, existing.id));
		}
		const [item] = await toDriveItemDtos(db, [row], user.id, () => "owner");
		return { ok: true, item, alreadySaved: true };
	}

	if (attachment.size > DRIVE_MAX_FILE_BYTES) return { ok: false, status: 413, error: "File is too large" };
	if (await exceedsStorageQuota(env, user.id, attachment.size)) return { ok: false, status: 413, error: "Not enough storage left for this file" };
	if (!attachment.r2Key) {
		const content = await readAttachmentContent(env, attachment, { rawR2Key });
		if (!content) return { ok: false, status: 404, error: "Not found" };
		await env.BUCKET.put(key, content, {
			httpMetadata: { contentType: attachment.contentType },
			customMetadata: { filename: attachment.filename, attachmentId: attachment.id },
		});
	} else if (!(await env.BUCKET.head(attachment.r2Key))) return { ok: false, status: 404, error: "Not found" };

	const now = new Date();
	const row: DriveRow = {
		id: newId("drv"),
		ownerId: user.id,
		parentId,
		kind: "file",
		name: normalizeDriveName(attachment.filename) ?? "attachment",
		r2Key: key,
		size: attachment.size,
		contentType: attachment.contentType,
		uploadId: null,
		uploadPartSize: null,
		uploadFingerprint: null,
		linkToken: null,
		trashedAt: null,
		createdAt: now,
		updatedAt: now,
	};
	await db.insert(driveItems).values(row);
	const [item] = await toDriveItemDtos(db, [row], user.id, () => "owner");
	return { ok: true, item, alreadySaved: false };
}
