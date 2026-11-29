// CraftGenie fork (#6): labels on messages, rules that label, star and mark read, and
// "apply to existing mail". Runs the real library code against SQLite with every migration
// applied, so the triggers that feed JMAP are the shipped ones.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-labels-"));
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
await build({
	...common,
	stdin: {
		contents: `
			export * from "./src/lib/labels/service";
			export * from "./src/lib/labels/labels-utils";
			export * from "./src/lib/rules/apply-existing";
			export { resolveInboxRuleDestination } from "./src/lib/email/routing";
			export { processInboundMessage } from "./src/lib/email/inbound";
			export { buildSearchConditions } from "./src/lib/search/conditions";
			export { parseSearchQuery } from "./src/lib/search/query-utils";
			export { keywordsFor } from "./src/lib/jmap/email-objects";
			export { filterToSql } from "./src/lib/jmap/email-query";
			export { messages } from "./src/db/schema";
			export { getDb } from "./src/db";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "labels.mjs"),
});
await build({
	...common,
	entryPoints: { database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const lib = await load("labels");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");
const { and, eq } = await import("drizzle-orm");

const seconds = (date) => Math.floor(date.getTime() / 1000);
const owner = { id: "owner", role: "user", email: "owner@example.com" };
const reader = { id: "reader", role: "user", email: "reader@example.com" };
const stranger = { id: "stranger", role: "user", email: "stranger@example.com" };

/**
 * `owner` owns a personal mailbox and the shared `support` mailbox; `reader` has read-only
 * access to `support`; `stranger` has a mailbox of their own and no access.
 */
async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const now = seconds(new Date());
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	for (const [id, name] of [["owner", "Olivia"], ["reader", "Ravi"], ["stranger", "Sam"]]) {
		run("INSERT INTO users (id, email, name, password_hash, spam_protection_enabled, created_at) VALUES (?, ?, ?, 'x', 0, ?)", id, `${id}@example.com`, name, now);
	}
	run("INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'instance', 'team', 'active', ?) ON CONFLICT (id) DO UPDATE SET plan = 'team', state = 'active'", now);
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'owner', 'example.com', 'zone', 'active', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('personal', 'owner', 'd1', 'owner', 'personal', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('support', 'owner', 'd1', 'support', 'shared', ?)", now);
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('elsewhere', 'stranger', 'd1', 'stranger', 'personal', ?)", now);
	run("INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('ma1', 'support', 'reader', 'read_only', ?)", now);
	let clock = now - 1000;
	const addMessage = (id, { mailboxId = "support", from = "maya@acme.test", subject = "Help", status = "received", direction = "inbound", folderId = null } = {}) => run(
		"INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, folder_id, created_at) VALUES (?, ?, (SELECT user_id FROM mailboxes WHERE id = ?), ?, ?, ?, ?, 'body', ?, ?, ?)",
		id, mailboxId, mailboxId, direction, from, `${mailboxId}@example.com`, subject, status, folderId, clock++,
	);
	const env = { DB: database };
	const db = lib.getDb(env);
	const labelIdsOf = (messageId) => all("SELECT label_id FROM message_labels WHERE message_id = ? ORDER BY label_id", messageId).map((row) => row.label_id);
	const create = async (user, input) => {
		const result = await lib.createLabel(db, user, input);
		assert.equal(result.ok, true, JSON.stringify(result));
		return result.label;
	};
	return { database, db, env, run, all, addMessage, labelIdsOf, create };
}

test("labels: create, list, rename and recolour, delete; names are unique per owner whatever their case", async (t) => {
	const { db, create } = await createFixture(t);
	const invoices = await create(owner, { name: "  Invoices ", color: "#ff0000" });
	assert.equal(invoices.name, "Invoices");
	assert.equal(invoices.color, "#ff0000");
	assert.equal(invoices.userId, "owner");

	assert.deepEqual(await lib.createLabel(db, owner, { name: "invoices" }), { ok: false, error: "duplicate" });
	assert.deepEqual(await lib.createLabel(db, owner, { name: "   " }), { ok: false, error: "invalid" });
	assert.deepEqual(await lib.createLabel(db, owner, { name: "Red", color: "red; background: url(x)" }), { ok: false, error: "invalid" });
	// The same name under another owner is a different label.
	await create(stranger, { name: "Invoices" });

	const taxes = await create(owner, { name: "Taxes" });
	const renamed = await lib.updateLabel(db, owner, taxes.id, { name: "Tax 2026", color: "#00aa00" });
	assert.equal(renamed.ok, true);
	assert.equal(renamed.label.name, "Tax 2026");
	assert.deepEqual(await lib.updateLabel(db, owner, taxes.id, { name: "INVOICES" }), { ok: false, error: "duplicate" });

	const listed = await lib.listVisibleLabels(db, owner);
	assert.deepEqual(listed.map((label) => [label.name, label.canManage]), [["Invoices", true], ["Tax 2026", true]]);

	assert.deepEqual(await lib.deleteLabel(db, owner, taxes.id), { ok: true });
	assert.deepEqual((await lib.listVisibleLabels(db, owner)).map((label) => label.name), ["Invoices"]);
	assert.deepEqual(await lib.deleteLabel(db, owner, taxes.id), { ok: false, error: "not_found" });
});

test("labels: a shared mailbox's labels belong to its owner; members see them, others do not", async (t) => {
	const { db, create } = await createFixture(t);
	const invoices = await create(owner, { name: "Invoices" });
	await create(stranger, { name: "Private" });

	const seenByReader = await lib.listVisibleLabels(db, reader);
	assert.deepEqual(seenByReader.map((label) => [label.name, label.userId, label.canManage]), [["Invoices", "owner", false]]);
	assert.deepEqual(await lib.updateLabel(db, reader, invoices.id, { name: "Mine now" }), { ok: false, error: "forbidden" });
	assert.deepEqual(await lib.deleteLabel(db, reader, invoices.id), { ok: false, error: "forbidden" });

	assert.deepEqual((await lib.listVisibleLabels(db, stranger)).map((label) => label.name), ["Private"]);
	assert.deepEqual(await lib.updateLabel(db, stranger, invoices.id, { name: "x" }), { ok: false, error: "not_found" });

	// The sidebar list of a mailbox is its owner's labels.
	const forSupport = await lib.listMailboxLabels(db, reader, "support");
	assert.deepEqual(forSupport.map((label) => label.name), ["Invoices"]);
	assert.equal(await lib.listMailboxLabels(db, stranger, "support"), null);
});

test("labels: a user can't label mail they can't read, nor use another owner's label", async (t) => {
	const { db, addMessage, labelIdsOf, create } = await createFixture(t);
	addMessage("m1");
	const invoices = await create(owner, { name: "Invoices" });
	const foreign = await create(stranger, { name: "Private" });

	assert.deepEqual(await lib.setMessageLabels(db, stranger, "m1", [invoices.id]), { ok: false, error: "not_found" });
	assert.deepEqual(labelIdsOf("m1"), []);
	assert.deepEqual(await lib.setMessageLabels(db, owner, "m1", [foreign.id]), { ok: false, error: "invalid_label" });
	assert.deepEqual(await lib.setMessageLabels(db, owner, "missing", [invoices.id]), { ok: false, error: "not_found" });

	// Reading is enough, as for starring.
	const byReader = await lib.setMessageLabels(db, reader, "m1", [invoices.id]);
	assert.equal(byReader.ok, true);
	assert.deepEqual(byReader.labels.map((label) => label.name), ["Invoices"]);
	assert.deepEqual(labelIdsOf("m1"), [invoices.id]);
	assert.deepEqual((await lib.setMessageLabels(db, owner, "m1", [])).labels, []);
	assert.deepEqual(labelIdsOf("m1"), []);

	addMessage("m2");
	addMessage("theirs", { mailboxId: "elsewhere" });
	const bulk = await lib.changeLabelOnMessages(db, owner, invoices.id, ["m1", "m2", "theirs", "missing"], "add");
	assert.deepEqual(bulk, { ok: true, changed: 2 });
	assert.deepEqual(labelIdsOf("m2"), [invoices.id]);
	assert.deepEqual(labelIdsOf("theirs"), [], "a message in a mailbox the user cannot read is skipped");
	assert.deepEqual(await lib.changeLabelOnMessages(db, owner, invoices.id, ["m1"], "remove"), { ok: true, changed: 1 });
	assert.deepEqual(labelIdsOf("m1"), []);
	assert.deepEqual(await lib.changeLabelOnMessages(db, stranger, invoices.id, ["m2"], "remove"), { ok: false, error: "not_found" });
});

test("labels: deleting a label removes it from messages, and every change reaches the JMAP change log", async (t) => {
	const { db, all, addMessage, labelIdsOf, create } = await createFixture(t);
	addMessage("m1");
	const invoices = await create(owner, { name: "Invoices" });
	const changesFor = (id) => all("SELECT change FROM jmap_changes WHERE object_type = 'email' AND object_id = ? ORDER BY seq", id).map((row) => row.change);
	assert.deepEqual(changesFor("m1"), ["created"]);

	await lib.setMessageLabels(db, owner, "m1", [invoices.id]);
	assert.deepEqual(changesFor("m1"), ["created", "updated"], "adding a label changes the Email's keywords");
	await lib.updateLabel(db, owner, invoices.id, { name: "Bills" });
	assert.deepEqual(changesFor("m1"), ["created", "updated", "updated"], "renaming a label changes the keyword of every message carrying it");
	await lib.updateLabel(db, owner, invoices.id, { color: "#123456" });
	assert.deepEqual(changesFor("m1"), ["created", "updated", "updated"], "a colour is not a keyword");

	assert.deepEqual(await lib.deleteLabel(db, owner, invoices.id), { ok: true });
	assert.deepEqual(labelIdsOf("m1"), []);
	assert.deepEqual(changesFor("m1"), ["created", "updated", "updated", "updated"], "deleting the label removes the keyword");
	assert.equal((await lib.loadMessageLabels(db, ["m1"])).get("m1"), undefined);
});

test("labels: JMAP sees them as $label: keywords that survive any name", async (t) => {
	for (const name of ["Invoices", "Client X", "Ünïcode/Ä", "50% (draft) ~ \"quoted\""]) {
		const keyword = lib.labelKeyword(name);
		assert.match(keyword, /^\$label:[\x21-\x7e]+$/, keyword);
		assert.doesNotMatch(keyword.slice(1), /[(){\]%*"\\]/, keyword);
		assert.equal(keyword, keyword.toLowerCase(), "JMAP keywords are lowercase");
		assert.equal(lib.labelNameFromKeyword(keyword), name.toLowerCase());
	}
	assert.equal(lib.labelNameFromKeyword("$seen"), null);

	const { db, addMessage, create, all } = await createFixture(t);
	addMessage("m1");
	const label = await create(owner, { name: "Client X" });
	await lib.setMessageLabels(db, owner, "m1", [label.id]);
	const [row] = all("SELECT * FROM messages WHERE id = 'm1'");
	const labels = (await lib.loadMessageLabels(db, ["m1"])).get("m1");
	const keywords = lib.keywordsFor({ ...row, read: !!row.read, starred: !!row.starred }, labels);
	assert.deepEqual(keywords, { "$label:client~20x": true });
});

test("search: label: finds the messages carrying a label, by name, in any case", async (t) => {
	const { db, addMessage, create } = await createFixture(t);
	addMessage("m1", { subject: "March invoice" });
	addMessage("m2", { subject: "March newsletter" });
	addMessage("m3", { subject: "Client call" });
	const invoices = await create(owner, { name: "Invoices" });
	const client = await create(owner, { name: "Client X" });
	await lib.setMessageLabels(db, owner, "m1", [invoices.id, client.id]);
	await lib.setMessageLabels(db, owner, "m3", [client.id]);

	assert.deepEqual(lib.parseSearchQuery('label:Invoices label:"Client X" march').labels, ["Invoices", "Client X"]);
	assert.equal(lib.parseSearchQuery("label:Invoices").text, "");

	const search = async (query) => (await db.select({ id: lib.messages.id }).from(lib.messages).where(and(eq(lib.messages.mailboxId, "support"), ...lib.buildSearchConditions(query)))).map((row) => row.id).sort();
	assert.deepEqual(await search("label:invoices"), ["m1"]);
	assert.deepEqual(await search('label:"client x"'), ["m1", "m3"]);
	assert.deepEqual(await search('label:Invoices label:"Client X"'), ["m1"]);
	assert.deepEqual(await search('label:"Client X" call'), ["m3"]);
	assert.deepEqual(await search("label:unknown"), []);
});

/** A minimal environment for processInboundMessage: the database, an in-memory bucket and no network. */
function deliveryEnv(env) {
	const objects = new Map();
	const bucket = {
		async get(key) {
			const value = objects.get(key);
			return value ? { arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength), body: null, size: value.byteLength } : null;
		},
		async head(key) { return objects.has(key) ? { size: objects.get(key).byteLength } : null; },
		async put(key, value) { objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value)); },
		async delete(key) { objects.delete(key); },
	};
	return { ...env, BUCKET: bucket, objects };
}

function rawMail({ from, to, subject, id }) {
	return [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Message-ID: <${id}@vendor.test>`,
		"Date: Mon, 16 Nov 2026 09:00:00 +0000",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please find the invoice attached.",
		"",
	].join("\r\n");
}

test("rules: a mailbox rule labels, stars and marks read on delivery, and plain rules still only move", async (t) => {
	const { db, env, run, all, labelIdsOf, create } = await createFixture(t);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("no network in tests"); };
	t.after(() => { globalThis.fetch = originalFetch; });
	const now = seconds(new Date());
	const invoices = await create(owner, { name: "Invoices" });
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f-news', 'owner', 'support', 'News', ?)", now);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, label_id, mark_read, mark_starred, created_at) VALUES ('r-bill', 'owner', 'd1', 'mailbox', 'billing@vendor.test', 'email', 'contains', 'billing@vendor.test', 'support', 'store', ?, 1, 1, ?)", invoices.id, now);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, action, created_at) VALUES ('r-news', 'owner', 'd1', 'mailbox', 'news@', 'email', 'contains', 'news@', 'support', 'f-news', 'store', ?)", now);

	const destination = await lib.resolveInboxRuleDestination(db, { mailboxId: "support", toAddress: "support@example.com", fromAddress: "Billing <billing@vendor.test>", subject: "Invoice" });
	assert.deepEqual(destination, { status: "received", folderId: null, labelIds: [invoices.id], markRead: true, markStarred: true });
	const plain = await lib.resolveInboxRuleDestination(db, { mailboxId: "support", toAddress: "support@example.com", fromAddress: "news@vendor.test", subject: "Weekly" });
	assert.deepEqual(plain, { status: "received", folderId: "f-news", labelIds: [], markRead: false, markStarred: false });

	const delivery = deliveryEnv(env);
	const deliver = async (from, subject, id) => {
		const key = `inbound/${id}.eml`;
		await delivery.BUCKET.put(key, rawMail({ from, to: "support@example.com", subject, id }));
		await lib.processInboundMessage(delivery, { from, to: "support@example.com", rawR2Key: key });
		const [row] = all("SELECT id, status, folder_id, read, starred FROM messages WHERE raw_r2_key = ?", key);
		assert.ok(row, `${subject} was stored`);
		return row;
	};
	const billed = await deliver("billing@vendor.test", "Invoice 42", "bill-42");
	assert.deepEqual([billed.status, billed.folder_id, billed.read, billed.starred], ["received", null, 1, 1]);
	assert.deepEqual(labelIdsOf(billed.id), [invoices.id]);

	const news = await deliver("news@vendor.test", "Weekly", "news-1");
	assert.deepEqual([news.status, news.folder_id, news.read, news.starred], ["received", "f-news", 0, 0]);
	assert.deepEqual(labelIdsOf(news.id), []);
});

