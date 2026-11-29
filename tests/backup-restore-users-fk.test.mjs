import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import Database from "better-sqlite3";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "node_modules", ".cache", "backup-restore-users-fk");
const outfile = join(outDir, "backup.mjs");
await build({
	stdin: {
		contents: 'export * from "./src/lib/backups/export";',
		resolveDir: root,
		loader: "ts",
	},
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
	banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
const { exportDatabaseRecords, restoreDatabaseRecords } = await import(pathToFileURL(outfile).href);
const { migrations } = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"));

function d1(sqlite) {
	const prepare = (sql) => {
		const statement = {
			values: [],
			bind(...values) {
				statement.values = values;
				return statement;
			},
			async all() {
				return { results: sqlite.prepare(sql).all(...statement.values), success: true, meta: {} };
			},
			async run() {
				const result = sqlite.prepare(sql).run(...statement.values);
				return { results: [], success: true, meta: { changes: result.changes } };
			},
			async first() {
				return sqlite.prepare(sql).get(...statement.values) ?? null;
			},
		};
		return statement;
	};
	return {
		prepare,
		async batch(statements) {
			// Real D1 runs a batch in one transaction but still checks immediate
			// foreign keys per statement, which is what the self-reference test needs.
			return Promise.all(statements.map((statement) => statement.run()));
		},
	};
}

function database() {
	const sqlite = new Database(":memory:");
	sqlite.pragma("foreign_keys = ON");
	for (const migration of migrations) {
		for (const statement of migration.statements) sqlite.exec(statement);
	}
	return sqlite;
}

function insertUser(sqlite, { id, email, createdBy = null }) {
	sqlite.prepare(
		`INSERT INTO users (
			id, email, password_hash, name, role, is_primary_admin, disabled, can_manage_mailboxes,
			can_manage_domains, can_manage_users, keyboard_shortcuts_enabled, spam_protection_enabled,
			show_full_recipient_addresses, remote_content_mode, require_second_factor, totp_enabled,
			created_by_user_id, created_at
		) VALUES (?, ?, 'hash', 'User', 'user', 0, 0, 0, 0, 0, 1, 1, 0, 'allow', 0, 0, ?, 1)`,
	).run(id, email, createdBy);
}

function user(sqlite, id) {
	return sqlite.prepare("SELECT id, email, created_by_user_id FROM users WHERE id = ?").get(id);
}

/**
 * Export a database whose rows were inserted in creator-first order, then put
 * the user rows in creator-last order. Real backups have no guaranteed row
 * order (PostgreSQL returns `SELECT *` in physical order), and the reported
 * failure is a backup that lists a created user before the admin who created it.
 */
async function exportWithReversedUsers(sqlite) {
	const bytes = await exportDatabaseRecords(d1(sqlite));
	const document = JSON.parse(new TextDecoder().decode(bytes));
	document.tables.users.reverse();
	return new TextEncoder().encode(JSON.stringify(document));
}

test("restore inserts a user created by another user when the creator comes later in the backup", async () => {
	const source = database();
	insertUser(source, { id: "u-admin", email: "admin@example.test" });
	insertUser(source, { id: "u-member", email: "member@example.test", createdBy: "u-admin" });
	const backup = await exportWithReversedUsers(source);

	const target = database();
	await restoreDatabaseRecords(d1(target), backup.buffer.slice(backup.byteOffset, backup.byteOffset + backup.byteLength));

	assert.equal(target.prepare("SELECT COUNT(*) AS count FROM users").get().count, 2);
	assert.equal(user(target, "u-member").created_by_user_id, "u-admin");
	assert.equal(user(target, "u-admin").created_by_user_id, null);
});

test("restore keeps a chain of creators in the right order", async () => {
	const source = database();
	insertUser(source, { id: "u-admin", email: "admin@example.test" });
	insertUser(source, { id: "u-manager", email: "manager@example.test", createdBy: "u-admin" });
	insertUser(source, { id: "u-member", email: "member@example.test", createdBy: "u-manager" });
	const backup = await exportWithReversedUsers(source);

	const target = database();
	await restoreDatabaseRecords(d1(target), backup.buffer.slice(backup.byteOffset, backup.byteOffset + backup.byteLength));

	assert.equal(target.prepare("SELECT COUNT(*) AS count FROM users").get().count, 3);
	assert.equal(user(target, "u-admin").created_by_user_id, null);
	assert.equal(user(target, "u-manager").created_by_user_id, "u-admin");
	assert.equal(user(target, "u-member").created_by_user_id, "u-manager");
});

test("restore replaces the target's setup admin and ends with exactly the backup's users", async () => {
	const source = database();
	insertUser(source, { id: "u-admin", email: "admin@example.test" });
	insertUser(source, { id: "u-member", email: "member@example.test", createdBy: "u-admin" });
	const backup = await exportWithReversedUsers(source);

	// A fresh instance's first-run admin, with the same email as the restored
	// admin, so a duplicate-address conflict would show up here if it existed.
	const target = database();
	insertUser(target, { id: "u-setup", email: "admin@example.test" });

	await restoreDatabaseRecords(d1(target), backup.buffer.slice(backup.byteOffset, backup.byteOffset + backup.byteLength));

	const rows = target.prepare("SELECT id, email, created_by_user_id FROM users ORDER BY id").all();
	assert.deepEqual(rows, [
		{ id: "u-admin", email: "admin@example.test", created_by_user_id: null },
		{ id: "u-member", email: "member@example.test", created_by_user_id: "u-admin" },
	]);
	assert.equal(target.prepare("SELECT COUNT(*) AS count FROM users WHERE id = 'u-setup'").get().count, 0);
});
