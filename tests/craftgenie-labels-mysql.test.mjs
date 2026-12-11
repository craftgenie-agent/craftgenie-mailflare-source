// CraftGenie fork (#6): labels and rule actions on MySQL. Needs a server, so it runs only with CG_TEST_MYSQL_URL set (e.g. a throwaway `mysql:8` container); it
// applies the shipped MySQL migrations and runs the same checks as the PostgreSQL test, so the
// MySQL shims in src/db/compat.ts (no RETURNING) and triggers are exercised.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The schema picks its dialect when first imported.
process.env.MAILFLARE_DB_DIALECT = "mysql";
const url = process.env.CG_TEST_MYSQL_URL;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-labels-mysql-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export * from "./src/lib/labels/service";
			export * from "./src/lib/rules/apply-existing";
			export { resolveInboxRuleDestination } from "./src/lib/email/routing";
			export { buildSearchConditions } from "./src/lib/search/conditions";
			export { getDatabaseConfig } from "./src/db/with-database";
			export { openExternalDatabase } from "./src/db/external";
			export { applyPendingMigrations } from "./src/lib/migrations/service";
			export { createDb } from "./src/db";
			export * as schema from "./src/db/schema";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "mysql.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["drizzle-orm", "drizzle-orm/*", "@electric-sql/pglite", "pg", "postgres", "mysql2", "mysql2/*", "@libsql/client", "@neondatabase/serverless", "@planetscale/database", "better-sqlite3", "postal-mime", "mimetext", "zod"],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(outDir, "mysql.mjs")).href);
const { and, eq, sql } = await import("drizzle-orm");
const { users, domains, mailboxes, messages, routingRules, jmapChanges } = lib.schema;

const owner = { id: "owner", role: "user", email: "owner@example.com" };
let d1;
let db;

before(async () => {
	if (!url) return;
	d1 = lib.openExternalDatabase(lib.getDatabaseConfig({ DATABASE_URL: url }), false); // a connection per query, so no pool keeps the process alive
	const applied = await lib.applyPendingMigrations(d1);
	assert.ok(applied.ready, "PostgreSQL migrations apply");
	db = lib.createDb(d1);
	await db.insert(users).values({ id: "owner", email: "owner@example.com", passwordHash: "x", name: "Olivia" });
	await db.insert(domains).values({ id: "d1", userId: "owner", hostname: "example.com", zoneId: "z", status: "active" });
	await db.insert(mailboxes).values({ id: "mbx", userId: "owner", domainId: "d1", localPart: "owner" });
	let at = Date.now() - 100_000;
	const message = (id, fromAddr, subject) => ({ id, userId: "owner", mailboxId: "mbx", direction: "inbound", fromAddr, toAddr: "owner@example.com", subject, textBody: "body", status: "received", createdAt: new Date((at += 1000)) });
	await db.insert(messages).values([
		message("m1", "billing@vendor.test", "Invoice 1"),
		message("m2", "Billing <billing@vendor.test>", "Invoice 2"),
		message("m3", "maya@acme.test", "Lunch"),
	]);
});

// `change` is a reserved word on MySQL, so the query goes through drizzle, which quotes it.
const changesFor = async (id) => (await db.select({ change: jmapChanges.change }).from(jmapChanges).where(and(eq(jmapChanges.objectType, "email"), eq(jmapChanges.objectId, id))).orderBy(jmapChanges.seq)).map((row) => row.change);
const labelIdsOf = async (id) => (await db.all(sql`SELECT label_id FROM message_labels WHERE message_id = ${id} ORDER BY label_id`)).map((row) => row.label_id);

test("mysql: label changes, renames and deletions are logged for JMAP by the shipped triggers", { skip: !url && "set CG_TEST_MYSQL_URL" }, async () => {
	const created = await lib.createLabel(db, owner, { name: "Receipts" });
	assert.equal(created.ok, true);
	assert.deepEqual(await changesFor("m3"), ["created"]);
	assert.equal((await lib.setMessageLabels(db, owner, "m3", [created.label.id])).ok, true);
	assert.deepEqual(await changesFor("m3"), ["created", "updated"]);
	await lib.updateLabel(db, owner, created.label.id, { name: "Receipts 2026" });
	assert.deepEqual(await changesFor("m3"), ["created", "updated", "updated"]);
	assert.deepEqual(await lib.deleteLabel(db, owner, created.label.id), { ok: true });
	assert.deepEqual(await labelIdsOf("m3"), []);
	assert.deepEqual(await changesFor("m3"), ["created", "updated", "updated", "updated"]);
});

test("mysql: label: search uses the LIKE path", { skip: !url && "set CG_TEST_MYSQL_URL" }, async () => {
	const created = await lib.createLabel(db, owner, { name: "Client X" });
	await lib.setMessageLabels(db, owner, "m1", [created.label.id]);
	const rows = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.mailboxId, "mbx"), ...lib.buildSearchConditions('label:"client x" invoice')));
	assert.deepEqual(rows.map((row) => row.id), ["m1"]);
});

test("mysql: a rule labels, stars and marks read on delivery and when applied to existing mail", { skip: !url && "set CG_TEST_MYSQL_URL" }, async () => {
	const created = await lib.createLabel(db, owner, { name: "Invoices" });
	await db.insert(routingRules).values({ id: "r1", userId: "owner", domainId: "d1", scope: "mailbox", pattern: "billing@vendor.test", matchField: "email", matchOperator: "contains", matchValue: "billing@vendor.test", mailboxId: "mbx", action: "store", labelId: created.label.id, markRead: true, markStarred: true });
	assert.deepEqual(
		await lib.resolveInboxRuleDestination(db, { mailboxId: "mbx", toAddress: "owner@example.com", fromAddress: "billing@vendor.test" }),
		{ status: "received", folderId: null, labelIds: [created.label.id], markRead: true, markStarred: true },
	);
	assert.deepEqual(await lib.previewRuleApplication(db, owner, "r1"), { ok: true, count: 2, job: null });
	const sent = [];
	const env = { DB: d1, OUTBOUND_QUEUE: { send: async (message) => { sent.push(message); } } };
	const started = await lib.startRuleApplication(env, owner, "r1");
	assert.equal(started.ok, true);
	for (const message of sent) await lib.processRuleApplyJob(env, message, { chunkSize: 1 });
	const rows = await db.select({ id: messages.id, read: messages.read, starred: messages.starred }).from(messages).orderBy(messages.id);
	assert.deepEqual(rows, [
		{ id: "m1", read: true, starred: true },
		{ id: "m2", read: true, starred: true },
		{ id: "m3", read: false, starred: false },
	]);
	assert.ok((await labelIdsOf("m2")).includes(created.label.id));
	assert.deepEqual(await labelIdsOf("m3"), []);
	const preview = await lib.previewRuleApplication(db, owner, "r1");
	assert.deepEqual([preview.job.status, preview.job.processed, preview.job.changed], ["completed", 2, 2]);
});
