// CraftGenie fork: every received or imported attachment is stored once, inside the original MIME.
// The real import, inbound, send, Drive and delete code runs against SQLite with every migration and an
// in-memory bucket that serves ranges as streams and counts the bytes it serves.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-attachments-once-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];
// Spam intelligence and avatars must not reach the network.
globalThis.fetch = async () => new Response("not found", { status: 404 });

writeFileSync(join(outDir, "cloudflare-workers-stub.mjs"), "export class DurableObject {}\nexport const env = {};\n");
const common = {
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": join(outDir, "cloudflare-workers-stub.mjs"), "next/server": "next/server.js" },
	logLevel: "silent",
};
await build({
	...common,
	stdin: {
		contents: `
			export * from "./src/lib/email/attachments";
			export { readAttachmentContent } from "./src/lib/email/attachment-content";
			export { locateAttachmentParts, decodePartStream } from "./src/lib/email/mime-parts";
			export { parseRawMime } from "./src/lib/email/parse";
			export { importMessagesToMailbox } from "./src/lib/import/service";
			export { intakeIncomingMail } from "./src/lib/email/intake";
			export { processInboundMessage } from "./src/lib/email/inbound";
			export { deleteMessageWithObjects } from "./src/lib/email/message-cleanup";
			export { sendEmail } from "./src/lib/email/send";
			export { getStorageUsage } from "./src/lib/quota/service";
			export { listDriveAttachments } from "./src/lib/drive/attachments";
			export { saveAttachmentToDrive } from "./src/lib/drive/save-attachment";
			export { getDb } from "./src/db";
			export { SqliteDatabase } from "./server/runtime/sqlite-database";
			export { applyMigrations } from "./server/runtime/migrate";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "lib.mjs"),
});

// Routes read the session and the env themselves; only their own imports of these get the test's values.
const routeStubs = {
	"@/lib/cloudflare": "export function getEnv() { return globalThis.__onceEnv; } export async function getEnvAsync() { return globalThis.__onceEnv; }",
	"@/lib/auth/cookies": "export async function getCurrentUser() { return globalThis.__onceUser; } export async function requireUser() { return globalThis.__onceUser; }",
	"@/lib/api/auth": "export async function requireSessionUser() { return { user: globalThis.__onceUser, error: null }; }",
};
await build({
	...common,
	entryPoints: {
		download: join(root, "src/app/api/messages/[messageId]/attachments/[attachmentId]/route.ts"),
		original: join(root, "src/app/api/messages/[messageId]/original/route.ts"),
		driveContent: join(root, "src/app/api/drive/attachments/[id]/content/route.ts"),
		driveAttachments: join(root, "src/app/api/drive/attachments/route.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	plugins: [{
		name: "route-stubs",
		setup(builder) {
			builder.onResolve({ filter: /^@\/lib\/(cloudflare|auth\/cookies|api\/auth)$/ }, (args) => {
				const fromRoute = args.importer.includes(`${join("src", "app")}`) || args.importer.endsWith(join("src", "lib", "drive", "auth.ts"));
				return fromRoute ? { path: args.path, namespace: "route-stub" } : undefined;
			});
			builder.onLoad({ filter: /.*/, namespace: "route-stub" }, ({ path }) => ({ contents: routeStubs[path], loader: "js" }));
		},
	}],
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const lib = await load("lib");
const routes = {
	download: await load("download"),
	original: await load("original"),
	driveContent: await load("driveContent"),
	driveAttachments: await load("driveAttachments"),
};

const now = () => Math.floor(Date.now() / 1000);
const bytesOf = (value) => (typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value));

/** An R2-shaped bucket: ranges, suffixes and streamed bodies in 64 KB chunks, with a count of bytes served. */
function memoryBucket() {
	const objects = new Map();
	const stats = { served: 0, gets: [] };
	const view = (key, data, range) => {
		const slice = range ? data.subarray(range.offset, range.offset + range.length) : data;
		return {
			key,
			size: data.byteLength,
			httpMetadata: {},
			writeHttpMetadata() {},
			get body() {
				let position = 0;
				return new ReadableStream({
					pull(controller) {
						if (position >= slice.length) return controller.close();
						const chunk = slice.slice(position, position + 65_536);
						position += chunk.length;
						stats.served += chunk.length;
						controller.enqueue(chunk);
					},
				});
			},
			async arrayBuffer() { stats.served += slice.length; return slice.slice().buffer; },
			async text() { stats.served += slice.length; return new TextDecoder().decode(slice); },
		};
	};
	return {
		objects,
		stats,
		async put(key, value) { objects.set(key, bytesOf(value instanceof ReadableStream ? await new Response(value).arrayBuffer() : value).slice()); return { key }; },
		async get(key, options) {
			const data = objects.get(key);
			stats.gets.push({ key, range: options?.range ?? null });
			if (!data) return null;
			let range = null;
			if (options?.range) {
				const offset = options.range.suffix != null ? Math.max(data.length - options.range.suffix, 0) : options.range.offset ?? 0;
				range = { offset, length: Math.min(options.range.length ?? data.length - offset, data.length - offset) };
			}
			return view(key, data, range);
		},
		async head(key) { const data = objects.get(key); return data ? { key, size: data.byteLength } : null; },
		async delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
	};
}

const kevin = { id: "u1", email: "kevin@example.com", name: "Kevin", role: "user", isPrimaryAdmin: false, disabled: false, driveEnabled: true, calendarEnabled: true, canManageMailboxes: false, canManageDomains: false, canManageUsers: false, timeZone: "UTC" };

async function createFixture(t) {
	const database = new lib.SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const get = (sql, ...params) => database.db.prepare(sql).get(...params);
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 0, ?)", now());
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'active', 'cloudflare', 1, ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', ?)", now());
	const bucket = memoryBucket();
	const sent = [];
	const queued = [];
	const env = {
		DB: database,
		BUCKET: bucket,
		EMAIL: { async send(message) { sent.push(message); return { messageId: `<out-${sent.length}@example.com>` }; } },
		INBOUND_QUEUE: { async send(message) { queued.push(message); } },
		OUTBOUND_QUEUE: { async send() {} },
	};
	globalThis.__onceEnv = env;
	globalThis.__onceUser = kevin;
	const storedBytes = () => [...bucket.objects.values()].reduce((sum, value) => sum + value.byteLength, 0);
	return { database, env, bucket, run, get, all, sent, queued, storedBytes };
}

const importInto = (f, raw, section = "inbox", filename = "mail.eml") => lib.importMessagesToMailbox(f.env, { userId: "u1", mailboxId: "mb1", destination: { type: "system", section }, messages: [{ filename, raw: raw.slice().buffer }] });
const latestMessage = (f) => f.get("SELECT id, raw_r2_key AS rawKey, raw_size AS rawSize, status FROM messages WHERE mailbox_id = 'mb1' ORDER BY created_at DESC, rowid DESC LIMIT 1");
const attachmentRows = (f, messageId) => f.all("SELECT id, message_id AS messageId, filename, content_type AS contentType, size, disposition, content_id AS contentId, r2_key AS r2Key, raw_part AS rawPart, raw_offset AS rawOffset, raw_length AS rawLength, raw_encoding AS rawEncoding, trashed_at AS trashedAt FROM message_attachments WHERE message_id = ? ORDER BY raw_part, rowid", messageId);
const sameBytes = (actual, expected, message) => assert.ok(Buffer.from(bytesOf(actual)).equals(Buffer.from(bytesOf(expected))), message);

const FIVE_MB = 5_000_000;
// Most tests use a 1.5 MB file: the suite runs beside timing-sensitive upstream tests on shared runners.
const FILE = 1_500_000;
const fileCache = new Map();
const fileBytes = (size) => {
	if (!fileCache.has(size)) {
		const content = Buffer.alloc(size);
		for (let index = 0; index < content.length; index += 1) content[index] = (index * 31 + 7) % 251;
		fileCache.set(size, content);
	}
	return fileCache.get(size);
};
const pdfBytes = fileBytes(FILE);

/** A real message with one PDF (5 MB where the size matters), base64 in 76-character lines as mail clients send it. */
function messageWithPdf(id = "offer-1", to = "kevin@example.com", size = FILE) {
	return new TextEncoder().encode([
		"From: Anna <anna@example.org>",
		`To: ${to}`,
		"Subject: The offer",
		`Message-ID: <${id}@example.org>`,
		"Date: Tue, 2 Feb 2021 10:00:00 +0000",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b1"',
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"The offer is attached.",
		"--b1",
		'Content-Type: application/pdf; name="offer.pdf"',
		'Content-Disposition: attachment; filename="offer.pdf"',
		"Content-Transfer-Encoding: base64",
		"",
		fileBytes(size).toString("base64").replace(/.{76}/g, "$&\r\n"),
		"--b1--",
		"",
	].join("\r\n"));
}

const request = (url, init = {}) => new Request(`https://mail.example.com${url}`, { ...init, headers: { "Sec-Fetch-Site": "same-origin", ...(init.headers ?? {}) } });
const params = (value) => ({ params: Promise.resolve(value) });

// ---------------------------------------------------------------------------------------------
// One stored object per message

test("a 5 MB attachment produces one stored object, the original .eml, not two", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithPdf("offer-1", "kevin@example.com", FIVE_MB);
	assert.equal((await importInto(f, raw)).imported, 1);
	const message = latestMessage(f);
	assert.deepEqual([...f.bucket.objects.keys()], [message.rawKey], "only the original is stored");
	assert.equal(f.storedBytes(), raw.byteLength, "about 6.8 MB stored, not about 11.8 MB");
	const [row] = attachmentRows(f, message.id);
	assert.equal(row.filename, "offer.pdf");
	assert.equal(row.size, FIVE_MB);
	assert.equal(row.r2Key, null);
	assert.equal(row.rawPart, 0);
	assert.equal(row.rawEncoding, "base64");
	assert.ok(row.rawOffset > 0 && row.rawLength > FIVE_MB, "the part was located in the original");
});

test("received mail is stored once too: the inbound pipeline keeps only the original", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithPdf("inbound-1");
	const result = await lib.intakeIncomingMail(f.env, { from: "anna@example.org", to: "kevin@example.com", raw: raw.buffer, headers: {} }, {});
	assert.equal(result.action, "store");
	await lib.processInboundMessage(f.env, f.queued[0]);
	const message = latestMessage(f);
	assert.ok(message, "the message was delivered");
	assert.deepEqual([...f.bucket.objects.keys()], [message.rawKey]);
	const [row] = attachmentRows(f, message.id);
	assert.equal(row.r2Key, null);
	sameBytes(await lib.readAttachmentContent(f.env, row), pdfBytes, "the attachment reads back from the original");
});

// ---------------------------------------------------------------------------------------------
// Reading back

test("downloading the attachment returns the exact original bytes, with its type and filename", async (t) => {
	const f = await createFixture(t);
	await importInto(f, messageWithPdf());
	const message = latestMessage(f);
	const [row] = attachmentRows(f, message.id);
	const response = await routes.download.GET(request(`/api/messages/${message.id}/attachments/${row.id}?download=1`), params({ messageId: message.id, attachmentId: row.id }));
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Content-Length"), String(FILE));
	assert.match(response.headers.get("Content-Disposition"), /attachment;.*offer\.pdf/);
	assert.equal(response.headers.get("Content-Type"), "application/octet-stream", "a download is opaque bytes");
	sameBytes(await response.arrayBuffer(), pdfBytes, "the downloaded file is the original PDF");
	// The read was a ranged GET of the attachment's part, not of the whole message.
	const reads = f.bucket.stats.gets.filter((entry) => entry.key === message.rawKey);
	assert.ok(reads.length > 0 && reads.every((entry) => entry.range && entry.range.offset === row.rawOffset && entry.range.length === row.rawLength));
});

test("the original .eml download is byte-exact", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithPdf();
	await importInto(f, raw);
	const message = latestMessage(f);
	sameBytes(f.bucket.objects.get(message.rawKey), raw, "stored as received");
	const response = await routes.original.GET(request(`/api/messages/${message.id}/original`), params({ messageId: message.id }));
	assert.equal(response.status, 200);
	sameBytes(await response.arrayBuffer(), raw, "served as received");
	assert.equal(message.rawSize, raw.byteLength);
});

