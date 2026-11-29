// CraftGenie fork: the stored folder counters.
//
// `/api/messages/counts` used to group every message in the accessible mailboxes on every refresh, an
// O(rows) read that the million-message pricing test makes the worst whole-mailbox read left. These
// tests prove the triggers keep `message_counts` equal to the live grouping through a mixed sequence,
// that concurrent inserts add up, that drift is repaired and logged, that the migration backfills
// existing mail, that a snooze expires out of the Snoozed bucket, and that scheduled sends are counted.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-message-counts-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

// A developer's DATABASE_URL must not redirect the bundle away from the SQLite test database.
for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];

await build({
	entryPoints: {
		counts: join(root, "src/lib/messages/counts-service.ts"),
		recount: join(root, "src/lib/messages/counts-recount.ts"),
		snooze: join(root, "src/lib/email/snooze-wake.ts"),
		db: join(root, "src/db/index.ts"),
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
	alias: { "cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts") },
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const counts = await load("counts");
const recount = await load("recount");
const snooze = await load("snooze");
const { getDb } = await load("db");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const now = () => Math.floor(Date.now() / 1000);
const future = () => now() + 3600;

function sortCounts(value) {
	return {
		...value,
		mailboxes: [...value.mailboxes].sort((a, b) => a.mailboxId.localeCompare(b.mailboxId)),
	};
}

async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const env = { DB: database };
	const db = getDb(env);
	run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 'user', 0, ?)", now());
	run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('u2', 'iris@example.com', 'Iris', 'x', 'user', 0, ?)", now());
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'active', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb2', 'u2', 'd1', 'iris', ?)", now());
	run("INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'u1', 'mb1', 'Receipts', '#2563eb', ?)", now());

	let counter = 0;
	const addMessage = ({
		mailboxId = "mb1",
		userId = "u1",
		folderId = null,
		direction = "inbound",
		status = "received",
		read = 0,
		starred = 0,
		snoozedUntil = null,
	} = {}) => {
		const id = `msg-${++counter}`;
		run(
			"INSERT INTO messages (id, mailbox_id, user_id, folder_id, direction, from_addr, to_addr, status, read, starred, snoozed_until, created_at) VALUES (?, ?, ?, ?, ?, 'anna@example.org', 'kevin@example.com', ?, ?, ?, ?, ?)",
			id, mailboxId, userId, folderId, direction, status, read, starred, snoozedUntil, now(),
		);
		return id;
	};
	// The truth: the live grouping the endpoint used before the counters, plus the scheduled count.
	const expected = async (scope, where, params) => {
		const live = await counts.computeLiveMessageCounts(db, scope);
		const row = database.db
			.prepare(`SELECT count(*) AS n FROM messages m WHERE ${where} AND m.direction = 'outbound' AND m.status = 'queued'
				AND EXISTS (SELECT 1 FROM outbound_jobs j WHERE j.message_id = m.id AND j.status = 'queued' AND j.scheduled_at IS NOT NULL)`)
			.get(...params);
		live.folders.scheduled.total = Number(row.n);
		return sortCounts(live);
	};
	const actual = async (scope) => sortCounts(await counts.readMessageCounts(db, scope));
	return { database, env, db, run, addMessage, expected, actual };
}

// ---------------------------------------------------------------------------------------------
// The counters follow every change

