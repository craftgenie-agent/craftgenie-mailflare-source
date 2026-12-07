// CraftGenie fork (#7): the organize tools on PostgreSQL (CraftGenie's database). PGlite runs the
// shipped PostgreSQL migrations in-process, so the agent_organize_requests migration, the
// processing claim (UPDATE ... RETURNING) and the archive rule are exercised on that dialect.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The schema picks its dialect when first imported.
process.env.MAILFLARE_DB_DIALECT = "postgres";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-organize-pg-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export * from "./src/lib/organize/tools";
			export * from "./src/lib/organize/requests";
			export { processRuleApplyJob } from "./src/lib/rules/apply-existing";
			export { resolveInboxRuleDestination } from "./src/lib/email/routing";
			export { getDatabaseConfig } from "./src/db/with-database";
			export { openExternalDatabase } from "./src/db/external";
			export { applyPendingMigrations } from "./src/lib/migrations/service";
			export { createDb } from "./src/db";
			export * as schema from "./src/db/schema";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "pg.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["drizzle-orm", "drizzle-orm/*", "@electric-sql/pglite", "pg", "postgres", "mysql2", "mysql2/*", "@libsql/client", "@neondatabase/serverless", "@planetscale/database", "better-sqlite3", "postal-mime", "mimetext", "zod"],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(outDir, "pg.mjs")).href);
const { sql } = await import("drizzle-orm");
const { users, domains, mailboxes, messages } = lib.schema;

const owner = { id: "owner", role: "user", email: "owner@example.com" };
let env;
let db;
const queue = [];

before(async () => {
	const d1 = lib.openExternalDatabase(lib.getDatabaseConfig({ DATABASE_URL: "pglite://memory" }), true);
	const applied = await lib.applyPendingMigrations(d1);
	assert.ok(applied.ready, "PostgreSQL migrations apply");
	db = lib.createDb(d1);
	env = { DB: d1, OUTBOUND_QUEUE: { send: async (message) => { queue.push(message); } } };
	await db.insert(users).values({ id: "owner", email: "owner@example.com", passwordHash: "x", name: "Olivia" });
	await db.insert(domains).values({ id: "d1", userId: "owner", hostname: "example.com", zoneId: "z", status: "active" });
	await db.insert(mailboxes).values({ id: "mbx", userId: "owner", domainId: "d1", localPart: "owner" });
	let at = Date.now() - 100_000;
	const message = (id, fromAddr) => ({ id, userId: "owner", mailboxId: "mbx", direction: "inbound", fromAddr, toAddr: "owner@example.com", subject: `About ${id}`, textBody: "body", status: "received", createdAt: new Date((at += 1000)) });
	await db.insert(messages).values([message("m1", "accountant@ledger.test"), message("m2", "Ledger <accountant@ledger.test>"), message("m3", "friend@else.test")]);
});

test("postgres: a tool's rule is pending until approved; approving creates it, labels and archives existing mail", async () => {
	const context = { env, user: owner, mailboxId: "mbx", actor: { kind: "assistant" } };
	const pending = await lib.runOrganizeTool(context, "manage_rules", {
		action: "create",
		rule: { matchValue: "accountant@ledger.test", labelName: "Taxes", destination: "archive" },
		applyToExisting: true,
	});
	assert.equal(pending.status, "pending_approval");
	assert.equal(pending.matchCount, 2);
	assert.equal((await db.all(sql`select count(*)::int as n from routing_rules`))[0].n, 0);

	const approved = await lib.confirmOrganizeRequest(env, owner, pending.requestId);
	assert.equal(approved.status, "approved");
	await assert.rejects(lib.confirmOrganizeRequest(env, owner, pending.requestId), /approved, not pending/);
	while (queue.length) await lib.processRuleApplyJob(env, queue.shift());

	const rows = await db.all(sql`select m.id, m.status, l.name from messages m left join message_labels ml on ml.message_id = m.id left join labels l on l.id = ml.label_id order by m.id`);
	assert.deepEqual(rows.map((row) => [row.id, row.status, row.name]), [["m1", "archived", "Taxes"], ["m2", "archived", "Taxes"], ["m3", "received", null]]);
	const destination = await lib.resolveInboxRuleDestination(db, { mailboxId: "mbx", toAddress: "owner@example.com", fromAddress: "accountant@ledger.test" });
	assert.equal(destination.status, "archived");
	const audits = await db.all(sql`select action from audit_logs where action like 'organize.%' order by created_at, id`);
	assert.deepEqual(audits.map((row) => row.action).sort(), ["organize.label.create", "organize.request", "organize.rule.apply", "organize.rule.create"]);
});