test("a range request reads only the start of the part, not the whole message", async (t) => {
	const f = await createFixture(t);
	await importInto(f, messageWithPdf());
	const message = latestMessage(f);
	const [row] = attachmentRows(f, message.id);
	f.bucket.stats.served = 0;
	const response = await routes.driveContent.GET(request(`/api/drive/attachments/${row.id}/content`, { headers: { Range: "bytes=1000-1999" } }), params({ id: row.id }));
	assert.equal(response.status, 206);
	assert.equal(response.headers.get("Content-Range"), `bytes 1000-1999/${FILE}`);
	assert.equal(response.headers.get("Content-Length"), "1000");
	sameBytes(await response.arrayBuffer(), pdfBytes.subarray(1000, 2000), "the exact slice");
	assert.ok(f.bucket.stats.served < 300_000, `${f.bucket.stats.served} bytes read for a 1,000-byte range of a 2 MB message`);

	const tail = await routes.driveContent.GET(request(`/api/drive/attachments/${row.id}/content`, { headers: { Range: "bytes=-10" } }), params({ id: row.id }));
	assert.equal(tail.status, 206);
	sameBytes(await tail.arrayBuffer(), pdfBytes.subarray(FILE - 10), "a suffix range");
});

/** Inline image in multipart/related, a forwarded message (message/rfc822 carrying its own attachment), QP and a part only re-parsing reads exactly. */
function richMessage() {
	const png = Buffer.alloc(3000);
	for (let index = 0; index < png.length; index += 1) png[index] = (index * 7 + 3) % 256;
	const innerPdf = Buffer.from("%PDF-1.4 inner file\n".repeat(40));
	const lines = [
		"From: Anna <anna@example.org>",
		"To: kevin@example.com",
		"Subject: Rich",
		"Message-ID: <rich-1@example.org>",
		"Date: Tue, 2 Feb 2021 10:00:00 +0000",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="outer"',
		"",
		"--outer",
		'Content-Type: multipart/related; boundary="rel"',
		"",
		"--rel",
		"Content-Type: text/html; charset=utf-8",
		"",
		'<p>Logo: <img src="cid:logo@example.org"></p>',
		"--rel",
		"Content-Type: image/png",
		"Content-ID: <logo@example.org>",
		'Content-Disposition: inline; filename="logo.png"',
		"Content-Transfer-Encoding: base64",
		"",
		png.toString("base64").replace(/.{76}/g, "$&\r\n"),
		"--rel--",
		"--outer",
		"Content-Type: message/rfc822",
		'Content-Disposition: attachment; filename="forwarded.eml"',
		"",
		"From: Bob <bob@example.net>",
		"Subject: Inner",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="inner"',
		"",
		"--inner",
		"Content-Type: text/plain",
		"",
		"Inner body",
		"--inner",
		'Content-Type: application/pdf; name="inner.pdf"',
		"Content-Transfer-Encoding: base64",
		"",
		innerPdf.toString("base64").replace(/.{76}/g, "$&\r\n"),
		"--inner--",
		"--outer",
		'Content-Type: text/csv; name="data.csv"',
		'Content-Disposition: attachment; filename="data.csv"',
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"a,b=3Dc,=E2=82=AC",
		"long line soft=",
		"break",
		"--outer",
		'Content-Type: text/plain; charset=iso-8859-1; name="latin.txt"',
		'Content-Disposition: attachment; filename="latin.txt"',
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"café =E9",
		"--outer--",
		"",
	];
	// latin1 keeps "é" as the single byte 0xE9, as a Latin-1 mailer writes it.
	return { raw: new Uint8Array(Buffer.from(lines.join("\r\n"), "latin1")), png, innerPdf };
}

