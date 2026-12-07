/**
 * CraftGenie fork: attachments are stored once, inside the original message (see docs/storage-quota.md).
 *
 * `locateAttachmentParts` finds where each attachment postal-mime extracted sits in the raw bytes, and
 * `createPartDecoder` turns those bytes back into exactly what postal-mime gave, in chunks, so an
 * attachment can be served with a ranged read of the original instead of a second stored copy.
 *
 * Both follow postal-mime 2.x rather than the RFCs where the two differ, because the bytes we serve must
 * be the bytes it extracted (and that the reader, previews and the assistant always saw):
 * - lines end at LF, and trailing CRs are dropped;
 * - 7bit, 8bit, binary and unknown encodings keep each line and end it with "\n", the last line too;
 * - base64 drops every byte that is not in the alphabet ("=" included) and decodes the rest as one run;
 * - quoted-printable appends "\n" to every line, removes "=\n" soft breaks, then decodes "=XX".
 * A part is only located when decoding its bytes this way gives postal-mime's content exactly
 * (`verifyLocatedPart`). Everything else (charset-converted quoted-printable, calendar parts postal-mime
 * rewrites, odd structures) is read back by parsing the whole original again, which is slower but exact.
 */

export type PartEncoding = "base64" | "quoted-printable" | "identity";

export type LocatedPart = { offset: number; length: number; encoding: PartEncoding };

type ScanNode = {
	parent: ScanNode | null;
	children: ScanNode[];
	state: "header" | "body" | "finished";
	headerLines: string[];
	contentType: string;
	defaultType: string;
	multipart: string | false;
	disposition: string;
	encoding: PartEncoding;
	bodyStart: number | null;
	bodyEnd: number | null;
};

const LF = 0x0a;
const CR = 0x0d;
const utf8 = new TextDecoder();

/** postal-mime's parseStructuredHeader, reduced to the value and the parameters we read. */
function parseStructuredHeader(input: string): { value: string; params: Record<string, string> } {
	let str = "";
	let depth = 0;
	let escaped = false;
	let inQuote = false;
	for (const chr of input) {
		if (escaped) {
			if (depth === 0) str += chr;
			escaped = false;
			continue;
		}
		if (chr === "\\") {
			escaped = true;
			if (depth === 0) str += chr;
			continue;
		}
		if (chr === '"' && depth === 0) {
			inQuote = !inQuote;
			str += chr;
			continue;
		}
		if (!inQuote) {
			if (chr === "(") { depth += 1; continue; }
			if (chr === ")" && depth > 0) { depth -= 1; continue; }
		}
		if (depth === 0) str += chr;
	}
	const params: Record<string, string> = {};
	let result = "";
	let key: string | false = false;
	let value = "";
	let stage: "key" | "value" = "value";
	let quote: string | false = false;
	escaped = false;
	for (const chr of str) {
		if (stage === "key") {
			if (chr === "=") {
				key = value.trim().toLowerCase();
				stage = "value";
				value = "";
			} else value += chr;
			continue;
		}
		if (escaped) value += chr;
		else if (chr === "\\") { escaped = true; continue; }
		else if (quote && chr === quote) quote = false;
		else if (!quote && chr === '"') quote = chr;
		else if (!quote && chr === ";") {
			if (key === false) result = value.trim();
			else params[key] = value.trim();
			stage = "key";
			value = "";
		} else value += chr;
		escaped = false;
	}
	value = value.trim();
	if (stage === "value") {
		if (key === false) result = value;
		else params[key] = value;
	} else if (value) params[value.toLowerCase()] = "";
	return { value: result.toLowerCase(), params };
}

function newNode(parent: ScanNode | null): ScanNode {
	const defaultType = parent?.multipart === "digest" ? "message/rfc822" : "text/plain";
	const node: ScanNode = { parent, children: [], state: "header", headerLines: [], contentType: defaultType, defaultType, multipart: false, disposition: "", encoding: "identity", bodyStart: null, bodyEnd: null };
	parent?.children.push(node);
	return node;
}

/**
 * Locates every attachment of `raw` in the order postal-mime lists them (`forceRfc822Attachments`, as
 * `parseRawMime` parses). Returns null when the structure cannot be followed. The caller must still
 * verify each part against the parsed content.
 */
