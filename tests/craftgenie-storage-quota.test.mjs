// CraftGenie fork: per-user storage quota covering mail and Drive (issue #5).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-storage-quota-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

// worker.ts needs the Workers runtime only for these two modules, neither of which the email handler uses.
writeFileSync(join(outDir, "vinext-stub.mjs"), "export default { fetch() { return new Response('stub'); } };\n");
writeFileSync(join(outDir, "cloudflare-workers-stub.mjs"), "export class DurableObject {}\nexport const env = {};\n");
// The Drive routes authenticate through cookies; the tests hand them the user directly.
const driveAuthStub = "export async function authorizeDrive() { return globalThis.__quotaDriveAuth; }";

// A developer's DATABASE_URL must not redirect the bundles away from the test database.
for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];

await build({
	entryPoints: {
		quota: join(root, "src/lib/quota/service.ts"),
		utils: join(root, "src/lib/quota/quota-utils.ts"),
		backfill: join(root, "src/lib/quota/backfill.ts"),
		intake: join(root, "src/lib/email/intake.ts"),
		provider: join(root, "src/lib/email/provider-intake.ts"),
		importService: join(root, "src/lib/import/service.ts"),
		importJobs: join(root, "src/lib/import/jobs.ts"),
		attachments: join(root, "src/lib/email/attachments.ts"),
		cleanup: join(root, "src/lib/email/message-cleanup.ts"),
		smtp: join(root, "server/runtime/smtp.ts"),
		worker: join(root, "worker.ts"),
		driveUpload: join(root, "src/app/api/drive/upload/route.ts"),
		backups: join(root, "src/lib/backups/export.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"cloudflare:workers": join(outDir, "cloudflare-workers-stub.mjs"),
		"vinext/server/fetch-handler": join(outDir, "vinext-stub.mjs"),
		// next has no exports map, so Node's ESM resolver needs the file name.
		"next/server": "next/server.js",
	},
	plugins: [{
		name: "drive-auth-stub",
		setup(builder) {
			builder.onResolve({ filter: /^@\/lib\/drive\/auth$/ }, () => ({ path: "drive-auth", namespace: "stub" }));
			builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: driveAuthStub, loader: "js" }));
		},
	}],
	logLevel: "silent",
});

// The upload route reads the session and the env itself; a separate bundle keeps these stubs away from the modules above.
const routeStubs = {
	"@/lib/auth/cookies": "export async function requireUser() { return globalThis.__quotaRouteUser; }",
	"@/lib/cloudflare": "export function getEnv() { return globalThis.__quotaRouteEnv; }",
};
await build({
	entryPoints: { importRoute: join(root, "src/app/api/import/messages/route.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/server": "next/server.js" },
	plugins: [{
		name: "route-stubs",
		setup(builder) {
			builder.onResolve({ filter: /^@\/lib\/(auth\/cookies|cloudflare)$/ }, ({ path }) => ({ path, namespace: "route-stub" }));
			builder.onLoad({ filter: /.*/, namespace: "route-stub" }, ({ path }) => ({ contents: routeStubs[path], loader: "js" }));
		},
	}],
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const quota = await load("quota");
const utils = await load("utils");
const { runRawSizeBackfill } = await load("backfill");
const { intakeIncomingMail } = await load("intake");
const { intakeProviderMail } = await load("provider");
const { importMessagesToMailbox } = await load("importService");
const { processImportJob } = await load("importJobs");
const { copyMessageAttachments } = await load("attachments");
const { deleteMessageWithObjects } = await load("cleanup");
const { startSmtpListener } = await load("smtp");
const worker = (await load("worker")).default;
const driveUpload = await load("driveUpload");
const importRoute = await load("importRoute");
const { exportDatabaseRecords, restoreDatabaseRecords } = await load("backups");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const now = () => Math.floor(Date.now() / 1000);
const QUOTA = 10_000;

/**
 * One domain with an admin, Kevin (who also owns the shared "team" mailbox) and Iris.
 * The installation sends system mail through Cloudflare, captured in `sent`.
 */
async function createFixture(t, { defaultQuota = QUOTA, withSettings = true } = {}) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const get = (sql, ...params) => database.db.prepare(sql).get(...params);
	run("INSERT INTO users (id, email, reset_email, name, password_hash, role, is_primary_admin, created_at) VALUES ('adm', 'admin@example.com', 'owner@outside.test', 'Admin', 'x', 'admin', 1, ?)", now());
	run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)", now());
	run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'iris@example.com', 'Iris', 'x', ?)", now());
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at) VALUES ('d1', 'adm', 'example.com', 'zone', 'active', 'cloudflare', 1, ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-adm', 'adm', 'd1', 'admin', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb2', 'u2', 'd1', 'iris', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-team', 'u1', 'd1', 'team', 'shared', ?)", now());
	run("INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc1', 'mb-team', 'u2', 'full_access', ?)", now());
	if (withSettings) {
		run("INSERT INTO app_settings (id, storage_quota_bytes, updated_at) VALUES ('default', ?, ?) ON CONFLICT(id) DO UPDATE SET storage_quota_bytes = excluded.storage_quota_bytes", defaultQuota, now());
	}

	const sent = [];
	const queued = [];
	const objects = new Map();
	const env = {
		DB: database,
		EMAIL: { async send(message) { sent.push(message); return { messageId: `<sys-${sent.length}@example.com>` }; } },
		INBOUND_QUEUE: { async send(message) { queued.push(message); } },
		OUTBOUND_QUEUE: { async send() {} },
		BUCKET: {
			async put(key, value) { objects.set(key, value); return { key }; },
			// Ranges and streamed bodies: attachments are read from their part of the original MIME.
			async get(key, options) {
				const value = objects.get(key);
				if (value === undefined) return null;
				const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value instanceof Uint8Array ? value : value);
				const offset = options?.range ? (options.range.suffix != null ? Math.max(bytes.length - options.range.suffix, 0) : options.range.offset ?? 0) : 0;
				const slice = bytes.slice(offset, options?.range?.length != null ? offset + options.range.length : bytes.length);
				return { arrayBuffer: async () => slice.buffer, size: bytes.byteLength, get body() { return new Response(slice).body; } };
			},
			async head(key) { const value = objects.get(key); return value === undefined ? null : { key, size: value.byteLength ?? 0 }; },
			// R2's delete takes one key or a list of keys.
			async delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
			async createMultipartUpload() { return { uploadId: "upload-1", async abort() {} }; },
		},
	};
	let counter = 0;
	const addMessage = ({ mailboxId = "mb1", userId = "u1", rawSize = null, rawKey = null, text = null, html = null, status = "received" } = {}) => {
		const id = `msg-${++counter}`;
		run("INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, status, text_body, html_body, raw_r2_key, raw_size, created_at) VALUES (?, ?, ?, 'inbound', 'anna@example.org', 'kevin@example.com', ?, ?, ?, ?, ?, ?)",
			id, mailboxId, userId, status, text, html, rawKey, rawSize, now());
		return id;
	};
	// `inOriginal`: a received or imported attachment, kept only inside the message's original MIME (no object of its own).
	const addAttachment = (messageId, size, { inOriginal = false } = {}) => run("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, raw_part, created_at) VALUES (?, ?, 'a.pdf', 'application/pdf', ?, ?, ?, ?)", `att-${++counter}`, messageId, size, inOriginal ? null : `att/${counter}`, inOriginal ? 0 : null, now());
	const addDriveFile = (ownerId, size) => run("INSERT INTO drive_items (id, owner_id, kind, name, size, created_at, updated_at) VALUES (?, ?, 'file', 'f.bin', ?, ?, ?)", `drv-${++counter}`, ownerId, size, now(), now());
	/** Fills Kevin's mailbox to `percent` of the default quota. */
	const fillKevin = (percent) => addMessage({ rawSize: Math.round((QUOTA * percent) / 100) });
	return { database, env, run, get, sent, queued, objects, addMessage, addAttachment, addDriveFile, fillKevin };
}