test("inline images and a forwarded message with its own attachment read back exactly", async (t) => {
	const f = await createFixture(t);
	const { raw, png, innerPdf } = richMessage();
	await importInto(f, raw);
	const message = latestMessage(f);
	assert.deepEqual([...f.bucket.objects.keys()], [message.rawKey], "still one object");
	const rows = attachmentRows(f, message.id);
	assert.deepEqual(rows.map((row) => [row.filename, row.contentType, row.disposition]), [
		["logo.png", "image/png", "inline"],
		["forwarded.eml", "message/rfc822", "attachment"],
		["data.csv", "text/csv", "attachment"],
		["latin.txt", "text/plain", "attachment"],
	]);
	assert.equal(rows[0].contentId, "<logo@example.org>");
	const parsed = await lib.parseRawMime(raw.slice().buffer);
	for (const [index, row] of rows.entries()) {
		assert.equal(row.r2Key, null, row.filename);
		sameBytes(await lib.readAttachmentContent(f.env, row), parsed.attachments[index].content, `${row.filename} is what the parser extracts`);
	}
	sameBytes(await lib.readAttachmentContent(f.env, rows[0]), png, "the inline image is the original PNG");
	const forwarded = new TextDecoder().decode(await lib.readAttachmentContent(f.env, rows[1]));
	assert.match(forwarded, /^From: Bob <bob@example.net>\nSubject: Inner\n/);
	assert.ok(forwarded.includes(innerPdf.toString("base64").slice(0, 76)), "the forwarded message keeps its own attachment");
	assert.equal(new TextDecoder().decode(await lib.readAttachmentContent(f.env, rows[2])), "a,b=c,€\nlong line softbreak\n");
	assert.ok(rows.slice(0, 3).every((row) => row.rawOffset !== null), "located in the original");
	// The parser converts Latin-1 quoted-printable text to UTF-8, which no byte range reproduces: it is
	// read by parsing the original again, still without a second stored copy.
	assert.equal(rows[3].rawOffset, null);
	// "café " becomes UTF-8 (0xC3 0xA9), the escaped "=E9" stays the byte 0xE9.
	sameBytes(await lib.readAttachmentContent(f.env, rows[3]), new Uint8Array([0x63, 0x61, 0x66, 0xc3, 0xa9, 0x20, 0xe9, 0x0a]));
});

