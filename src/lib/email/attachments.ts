import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { assessAttachmentRisk, inspectZipDirectory, locateZipDirectory, mergeRisks, type AttachmentRisk } from "@/lib/email/attachment-risk";
import { truncateUtf8 } from "@/lib/email/inbound-limits";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import type { SessionUser } from "@/lib/auth/types";
import type {
	AttachmentContent,
	AttachmentMetadata,
	StoredAttachment,
} from "./attachment-types";
import { deleteUnreferencedObjects } from "@/lib/drive/shared-objects";
import { openAttachmentObject, readAttachmentContent, type AttachmentSource } from "@/lib/email/attachment-content";
import { locateAttachmentParts, verifyLocatedPart } from "@/lib/email/mime-parts";

export const MAX_ATTACHMENT_SIZE = 25_000_000;
export const MAX_TOTAL_ATTACHMENT_SIZE = 25_000_000;
export const MAX_ATTACHMENT_COUNT = 10;

export function decodeBase64Content(content: string): ArrayBuffer {
	const binary = atob(content.replace(/\s/g, ""));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes.buffer;
}

export function normalizeAttachmentContent(
	content: ArrayBuffer | Uint8Array | string,
	encoding?: "base64" | "utf8",
): ArrayBuffer {
	if (content instanceof ArrayBuffer) return content;
	if (content instanceof Uint8Array) {
		return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
	}
	if (encoding === "base64") return decodeBase64Content(content);
	return new TextEncoder().encode(content).buffer;
}

const MAX_FILENAME_BYTES = 180;

export function sanitizeFilename(filename: string): string {
	// Control and bidi characters are dropped so a name cannot reorder or hide its extension.
	// eslint-disable-next-line no-control-regex
	const normalized = filename.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().replace(/[/\\]/g, "_");
	if (!normalized || /^\.+$/.test(normalized)) return "attachment";
	if (new TextEncoder().encode(normalized).byteLength <= MAX_FILENAME_BYTES) return normalized;
	// Keep a short extension so the file type survives truncation.
	const extension = normalized.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? "";
	return `${truncateUtf8(normalized.slice(0, normalized.length - extension.length), MAX_FILENAME_BYTES - extension.length)}${extension}`;
}

export function validateAttachments(attachments: AttachmentContent[]): void {
	if (attachments.length > MAX_ATTACHMENT_COUNT) {
		throw new Error(`A message can include at most ${MAX_ATTACHMENT_COUNT} attachments`);
	}

	let totalSize = 0;
	for (const attachment of attachments) {
		const size = attachment.content.byteLength;
		if (size > MAX_ATTACHMENT_SIZE) {
			throw new Error(`${attachment.filename} exceeds the 25 MB attachment limit`);
		}
		totalSize += size;
	}

	if (totalSize > MAX_TOTAL_ATTACHMENT_SIZE) {
		throw new Error("Attachments exceed the 25 MB total limit");
	}
}

export async function storeMessageAttachments(
	env: CloudflareEnv,
	messageId: string,
	attachments: AttachmentContent[],
	options?: { validate?: boolean },
): Promise<StoredAttachment[]> {
	if (options?.validate !== false) validateAttachments(attachments);
	const db = getDb(env);
	const stored: StoredAttachment[] = [];

	try {
		for (const attachment of attachments) {
			const id = newId("att");
			const filename = sanitizeFilename(attachment.filename);
			const r2Key = `attachments/${messageId}/${id}/${filename}`;
			const disposition = attachment.disposition ?? "attachment";

			await env.BUCKET.put(r2Key, attachment.content, {
				httpMetadata: { contentType: attachment.type },
				customMetadata: { filename, messageId },
			});
			stored.push({
				id,
				messageId,
				filename,
				type: attachment.type,
				size: attachment.content.byteLength,
				disposition,
				contentId: attachment.contentId ?? null,
				r2Key,
			});
			await db.insert(messageAttachments).values({
				id,
				messageId,
				filename,
				contentType: attachment.type,
				size: attachment.content.byteLength,
				disposition,
				contentId: attachment.contentId ?? null,
				r2Key,
			});
		}
	} catch (error) {
		await Promise.all(stored.map((attachment) => (attachment.r2Key ? env.BUCKET.delete(attachment.r2Key) : undefined)));
		throw error;
	}

	return stored;
}