const rawMessage = (to = "kevin@example.com") => new TextEncoder().encode([
	"From: Anna <anna@example.org>",
	`To: ${to}`,
	"Subject: Hello",
	"Message-ID: <hello-1@example.org>",
	"Date: Tue, 2 Feb 2021 10:00:00 +0000",
	"",
	"Hello there",
].join("\r\n")).buffer;

// ---------------------------------------------------------------------------------------------
// Usage

test("usage counts each message once: its original MIME when stored, else its bodies and attachments; every mailbox the user owns, plus Drive", async (t) => {
	const f = await createFixture(t);
	// A received message: its attachment is stored only inside the original MIME and its bodies are a
	// decoded copy of part of it, so only the original counts (attachments used to be counted twice).
	const received = f.addMessage({ rawSize: 1000, text: "héllo", html: "<p>日本</p>" });
	f.addAttachment(received, 300, { inOriginal: true });
	// A composer draft or sent copy has no original MIME: its bodies and attachments are what is stored.
	// "héllo" is 6 bytes and "<p>日本</p>" 13: bodies count in bytes, not characters.
	const composed = f.addMessage({ text: "héllo", html: "<p>日本</p>", status: "sent" });
	f.addAttachment(composed, 300);
	// A shared mailbox counts against its owner, and Trash counts until purged.
	f.addMessage({ mailboxId: "mb-team", rawSize: 500, status: "trash" });
	// A message whose mailbox was deleted still belongs to its user.
	f.addMessage({ mailboxId: null, rawSize: 50 });
	f.addDriveFile("u1", 2000);
	// Iris's mail and files are hers, even in the mailbox Kevin shares with her.
	f.addMessage({ mailboxId: "mb2", userId: "u2", rawSize: 9999, text: "x" });
	f.addDriveFile("u2", 7777);

	const usage = await quota.getStorageUsage(f.env, "u1");
	assert.deepEqual(usage, { mail: 1000 + (6 + 13 + 300) + 500 + 50, drive: 2000, total: 1869 + 2000 });
	assert.deepEqual(await quota.getStorageUsage(f.env, "u2"), { mail: 9999, drive: 7777, total: 9999 + 7777 });
	assert.deepEqual(await quota.getStorageUsage(f.env, "nobody"), { mail: 0, drive: 0, total: 0 });
});

test("an imported draft counts its original plus the files added to it, as stored", async (t) => {
	const f = await createFixture(t);
	// Imported as a draft (JMAP Email/import or a file import into Drafts), then edited in the composer:
	// its imported 300-byte file is inside the 1,000-byte original; a 20,000-byte file added later is its own object.
	const draft = f.addMessage({ rawKey: "drafts/msg-1.eml", rawSize: 1000, text: "abc", status: "draft" });
	f.addAttachment(draft, 300, { inOriginal: true });
	f.addAttachment(draft, 20_000);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 1000 + 20_000);
});