test("an inline image is served inline with its own type", async (t) => {
	const f = await createFixture(t);
	const { raw, png } = richMessage();
	await importInto(f, raw);
	const message = latestMessage(f);
	const [logo] = attachmentRows(f, message.id);
	const response = await routes.download.GET(request(`/api/messages/${message.id}/attachments/${logo.id}`), params({ messageId: message.id, attachmentId: logo.id }));
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Content-Type"), "image/png");
	assert.match(response.headers.get("Content-Disposition"), /^inline/);
	sameBytes(await response.arrayBuffer(), png);
});

// A deterministic pseudo-random generator, so a failure names a reproducible case.
function random(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

function quotedPrintable(bytes) {
	let line = "";
	const out = [];
	for (const byte of bytes) {
		const token = (byte >= 33 && byte <= 126 && byte !== 61) || byte === 32 ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
		if (line.length + token.length > 72) { out.push(`${line}=`); line = ""; }
		line += token;
	}
	out.push(line);
	return out;
}

test("located parts decode exactly as the parser does, for any line endings and chunk sizes", async () => {
	const next = random(42);
	for (let round = 0; round < 30; round += 1) {
		const content = new Uint8Array(1 + Math.floor(next() * 5000));
		for (let index = 0; index < content.length; index += 1) content[index] = Math.floor(next() * 256);
		const kind = ["base64", "quoted-printable", "identity"][round % 3];
		const eol = next() < 0.5 ? "\r\n" : "\n";
		let body;
		if (kind === "base64") {
			const width = 4 * (10 + Math.floor(next() * 10));
			body = Buffer.from(content).toString("base64").match(new RegExp(`.{1,${width}}`, "g")).join(eol);
		} else if (kind === "quoted-printable") body = quotedPrintable(content).join(eol);
		else body = Buffer.from(content).toString("latin1").replace(/\r?\n/g, eol);
		const raw = new Uint8Array(Buffer.from([
			"From: a@example.org", "To: kevin@example.com", "Subject: r", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="zz"', "",
			"--zz", "Content-Type: text/plain", "", "hi",
			"--zz", `Content-Type: application/octet-stream; name="f${round}.bin"`, "Content-Disposition: attachment", `Content-Transfer-Encoding: ${kind === "identity" ? "binary" : kind}`, "",
			body,
			"--zz--", "",
		].join(eol), "latin1"));
		const parsed = await lib.parseRawMime(raw.slice().buffer);
		const [part] = lib.locateAttachmentParts(raw);
		assert.equal(part.encoding, kind, `round ${round}`);
		// Decode through the stream in odd chunk sizes, so every state crosses a chunk boundary.
		let position = 0;
		const encoded = raw.subarray(part.offset, part.offset + part.length);
		const source = new ReadableStream({
			pull(controller) {
				if (position >= encoded.length) return controller.close();
				const size = 1 + Math.floor(next() * 17);
				controller.enqueue(encoded.slice(position, position + size));
				position += size;
			},
		});
		const decoded = await new Response(lib.decodePartStream(source, part.encoding)).arrayBuffer();
		sameBytes(decoded, parsed.attachments[0].content, `round ${round} (${kind}, ${JSON.stringify(eol)})`);
	}
});

// ---------------------------------------------------------------------------------------------
// Deleting and the quota

test("deleting a message frees all its storage, and the quota matches the stored bytes", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithPdf();
	await importInto(f, raw);
	const message = latestMessage(f);
	const usage = await lib.getStorageUsage(f.env, "u1");
	assert.equal(usage.mail, f.storedBytes(), "the quota counts exactly the stored bytes");
	assert.equal(usage.mail, raw.byteLength);

	await lib.deleteMessageWithObjects(f.env, lib.getDb(f.env), message.id, message.rawKey);
	assert.equal(f.bucket.objects.size, 0, "nothing is left in storage");
	assert.equal(f.get("SELECT count(*) AS n FROM message_attachments").n, 0, "no attachment rows are left");
	assert.equal((await lib.getStorageUsage(f.env, "u1")).mail, 0);
});