test("rules: label, star and read actions of every matching rule add up until one moves the message", async (t) => {
	const { db, run, create } = await createFixture(t);
	const now = seconds(new Date());
	const a = await create(owner, { name: "A" });
	const b = await create(owner, { name: "B" });
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1', 'owner', 'support', 'F', ?)", now);
	const rule = (id, priority, extra) => run(
		`INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, priority, action, folder_id, label_id, mark_read, mark_starred, created_at) VALUES (?, 'owner', 'd1', 'mailbox', 'vendor.test', 'email', 'contains', 'vendor.test', 'support', ?, ?, ?, ?, ?, ?, ?)`,
		id, priority, extra.action ?? "store", extra.folderId ?? null, extra.labelId ?? null, extra.markRead ? 1 : 0, extra.markStarred ? 1 : 0, now,
	);
	rule("r1", 30, { labelId: a.id, markStarred: true });
	rule("r2", 20, { labelId: b.id, folderId: "f1" });
	rule("r3", 10, { markRead: true, action: "trash" });
	const destination = await lib.resolveInboxRuleDestination(db, { mailboxId: "support", toAddress: "support@example.com", fromAddress: "x@vendor.test" });
	assert.deepEqual(destination, { status: "received", folderId: "f1", labelIds: [a.id, b.id], markRead: false, markStarred: true });
});