test("an edited draft keeps counting its added files after it is moved to Trash or a folder", async (t) => {
	const f = await createFixture(t);
	// The status changes on a move, so the count cannot depend on it: a 1,000-byte original and a
	// 20,000-byte file added in the composer still count 20,000 bytes and more once the draft is in Trash.
	const moved = f.addMessage({ rawKey: "drafts/msg-1.eml", rawSize: 1000, text: "abc", status: "draft" });
	f.addAttachment(moved, 20_000);
	f.run("UPDATE messages SET status = 'trash' WHERE id = ?", moved);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 1000 + 20_000);
	// A body that grew past the kept original counts too, with no attachment at all.
	f.addMessage({ rawKey: "drafts/msg-2.eml", rawSize: 10, text: "x".repeat(500), status: "archived" });
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 1000 + 20_000 + 500);
});

test("a message whose original MIME is missing (backfilled as 0) or not yet sized counts its bodies and attachments", async (t) => {
	const f = await createFixture(t);
	const missing = f.addMessage({ rawKey: "inbound/gone.eml", rawSize: 0, text: "abc" });
	f.addAttachment(missing, 400);
	const unsized = f.addMessage({ rawKey: "inbound/old.eml", rawSize: null, html: "<b>x</b>" });
	f.addAttachment(unsized, 200);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 3 + 400 + 8 + 200);
});