// ---------------------------------------------------------------------------------------------
// Drafts and sent copies

test("drafts and sent copies: a forward or upload has its own object, a sent copy keeps one copy, an imported draft reads from its original", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithPdf();
	await importInto(f, raw);
	const original = latestMessage(f);

	// Forwarding: the composer draft gets its own copy of the file (the source may be deleted later).
	const draftId = "msg-draft";
	f.run("INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, status, text_body, created_at) VALUES (?, 'mb1', 'u1', 'outbound', 'kevin@example.com', '', 'draft', 'See below', ?)", draftId, now());
	const copied = await lib.copyMessageAttachments(f.env, original.id, draftId);
	assert.equal(copied.length, 1);
	const [draftRow] = attachmentRows(f, draftId);
	assert.ok(draftRow.r2Key, "the draft's file is its own object");
	assert.equal(draftRow.rawPart, null);
	sameBytes(f.bucket.objects.get(draftRow.r2Key), pdfBytes, "an exact copy of the decoded file, not of the message");
	assert.equal((await lib.getStorageUsage(f.env, "u1")).mail, raw.byteLength + "See below".length + FILE, "each stored copy counts once");

	// Sending the draft: the sent copy stores its attachment once, as its own object, and no original MIME.
	const contents = await lib.loadMessageAttachmentContents(f.env, draftId);
	sameBytes(contents[0].content, pdfBytes);
	const result = await lib.sendEmail(f.env, { userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Fwd: The offer", text: "See below", attachments: contents, publicOrigin: "https://mail.example.com" });
	const sentRow = f.get("SELECT raw_r2_key AS rawKey, status FROM messages WHERE id = ?", result.messageId);
	assert.equal(sentRow.rawKey, null, "a sent copy keeps no original MIME");
	const sentAttachments = attachmentRows(f, result.messageId);
	assert.equal(sentAttachments.length, 1);
	assert.ok(sentAttachments[0].r2Key);
	sameBytes(f.bucket.objects.get(sentAttachments[0].r2Key), pdfBytes);
	assert.equal(f.sent.length, 1, "the message went out");

	// Deleting the draft after sending frees its copy only.
	await lib.deleteMessageWithObjects(f.env, lib.getDb(f.env), draftId, null);
	assert.equal(f.bucket.objects.has(draftRow.r2Key), false);
	assert.ok(f.bucket.objects.has(sentAttachments[0].r2Key) && f.bucket.objects.has(original.rawKey));
	const bodies = f.all("SELECT coalesce(length(cast(text_body AS blob)), 0) + coalesce(length(cast(html_body AS blob)), 0) AS n FROM messages WHERE raw_r2_key IS NULL").reduce((sum, row) => sum + row.n, 0);
	assert.equal((await lib.getStorageUsage(f.env, "u1")).mail, f.storedBytes() + bodies, "the quota is the stored objects plus composer bodies");
});

test("an imported draft keeps its attachments inside its original, and sending reads them from there", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithPdf("draft-1");
	await importInto(f, raw, "drafts");
	const draft = latestMessage(f);
	assert.equal(draft.status, "draft");
	assert.deepEqual([...f.bucket.objects.keys()], [draft.rawKey]);
	const [row] = attachmentRows(f, draft.id);
	assert.equal(row.r2Key, null);
	const [content] = await lib.loadMessageAttachmentContents(f.env, draft.id);
	sameBytes(content.content, pdfBytes, "the send path gets the exact file");
	// A file added to it in the composer is its own object, and counts on top of the original.
	await lib.storeMessageAttachments(f.env, draft.id, [{ filename: "note.txt", type: "text/plain", content: new TextEncoder().encode("added later").buffer }]);
	assert.equal((await lib.getStorageUsage(f.env, "u1")).mail, f.storedBytes(), "original plus the added file, as stored");
});