export function locateAttachmentParts(raw: Uint8Array): LocatedPart[] | null {
	const boundaries: { value: Uint8Array; node: ScanNode }[] = [];
	const root = newNode(null);
	let current = root;

	const processHeaders = (node: ScanNode) => {
		const lines = [...node.headerLines];
		for (let index = lines.length - 1; index > 0; index -= 1) {
			if (/^\s/.test(lines[index])) {
				lines[index - 1] += `\n${lines[index]}`;
				lines.splice(index, 1);
			}
		}
		let contentType: string | null = null;
		let transferEncoding = "";
		let disposition = "";
		// Backwards, as postal-mime does: the last Content-Type wins, the first of the other two.
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index].replace(/\s+/g, " ");
			const separator = line.indexOf(":");
			const key = (separator < 0 ? line.trim() : line.slice(0, separator).trim()).toLowerCase();
			const value = separator < 0 ? "" : line.slice(separator + 1).trim();
			if (key === "content-type" && contentType === null) contentType = value;
			else if (key === "content-transfer-encoding") transferEncoding = value;
			else if (key === "content-disposition") disposition = value;
		}
		const type = parseStructuredHeader(contentType ?? node.defaultType);
		node.contentType = type.value;
		node.multipart = /^multipart\//i.test(type.value) ? type.value.slice(type.value.indexOf("/") + 1) : false;
		if (node.multipart && type.params.boundary) boundaries.push({ value: new TextEncoder().encode(type.params.boundary), node });
		node.disposition = parseStructuredHeader(disposition).value;
		const encoding = transferEncoding.toLowerCase().split(/[^\w-]/).shift() ?? "";
		node.encoding = /base64/i.test(encoding) ? "base64" : /quoted-printable/i.test(encoding) ? "quoted-printable" : "identity";
	};

	const finalize = (node: ScanNode, at: number) => {
		if (node.state === "finished") return;
		if (node.state === "header") processHeaders(node);
		for (let index = boundaries.length - 1; index >= 0; index -= 1) {
			if (boundaries[index].node === node) {
				boundaries.splice(index, 1);
				break;
			}
		}
		for (const child of node.children) finalize(child, at);
		if (node.bodyStart === null) node.bodyStart = at;
		node.bodyEnd = at;
		node.state = "finished";
	};

	let position = 0;
	while (position < raw.length) {
		const start = position;
		let end = position;
		while (position < raw.length) {
			const byte = raw[position++];
			if (byte !== CR && byte !== LF) end = position;
			if (byte === LF) break;
		}
		const line = raw.subarray(start, end);
		let handled = false;
		if (boundaries.length && line.length > 2 && line[0] === 0x2d && line[1] === 0x2d) {
			for (let index = boundaries.length - 1; index >= 0; index -= 1) {
				const boundary = boundaries[index];
				if (line.length < boundary.value.length + 2) continue;
				let matches = true;
				for (let offset = 0; offset < boundary.value.length; offset += 1) {
					if (line[offset + 2] !== boundary.value[offset]) { matches = false; break; }
				}
				if (!matches) continue;
				let boundaryEnd = boundary.value.length + 2;
				let terminator = false;
				if (line.length >= boundary.value.length + 4 && line[boundary.value.length + 2] === 0x2d && line[boundary.value.length + 3] === 0x2d) {
					terminator = true;
					boundaryEnd = boundary.value.length + 4;
				}
				let trailingOk = true;
				for (let offset = boundaryEnd; offset < line.length; offset += 1) {
					if (line[offset] !== 0x20 && line[offset] !== 0x09) { trailingOk = false; break; }
				}
				if (!trailingOk) continue;
				if (terminator) {
					finalize(boundary.node, start);
					current = boundary.node.parent ?? root;
				} else {
					for (const child of boundary.node.children) finalize(child, start);
					current = newNode(boundary.node);
				}
				handled = true;
				break;
			}
		}
		if (handled) continue;
		if (current.state === "header") {
			if (!line.length) {
				processHeaders(current);
				current.state = "body";
				current.bodyStart = position;
			} else current.headerLines.push(utf8.decode(line));
		}
	}
	finalize(root, raw.length);

	const parts: LocatedPart[] = [];
	const walk = (node: ScanNode) => {
		if (!node.multipart) {
			const inlineText = node.disposition !== "attachment" && (node.contentType === "text/html" || node.contentType === "text/plain");
			if (!inlineText) {
				const offset = node.bodyStart ?? 0;
				parts.push({ offset, length: Math.max(0, (node.bodyEnd ?? offset) - offset), encoding: node.encoding });
			}
		}
		for (const child of node.children) walk(child);
	};
	walk(root);
	return parts;
}