/**
 * CraftGenie fork: records the attachments of a message whose original MIME is stored (received and
 * imported mail, JMAP Email/import) without storing them again. `attachments` must be
 * `parseRawMime(raw).attachments`, in its order. Each row points at its part of the original; where the
 * part's bytes decode to exactly the parsed content its offset is kept, so it can be read with a ranged
 * GET, otherwise it is re-parsed from the original on demand. The quota therefore counts these
 * attachments once, inside `messages.raw_size`.
 */
export async function storeRawMessageAttachments(
	env: CloudflareEnv,
	messageId: string,
	raw: ArrayBuffer,
	attachments: AttachmentContent[],
	options?: { validate?: boolean },
): Promise<StoredAttachment[]> {
	if (options?.validate !== false) validateAttachments(attachments);
	if (!attachments.length) return [];
	const db = getDb(env);
	const bytes = new Uint8Array(raw);
	let located: ReturnType<typeof locateAttachmentParts> = null;
	try {
		located = locateAttachmentParts(bytes);
	} catch (error) {
		console.warn(`MIME parts of ${messageId} could not be located; they are read by parsing the original`, error);
	}
	if (located && located.length !== attachments.length) located = null;
	const stored: StoredAttachment[] = [];
	for (const [index, attachment] of attachments.entries()) {
		const id = newId("att");
		const filename = sanitizeFilename(attachment.filename);
		const disposition = attachment.disposition ?? "attachment";
		const part = located?.[index];
		const exact = part && verifyLocatedPart(bytes, part, attachment.content) ? part : null;
		await db.insert(messageAttachments).values({
			id,
			messageId,
			filename,
			contentType: attachment.type,
			size: attachment.content.byteLength,
			disposition,
			contentId: attachment.contentId ?? null,
			r2Key: null,
			rawPart: index,
			rawOffset: exact?.offset ?? null,
			rawLength: exact?.length ?? null,
			rawEncoding: exact?.encoding ?? null,
		});
		stored.push({ id, messageId, filename, type: attachment.type, size: attachment.content.byteLength, disposition, contentId: attachment.contentId ?? null, r2Key: null });
	}
	return stored;
}

/**
 * Duplicate a message's attachments onto another message (a forward draft).
 * The draft gets its own objects rather than sharing the source's bytes,
 * which keeps deleting either message from touching the other.
 */
export async function copyMessageAttachments(
	env: CloudflareEnv,
	fromMessageId: string,
	toMessageId: string,
): Promise<AttachmentMetadata[]> {
	const db = getDb(env);
	const rows = await db.select().from(messageAttachments).where(and(eq(messageAttachments.messageId, fromMessageId), isNull(messageAttachments.trashedAt)));
	const copied: AttachmentMetadata[] = [];
	for (const row of rows) {
		const content = await readAttachmentContent(env, row);
		if (!content) continue;
		const id = newId("att");
		const r2Key = `attachments/${toMessageId}/${id}/${sanitizeFilename(row.filename)}`;
		await env.BUCKET.put(r2Key, content, {
			httpMetadata: { contentType: row.contentType },
			customMetadata: { filename: row.filename, messageId: toMessageId },
		});
		await db.insert(messageAttachments).values({
			id,
			messageId: toMessageId,
			filename: row.filename,
			contentType: row.contentType,
			size: row.size,
			disposition: row.disposition,
			contentId: row.contentId,
			r2Key,
		});
		copied.push({
			id,
			messageId: toMessageId,
			filename: row.filename,
			type: row.contentType,
			size: row.size,
			disposition: row.disposition as "attachment" | "inline",
			contentId: row.contentId,
		});
	}
	return copied;
}

/** Attachments with their bytes, for handing a draft's files to the send path. */
export async function loadMessageAttachmentContents(
	env: CloudflareEnv,
	messageId: string,
): Promise<AttachmentContent[]> {
	const db = getDb(env);
	const rows = await db.select().from(messageAttachments).where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt)));
	const result: AttachmentContent[] = [];
	for (const row of rows) {
		const content = await readAttachmentContent(env, row);
		if (!content) continue;
		result.push({
			storageId: row.id,
			filename: row.filename,
			type: row.contentType,
			content,
			disposition: row.disposition as "attachment" | "inline",
			contentId: row.contentId,
		});
	}
	return result;
}

/**
 * Remove one attachment (row and its own object). Returns false when it is not on that message. An
 * attachment kept inside the original MIME has no object of its own; its bytes go with the message.
 */