test("apply to existing: counts first, then labels, stars and marks read the matching messages and only those", async (t) => {
	const { db, env, run, all, addMessage, labelIdsOf, create } = await createFixture(t);
	const now = seconds(new Date());
	const invoices = await create(owner, { name: "Invoices" });
	addMessage("match-inbox", { from: "Billing <billing@vendor.test>" });
	addMessage("match-archived", { from: "billing@vendor.test", status: "archived" });
	addMessage("match-trash", { from: "billing@vendor.test", status: "trash" });
	addMessage("match-sent", { from: "billing@vendor.test", direction: "outbound", status: "sent" });
	addMessage("match-other-mailbox", { from: "billing@vendor.test", mailboxId: "personal" });
	addMessage("other", { from: "maya@acme.test" });
	for (let index = 0; index < 7; index += 1) addMessage(`bulk-${index}`, { from: "billing@vendor.test" });
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, label_id, mark_read, mark_starred, created_at) VALUES ('r-bill', 'owner', 'd1', 'mailbox', 'billing@vendor.test', 'email', 'contains', 'billing@vendor.test', 'support', 'store', ?, 1, 1, ?)", invoices.id, now);

	assert.deepEqual(await lib.previewRuleApplication(db, owner, "r-bill"), { ok: true, count: 9, job: null });
	assert.deepEqual(await lib.previewRuleApplication(db, reader, "r-bill"), { ok: false, error: "not_found" }, "only mailbox managers run rules");

	const sent = [];
	const queueEnv = { ...env, OUTBOUND_QUEUE: { send: async (message) => { sent.push(message); } } };
	const started = await lib.startRuleApplication(queueEnv, owner, "r-bill");
	assert.equal(started.ok, true);
	assert.equal(started.job.status, "queued");
	assert.equal(started.job.total, 9);
	assert.deepEqual(sent, [{ kind: "rules.apply", jobId: started.job.id }]);
	assert.deepEqual(await lib.startRuleApplication(queueEnv, owner, "r-bill"), { ok: false, error: "already_running" });

	// Each chunk enqueues the next until the mailbox is covered.
	for (let index = 0; index < sent.length && index < 20; index += 1) {
		assert.equal(lib.isRuleApplyJobMessage(sent[index]), true);
		await lib.processRuleApplyJob(queueEnv, sent[index], { chunkSize: 4 });
	}
	const [job] = all("SELECT status, total, processed, changed FROM rule_jobs WHERE id = ?", started.job.id);
	assert.deepEqual(job, { status: "completed", total: 9, processed: 9, changed: 9 });

	const flags = (id) => all("SELECT read, starred, status FROM messages WHERE id = ?", id)[0];
	for (const id of ["match-inbox", "match-archived", ...Array.from({ length: 7 }, (_, index) => `bulk-${index}`)]) {
		assert.deepEqual(labelIdsOf(id), [invoices.id], id);
		assert.deepEqual(flags(id).read, 1, id);
		assert.deepEqual(flags(id).starred, 1, id);
	}
	assert.equal(flags("match-archived").status, "archived", "a rule without a move leaves the message where it is");
	for (const id of ["match-trash", "match-sent", "match-other-mailbox", "other"]) {
		assert.deepEqual(labelIdsOf(id), [], id);
		assert.deepEqual([flags(id).read, flags(id).starred], [0, 0], id);
	}
	assert.deepEqual((await lib.previewRuleApplication(db, owner, "r-bill")).job.status, "completed");
});