/** env.DB as D1 behaves: a statement may bind at most 100 values. */
function withD1ParameterLimit(database) {
	return new Proxy(database, {
		get(target, property) {
			if (property !== "prepare") return Reflect.get(target, property);
			return (sql) => {
				const statement = target.prepare(sql);
				const bind = statement.bind.bind(statement);
				statement.bind = (...values) => {
					if (values.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${values.length})`);
					return bind(...values);
				};
				return statement;
			};
		},
	});
}

test("usage of an account owning more than 100 mailboxes stays within D1's 100 bound parameters", async (t) => {
	const f = await createFixture(t);
	for (let index = 0; index < 150; index += 1) f.run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES (?, 'u1', 'd1', ?, ?)", `mbx-${index}`, `box${index}`, now());
	const last = f.addMessage({ mailboxId: "mbx-149", text: "x".repeat(700) });
	f.addAttachment(last, 300);
	f.addMessage({ mailboxId: "mbx-3", rawSize: 1000 });
	const env = { ...f.env, DB: withD1ParameterLimit(f.database) };
	assert.deepEqual(await quota.getStorageUsage(env, "u1"), { mail: 2000, drive: 0, total: 2000 });

	// The sweep reads accounts a page at a time and sums their usage within the limit too.
	f.fillKevin(10_000);
	const result = await quota.runStorageWarningSweep(env);
	assert.equal(result.notified, 1);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 100);
});

test("deleting mail frees space immediately", async (t) => {
	const f = await createFixture(t);
	const id = f.addMessage({ rawSize: 4000, status: "trash" });
	f.addAttachment(id, 1000, { inOriginal: true });
	assert.equal((await quota.getStorageUsage(f.env, "u1")).total, 4000);
	f.run("DELETE FROM messages WHERE id = ?", id);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).total, 0);
});

// ---------------------------------------------------------------------------------------------
// Attachments count once (they used to count twice: inside the original MIME and extracted)

const FIVE_MB = 5_000_000;

/** A real message with one 5 MB PDF attachment, base64 in 76-character lines as mail clients send it. */
function messageWithAttachment(messageId) {
	const content = Buffer.alloc(FIVE_MB);
	for (let index = 0; index < content.length; index += 1) content[index] = (index * 31 + 7) % 251;
	const base64 = content.toString("base64").replace(/.{76}/g, "$&\r\n");
	return new TextEncoder().encode([
		"From: Anna <anna@example.org>",
		"To: kevin@example.com",
		"Subject: The offer",
		`Message-ID: <${messageId}@example.org>`,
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
		base64,
		"--b1--",
		"",
	].join("\r\n")).buffer;
}

const importInto = (f, mailboxId, raw, filename = "offer.eml") => importMessagesToMailbox(f.env, { userId: "u1", mailboxId, destination: { type: "system", section: "inbox" }, messages: [{ filename, raw }] });
const messageIn = (f, mailboxId) => f.get("SELECT id, raw_r2_key AS rawKey, raw_size AS rawSize FROM messages WHERE mailbox_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", mailboxId);

test("a message with a 5 MB attachment counts its message size once, not twice", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithAttachment("offer-1");
	assert.equal((await importInto(f, "mb1", raw)).imported, 1);
	const message = messageIn(f, "mb1");
	// Only the original MIME is stored; the attachment is read from it (no extracted copy).
	assert.equal(message.rawSize, raw.byteLength);
	assert.equal(f.get("SELECT size FROM message_attachments WHERE message_id = ?", message.id).size, FIVE_MB);
	assert.deepEqual([...f.objects.keys()], [message.rawKey]);
	// The quota counts the message as the sender sent it: 5 MB in base64 is about 6.8 MB, as Gmail and IMAP report it.
	const usage = await quota.getStorageUsage(f.env, "u1");
	assert.equal(usage.mail, raw.byteLength);
	assert.ok(usage.mail < 7_000_000, `${usage.mail} bytes is about 6.8 MB, not about 11.8 MB`);
});

test("deleting a message with an attachment gives all of its space back", async (t) => {
	const f = await createFixture(t);
	await importInto(f, "mb1", messageWithAttachment("offer-1"));
	const message = messageIn(f, "mb1");
	assert.ok((await quota.getStorageUsage(f.env, "u1")).mail > FIVE_MB);
	await deleteMessageWithObjects(f.env, quota.databaseFor(f.env), message.id, message.rawKey);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 0);
	const left = [...f.objects.keys()].filter((key) => key.startsWith("imports/") || key.startsWith("attachments/"));
	assert.deepEqual(left, [], "the original, the only copy, is gone");
});

test("duplicates and forwards: each stored copy counts once", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithAttachment("offer-1");
	await importInto(f, "mb1", raw);
	// The same message again into the same mailbox is skipped, so nothing more is stored or counted.
	assert.equal((await importInto(f, "mb1", raw, "again.eml")).skipped, 1);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, raw.byteLength);
	// The same message in a second mailbox of Kevin's is a second stored copy.
	await importInto(f, "mb-team", raw);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 2 * raw.byteLength);

	// Forwarding copies the attachment onto a composer draft, which has no original MIME:
	// the draft counts its body and its own copy of the file, once.
	const original = messageIn(f, "mb1");
	const draft = f.addMessage({ text: "See below", status: "draft" });
	await copyMessageAttachments(f.env, original.id, draft);
	assert.equal(f.get("SELECT count(*) AS n FROM message_attachments WHERE message_id = ?", draft).n, 1);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 2 * raw.byteLength + "See below".length + FIVE_MB);
});

test("mail bounces at 100 percent of real message size, and is accepted again after a deletion", async (t) => {
	const f = await createFixture(t);
	const raw = messageWithAttachment("offer-1");
	// 11 MB: one message of about 6.8 MB fits. Counted twice (about 11.8 MB), it would already bounce.
	await quota.setStorageQuotaOverride(f.env, "u1", 11_000_000);
	await importInto(f, "mb1", raw);
	const port = await startListener(t, f.env);
	const rcpt = async () => (await smtpConversation(port, ["EHLO c", "MAIL FROM:<a@example.org>", "RCPT TO:<kevin@example.com>"]))[3];
	assert.match(await rcpt(), /^250 /);

	await importInto(f, "mb-team", raw);
	assert.match(await rcpt(), /^552 5\.2\.2 Mailbox full/);

	const copy = messageIn(f, "mb-team");
	await deleteMessageWithObjects(f.env, quota.databaseFor(f.env), copy.id, copy.rawKey);
	assert.match(await rcpt(), /^250 /);
});

test("after the fix deploys, an account that was full only because of double counting is re-armed by the next sweep", async (t) => {
	const f = await createFixture(t);
	// Stored under the old count: 6,000 bytes of original MIME + its 5,000-byte attachment = 110% of 10,000.
	const id = f.addMessage({ rawKey: "inbound/a.eml", rawSize: 6000 });
	f.addAttachment(id, 5000, { inOriginal: true });
	f.run("UPDATE users SET storage_warning_level = 100 WHERE id = 'u1'");
	assert.equal(await quota.isOverStorageQuota(f.env, "u1"), false, "enforcement uses the new count at once");
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 0);
	assert.equal(f.sent.length, 0, "going down sends no email");
});

test("the quota is the app default unless the account overrides it; null is unlimited", async (t) => {
	const f = await createFixture(t);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), QUOTA);
	await quota.setStorageQuotaOverride(f.env, "u1", 500);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), 500);
	await quota.setStorageQuotaOverride(f.env, "u1", null);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), null);
	await quota.setStorageQuotaOverride(f.env, "u1", "default");
	assert.equal(await quota.getStorageQuota(f.env, "u1"), QUOTA);
	await quota.setDefaultStorageQuota(f.env, null);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), null);
	assert.equal(await quota.getStorageQuota(f.env, "u2"), null);
});

test("an installation without app settings has no quota", async (t) => {
	const f = await createFixture(t, { withSettings: false });
	f.fillKevin(500);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), null);
	assert.equal(await quota.isOverStorageQuota(f.env, "u1"), false);
});

test("the migration carries an existing Drive cap over as the default quota", async (t) => {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	const migrations = mkdtempSync(join(outDir, "migrations-"));
	const { readdirSync, copyFileSync, mkdirSync } = await import("node:fs");
	const source = join(root, "drizzle/migrations");
	const files = readdirSync(source).filter((name) => name.endsWith(".sql")).sort();
	const quotaMigration = files.find((name) => name.endsWith("_storage_quota.sql"));
	assert.ok(quotaMigration, "the storage quota migration exists");
	for (const name of files.filter((name) => name < quotaMigration)) copyFileSync(join(source, name), join(migrations, name));
	mkdirSync(join(migrations, "meta"), { recursive: true });
	await applyMigrations(database, migrations);
	database.db.prepare("INSERT INTO app_settings (id, drive_storage_limit_bytes, updated_at) VALUES ('default', 123456, ?) ON CONFLICT(id) DO UPDATE SET drive_storage_limit_bytes = 123456").run(now());
	copyFileSync(join(source, quotaMigration), join(migrations, quotaMigration));
	await applyMigrations(database, migrations);
	assert.equal(database.db.prepare("SELECT storage_quota_bytes AS quota FROM app_settings WHERE id = 'default'").get().quota, 123456);
});

test("quota levels and warning crossings", () => {
	assert.equal(utils.quotaLevel(0, null), 0);
	assert.equal(utils.quotaLevel(10 ** 12, null), 0);
	assert.equal(utils.quotaLevel(79, 100), 0);
	assert.equal(utils.quotaLevel(80, 100), 80);
	assert.equal(utils.quotaLevel(95, 100), 95);
	assert.equal(utils.quotaLevel(100, 100), 100);
	assert.equal(utils.quotaLevel(1, 0), 100);
	assert.equal(utils.quotaLevel(0, 0), 100);
});

// ---------------------------------------------------------------------------------------------
// Inbound mail: refused with a bounce at RCPT / setReject, never accepted and dropped

/** A minimal SMTP client: sends each command and collects the final reply line for it. */
async function smtpConversation(port, commands) {
	const socket = createConnection({ port, host: "127.0.0.1" });
	socket.setEncoding("utf8");
	let buffer = "";
	const waiters = [];
	socket.on("data", (chunk) => {
		buffer += chunk;
		let index;
		while ((index = buffer.indexOf("\r\n")) >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 2);
			// Continuation lines ("250-...") belong to the same reply.
			if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) waiters.shift()?.(line);
		}
	});
	const next = () => new Promise((resolve) => waiters.push(resolve));
	const replies = [await next()];
	for (const command of commands) {
		const reply = next();
		socket.write(`${command}\r\n`);
		replies.push(await reply);
	}
	socket.end();
	return replies;
}

async function startListener(t, env) {
	const server = startSmtpListener(env, { sendRaw: async () => undefined }, { port: 0, host: "127.0.0.1", maxSize: 1024 * 1024, hostname: "mx.example.com", tls: null });
	t.after(() => new Promise((resolve) => server.close(resolve)));
	if (!server.server.listening) await new Promise((resolve) => server.server.once("listening", resolve));
	return server.server.address().port;
}

test("SMTP answers 552 5.2.2 at RCPT for an over-quota recipient and 250 for another user on the same domain", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	const port = await startListener(t, f.env);
	const body = ["From: anna@example.org", "To: iris@example.com", "Subject: Hi", "", "Hello", "."].join("\r\n");
	const replies = await smtpConversation(port, [
		"EHLO client.example.org",
		"MAIL FROM:<anna@example.org>",
		"RCPT TO:<kevin@example.com>",
		"RCPT TO:<team@example.com>",
		"RCPT TO:<iris@example.com>",
		"DATA",
		body,
		"QUIT",
	]);
	assert.match(replies[3], /^552 5\.2\.2 Mailbox full/);
	// The shared mailbox is Kevin's, so it is full too.
	assert.match(replies[4], /^552 5\.2\.2 Mailbox full/);
	assert.match(replies[5], /^250 /);
	assert.match(replies[6], /^354 /);
	assert.match(replies[7], /^250 /);
	// Only the accepted recipient was stored and queued: nothing was accepted and then dropped.
	assert.deepEqual(f.queued.map((message) => message.to), ["iris@example.com"]);
});

test("SMTP accepts an over-quota user's mail again once space is freed", async (t) => {
	const f = await createFixture(t);
	const id = f.fillKevin(120);
	const port = await startListener(t, f.env);
	assert.match((await smtpConversation(port, ["EHLO c", "MAIL FROM:<a@example.org>", "RCPT TO:<kevin@example.com>"]))[3], /^552 /);
	f.run("DELETE FROM messages WHERE id = ?", id);
	assert.match((await smtpConversation(port, ["EHLO c", "MAIL FROM:<a@example.org>", "RCPT TO:<kevin@example.com>"]))[3], /^250 /);
});

/** A ForwardableEmailMessage stand-in for the Cloudflare email handler. */
function cloudflareMessage(to) {
	const raw = rawMessage(to);
	return {
		from: "anna@example.org",
		to,
		rawSize: raw.byteLength,
		raw: new Response(raw).body,
		headers: new Headers({ subject: "Hello" }),
		rejected: null,
		setReject(reason) { this.rejected = reason; },
		async forward() { throw new Error("not expected"); },
	};
}

test("the Cloudflare email handler rejects mail for an over-quota user and stores mail for others", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	const ctx = { waitUntil() {}, passThroughOnException() {} };
	const full = cloudflareMessage("kevin@example.com");
	await worker.email(full, f.env, ctx);
	assert.equal(full.rejected, "Mailbox full");
	assert.equal(f.queued.length, 0);

	const fine = cloudflareMessage("iris@example.com");
	await worker.email(fine, f.env, ctx);
	assert.equal(fine.rejected, null);
	assert.deepEqual(f.queued.map((message) => message.to), ["iris@example.com"]);
});

test("the relay webhook intake rejects for an over-quota user, so the relay bounces the live message", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	const reasons = [];
	const result = await intakeIncomingMail(f.env, { from: "anna@example.org", to: "kevin@example.com", raw: rawMessage(), headers: {} }, { reject: (reason) => { reasons.push(reason); } });
	assert.deepEqual(result, { action: "reject", reason: "Mailbox full" });
	assert.deepEqual(reasons, ["Mailbox full"]);
	assert.equal(f.queued.length, 0);
	const stored = await intakeIncomingMail(f.env, { from: "anna@example.org", to: "iris@example.com", raw: rawMessage("iris@example.com"), headers: {} }, {});
	assert.equal(stored.action, "store");
});

test("provider intake stores mail for an over-quota user; the sweep then alerts the admin once", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	const first = await intakeProviderMail(f.env, { from: "anna@example.org", recipients: ["kevin@example.com"], raw: rawMessage() });
	assert.deepEqual(first, { delivered: 1, dropped: null });
	assert.deepEqual(f.queued.map((message) => message.to), ["kevin@example.com"]);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 100);
	const adminAlerts = () => f.sent.filter((message) => message.to.includes("owner@outside.test"));
	assert.equal(adminAlerts().length, 1);
	assert.match(adminAlerts()[0].text, /kevin@example\.com/);
	await intakeProviderMail(f.env, { from: "anna@example.org", recipients: ["kevin@example.com"], raw: rawMessage() });
	await quota.runStorageWarningSweep(f.env);
	assert.equal(adminAlerts().length, 1, "no second alert while still over");
});

test("unlimited users are never refused and their usage is not computed for intake", async (t) => {
	const f = await createFixture(t, { defaultQuota: null });
	f.fillKevin(1000);
	const reasons = [];
	const result = await intakeIncomingMail(f.env, { from: "anna@example.org", to: "kevin@example.com", raw: rawMessage(), headers: {} }, { reject: (reason) => { reasons.push(reason); } });
	assert.equal(result.action, "store");
	assert.deepEqual(reasons, []);
});

// ---------------------------------------------------------------------------------------------
// Drive and imports

test("a Drive upload over the quota is refused; mail counts toward it", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(90);
	const upload = (userId, size) => {
		globalThis.__quotaDriveAuth = { env: f.env, db: quota.databaseFor(f.env), user: { id: userId }, error: null };
		return driveUpload.POST(new Request("https://mail.example.com/api/drive/upload", { method: "POST", body: JSON.stringify({ name: "f.bin", size }) }));
	};
	const refused = await upload("u1", QUOTA * 0.2);
	assert.equal(refused.status, 413);
	assert.match((await refused.json()).error, /storage/i);
	const accepted = await upload("u1", QUOTA * 0.05);
	assert.equal(accepted.status, 200);
	const other = await upload("u2", QUOTA * 0.5);
	assert.equal(other.status, 200);
});

test("imports record the raw size of each message", async (t) => {
	const f = await createFixture(t);
	const raw = rawMessage();
	await importMessagesToMailbox(f.env, { userId: "u1", mailboxId: "mb1", destination: { type: "system", section: "inbox" }, messages: [{ filename: "a.eml", raw }] });
	assert.equal(f.get("SELECT raw_size AS size FROM messages WHERE raw_r2_key LIKE 'imports/%'").size, raw.byteLength);
});

test("an import stops at the quota with a clear job error", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	f.run("INSERT INTO import_jobs (id, user_id, mailbox_id, kind, label, status, spec, cursor, created_at, updated_at) VALUES ('imp1', 'u1', 'mb1', 'file', 'mbox', 'queued', ?, '{\"batch\":0}', ?, ?)", JSON.stringify({ destination: "inbox", batches: 1 }), now(), now());
	await processImportJob(f.env, { kind: "import.run", jobId: "imp1" });
	const job = f.get("SELECT status, error, imported FROM import_jobs WHERE id = 'imp1'");
	assert.equal(job.status, "failed");
	assert.match(job.error, /storage quota/i);
	assert.equal(job.imported, 0);
});

test("the upload import route refuses a full account, inline (Takeout) and as a job", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	globalThis.__quotaRouteEnv = f.env;
	globalThis.__quotaRouteUser = { id: "u1", role: "user", isPrimaryAdmin: false, canManageMailboxes: false };
	const upload = (background) => {
		const form = new FormData();
		form.set("mailboxId", "mb1");
		form.set("destination", "system:inbox");
		if (background) form.set("background", "1");
		form.append("files", new Blob([rawMessage()], { type: "message/rfc822" }), "a.eml");
		return importRoute.POST(new Request("https://mail.example.com/api/import/messages", { method: "POST", body: form }));
	};
	for (const background of [false, true]) {
		const response = await upload(background);
		// Not a 5xx or 413: the Takeout uploader retries those, and this will not change by retrying.
		assert.equal(response.status, 403, `background=${background}`);
		assert.match((await response.json()).error, /storage quota/i);
	}
	assert.equal(f.get("SELECT count(*) AS n FROM messages WHERE raw_r2_key LIKE 'imports/%'").n, 0);
	assert.equal(f.get("SELECT count(*) AS n FROM import_jobs").n, 0);

	// Iris has room, and her inline import goes through.
	f.run("INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc2', 'mb2', 'u2', 'full_access', ?)", now());
	globalThis.__quotaRouteUser = { id: "u2", role: "user", isPrimaryAdmin: false, canManageMailboxes: false };
	const form = new FormData();
	form.set("mailboxId", "mb2");
	form.set("destination", "system:inbox");
	form.append("files", new Blob([rawMessage("iris@example.com")], { type: "message/rfc822" }), "b.eml");
	const fine = await importRoute.POST(new Request("https://mail.example.com/api/import/messages", { method: "POST", body: form }));
	assert.equal(fine.status, 200);
	assert.equal((await fine.json()).imported, 1);
});

// ---------------------------------------------------------------------------------------------
// Warnings

test("the sweep notifies once per crossing, not again on the next run, and re-arms after usage drops", async (t) => {
	const f = await createFixture(t);
	const toKevin = () => f.sent.filter((message) => message.to.includes("kevin@example.com"));
	const fill = f.fillKevin(79);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(toKevin().length, 0);

	const second = f.fillKevin(2);
	await quota.runStorageWarningSweep(f.env);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(toKevin().length, 1);
	assert.match(toKevin()[0].subject, /80%/);

	const third = f.fillKevin(15);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(toKevin().length, 2);
	assert.match(toKevin()[1].subject, /95%/);

	for (const id of [fill, second, third]) f.run("DELETE FROM messages WHERE id = ?", id);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 0);
	assert.equal(toKevin().length, 2, "dropping below sends nothing");

	f.fillKevin(85);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(toKevin().length, 3, "a new crossing warns again");
});

test("a storage change no code path reports is picked up by the next sweep", async (t) => {
	const f = await createFixture(t);
	// Written straight to the database, as a path without any quota hook would leave it.
	f.run("INSERT INTO drive_items (id, owner_id, kind, name, size, created_at, updated_at) VALUES ('direct', 'u1', 'file', 'big.bin', ?, ?, ?)", QUOTA * 0.97, now(), now());
	assert.equal(f.sent.length, 0);
	const result = await quota.runStorageWarningSweep(f.env);
	assert.equal(result.notified, 1);
	assert.match(f.sent.find((message) => message.to.includes("kevin@example.com")).subject, /95%/);
});

test("two overlapping sweeps send one notice", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	const results = await Promise.all([quota.runStorageWarningSweep(f.env), quota.runStorageWarningSweep(f.env)]);
	assert.equal(results[0].notified + results[1].notified, 1);
	assert.equal(f.sent.filter((message) => message.to.includes("kevin@example.com")).length, 1);
	assert.equal(f.sent.filter((message) => message.to.includes("owner@outside.test")).length, 1);
});

test("the sweep skips unlimited accounts and re-arms one whose quota was removed", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(100);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 100);
	await quota.setDefaultStorageQuota(f.env, null);
	const result = await quota.runStorageWarningSweep(f.env);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 0);
	assert.equal(result.notified, 0);
	assert.equal((await quota.runStorageWarningSweep(f.env)).checked, 0, "nothing left to check");
});

test("reaching 100 percent tells the user and the admin once", async (t) => {
	const f = await createFixture(t);
	f.fillKevin(101);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level, 100);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.sent.filter((message) => message.to.includes("kevin@example.com")).length, 1);
	assert.equal(f.sent.filter((message) => message.to.includes("owner@outside.test")).length, 1);
});

test("changing an account's quota brings its warning level up to date at once; a default change at the next sweep", async (t) => {
	const f = await createFixture(t);
	const level = () => f.get("SELECT storage_warning_level AS level FROM users WHERE id = 'u1'").level;
	const fullNotices = () => f.sent.filter((message) => /full/i.test(message.subject) && message.to.includes("kevin@example.com"));
	f.fillKevin(50);

	// Lowered below usage: mail now bounces, so the user is told now, not at the next sweep.
	await quota.setStorageQuotaOverride(f.env, "u1", QUOTA / 4);
	assert.equal(level(), 100);
	assert.equal(fullNotices().length, 1);

	// Raised well above usage: the level drops, so filling the new quota notifies again.
	await quota.setStorageQuotaOverride(f.env, "u1", QUOTA * 10);
	assert.equal(level(), 0);
	f.addMessage({ rawSize: QUOTA * 10 });
	await quota.runStorageWarningSweep(f.env);
	assert.equal(fullNotices().length, 2);

	// Unlimited re-arms everything.
	await quota.setStorageQuotaOverride(f.env, "u1", null);
	assert.equal(level(), 0);

	// The installation default applies to accounts without an override, from the next sweep.
	await quota.setStorageQuotaOverride(f.env, "u1", "default");
	assert.equal(level(), 100, "back on the 10,000-byte default, Kevin is over it");
	f.run("DELETE FROM messages");
	f.fillKevin(90);
	await quota.setDefaultStorageQuota(f.env, QUOTA * 2);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(level(), 0);
	await quota.setDefaultStorageQuota(f.env, QUOTA / 2);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(level(), 100);
});

test("the admin is alerted at 100 percent even when the user's notice fails to send", async (t) => {
	const f = await createFixture(t);
	const send = f.env.EMAIL.send;
	f.env.EMAIL.send = async (message) => {
		if (message.to.includes("kevin@example.com")) throw new Error("550 recipient refused");
		return send(message);
	};
	const errors = [];
	const originalError = console.error;
	console.error = (...args) => errors.push(args.join(" "));
	t.after(() => { console.error = originalError; });
	f.fillKevin(100);
	await quota.runStorageWarningSweep(f.env);
	assert.equal(f.sent.filter((message) => message.to.includes("owner@outside.test")).length, 1);
	assert.ok(errors.some((line) => /kevin@example\.com/.test(line)), "the failed user notice is logged");
});

test("the storage status reports mail, Drive, total and quota", async (t) => {
	const f = await createFixture(t);
	f.addMessage({ rawSize: 4000 });
	f.addDriveFile("u1", 1000);
	const status = await quota.getStorageStatus(f.env, "u1");
	assert.deepEqual(status, { mail: 4000, drive: 1000, total: 5000, quota: QUOTA, percent: 50, level: 0 });
});

// ---------------------------------------------------------------------------------------------
// Backups

/** A backup of the fixture with its app_settings rows rewritten by `edit`. */
async function backupWithSettings(f, edit) {
	const document = JSON.parse(new TextDecoder().decode(await exportDatabaseRecords(f.database)));
	document.tables.app_settings = document.tables.app_settings.map(edit);
	const bytes = new TextEncoder().encode(JSON.stringify(document));
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

test("restoring a backup from before the quota keeps its Drive limit as the storage quota", async (t) => {
	const f = await createFixture(t);
	const legacy = await backupWithSettings(f, (row) => {
		const old = { ...row, drive_storage_limit_bytes: 123456 };
		delete old.storage_quota_bytes;
		delete old.raw_size_backfilled_at;
		return old;
	});
	await restoreDatabaseRecords(f.database, legacy);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), 123456);
});

test("a backup restores into a database that does not have the quota migration yet", async (t) => {
	const { readdirSync, copyFileSync, mkdirSync } = await import("node:fs");
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	const migrations = mkdtempSync(join(outDir, "migrations-"));
	const source = join(root, "drizzle/migrations");
	const files = readdirSync(source).filter((name) => name.endsWith(".sql")).sort();
	const quotaMigration = files.find((name) => name.endsWith("_storage_quota.sql"));
	for (const name of files.filter((name) => name < quotaMigration)) copyFileSync(join(source, name), join(migrations, name));
	mkdirSync(join(migrations, "meta"), { recursive: true });
	await applyMigrations(database, migrations);
	database.db.prepare("INSERT INTO app_settings (id, drive_storage_limit_bytes, updated_at) VALUES ('default', 123456, ?) ON CONFLICT(id) DO UPDATE SET drive_storage_limit_bytes = 123456").run(now());
	const bytes = await exportDatabaseRecords(database);
	await restoreDatabaseRecords(database, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
	assert.equal(database.db.prepare("SELECT drive_storage_limit_bytes AS limit_bytes FROM app_settings WHERE id = 'default'").get().limit_bytes, 123456);
});

test("restoring a current backup keeps a quota that was set to unlimited", async (t) => {
	const f = await createFixture(t);
	const current = await backupWithSettings(f, (row) => ({ ...row, storage_quota_bytes: null, drive_storage_limit_bytes: 123456 }));
	await restoreDatabaseRecords(f.database, current);
	assert.equal(await quota.getStorageQuota(f.env, "u1"), null);
});

// ---------------------------------------------------------------------------------------------
// Backfill

test("the raw size backfill fills existing messages in resumable batches and then stops scanning", async (t) => {
	const f = await createFixture(t);
	const sizes = [10, 20, 30];
	const ids = sizes.map((size, index) => {
		f.objects.set(`raw/${index}`, new Uint8Array(size).buffer);
		return f.addMessage({ rawKey: `raw/${index}` });
	});
	const missing = f.addMessage({ rawKey: "raw/missing" });
	const noRaw = f.addMessage({ text: "draft" });

	const first = await runRawSizeBackfill(f.env, { batchSize: 2, maxBatches: 1 });
	assert.deepEqual(first, { updated: 2, done: false });
	const second = await runRawSizeBackfill(f.env, { batchSize: 2, maxBatches: 5 });
	assert.deepEqual(second, { updated: 2, done: true });
	const size = (id) => f.get("SELECT raw_size AS size FROM messages WHERE id = ?", id).size;
	assert.deepEqual(ids.map(size), sizes);
	// A missing object counts as nothing rather than being retried forever.
	assert.equal(size(missing), 0);
	assert.equal(size(noRaw), null);
	assert.ok(f.get("SELECT raw_size_backfilled_at AS at FROM app_settings WHERE id = 'default'").at);

	let heads = 0;
	const head = f.env.BUCKET.head;
	f.env.BUCKET.head = async (key) => { heads += 1; return head(key); };
	f.addMessage({ rawKey: "raw/0" });
	assert.deepEqual(await runRawSizeBackfill(f.env), { updated: 0, done: true });
	assert.equal(heads, 0, "a finished backfill does not scan again");
});

test("an interrupted backfill keeps what it wrote and resumes", async (t) => {
	const f = await createFixture(t);
	for (let index = 0; index < 3; index += 1) {
		f.objects.set(`raw/${index}`, new Uint8Array(5).buffer);
		f.addMessage({ rawKey: `raw/${index}` });
	}
	const head = f.env.BUCKET.head;
	let calls = 0;
	f.env.BUCKET.head = async (key) => { calls += 1; if (calls === 3) throw new Error("storage unavailable"); return head(key); };
	await assert.rejects(runRawSizeBackfill(f.env, { batchSize: 1 }), /storage unavailable/);
	assert.equal(f.get("SELECT count(*) AS n FROM messages WHERE raw_size IS NOT NULL").n, 2);
	f.env.BUCKET.head = head;
	assert.deepEqual(await runRawSizeBackfill(f.env, { batchSize: 1 }), { updated: 1, done: true });
});