export async function deleteMessageAttachment(
	env: CloudflareEnv,
	messageId: string,
	attachmentId: string,
): Promise<boolean> {
	const db = getDb(env);
	const [row] = await db
		.select({ r2Key: messageAttachments.r2Key })
		.from(messageAttachments)
		.where(and(eq(messageAttachments.id, attachmentId), eq(messageAttachments.messageId, messageId)))
		.limit(1);
	if (!row) return false;
	await db.delete(messageAttachments).where(eq(messageAttachments.id, attachmentId));
	if (row.r2Key) await env.BUCKET.delete(row.r2Key);
	return true;
}

/** Remove every attachment object of a message; the rows cascade with the message row. */
export async function deleteMessageAttachmentObjects(env: CloudflareEnv, messageId: string): Promise<void> {
	const db = getDb(env);
	const rows = await db
		.select({ id: messageAttachments.id, r2Key: messageAttachments.r2Key })
		.from(messageAttachments)
		.where(eq(messageAttachments.messageId, messageId));
	// A Drive item saved from this attachment keeps the object alive.
	await deleteUnreferencedObjects(env, db, rows.map((row) => row.r2Key), { attachmentIds: rows.map((row) => row.id) });
}

export async function listMessageAttachments(
	env: CloudflareEnv,
	messageId: string,
): Promise<AttachmentMetadata[]> {
	const db = getDb(env);
	const rows = await db
		.select()
		.from(messageAttachments)
		.where(and(eq(messageAttachments.messageId, messageId), isNull(messageAttachments.trashedAt)));

	return rows.map((attachment) => ({
		id: attachment.id,
		messageId: attachment.messageId,
		filename: attachment.filename,
		type: attachment.contentType,
		size: attachment.size,
		disposition: attachment.disposition as "attachment" | "inline",
		contentId: attachment.contentId,
	}));
}

/** The attachment row (and its message's original key) when the user may read it; its bytes are not opened. */
export async function findAttachmentForUser(
	env: CloudflareEnv,
	user: SessionUser,
	messageId: string,
	attachmentId: string,
) {
	const db = getDb(env);
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message) return null;

	if (message.mailboxId) {
		const access = await getMailboxAccessLevel(db, user, message.mailboxId);
		if (!access?.canRead) return null;
	} else if (message.userId !== user.id) {
		return null;
	}

	const [attachment] = await db
		.select()
		.from(messageAttachments)
		.where(
			and(
				eq(messageAttachments.id, attachmentId),
				eq(messageAttachments.messageId, messageId),
				isNull(messageAttachments.trashedAt),
			),
		)
		.limit(1);
	if (!attachment) return null;
	return { attachment, rawR2Key: message.rawR2Key };
}

/** The attachment with its bytes opened, when the user may read it and the bytes are there. */
export async function getAttachmentForUser(
	env: CloudflareEnv,
	user: SessionUser,
	messageId: string,
	attachmentId: string,
) {
	const found = await findAttachmentForUser(env, user, messageId, attachmentId);
	if (!found) return null;
	const object = await openAttachmentObject(env, found.attachment, found.rawR2Key);
	if (!object) return null;
	return { ...found, object };
}

/**
 * Name-based risk plus, for ZIP files, the names inside the archive (read with two bounded range
 * requests, never extracted). Used before a download and to label attachments in the reader.
 */
export async function assessStoredAttachment(
	env: CloudflareEnv,
	attachment: AttachmentSource & { filename: string; contentType: string },
	rawR2Key?: string | null,
): Promise<AttachmentRisk> {
	const byName = assessAttachmentRisk({ filename: attachment.filename, type: attachment.contentType });
	const size = Number(attachment.size);
	const isZip = /\.zip$/i.test(attachment.filename) || attachment.contentType === "application/zip" || attachment.contentType === "application/x-zip-compressed";
	if (!isZip || size < 22) return byName;
	try {
		const tailLength = Math.min(size, 65_557);
		const tailBytes = await readAttachmentContent(env, attachment, { rawR2Key, range: { offset: size - tailLength, length: tailLength } });
		if (!tailBytes) return byName;
		const tail = new Uint8Array(tailBytes);
		const located = locateZipDirectory(tail);
		if (!located) return byName;
		let directory: Uint8Array | null = null;
		if (located.size > 0 && located.size <= 1024 * 1024 && located.offset + located.size <= size) {
			const bytes = await readAttachmentContent(env, attachment, { rawR2Key, range: { offset: located.offset, length: located.size } });
			if (bytes) directory = new Uint8Array(bytes);
		}
		return mergeRisks(byName, inspectZipDirectory(tail, () => directory));
	} catch {
		return mergeRisks(byName, { level: "warning", reasons: ["This archive could not be checked."] });
	}
}