test("apply to existing: a moving rule moves the matching messages into its folder", async (t) => {
	const { env, run, all, addMessage } = await createFixture(t);
	const now = seconds(new Date());
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1', 'owner', 'support', 'Vendors', ?)", now);
	addMessage("in-inbox", { from: "billing@vendor.test" });
	addMessage("archived", { from: "billing@vendor.test", status: "archived" });
	addMessage("stays", { from: "maya@acme.test" });
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, folder_id, action, created_at) VALUES ('r', 'owner', 'd1', 'mailbox', 'vendor.test', 'email', 'contains', 'vendor.test', 'support', 'f1', 'store', ?)", now);
	const sent = [];
	const queueEnv = { ...env, OUTBOUND_QUEUE: { send: async (message) => { sent.push(message); } } };
	const started = await lib.startRuleApplication(queueEnv, owner, "r");
	assert.equal(started.job.total, 2);
	for (const message of sent) await lib.processRuleApplyJob(queueEnv, message);
	const place = (id) => { const [row] = all("SELECT status, folder_id FROM messages WHERE id = ?", id); return [row.status, row.folder_id]; };
	assert.deepEqual(place("in-inbox"), ["received", "f1"]);
	assert.deepEqual(place("archived"), ["received", "f1"]);
	assert.deepEqual(place("stays"), ["received", null]);
});