// ---------------------------------------------------------------------------------------------
// Decoders: push encoded chunks in, get decoded chunks out.

export type PartDecoder = { push(chunk: Uint8Array): Uint8Array; end(): Uint8Array };

class ByteSink {
	private buffer: Uint8Array;
	length = 0;
	constructor(capacity: number) { this.buffer = new Uint8Array(Math.max(16, capacity)); }
	add(byte: number) {
		if (this.length === this.buffer.length) {
			const grown = new Uint8Array(this.buffer.length * 2);
			grown.set(this.buffer);
			this.buffer = grown;
		}
		this.buffer[this.length++] = byte;
	}
	take(): Uint8Array {
		const out = this.buffer.subarray(0, this.length);
		this.buffer = new Uint8Array(16);
		this.length = 0;
		return out;
	}
}

const BASE64 = (() => {
	const table = new Int16Array(256).fill(-1);
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	for (let index = 0; index < alphabet.length; index += 1) table[alphabet.charCodeAt(index)] = index;
	return table;
})();

function base64Decoder(): PartDecoder {
	const quad = [0, 0, 0, 0];
	let count = 0;
	return {
		push(chunk) {
			const out = new ByteSink(Math.ceil((chunk.length * 3) / 4) + 3);
			for (let index = 0; index < chunk.length; index += 1) {
				const value = BASE64[chunk[index]];
				if (value < 0) continue;
				quad[count++] = value;
				if (count === 4) {
					out.add(((quad[0] << 2) | (quad[1] >> 4)) & 255);
					out.add(((quad[1] << 4) | (quad[2] >> 2)) & 255);
					out.add(((quad[2] << 6) | quad[3]) & 255);
					count = 0;
				}
			}
			return out.take();
		},
		end() {
			// postal-mime's decodeBase64 on the last 1-3 characters.
			const out = new ByteSink(3);
			if (count === 1) { out.add((quad[0] << 2) & 255); out.add(0); out.add(0); }
			else if (count === 2) out.add(((quad[0] << 2) | (quad[1] >> 4)) & 255);
			else if (count === 3) {
				out.add(((quad[0] << 2) | (quad[1] >> 4)) & 255);
				out.add(((quad[1] << 4) | (quad[2] >> 2)) & 255);
			}
			count = 0;
			return out.take();
		},
	};
}

/** postal-mime's pass-through: every line without its trailing CRs, plus "\n". */
function identityDecoder(): PartDecoder {
	let pendingCr = 0;
	let lineOpen = false;
	return {
		push(chunk) {
			const out = new ByteSink(chunk.length + 1);
			for (let index = 0; index < chunk.length; index += 1) {
				const byte = chunk[index];
				if (byte === LF) {
					out.add(LF);
					pendingCr = 0;
					lineOpen = false;
				} else if (byte === CR) {
					pendingCr += 1;
					lineOpen = true;
				} else {
					for (; pendingCr > 0; pendingCr -= 1) out.add(CR);
					out.add(byte);
					lineOpen = true;
				}
			}
			return out.take();
		},
		end() {
			const out = new ByteSink(1);
			if (lineOpen) out.add(LF);
			pendingCr = 0;
			lineOpen = false;
			return out.take();
		},
	};
}

const isHex = (byte: number) => (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);
const hexValue = (byte: number) => (byte <= 0x39 ? byte - 0x30 : (byte | 0x20) - 0x57);

