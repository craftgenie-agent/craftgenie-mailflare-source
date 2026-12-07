// CraftGenie fork: the per-account storage usage counter.
//
// The quota used to sum a whole mailbox on every inbound message. A stored counter, kept by
// database triggers in the same statement as every insert, update and delete, makes the check
// O(1). These tests prove the counter follows the real sum, that reading usage does not scan,
// and that the recount job repairs drift.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-storage-usage-counter-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

// A developer's DATABASE_URL must not redirect the bundle away from the SQLite test database.
for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];

await build({
	entryPoints: {
		quota: join(root, "src/lib/quota/service.ts"),
		recount: join(root, "src/lib/quota/recount.ts"),
		accounts: join(root, "src/lib/accounts/deletion.ts"),
		domains: join(root, "src/lib/domains/service.ts"),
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
const quota = await load("quota");
const recount = await load("recount");
const accounts = await load("accounts");
const domainsService = await load("domains");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const now = () => Math.floor(Date.now() / 1000);
const QUOTA = 10_000_000;

async function createFixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const get = (sql, ...params) => database.db.prepare(sql).get(...params);
	run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 'user', 0, ?)", now());
	run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('u2', 'iris@example.com', 'Iris', 'x', 'user', 0, ?)", now());
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'active', 'cloudflare', 1, ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb2', 'u2', 'd1', 'iris', ?)", now());
	// A shared mailbox owned by u1, where u2 may compose a draft.
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-team', 'u1', 'd1', 'team', ?)", now());
	run("INSERT INTO app_settings (id, storage_quota_bytes, updated_at) VALUES ('default', ?, ?) ON CONFLICT(id) DO UPDATE SET storage_quota_bytes = excluded.storage_quota_bytes", QUOTA, now());

	const objects = new Map();
	const env = { DB: database, BUCKET: { async head() { return null; }, async delete() {} } };
	let counter = 0;
	const addMessage = ({ mailboxId = "mb1", userId = "u1", rawSize = null, text = null, html = null, status = "received" } = {}) => {
		const id = `msg-${++counter}`;
		run(
			"INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, status, text_body, html_body, raw_size, created_at) VALUES (?, ?, ?, 'inbound', 'anna@example.org', 'kevin@example.com', ?, ?, ?, ?, ?)",
			id, mailboxId, userId, status, text, html, rawSize, now(),
		);
		return id;
	};
	const addAttachment = (messageId, size, { inOriginal = false } = {}) =>
		run("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, raw_part, created_at) VALUES (?, ?, 'a.pdf', 'application/pdf', ?, ?, ?, ?)", `att-${++counter}`, messageId, size, inOriginal ? null : `att/${counter}`, inOriginal ? 0 : null, now());
	const addDriveFile = (ownerId, size) => {
		const id = `drv-${++counter}`;
		run("INSERT INTO drive_items (id, owner_id, kind, name, size, created_at, updated_at) VALUES (?, ?, 'file', 'f.bin', ?, ?, ?)", id, ownerId, size, now(), now());
		return id;
	};
	const stored = (userId) => {
		const row = get("SELECT mail_bytes AS mail, drive_bytes AS drive FROM storage_usage WHERE user_id = ?", userId);
		return { mail: Number(row?.mail ?? 0), drive: Number(row?.drive ?? 0) };
	};
	return { database, env, run, get, objects, addMessage, addAttachment, addDriveFile, stored };
}

/** The real sum, computed the slow way; the counter must always equal it. */
const live = async (f, userId) => {
	const usage = await quota.computeStorageUsage(f.env, userId);
	return { mail: usage.mail, drive: usage.drive };
};

// ---------------------------------------------------------------------------------------------
// The counter follows every change

test("the counter equals the live sum through inserts, body edits, raw size, moves, deletes and Drive", async (t) => {
	const f = await createFixture(t);
	const check = async (userId = "u1") => assert.deepEqual(f.stored(userId), await live(f, userId));

	// A received message counts its original MIME, not its decoded bodies.
	const received = f.addMessage({ rawSize: 1000, text: "héllo", html: "<p>日本</p>" });
	await check();
	// An attachment inside the original adds nothing; one with its own object adds its size.
	f.addAttachment(received, 300, { inOriginal: true });
	await check();
	// A composer draft counts its bodies and its own files.
	const draft = f.addMessage({ text: "héllo", status: "draft" });
	await check();
	f.addAttachment(draft, 300);
	await check();
	// Editing the body changes the count by the byte difference.
	f.run("UPDATE messages SET text_body = ? WHERE id = ?", "héllo there", draft);
	await check();
	// The raw size backfill makes an older message count its original instead of its bodies.
	const old = f.addMessage({ text: "abc", status: "received" });
	await check();
	f.run("UPDATE messages SET raw_size = 4000 WHERE id = ?", old);
	await check();
	// Moving to Trash and between folders keeps storage, so the count does not move.
	f.run("UPDATE messages SET status = 'trash' WHERE id = ?", draft);
	await check();
	f.run("UPDATE messages SET status = 'archived' WHERE id = ?", draft);
	await check();
	// Deleting one own-object attachment gives its bytes back; deleting the message gives the rest.
	const attachment = f.get("SELECT id FROM message_attachments WHERE message_id = ? AND r2_key IS NOT NULL", draft);
	f.run("DELETE FROM message_attachments WHERE id = ?", attachment.id);
	await check();
	f.run("DELETE FROM messages WHERE id = ?", draft);
	await check();
	// Deleting a message also deletes its attachments (cascade): none stay counted.
	f.addAttachment(received, 700);
	await check();
	f.run("DELETE FROM messages WHERE id = ?", received);
	await check();
	// Drive files count too, and change and delete.
	const file = f.addDriveFile("u1", 2000);
	await check();
	f.run("UPDATE drive_items SET size = 2500 WHERE id = ?", file);
	await check();
	f.run("DELETE FROM drive_items WHERE id = ?", file);
	await check();

	// Another account's mail is not counted for this one.
	f.addMessage({ mailboxId: "mb2", userId: "u2", rawSize: 9999 });
	await check("u1");
	await check("u2");
});

test("reading usage does not scan: getStorageUsage returns the stored counter", async (t) => {
	const f = await createFixture(t);
	f.addMessage({ rawSize: 1000 });
	f.run("UPDATE storage_usage SET mail_bytes = 12345 WHERE user_id = 'u1'");
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 12345, "the counter, not a sum of messages");
	// The recount puts the real value back.
	await recount.runStorageRecount(f.env);
	assert.equal((await quota.getStorageUsage(f.env, "u1")).mail, 1000);
});