test("rules UI: switching a rule to forwarding clears its label, star and read actions explicitly", async () => {
	const file = join(outDir, "rule-input.mjs");
	await build({ ...common, entryPoints: [join(root, "src/components/settings/inbox-rule-input-utils.ts")], outfile: file });
	const { buildInboxRuleInput } = await import(pathToFileURL(file).href);
	const base = { mailboxId: "mbx", matchField: "email", matchOperator: "contains", matchValue: "x@y.test", priority: 10 };
	// The PATCH keeps omitted fields, so a forwarding rule must send the cleared values, not leave them out.
	assert.deepEqual(
		buildInboxRuleInput({ ...base, destination: "forward", forwardTo: " a@b.test ", keepCopy: true, labelId: "lbl", markRead: true, markStarred: true }),
		{ ...base, destination: "forward", forwardTo: "a@b.test", keepCopy: true, labelId: null, markRead: false, markStarred: false },
	);
	assert.deepEqual(
		buildInboxRuleInput({ ...base, destination: "keep", forwardTo: "", keepCopy: false, labelId: "lbl", markRead: false, markStarred: true }),
		{ ...base, destination: "keep", labelId: "lbl", markRead: false, markStarred: true },
	);
	assert.equal(buildInboxRuleInput({ ...base, destination: "spam", forwardTo: "", keepCopy: false, labelId: "", markRead: false, markStarred: false }).labelId, null);
});

