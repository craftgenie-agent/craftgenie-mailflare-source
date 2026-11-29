// CraftGenie fork (P1 item 6): the first administrator arrives by invitation, with no
// operator-known password, and the host gets one administrative API key written to its
// state directory with mode 0600.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-first-run-"));
const stateDir = mkdtempSync(join(tmpdir(), "mailflare-state-"));
after(() => {
	rmSync(outDir, { recursive: true, force: true });
	rmSync(stateDir, { recursive: true, force: true });
});

for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];

await build({
	stdin: {
		contents: `
			export { ensureFirstAdminInvite, firstAdminTarget, firstAdminInviteLinkPath, isFirstAdminInviteDisabled, FIRST_ADMIN_INVITE_DAYS } from "./src/lib/setup/first-admin.ts";
			export { ensureAdminApiKey, adminApiKeyPath, isAdminApiKeyDisabled } from "./src/lib/setup/admin-api-key.ts";
			export { writePrivateFile } from "./src/lib/setup/private-file.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "first-run-entry.ts",
		loader: "ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts") },
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const database = new lib.SqliteDatabase(join(outDir, "first-run.sqlite"));
after(() => database.db.close());
await lib.applyMigrations(database, join(root, "drizzle/migrations"));

const env = { DB: database, APP_URL: "https://mail.example.com" };
globalThis.__mailflareNodeEnv = env;

const run = (sql, ...params) => database.db.prepare(sql).run(...params);
const one = (sql, ...params) => database.db.prepare(sql).get(...params);
function reset() {
	run("DELETE FROM password_reset_tokens");
	run("DELETE FROM api_keys");
	run("DELETE FROM users");
}
function withEnv(vars, fn) {
	return async () => {
		const saved = {};
		for (const [key, value] of Object.entries(vars)) {
			saved[key] = process.env[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			await fn();
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};
}
const base = {
	CG_ALL_FEATURES: "true",
	CG_ADMIN_INVITE_EMAIL: "ivan.petrov@gmail.com",
	CG_ADMIN_EMAIL: "admin@firma.bg",
	CG_ADMIN_LOCALE: "bg",
	CG_DISABLE_FIRST_ADMIN_INVITE: undefined,
	CG_DISABLE_ADMIN_API_KEY: undefined,
	CG_ADMIN_API_KEY_FILE: undefined,
	CG_ADMIN_INVITE_LINK_FILE: undefined,
};

test("the target defaults the account address to the invite address", () => {
	assert.deepEqual(lib.firstAdminTarget(undefined, "Ivan@Example.com"), { accountEmail: "ivan@example.com", inviteEmail: "ivan@example.com" });
	assert.deepEqual(lib.firstAdminTarget("admin@firma.bg", "ivan@example.com"), { accountEmail: "admin@firma.bg", inviteEmail: "ivan@example.com" });
	assert.equal(lib.firstAdminTarget(undefined, undefined), null);
	assert.equal(lib.firstAdminTarget(undefined, "not-an-address"), null);
	assert.equal(lib.firstAdminTarget(undefined, "a@b@c"), null);
});

test("no invitation without the environment", withEnv({ ...base, CG_ADMIN_INVITE_EMAIL: undefined }, async () => {
	reset();
	assert.deepEqual(await lib.ensureFirstAdminInvite(env, { dataDir: stateDir, deliver: async () => true }), { created: false, reason: "no-target" });
	assert.equal(one("SELECT COUNT(*) AS n FROM users").n, 0);
}));

test("the invitation creates the admin with a password nobody knows and mails a one-time link", withEnv(base, async () => {
	reset();
	const delivered = [];
	const result = await lib.ensureFirstAdminInvite(env, {
		dataDir: stateDir,
		origin: "https://mail.example.com",
		deliver: async (mail) => { delivered.push(mail); return true; },
	});
	assert.equal(result.created, true);
	assert.equal(result.sent, true);
	assert.equal(result.email, "admin@firma.bg");

	const user = one("SELECT email, reset_email, role, is_primary_admin, password_hash FROM users");
	assert.equal(user.email, "admin@firma.bg");
	assert.equal(user.reset_email, "ivan.petrov@gmail.com");
	assert.equal(user.role, "admin");
	assert.equal(user.is_primary_admin, 1);
	// The account has a password hash, but it came from a random value that is not stored anywhere.
	assert.match(user.password_hash, /^\$2/);

	const tokens = database.db.prepare("SELECT * FROM password_reset_tokens").all();
	assert.equal(tokens.length, 1);
	assert.ok(tokens[0].expires_at > Math.floor(Date.now() / 1000) + lib.FIRST_ADMIN_INVITE_DAYS * 24 * 60 * 60 - 60);

	assert.equal(delivered.length, 1);
	assert.equal(delivered[0].to, "ivan.petrov@gmail.com");
	assert.match(delivered[0].link, /^https:\/\/mail\.example\.com\/reset-password\?token=/);
	assert.match(delivered[0].text, /mail\.example\.com/);
	assert.match(delivered[0].subject, /Настройте/);

	// A second start sees the administrator and does nothing.
	assert.deepEqual(await lib.ensureFirstAdminInvite(env, { dataDir: stateDir, deliver: async () => true }), { created: false, reason: "exists" });
	assert.equal(one("SELECT COUNT(*) AS n FROM users").n, 1);
}));

test("when no sender exists the link goes to a 0600 file instead of the log", withEnv({ ...base, CG_ADMIN_INVITE_LINK_FILE: join(stateDir, "invite-link") }, async () => {
	reset();
	const linkPath = join(stateDir, "invite-link");
	const result = await lib.ensureFirstAdminInvite(env, {
		dataDir: stateDir,
		origin: "https://mail.example.com",
		deliver: async () => false,
	});
	assert.equal(result.created, true);
	assert.equal(result.sent, false);
	assert.equal(result.linkPath, linkPath);
	const content = readFileSync(linkPath, "utf8");
	assert.match(content, /^https:\/\/mail\.example\.com\/reset-password\?token=/);
	assert.equal(statSync(linkPath).mode & 0o777, 0o600);
}));

test("the invitation can be disabled for a scratch instance", withEnv({ ...base, CG_DISABLE_FIRST_ADMIN_INVITE: "on" }, async () => {
	reset();
	assert.deepEqual(await lib.ensureFirstAdminInvite(env, { dataDir: stateDir, deliver: async () => true }), { created: false, reason: "disabled" });
}));

test("the admin key is generated once, carries every admin scope, and is written 0600", withEnv(base, async () => {
	reset();
	run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('adm', 'admin@firma.bg', 'Admin', 'x', 'admin', 1, ?)", Math.floor(Date.now() / 1000));
	const path = join(stateDir, "admin-api-key");
	const first = await lib.ensureAdminApiKey(env, { dataDir: stateDir, path });
	assert.deepEqual(first, { created: true, path });
	const key = readFileSync(path, "utf8").trim();
	assert.match(key, /^ep_/);
	assert.equal(statSync(path).mode & 0o777, 0o600);

	const row = one("SELECT scopes, mailbox_scope_enabled FROM api_keys");
	assert.equal(row.mailbox_scope_enabled, 0);
	const scopes = JSON.parse(row.scopes);
	for (const scope of ["domains", "accounts", "mailboxes", "storage", "billing:read"]) assert.ok(scopes.includes(scope), scope);

	const second = await lib.ensureAdminApiKey(env, { dataDir: stateDir, path });
	assert.deepEqual(second, { created: false, reason: "exists" });
	assert.equal(readFileSync(path, "utf8").trim(), key);
	assert.equal(one("SELECT COUNT(*) AS n FROM api_keys").n, 1);
}));

test("without an administrator there is no key to issue", withEnv(base, async () => {
	reset();
	assert.deepEqual(await lib.ensureAdminApiKey(env, { dataDir: stateDir }), { created: false, reason: "no-admin" });
}));

test("the key file can be disabled or placed by the host", withEnv({ ...base, CG_DISABLE_ADMIN_API_KEY: "on" }, async () => {
	reset();
	run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('adm', 'admin@firma.bg', 'Admin', 'x', 'admin', 1, ?)", Math.floor(Date.now() / 1000));
	assert.deepEqual(await lib.ensureAdminApiKey(env, { dataDir: stateDir }), { created: false, reason: "disabled" });
}));

test("a loose existing permissions are tightened, and the default path is in the data directory", withEnv({ ...base, CG_ADMIN_API_KEY_FILE: "/tmp/custom-admin-key" }, () => {
	const path = join(stateDir, "loose");
	lib.writePrivateFile(path, "secret");
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(lib.adminApiKeyPath("/var/lib/mailflare"), "/tmp/custom-admin-key");
	assert.equal(lib.firstAdminInviteLinkPath("/var/lib/mailflare"), "/var/lib/mailflare/first-admin-invite-link");
	assert.equal(lib.isAdminApiKeyDisabled("on"), true);
	assert.equal(lib.isAdminApiKeyDisabled("off"), false);
	assert.equal(lib.isFirstAdminInviteDisabled("ON"), true);
}));