test("concurrent inserts never lose an update", async (t) => {
	const f = await createFixture(t);
	// Each insert is one statement, and its trigger adds to the counter with `used = used + n`.
	// Run them together: the count is the sum, never one insert's value.
	await Promise.all(Array.from({ length: 50 }, (_, index) => Promise.resolve(f.addMessage({ rawSize: 100 + index }))));
	const expected = Array.from({ length: 50 }, (_, index) => 100 + index).reduce((a, b) => a + b, 0);
	assert.equal(f.stored("u1").mail, expected);
	assert.deepEqual(f.stored("u1"), await live(f, "u1"));
});

test("moving a draft to another account's mailbox moves its attachment bytes too", async (t) => {
	const f = await createFixture(t);
	// u2 composes in u1's shared mailbox: the quota charges the mailbox owner until the draft moves.
	const draft = f.addMessage({ mailboxId: "mb-team", userId: "u2", text: "hi", status: "draft" });
	f.addAttachment(draft, 300);
	assert.deepEqual(f.stored("u1"), { mail: 2 + 300, drive: 0 });
	assert.deepEqual(f.stored("u2"), { mail: 0, drive: 0 });

	f.run("UPDATE messages SET mailbox_id = 'mb2' WHERE id = ?", draft);
	assert.deepEqual(f.stored("u1"), { mail: 0, drive: 0 });
	assert.deepEqual(f.stored("u2"), { mail: 2 + 300, drive: 0 });
	assert.deepEqual(f.stored("u1"), await live(f, "u1"));
	assert.deepEqual(f.stored("u2"), await live(f, "u2"));

	// Deleting it gives the new owner's bytes back instead of charging a negative amount.
	f.run("DELETE FROM messages WHERE id = ?", draft);
	assert.deepEqual(f.stored("u2"), { mail: 0, drive: 0 });
});