test("the counters equal the live counts through inserts, reads, flags, moves, trash, deletes and a mailbox delete", async (t) => {
	const f = await createFixture(t);
	const mailbox = { kind: "mailbox", mailboxId: "mb1" };
	const check = async (scope = mailbox, where = "m.mailbox_id = ?", params = ["mb1"]) => {
		assert.deepEqual(await f.actual(scope), await f.expected(scope, where, params));
	};

	// An unread inbound message is the inbox total and unread.
	const first = f.addMessage();
	await check();
	// A read one counts in the total only.
	const second = f.addMessage({ read: 1 });
	await check();
	// Flags.
	f.run("UPDATE messages SET starred = 1 WHERE id = ?", second);
	await check();
	f.run("UPDATE messages SET starred = 0 WHERE id = ?", second);
	await check();
	// Read and unread again.
	f.run("UPDATE messages SET read = 1 WHERE id = ?", first);
	await check();
	f.run("UPDATE messages SET read = 0 WHERE id = ?", first);
	await check();
	// A snooze takes it out of the inbox into the Snoozed bucket.
	f.run("UPDATE messages SET snoozed_until = ? WHERE id = ?", future(), first);
	await check();
	f.run("UPDATE messages SET snoozed_until = NULL WHERE id = ?", first);
	await check();
	// Filing it in a custom folder leaves the inbox (that view skips filed mail) and counts the folder.
	f.run("UPDATE messages SET folder_id = 'f1' WHERE id = ?", first);
	await check();
	// Archive, spam and trash are folder buckets; the custom folder keeps counting the message.
	f.run("UPDATE messages SET status = 'archived' WHERE id = ?", first);
	await check();
	f.run("UPDATE messages SET status = 'spam' WHERE id = ?", second);
	await check();
	f.run("UPDATE messages SET status = 'trash' WHERE id = ?", first);
	await check();
	f.run("UPDATE messages SET status = 'received', folder_id = NULL WHERE id = ?", first);
	await check();
	// A deleted message leaves every bucket.
	f.run("DELETE FROM messages WHERE id = ?", second);
	await check();
	// Outbound sent and draft mail count in their folders.
	f.addMessage({ direction: "outbound", status: "sent", read: 1 });
	f.addMessage({ direction: "outbound", status: "draft", read: 1 });
	await check();
	// Another account's mailbox is separate.
	f.addMessage({ mailboxId: "mb2", userId: "u2" });
	await check();
	await check({ kind: "mailbox", mailboxId: "mb2" }, "m.mailbox_id = ?", ["mb2"]);

	// Deleting the mailbox nulls its messages; the account's own scope still counts them, like before.
	f.run("DELETE FROM mailboxes WHERE id = 'mb1'");
	await check({ kind: "user", userId: "u1" }, "m.user_id = ?", ["u1"]);
	await check({ kind: "mailbox", mailboxId: "mb2" }, "m.mailbox_id = ?", ["mb2"]);
});

test("a scheduled send is counted while it waits and stops when it leaves the queue", async (t) => {
	const f = await createFixture(t);
	const mailbox = { kind: "mailbox", mailboxId: "mb1" };
	const message = f.addMessage({ direction: "outbound", status: "queued", read: 1 });
	f.run(
		"INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES ('job1', 'u1', ?, 'queued', '{}', ?, ?, ?)",
		message, future(), now(), now(),
	);
	assert.deepEqual(await f.actual(mailbox), await f.expected(mailbox, "m.mailbox_id = ?", ["mb1"]));
	assert.equal((await f.actual(mailbox)).folders.scheduled.total, 1);

	// The queue claims it, then the send marks both rows sent.
	f.run("UPDATE outbound_jobs SET status = 'sending' WHERE id = 'job1'");
	f.run("UPDATE messages SET status = 'sent' WHERE id = ?", message);
	f.run("UPDATE outbound_jobs SET status = 'sent' WHERE id = 'job1'");
	assert.deepEqual(await f.actual(mailbox), await f.expected(mailbox, "m.mailbox_id = ?", ["mb1"]));
	assert.equal((await f.actual(mailbox)).folders.scheduled.total, 0);
});

test("concurrent inserts never lose an update", async (t) => {
	const f = await createFixture(t);
	// Each insert is one statement, and its trigger adds to the counters with `total = total + 1`.
	// Run them together: the count is the sum, never one insert's value.
	await Promise.all(Array.from({ length: 50 }, (_, index) => Promise.resolve(f.addMessage({ read: index % 2 }))));
	const mailbox = { kind: "mailbox", mailboxId: "mb1" };
	assert.deepEqual(await f.actual(mailbox), await f.expected(mailbox, "m.mailbox_id = ?", ["mb1"]));
	assert.equal((await f.actual(mailbox)).folders.inbox.total, 50);
	assert.equal((await f.actual(mailbox)).folders.inbox.unread, 25);
});

test("an expired snooze leaves the Snoozed bucket when the wake runs", async (t) => {
	const f = await createFixture(t);
	const mailbox = { kind: "mailbox", mailboxId: "mb1" };
	const message = f.addMessage();
	// Snoozed until a time that has already passed. Until the wake runs the counter still says snoozed,
	// which is why the five-minute sweep exists.
	f.run("UPDATE messages SET snoozed_until = ? WHERE id = ?", now() - 60, message);
	assert.equal((await f.actual(mailbox)).folders.snoozed.total, 1);
	const woken = await snooze.runSnoozeWake(f.env);
	assert.equal(woken, 1);
	assert.equal(f.database.db.prepare("SELECT snoozed_until FROM messages WHERE id = ?").get(message).snoozed_until, null);
	assert.deepEqual(await f.actual(mailbox), await f.expected(mailbox, "m.mailbox_id = ?", ["mb1"]));
	assert.equal((await f.actual(mailbox)).folders.inbox.total, 1);
});

// ---------------------------------------------------------------------------------------------
// The recount job