function quotedPrintableDecoder(): PartDecoder {
	// Stage 1 (lines): bytes held after the last ordinary byte of a line, "=" then CRs, or CRs only.
	let held: number[] = [];
	let lineOpen = false;
	// Stage 2 ("=XX"): up to two bytes seen after an "=".
	let escape: number[] | null = null;

	const emit = (out: ByteSink, byte: number) => {
		if (escape === null) {
			if (byte === 0x3d) escape = [];
			else out.add(byte);
			return;
		}
		escape.push(byte);
		if (escape.length < 2) return;
		const [high, low] = escape;
		escape = null;
		if (isHex(high) && isHex(low)) out.add((hexValue(high) << 4) | hexValue(low));
		else {
			out.add(0x3d);
			emit(out, high);
			emit(out, low);
		}
	};
	const flushHeld = (out: ByteSink) => {
		for (const byte of held) emit(out, byte);
		held = [];
	};
	const endLine = (out: ByteSink) => {
		// "=" at the end of a line (after its CRs are dropped) is a soft break: "=\n" disappears.
		if (held[0] !== 0x3d) emit(out, LF);
		held = [];
		lineOpen = false;
	};
	return {
		push(chunk) {
			const out = new ByteSink(chunk.length + 1);
			for (let index = 0; index < chunk.length; index += 1) {
				const byte = chunk[index];
				if (byte === LF) endLine(out);
				else {
					lineOpen = true;
					if (byte === CR) held.push(byte);
					else if (byte === 0x3d) { flushHeld(out); held.push(byte); }
					else { flushHeld(out); emit(out, byte); }
				}
			}
			return out.take();
		},
		end() {
			const out = new ByteSink(4);
			if (lineOpen) endLine(out);
			while (escape !== null) {
				const rest: number[] = escape;
				escape = null;
				out.add(0x3d);
				for (const byte of rest) emit(out, byte);
			}
			return out.take();
		},
	};
}

export function createPartDecoder(encoding: PartEncoding): PartDecoder {
	if (encoding === "base64") return base64Decoder();
	if (encoding === "quoted-printable") return quotedPrintableDecoder();
	return identityDecoder();
}

export function isPartEncoding(value: unknown): value is PartEncoding {
	return value === "base64" || value === "quoted-printable" || value === "identity";
}

/** Decodes a whole located part held in memory. */
export function decodePart(bytes: Uint8Array, encoding: PartEncoding): Uint8Array {
	const decoder = createPartDecoder(encoding);
	const head = decoder.push(bytes);
	const tail = decoder.end();
	if (!tail.length) return head;
	const out = new Uint8Array(head.length + tail.length);
	out.set(head);
	out.set(tail, head.length);
	return out;
}

/** True when the located bytes decode to exactly `content`. */
export function verifyLocatedPart(raw: Uint8Array, part: LocatedPart, content: ArrayBuffer): boolean {
	if (part.offset < 0 || part.offset + part.length > raw.length) return false;
	const decoded = decodePart(raw.subarray(part.offset, part.offset + part.length), part.encoding);
	const expected = new Uint8Array(content);
	if (decoded.length !== expected.length) return false;
	for (let index = 0; index < decoded.length; index += 1) if (decoded[index] !== expected[index]) return false;
	return true;
}

/**
 * Decodes an encoded stream and passes on only decoded bytes [skip, skip + limit). Once the limit is
 * reached the source is cancelled, so a range near the start reads little of the original.
 */
export function decodePartStream(source: ReadableStream<Uint8Array>, encoding: PartEncoding, window: { skip?: number; limit?: number } = {}): ReadableStream<Uint8Array> {
	const decoder = createPartDecoder(encoding);
	let toSkip = window.skip ?? 0;
	let remaining = window.limit ?? Number.POSITIVE_INFINITY;
	const reader = source.getReader();
	const clip = (chunk: Uint8Array): Uint8Array | null => {
		if (toSkip >= chunk.length) { toSkip -= chunk.length; return null; }
		let out = toSkip ? chunk.subarray(toSkip) : chunk;
		toSkip = 0;
		if (out.length > remaining) out = out.subarray(0, remaining);
		remaining -= out.length;
		return out.length ? out : null;
	};
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			for (;;) {
				if (remaining <= 0) {
					// CraftGenie fork: close first and never wait for the source. On Node an S3 fetch body's
					// cancel() did not settle, so a finished download never ended (deploy #1, GCS staging).
					controller.close();
					reader.cancel().catch(() => undefined);
					return;
				}
				const { done, value } = await reader.read();
				if (done) {
					const last = clip(decoder.end());
					if (last) controller.enqueue(last);
					controller.close();
					return;
				}
				const out = clip(decoder.push(value));
				if (out) { controller.enqueue(out); return; }
			}
		},
		async cancel(reason) {
			await reader.cancel(reason).catch(() => undefined);
		},
	});
}
