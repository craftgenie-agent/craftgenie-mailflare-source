import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { decodePartStream, isPartEncoding } from "@/lib/email/mime-parts";

/**
 * CraftGenie fork: one way to read an attachment's bytes, wherever they are stored.
 *
 * - Received and imported mail keeps each attachment only inside its original MIME (`r2_key` is null).
 *   A located part is read with a ranged GET of the original and decoded as it streams; a part that
 *   could not be located exactly (`raw_offset` null) is read by parsing the original again.
 * - Composer drafts, sent copies and files added to a draft have their own object (`r2_key`).
 *
 * Every reader (download, preview, Drive, zip, shared links, JMAP, forward, send, the assistant) goes
 * through here, so none of them needs to know which kind it has.
 */

export type AttachmentSource = {
	id: string;
	messageId: string;
	size: number;
	r2Key: string | null;
	rawPart: number | null;
	rawOffset: number | null;
	rawLength: number | null;
	rawEncoding: string | null;
};

/** A byte range of the decoded attachment. */
export type AttachmentRange = { offset: number; length: number };

/** An R2-object-shaped view of an attachment, so callers that read `body`, `arrayBuffer()` or `text()` keep working. */
export type AttachmentObject = {
	size: number;
	body: ReadableStream<Uint8Array>;
	arrayBuffer(): Promise<ArrayBuffer>;
	text(): Promise<string>;
	writeHttpMetadata(headers: Headers): void;
};

export function isStoredInOriginal(row: Pick<AttachmentSource, "r2Key" | "rawPart">): boolean {
	return !row.r2Key && row.rawPart !== null && row.rawPart !== undefined;
}

async function originalKeyOf(env: CloudflareEnv, messageId: string): Promise<string | null> {
	const [row] = await getDb(env).select({ rawR2Key: messages.rawR2Key }).from(messages).where(eq(messages.id, messageId)).limit(1);
	return row?.rawR2Key ?? null;
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (bytes.length) controller.enqueue(bytes);
			controller.close();
		},
	});
}

function clampRange(size: number, range?: AttachmentRange): AttachmentRange {
	if (!range) return { offset: 0, length: size };
	const offset = Math.min(Math.max(0, range.offset), size);
	return { offset, length: Math.max(0, Math.min(range.length, size - offset)) };
}

/**
 * Opens the attachment's decoded bytes (or `range` of them) as a stream. Null when the stored bytes are
 * gone. `rawR2Key` is the message's original, when the caller already has it.
 */
export async function openAttachmentStream(env: CloudflareEnv, row: AttachmentSource, options: { rawR2Key?: string | null; range?: AttachmentRange } = {}): Promise<ReadableStream<Uint8Array> | null> {
	const size = Number(row.size);
	const range = clampRange(size, options.range);
	if (row.r2Key) {
		if (options.range && range.length === 0) return (await env.BUCKET.head(row.r2Key)) ? bytesStream(new Uint8Array(0)) : null;
		const object = options.range ? await env.BUCKET.get(row.r2Key, { range }) : await env.BUCKET.get(row.r2Key);
		return object?.body ?? null;
	}
	if (!isStoredInOriginal(row)) return null;
	const rawKey = options.rawR2Key !== undefined ? options.rawR2Key : await originalKeyOf(env, row.messageId);
	if (!rawKey) return null;

	if (row.rawOffset !== null && row.rawLength !== null && isPartEncoding(row.rawEncoding)) {
		const length = Number(row.rawLength);
		if (length === 0 || range.length === 0) {
			// Nothing to decode, but a missing original is still missing.
			return (await env.BUCKET.head(rawKey)) ? bytesStream(new Uint8Array(0)) : null;
		}
		const object = await env.BUCKET.get(rawKey, { range: { offset: Number(row.rawOffset), length } });
		if (!object?.body) return null;
		return decodePartStream(object.body, row.rawEncoding, { skip: range.offset, limit: range.length });
	}

	// Not located exactly at store time: parse the original again (bounded by the 25 MB attachment limit).
	const object = await env.BUCKET.get(rawKey);
	if (!object) return null;
	const { parseRawMime } = await import("@/lib/email/parse");
	const parsed = await parseRawMime(await object.arrayBuffer());
	const content = parsed.attachments[Number(row.rawPart)]?.content;
	if (!content || content.byteLength !== size) return null;
	return bytesStream(new Uint8Array(content, range.offset, range.length));
}

export async function readStream(stream: ReadableStream<Uint8Array>): Promise<ArrayBuffer> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.length;
	}
	const out = new Uint8Array(total);
	let position = 0;
	for (const chunk of chunks) {
		out.set(chunk, position);
		position += chunk.length;
	}
	return out.buffer as ArrayBuffer;
}

/** The attachment's decoded bytes (or `range` of them), in memory. Null when the stored bytes are gone. */
export async function readAttachmentContent(env: CloudflareEnv, row: AttachmentSource, options: { rawR2Key?: string | null; range?: AttachmentRange } = {}): Promise<ArrayBuffer | null> {
	const stream = await openAttachmentStream(env, row, options);
	return stream ? readStream(stream) : null;
}

/** Opens an attachment as an object-like value; null when its bytes are gone. */
export async function openAttachmentObject(env: CloudflareEnv, row: AttachmentSource & { contentType: string }, rawR2Key?: string | null): Promise<AttachmentObject | null> {
	const body = await openAttachmentStream(env, row, { rawR2Key });
	if (!body) return null;
	return {
		size: Number(row.size),
		body,
		arrayBuffer: () => readStream(body),
		text: async () => new TextDecoder().decode(await readStream(body)),
		writeHttpMetadata(headers) {
			headers.set("Content-Type", row.contentType);
		},
	};
}