// ---------------------------------------------------------------------------------------------
// Drive → Attachments, Save to Drive (also the assistant's save_attachments_to_drive)

test("Drive's Attachments view lists, opens, trashes and restores an attachment kept in the original", async (t) => {
	const f = await createFixture(t);
	await importInto(f, messageWithPdf());
	const message = latestMessage(f);
	const [row] = attachmentRows(f, message.id);
	const db = lib.getDb(f.env);

	const listed = await lib.listDriveAttachments(db, kevin, []);
	assert.deepEqual(listed.map((item) => [item.id, item.name, item.size, item.trashedAt]), [[row.id, "offer.pdf", FILE, null]]);

	const opened = await routes.driveContent.GET(request(`/api/drive/attachments/${row.id}/content`), params({ id: row.id }));
	assert.equal(opened.status, 200);
	assert.equal(opened.headers.get("Content-Type"), "application/pdf");
	sameBytes(await opened.arrayBuffer(), pdfBytes);

	const action = (name) => routes.driveAttachments.POST(request("/api/drive/attachments", { method: "POST", body: JSON.stringify({ action: name, ids: [row.id] }), headers: { "Content-Type": "application/json" } }));
	assert.equal((await action("trash")).status, 200);
	assert.deepEqual(await lib.listDriveAttachments(db, kevin, []), []);
	assert.deepEqual((await lib.listDriveAttachments(db, kevin, [], true)).map((item) => item.id), [row.id], "in the Drive trash");
	assert.equal((await action("restore")).status, 200);
	assert.deepEqual((await lib.listDriveAttachments(db, kevin, [])).map((item) => item.id), [row.id], "back on the email");
	assert.deepEqual([...f.bucket.objects.keys()], [message.rawKey], "trash and restore never touch the original");
});

test("Save to Drive makes the user's own Drive copy of an attachment kept in the original, which outlives the message", async (t) => {
	const f = await createFixture(t);
	await importInto(f, messageWithPdf());
	const message = latestMessage(f);
	const [row] = attachmentRows(f, message.id);
	const saved = await lib.saveAttachmentToDrive(f.env, kevin, message.id, row.id);
	assert.equal(saved.ok, true);
	const item = f.get("SELECT r2_key AS key, size FROM drive_items WHERE id = ?", saved.item.id);
	assert.equal(item.size, FILE);
	sameBytes(f.bucket.objects.get(item.key), pdfBytes);
	const again = await lib.saveAttachmentToDrive(f.env, kevin, message.id, row.id);
	assert.equal(again.alreadySaved, true, "saving twice finds the first copy");

	await lib.deleteMessageWithObjects(f.env, lib.getDb(f.env), message.id, message.rawKey);
	assert.deepEqual([...f.bucket.objects.keys()], [item.key], "the message is gone, the user's Drive file stays");
});