test("the recount logs and repairs drift, and leaves matching mailboxes alone", async (t) => {
	const f = await createFixture(t);
	f.addMessage();
	f.addMessage({ read: 1 });
	f.addMessage({ starred: 1 });
	// Drift: a path that bypassed the triggers or a lost update. A wrong value, a missing row and a
	// row for mail that does not exist.
	f.run("UPDATE message_counts SET total = 99 WHERE mailbox_id = 'mb1' AND bucket = 'inbox'");
	f.run("DELETE FROM message_counts WHERE mailbox_id = 'mb1' AND bucket = 'all'");
	f.run("INSERT INTO message_counts (mailbox_id, user_id, bucket, folder_id, total, unread) VALUES ('mb1', 'u1', 'trash', '', 5, 0)");

	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	t.after(() => { console.warn = originalWarn; });

	const result = await recount.runMessageCountsRecount(f.env);
	assert.equal(result.repaired, 3);
	assert.deepEqual(await f.actual({ kind: "mailbox", mailboxId: "mb1" }), await f.expected({ kind: "mailbox", mailboxId: "mb1" }, "m.mailbox_id = ?", ["mb1"]));
	assert.ok(warnings.some((line) => /inbox/.test(line)), "the drift is logged");
	assert.ok(warnings.some((line) => /all/.test(line)));
	assert.ok(warnings.some((line) => /trash/.test(line)));

	// A second run finds nothing to repair.
	assert.equal((await recount.runMessageCountsRecount(f.env)).repaired, 0);
});

test("a write between the stored read and the grouping is not overwritten", async (t) => {
	const f = await createFixture(t);
	f.addMessage();
	// The recount reads the stored counter, then a message arrives before it computes the grouping.
	// The repair must not put the older total back: the counter no longer matches the compare-and-swap,
	// so nothing is repaired and the trigger's newer value stands.
	const repaired = await recount.reconcileMailboxCounters(f.db, "mb1", { afterStoredRead: () => f.addMessage() });
	assert.equal(repaired, 0);
	const total = f.database.db.prepare("SELECT total FROM message_counts WHERE mailbox_id = 'mb1' AND bucket = 'all'").get();
	assert.equal(Number(total.total), 2, "the concurrent insert's value survives");
});

test("the migration fills the counters for existing mail", async (t) => {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	const migrations = mkdtempSync(join(outDir, "migrations-"));
	const source = join(root, "drizzle/migrations");
	const files = readdirSync(source).filter((name) => name.endsWith(".sql")).sort();
	const counterMigration = files.find((name) => name.endsWith("_message_counts.sql"));
	assert.ok(counterMigration, "the message counts migration exists");
	for (const name of files.filter((name) => name < counterMigration)) copyFileSync(join(source, name), join(migrations, name));
	mkdirSync(join(migrations, "meta"), { recursive: true });
	await applyMigrations(database, migrations);

	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)", now());
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'active', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', ?)", now());
	run("INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('f1', 'u1', 'mb1', 'Receipts', '#2563eb', ?)", now());
	const addBefore = (status, read, starred, folderId = null, direction = "inbound") =>
		run(
			"INSERT INTO messages (id, mailbox_id, user_id, folder_id, direction, from_addr, to_addr, status, read, starred, created_at) VALUES (?, 'mb1', 'u1', ?, ?, 'a@b.test', 'c@d.test', ?, ?, ?, ?)",
			`pre-${status}-${read}-${starred}-${folderId}`, folderId, direction, status, read, starred, now(),
		);
	addBefore("received", 0, 0);
	addBefore("received", 1, 1);
	addBefore("received", 0, 0, "f1");
	addBefore("archived", 0, 1);
	addBefore("trash", 0, 0);
	addBefore("spam", 0, 0);
	addBefore("sent", 1, 0, null, "outbound");
	addBefore("draft", 1, 0, null, "outbound");

	copyFileSync(join(source, counterMigration), join(migrations, counterMigration));
	await applyMigrations(database, migrations);

	const env = { DB: database };
	const db = getDb(env);
	const scope = { kind: "mailbox", mailboxId: "mb1" };
	const live = await counts.computeLiveMessageCounts(db, scope);
	const stored = await counts.readMessageCounts(db, scope);
	assert.deepEqual(sortCounts(stored), sortCounts(live));
	assert.equal(stored.folders.inbox.total, 2, "one unread and one read message, the third is filed");
	assert.equal(stored.folders.inbox.unread, 1);
	assert.equal(stored.folders.starred.total, 2);
	assert.equal(stored.customFolders.f1?.total, 1);
	assert.equal(stored.folders.trash.total, 1);
	assert.equal(stored.folders.spam.total, 1);
	assert.equal(stored.folders.sent.total, 1);
	assert.equal(stored.folders.drafts.total, 1);
});