test("deleting a shared mailbox moves its mail to each message's account", async (t) => {
	const f = await createFixture(t);
	const message = f.addMessage({ mailboxId: "mb-team", userId: "u2", rawSize: 100 });
	f.addAttachment(message, 300);
	assert.deepEqual(f.stored("u1"), { mail: 400, drive: 0 });

	f.run("DELETE FROM mailboxes WHERE id = 'mb-team'");
	// The deleted message has no mailbox, so the authoritative sum charges it to its own account.
	assert.deepEqual(f.stored("u1"), { mail: 0, drive: 0 });
	assert.deepEqual(f.stored("u2"), { mail: 400, drive: 0 });
	assert.deepEqual(f.stored("u1"), await live(f, "u1"));
	assert.deepEqual(f.stored("u2"), await live(f, "u2"));

	f.run("DELETE FROM messages WHERE id = ?", message);
	assert.deepEqual(f.stored("u2"), { mail: 0, drive: 0 });
});

test("deleting a domain moves its shared mailboxes' mail to each message's account", async (t) => {
	const f = await createFixture(t);
	f.run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d2', 'u1', 'shared.test', 'z2', 'active', ?)", now());
	f.run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('team2', 'u1', 'd2', 'team2', ?)", now());
	const message = f.addMessage({ mailboxId: "team2", userId: "u2", rawSize: 100 });
	f.addAttachment(message, 300);
	assert.deepEqual(f.stored("u1"), { mail: 400, drive: 0 });

	// Removing a domain removes its mailboxes. On MySQL that cascade fires no triggers, so the service
	// deletes the mailboxes explicitly first and each mailbox trigger moves its messages' bytes.
	await domainsService.removeDomainForUser(f.env, "u1", "d2");
	assert.equal(f.get("SELECT count(*) AS n FROM domains WHERE id = 'd2'").n, 0);
	assert.deepEqual(f.stored("u1"), { mail: 0, drive: 0 });
	assert.deepEqual(f.stored("u2"), { mail: 400, drive: 0 });
	assert.deepEqual(f.stored("u2"), await live(f, "u2"));
});

test("purging an account returns the bytes it composed in a surviving mailbox", async (t) => {
	const f = await createFixture(t);
	// u2 composed a message in u1's shared mailbox; u1 composed one in u2's.
	const message = f.addMessage({ mailboxId: "mb-team", userId: "u2", rawSize: 100 });
	f.addAttachment(message, 300);
	f.run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-u2-team', 'u2', 'd1', 'u2team', ?)", now());
	const kept = f.addMessage({ mailboxId: "mb-u2-team", userId: "u1", rawSize: 50 });
	assert.deepEqual(f.stored("u1"), { mail: 400, drive: 0 });
	assert.deepEqual(f.stored("u2"), { mail: 50, drive: 0 });

	// Past the restore window the purge deletes the account and its messages. It deletes the messages it
	// composed and then its mailboxes explicitly, because MySQL fires no triggers on a foreign-key
	// cascade: the surviving owner would otherwise keep paying, and the creator's message would be lost
	// from the counter until the nightly recount.
	f.run("UPDATE users SET deleted_at = ? WHERE id = 'u2'", now() - 30 * 24 * 60 * 60);
	assert.equal(await accounts.runAccountRetention(f.env, new Date()), 1);
	assert.equal(f.get("SELECT count(*) AS n FROM messages WHERE id = ?", message).n, 0);
	assert.equal(f.get("SELECT count(*) AS n FROM messages WHERE id = ?", kept).n, 1);
	assert.deepEqual(f.stored("u1"), { mail: 50, drive: 0 });
	assert.deepEqual(f.stored("u1"), await live(f, "u1"));
});

test("purging an account moves mail out of mailboxes on the domains it owns", async (t) => {
	const f = await createFixture(t);
	// u2 owns domain d3, but the mailbox on it belongs to u1 and u3 composed a message in it.
	f.run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('u3', 'ada@example.com', 'Ada', 'x', 'user', 0, ?)", now());
	f.run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d3', 'u2', 'u2.test', 'z3', 'active', ?)", now());
	f.run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb3', 'u1', 'd3', 'u1on-u2', ?)", now());
	const message = f.addMessage({ mailboxId: "mb3", userId: "u3", rawSize: 100 });
	f.addAttachment(message, 300);
	assert.deepEqual(f.stored("u1"), { mail: 400, drive: 0 });

	// The user cascade would remove the domain and its mailboxes; on MySQL that fires no triggers, so
	// the purge deletes those mailboxes explicitly and the trigger moves the message to its creator.
	f.run("UPDATE users SET deleted_at = ? WHERE id = 'u2'", now() - 30 * 24 * 60 * 60);
	assert.equal(await accounts.runAccountRetention(f.env, new Date()), 1);
	assert.deepEqual(f.stored("u1"), { mail: 0, drive: 0 });
	assert.deepEqual(f.stored("u3"), { mail: 400, drive: 0 });
	assert.deepEqual(f.stored("u3"), await live(f, "u3"));
});