/** The database as D1 sees it: D1 rejects a statement with more than 100 bound parameters. */
function withD1ParameterLimit(database) {
	return new Proxy(database, {
		get(target, property) {
			if (property === "prepare") {
				return (sql) => {
					const statement = target.prepare(sql);
					const bind = statement.bind.bind(statement);
					statement.bind = (...params) => {
						if (params.length > 100) throw new Error(`D1 allows 100 bound parameters, got ${params.length}`);
						return bind(...params);
					};
					return statement;
				};
			}
			const value = target[property];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

test("labels: setting up to 100 labels at once stays within D1's 100-parameter limit", async (t) => {
	const { database, addMessage, labelIdsOf, create } = await createFixture(t);
	addMessage("m1");
	const ids = [];
	for (let index = 0; index < 100; index += 1) ids.push((await create(owner, { name: `L${index}` })).id);
	const db = lib.getDb({ DB: withD1ParameterLimit(database) });

	const many = await lib.setMessageLabels(db, owner, "m1", ids);
	assert.equal(many.ok, true, JSON.stringify(many));
	assert.equal(labelIdsOf("m1").length, 100);
	const few = await lib.setMessageLabels(db, owner, "m1", ids.slice(0, 2));
	assert.equal(few.ok, true, JSON.stringify(few));
	assert.equal(labelIdsOf("m1").length, 2, "removing 98 labels at once stays within the limit too");
	assert.equal(await lib.attachLabelsToMessage(db, "m1", ids), 98);
});

test("label view: one predicate for the list and its navigation, wherever the message is filed, outside Trash, Spam and drafts", async (t) => {
	const { db, run, addMessage, create } = await createFixture(t);
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('f1', 'owner', 'support', 'F', ?)", seconds(new Date()));
	const label = await create(owner, { name: "Invoices" });
	addMessage("inbox");
	addMessage("filed", { folderId: "f1" });
	addMessage("archived", { status: "archived" });
	addMessage("trashed", { status: "trash" });
	addMessage("spam", { status: "spam" });
	addMessage("unlabelled");
	for (const id of ["inbox", "filed", "archived", "trashed", "spam"]) await lib.setMessageLabels(db, owner, id, [label.id]);
	const ids = async (conditions) => (await db.select({ id: lib.messages.id }).from(lib.messages).where(and(eq(lib.messages.mailboxId, "support"), ...conditions))).map((row) => row.id).sort();
	assert.deepEqual(await ids(lib.labelViewConditions(db, label.id)), ["archived", "filed", "inbox"]);
	assert.deepEqual(await ids(lib.labelViewConditions(db, label.id, "trash")), ["trashed"], "an explicit status narrows instead");
});

test("apply to existing: rule values with LIKE wildcards (_ % !) still find their messages", async (t) => {
	const { db, run, addMessage } = await createFixture(t);
	const now = seconds(new Date());
	addMessage("underscore", { from: "billing_team@vendor.test" });
	addMessage("lookalike", { from: "billingXteam@vendor.test" });
	addMessage("percent", { from: "news@vendor.test", subject: "100% off! today" });
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, mark_read, created_at) VALUES ('r1', 'owner', 'd1', 'mailbox', 'billing_team@vendor.test', 'sender', 'exact', 'billing_team@vendor.test', 'support', 'store', 1, ?)", now);
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, mark_read, created_at) VALUES ('r2', 'owner', 'd1', 'mailbox', '100% off!', 'title', 'contains', '100% off!', 'support', 'store', 1, ?)", now);
	assert.deepEqual(await lib.previewRuleApplication(db, owner, "r1"), { ok: true, count: 1, job: null });
	assert.deepEqual(await lib.previewRuleApplication(db, owner, "r2"), { ok: true, count: 1, job: null });
	addMessage("umlaut", { subject: "ÜBERWEISUNG eingegangen" });
	run("INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, mailbox_id, action, mark_read, created_at) VALUES ('r3', 'owner', 'd1', 'mailbox', 'überweisung', 'title', 'contains', 'überweisung', 'support', 'store', 1, ?)", now);
	assert.deepEqual(await lib.previewRuleApplication(db, owner, "r3"), { ok: true, count: 1, job: null }, "non-ASCII case folding, as delivery does it");
});

test("labels: non-ASCII names are found by label: search and JMAP keywords, in any case", async (t) => {
	const { db, addMessage, create } = await createFixture(t);
	addMessage("m1");
	addMessage("m2");
	const label = await create(owner, { name: "Équipe" });
	await lib.setMessageLabels(db, owner, "m1", [label.id]);
	assert.deepEqual(await lib.createLabel(db, owner, { name: "ÉQUIPE" }), { ok: false, error: "duplicate" });
	const ids = async (conditions) => (await db.select({ id: lib.messages.id }).from(lib.messages).where(and(eq(lib.messages.mailboxId, "support"), ...conditions))).map((row) => row.id).sort();
	assert.deepEqual(await ids(lib.buildSearchConditions("label:Équipe")), ["m1"], "the exact name");
	assert.deepEqual(await ids(lib.buildSearchConditions("label:équipe")), ["m1"], "another case");
	const accessible = new Set(["support"]);
	assert.deepEqual(await ids([lib.filterToSql({ hasKeyword: lib.labelKeyword("Équipe") }, accessible)]), ["m1"]);
	assert.deepEqual(await ids([lib.filterToSql({ notKeyword: lib.labelKeyword("Équipe") }, accessible)]), ["m2"]);
	await lib.updateLabel(db, owner, label.id, { name: "Ça va" });
	assert.deepEqual(await ids(lib.buildSearchConditions('label:"ÇA VA"')), ["m1"], "a rename updates the key");
});

test("bulk label menu: a conversation counts as labelled only when every message in it carries the label", async () => {
	const file = join(outDir, "selection.mjs");
	await build({ ...common, entryPoints: [join(root, "src/components/labels/label-selection-utils.ts")], outfile: file });
	const { labelSelectionState } = await import(pathToFileURL(file).href);
	const chip = { id: "lbl", name: "Invoices", color: "#000000" };
	const partialThread = { id: "t1", threadMessageIds: ["a", "b", "c"], labels: [chip], labelCounts: { lbl: 1 } };
	const fullThread = { id: "t2", threadMessageIds: ["d", "e"], labels: [chip], labelCounts: { lbl: 2 } };
	const single = { id: "s", labels: [chip] };
	const bare = { id: "x", labels: [] };
	assert.equal(labelSelectionState([partialThread], "lbl"), "some", "1 of 3 messages: applying must add, not remove");
	assert.equal(labelSelectionState([fullThread, single], "lbl"), "all");
	assert.equal(labelSelectionState([fullThread, bare], "lbl"), "some");
	assert.equal(labelSelectionState([bare], "lbl"), "none");
	assert.equal(labelSelectionState([], "lbl"), "none");
});

test("bulk label requests are split to the endpoint's 500-message limit and their counts added up", async () => {
	const file = join(outDir, "client.mjs");
	const mocks = {
		"@/lib/auth/client": `export const authFetch = async (url, init) => { const ids = JSON.parse(init.body).messageIds; globalThis.labelRequests.push(ids.length); return new Response(JSON.stringify(ids.length > 500 ? { error: "Invalid label" } : { changed: ids.length - 1 }), { status: ids.length > 500 ? 400 : 200 }); };`,
		"@/lib/messages/change-events": "export const dispatchMessagesChanged = () => {};",
	};
	await build({
		...common,
		entryPoints: [join(root, "src/lib/labels/client.ts")],
		outfile: file,
		plugins: [{ name: "client-mocks", setup(builder) {
			builder.onResolve({ filter: /.*/ }, (args) => (args.path in mocks ? { path: args.path, namespace: "mock" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path], loader: "js" }));
		} }],
	});
	globalThis.labelRequests = [];
	globalThis.window = { dispatchEvent() {} };
	try {
		const { changeLabelOnMessagesRequest } = await import(pathToFileURL(file).href);
		const ids = Array.from({ length: 1201 }, (_, index) => `m${index}`);
		assert.equal(await changeLabelOnMessagesRequest("lbl", ids, "add"), 1198);
		assert.deepEqual(globalThis.labelRequests, [500, 500, 201]);
	} finally {
		delete globalThis.window;
	}
});
