// CraftGenie fork (#28): a calendar invitation from the assistant on PostgreSQL (CraftGenie's
// database). PGlite runs the shipped PostgreSQL migrations in-process; the provider binding is a
// recorder, so the request, its approval and the sent invitation run as on a real instance.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The schema picks its dialect when first imported.
process.env.MAILFLARE_DB_DIALECT = "postgres";
globalThis.fetch = async () => new Response("not found", { status: 404 });

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-apps-pg-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export * from "./src/lib/calendar/tools";
			export * from "./src/lib/organize/requests";
			export { assistantAppTools } from "./src/lib/assistant-apps/agent";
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
const { users, domains, mailboxes, bookingEvents } = lib.schema;

const owner = { id: "owner", role: "user", email: "owner@example.com", name: "Olivia", calendarEnabled: true, timeZone: "UTC" };
const sent = [];
let env;
let db;

before(async () => {
	const d1 = lib.openExternalDatabase(lib.getDatabaseConfig({ DATABASE_URL: "pglite://memory" }), true);
	const applied = await lib.applyPendingMigrations(d1);
	assert.ok(applied.ready, "PostgreSQL migrations apply");
	db = lib.createDb(d1);
	const objects = new Map();
	env = {
		DB: d1,
		EMAIL: { async send(message) { sent.push(message); return { messageId: `<sent-${sent.length}@example.com>` }; } },
		OUTBOUND_QUEUE: { async send() {} },
		BUCKET: { async put(key, value) { objects.set(key, value); }, async get() { return null; }, async head() { return null; }, async delete(key) { objects.delete(key); } },
	};
	await db.insert(users).values({ id: "owner", email: "owner@example.com", passwordHash: "x", name: "Olivia" });
	await db.insert(domains).values({ id: "d1", userId: "owner", hostname: "example.com", zoneId: "z", status: "active", sendingProvider: "cloudflare", sendingEnabled: true });
	await db.insert(mailboxes).values({ id: "mbx", userId: "owner", domainId: "d1", localPart: "owner" });
	await db.insert(bookingEvents).values({ id: "book1", userId: "owner", name: "Intro call", slug: "intro", hostIds: '["owner"]', durationMinutes: 30, timeZone: "UTC" });
});

test("postgres: an invitation is pending until approved; approving saves the event and sends it", async () => {
	const context = { env, user: owner, mailboxId: "mbx" };
	const pending = await lib.runCalendarTool(context, "create_event", { title: "Sync", startsAt: "2026-11-19T10:00:00Z", endsAt: "2026-11-19T11:00:00Z", attendees: ["guest@partner.test"], sendInvitations: true });
	assert.equal(pending.status, "pending_approval");
	assert.equal((await db.all(sql`select count(*)::int as n from calendar_events`))[0].n, 0);
	assert.equal(sent.length, 0);

	const approved = await lib.confirmOrganizeRequest(env, owner, pending.requestId);
	assert.deepEqual(approved.invited, ["guest@partner.test"]);
	const events = await db.all(sql`select title, mailbox_id from calendar_events`);
	assert.deepEqual(events.map((row) => [row.title, row.mailbox_id]), [["Sync", "mbx"]]);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].subject, "Invitation: Sync");
	// created_at is in seconds, so rows of the same second have no order.
	const audits = await db.all(sql`select action from audit_logs where action like 'calendar.%'`);
	assert.deepEqual(audits.map((row) => row.action).sort(), ["calendar.event.create", "calendar.invitations.send"]);
});

test("postgres: a booking page change is a request without a mailbox; approving saves it", async () => {
	const tools = lib.assistantAppTools({ env, user: owner, mailboxId: "mbx" });
	const pending = await tools.update_booking_event.execute({ eventId: "book1", durationMinutes: 45, enabled: false });
	assert.equal(pending.status, "pending_approval");
	const [request] = await db.all(sql`select mailbox_id, kind from agent_organize_requests where id = ${pending.requestId}`);
	assert.deepEqual([request.mailbox_id, request.kind], [null, "booking.update"]);
	await lib.confirmOrganizeRequest(env, owner, pending.requestId);
	const [row] = await db.all(sql`select duration_minutes, enabled from booking_events where id = 'book1'`);
	assert.deepEqual([Number(row.duration_minutes), row.enabled], [45, false]);
});