test("deleting a mailbox moves its mail to the receiving account instead of dropping it", async (t) => {
	const f = await createFixture(t);
	f.addMessage({ rawSize: 1000 });
	// Messages outlive the mailbox (mailbox_id set null) and still count against their owner.
	f.run("DELETE FROM mailboxes WHERE id = 'mb1'");
	assert.equal(f.stored("u1").mail, 1000);
	assert.deepEqual(f.stored("u1"), await live(f, "u1"));
});

// ---------------------------------------------------------------------------------------------
// The recount job

test("the recount logs and repairs drift, and leaves matching accounts alone", async (t) => {
	const f = await createFixture(t);
	f.addMessage({ rawSize: 1000 });
	f.addMessage({ rawSize: 2000 });
	f.addDriveFile("u1", 500);
	// Drift: a path that bypassed the triggers, or a lost update.
	f.run("UPDATE storage_usage SET mail_bytes = 7, drive_bytes = 9 WHERE user_id = 'u1'");
	// An account with no counter row at all.
	f.addMessage({ mailboxId: "mb2", userId: "u2", rawSize: 4000 });
	f.run("DELETE FROM storage_usage WHERE user_id = 'u2'");

	const warnings = [];
	const originalWarn = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	t.after(() => { console.warn = originalWarn; });

	const result = await recount.runStorageRecount(f.env);
	assert.equal(result.repaired, 2);
	assert.equal(result.checked, 2);
	assert.deepEqual(f.stored("u1"), { mail: 3000, drive: 500 });
	assert.deepEqual(f.stored("u2"), { mail: 4000, drive: 0 });
	assert.ok(warnings.some((line) => /u1/.test(line)), "the drift is logged");
	assert.ok(warnings.some((line) => /u2/.test(line)));

	// A second run finds nothing to repair.
	assert.equal((await recount.runStorageRecount(f.env)).repaired, 0);
});

test("the migration fills the counter for existing accounts", async (t) => {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	const migrations = mkdtempSync(join(outDir, "migrations-"));
	const source = join(root, "drizzle/migrations");
	const files = readdirSync(source).filter((name) => name.endsWith(".sql")).sort();
	const counterMigration = files.find((name) => name.endsWith("_storage_usage.sql"));
	assert.ok(counterMigration, "the storage usage migration exists");
	for (const name of files.filter((name) => name < counterMigration)) copyFileSync(join(source, name), join(migrations, name));
	mkdirSync(join(migrations, "meta"), { recursive: true });
	await applyMigrations(database, migrations);

	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)", now());
	run("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'active', ?)", now());
	run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', ?)", now());
	run("INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, status, text_body, raw_size, created_at) VALUES ('m1', 'mb1', 'u1', 'inbound', 'a@b.test', 'kevin@example.com', 'received', 'abc', 5000, ?)", now());
	run("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('a1', 'm1', 'a.pdf', 'application/pdf', 300, 'att/a1', ?)", now());
	run("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('a2', 'm1', 'b.pdf', 'application/pdf', 400, NULL, ?)", now());
	run("INSERT INTO drive_items (id, owner_id, kind, name, size, created_at, updated_at) VALUES ('drv', 'u1', 'file', 'f.bin', 700, ?, ?)", now(), now());

	copyFileSync(join(source, counterMigration), join(migrations, counterMigration));
	await applyMigrations(database, migrations);

	const row = database.db.prepare("SELECT mail_bytes AS mail, drive_bytes AS drive FROM storage_usage WHERE user_id = 'u1'").get();
	// 5,000 of original MIME plus the 300-byte attachment with its own object; the in-original one adds nothing.
	assert.deepEqual({ mail: Number(row.mail), drive: Number(row.drive) }, { mail: 5300, drive: 700 });
	const storedBytes = database.db.prepare("SELECT bytes FROM message_storage WHERE message_id = 'm1'").get();
	assert.equal(Number(storedBytes.bytes), 300, "the message's own-object attachment bytes are filled too");
});
