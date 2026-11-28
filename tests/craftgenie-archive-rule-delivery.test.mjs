// CraftGenie fork (#7): mail an "archive" mailbox rule files on arrival is delivered like mail a rule
// files in a folder, so the mailbox's automatic reply still goes out. The real processInboundMessage
// runs against SQLite with every migration; sendMailboxAutoReply is recorded instead of sending.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-archive-rule-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

const common = {
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "postal-mime", "mimetext", "zod"],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
};
const mocks = {
	"@/lib/email/auto-reply": "export async function sendMailboxAutoReply(env, input) { (globalThis.autoReplies ??= []).push(input); }",
};
await build({
	...common,
	stdin: { contents: `export { processInboundMessage } from "./src/lib/email/inbound";`, resolveDir: root, loader: "ts" },
	outfile: join(outDir, "inbound.mjs"),
	plugins: [{
		name: "auto-reply-mock",
		setup(builder) {
			builder.onResolve({ filter: /.*/ }, (args) => (args.path in mocks ? { path: args.path, namespace: "mock" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path], loader: "js" }));
		},
	}],
});
await build({
	...common,
	entryPoints: { database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const lib = await load("inbound");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

test("archive rule: mail archived on arrival still gets the mailbox's automatic reply, as mail filed in a folder does", async (t) => {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("no network in tests"); };
	t.after(() => { globalThis.fetch = originalFetch; });
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	const now = Math.floor(Date.now() / 1000);
	run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES ('owner', 'owner@example.com', 'Olivia', 'x', 0, ?)", now);
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.com', 'zone', 'active', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('support', 'owner', 'd1', 'support', 'shared', ?)", now);
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f-news', 'owner', 'support', 'News', ?)", now);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, created_at) VALUES ('r-tax', 'owner', 'd1', 'mailbox', 'accountant@', 'email', 'contains', 'accountant@', 'support', 'archive', ?)", now);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, action, created_at) VALUES ('r-news', 'owner', 'd1', 'mailbox', 'news@', 'email', 'contains', 'news@', 'support', 'f-news', 'store', ?)", now);

	const objects = new Map();
	const env = {
		DB: database,
		BUCKET: {
			async get(key) { const value = objects.get(key); return value ? { arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength), body: null, size: value.byteLength } : null; },
			async head(key) { return objects.has(key) ? { size: objects.get(key).byteLength } : null; },
			async put(key, value) { objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value)); },
			async delete(key) { objects.delete(key); },
		},
	};
	globalThis.autoReplies = [];
	const deliver = async (from, id) => {
		const key = `inbound/${id}.eml`;
		await env.BUCKET.put(key, [`From: ${from}`, "To: support@example.com", `Subject: ${id}`, `Message-ID: <${id}@vendor.test>`, "Date: Mon, 16 Nov 2026 09:00:00 +0000", "Content-Type: text/plain", "", "Hello", ""].join("\r\n"));
		await lib.processInboundMessage(env, { from, to: "support@example.com", rawR2Key: key });
		return all("SELECT status, folder_id FROM messages WHERE raw_r2_key = ?", key)[0];
	};

	assert.deepEqual(await deliver("news@vendor.test", "weekly"), { status: "received", folder_id: "f-news" });
	assert.deepEqual(await deliver("accountant@ledger.test", "statement"), { status: "archived", folder_id: null });
	assert.deepEqual(globalThis.autoReplies.map((reply) => reply.fromAddress), ["news@vendor.test", "accountant@ledger.test"]);
});
