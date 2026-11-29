// CraftGenie fork: paid seats (CG_ACCOUNT_SEATS), the billing quota default (CG_USER_QUOTA_GB)
// and suspended mode (CG_SUSPENDED=on), including the manager's read-only usage endpoint.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-billing-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

// A developer's DATABASE_URL must not redirect the bundle away from the test database.
for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];

await build({
	stdin: {
		contents: `
			export { getAccountSeatFailure, getAccountSeatError, getAccountSeatLimit, countUsedAccountSeats, configuredAccountSeatLimit, PAID_SEATS_ERROR, PAID_SEATS_ERROR_CODE } from "./src/lib/licenses/seats.ts";
			export { getBillingUsage } from "./src/lib/billing/usage.ts";
			export { isInstanceSuspended, suspensionNotice, SUSPENSION_NOTICE_EN, SUSPENSION_NOTICE_BG, SUSPENDED_SEND_ERROR, signInSuspensionError } from "./src/lib/billing/suspension.ts";
			export { installationDefaultQuota } from "./src/lib/quota/platform-default.ts";
			export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
			export { handleJmapRequest } from "./src/lib/jmap/handler.ts";
			export { handleSesFetch } from "./src/lib/ses-door/http.ts";
			export { sendEmail } from "./src/lib/email/send.ts";
			export { sendThroughProvider } from "./src/lib/email/outbound-provider.ts";
			export { intakeIncomingMail } from "./src/lib/email/intake.ts";
			export { generateApiKey } from "./src/lib/api-keys.ts";
			export { AUTH_ERROR_MESSAGES } from "./src/lib/auth/error-codes.ts";
			export { GET as billingUsageGET } from "./src/app/api/v1/billing/usage/route.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "billing-entry.ts",
		loader: "ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts"),
		"next/server": "next/server.js",
	},
	logLevel: "silent",
});

const lib = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

// The MFA route is bundled on its own so its second-factor step is a recorder: the test
// proves a suspended sign-in is refused BEFORE a recovery code would be consumed.
writeFileSync(join(outDir, "stub-cloudflare.mjs"), "export function getEnv() { return globalThis.__mailflareNodeEnv; }\n");
writeFileSync(join(outDir, "stub-rate.mjs"), "export async function allowLoginAttempt() { return true; }\n");
writeFileSync(join(outDir, "stub-challenge.mjs"), "export async function getLoginChallengeUserId() { return globalThis.__mfaUserId ?? 'u1'; }\nexport async function consumeLoginChallenge() { return true; }\n");
writeFileSync(join(outDir, "stub-mfa.mjs"), "export async function verifySecondFactor() { globalThis.__mfaVerified = (globalThis.__mfaVerified ?? 0) + 1; return 'recovery'; }\n");
writeFileSync(join(outDir, "stub-activity.mjs"), "export async function recordAuthActivity() {}\n");
writeFileSync(join(outDir, "stub-login-response.mjs"), "export async function completeLogin() { globalThis.__completeLogin = (globalThis.__completeLogin ?? 0) + 1; return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); }\n");
await build({
	stdin: {
		contents: `export { POST as mfaVerifyPOST } from "./src/app/api/auth/mfa/verify/route.ts";`,
		resolveDir: root,
		sourcefile: "mfa-entry.ts",
		loader: "ts",
	},
	outfile: join(outDir, "mfa.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/server": "next/server.js",
		"@/lib/cloudflare": join(outDir, "stub-cloudflare.mjs"),
		"@/lib/auth/rate-limit": join(outDir, "stub-rate.mjs"),
		"@/lib/auth/login-challenge": join(outDir, "stub-challenge.mjs"),
		"@/lib/auth/mfa": join(outDir, "stub-mfa.mjs"),
		"@/lib/auth/activity": join(outDir, "stub-activity.mjs"),
		"@/lib/auth/login-response": join(outDir, "stub-login-response.mjs"),
	},
	logLevel: "silent",
});
const mfa = await import(pathToFileURL(join(outDir, "mfa.mjs")).href);

const database = new lib.SqliteDatabase(join(outDir, "billing.sqlite"));
after(() => database.db.close());
await lib.applyMigrations(database, join(root, "drizzle/migrations"));

const now = Math.floor(Date.now() / 1000);
const run = (sql, ...params) => database.db.prepare(sql).run(...params);
// Enabled accounts: adm (primary admin), u1 and u4. Disabled: u2 and u3. If disabled
// accounts were counted, every seat assertion below would be wrong.
run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, disabled, created_at) VALUES ('adm', 'admin@example.com', 'Admin', 'x', 'admin', 1, 0, ?)", now);
run("INSERT INTO users (id, email, name, password_hash, disabled, created_at) VALUES ('u1', 'ana@example.com', 'Ana', 'x', 0, ?)", now);
run("INSERT INTO users (id, email, name, password_hash, disabled, created_at) VALUES ('u2', 'bo@example.com', 'Bo', 'x', 1, ?)", now);
run("INSERT INTO users (id, email, name, password_hash, disabled, created_at) VALUES ('u3', 'cy@example.com', 'Cy', 'x', 1, ?)", now);
run("INSERT INTO users (id, email, name, password_hash, disabled, created_at) VALUES ('u4', 'di@example.com', 'Di', 'x', 0, ?)", now);
run("INSERT INTO storage_usage (user_id, mail_bytes, drive_bytes, updated_at) VALUES ('adm', 1000, 500, ?)", now);
run("INSERT INTO storage_usage (user_id, mail_bytes, drive_bytes, updated_at) VALUES ('u1', 2000, 0, ?)", now);
run("INSERT INTO storage_usage (user_id, mail_bytes, drive_bytes, updated_at) VALUES ('u2', 9999, 9999, ?)", now);
run("INSERT INTO storage_usage (user_id, mail_bytes, drive_bytes, updated_at) VALUES ('u4', 0, 3000, ?)", now);
// A real address for the inbound test: ana@example.com is u1's mailbox.
run("INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at) VALUES ('dom1', 'u1', 'example.com', 'zone', 'active', 'cloudflare', 1, ?)", now);
run("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mbx1', 'u1', 'dom1', 'ana', ?)", now);
const env = { DB: database };
// routes read getEnv() from the Node environment; the tests hand it the same database.
globalThis.__mailflareNodeEnv = env;

const billingKey = await lib.generateApiKey();
const accountsKey = await lib.generateApiKey();
const userBillingKey = await lib.generateApiKey();
function insertKey(id, issued, userId, scopes) {
	run(
		"INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, mailbox_scope_enabled, created_at) VALUES (?, 'legacy', ?, ?, ?, ?, ?, ?, 0, ?)",
		id, userId, id, issued.prefix, issued.hash, issued.sha256, JSON.stringify(scopes), now,
	);
}
insertKey("key-billing", billingKey, "adm", ["billing:read"]);
insertKey("key-accounts", accountsKey, "adm", ["accounts"]);
insertKey("key-user-billing", userBillingKey, "u1", ["billing:read"]);

const GB = 1024 ** 3;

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

test("CG_ACCOUNT_SEATS is the enabled-account limit, and disabled accounts do not count", withEnv({ CG_ACCOUNT_SEATS: "3", CG_ALL_FEATURES: "true" }, async () => {
	assert.equal(lib.configuredAccountSeatLimit(), 3);
	assert.equal(await lib.getAccountSeatLimit(env), 3);
	// adm, u1 and u4 are enabled; u2 and u3 are disabled.
	assert.equal(await lib.countUsedAccountSeats(env), 3);
	const failure = await lib.getAccountSeatFailure(env);
	assert.deepEqual(failure, { error: lib.PAID_SEATS_ERROR, code: lib.PAID_SEATS_ERROR_CODE });
	assert.equal(await lib.getAccountSeatError(env), lib.PAID_SEATS_ERROR);
}));

test("a free seat lets the next account through", withEnv({ CG_ACCOUNT_SEATS: "4", CG_ALL_FEATURES: "true" }, async () => {
	assert.equal(await lib.getAccountSeatFailure(env), null);
}));

test("CG_ACCOUNT_SEATS=0 refuses every account", withEnv({ CG_ACCOUNT_SEATS: "0", CG_ALL_FEATURES: "true" }, async () => {
	assert.deepEqual(await lib.getAccountSeatFailure(env), { error: lib.PAID_SEATS_ERROR, code: lib.PAID_SEATS_ERROR_CODE });
}));

test("unset or invalid CG_ACCOUNT_SEATS keeps the licence limit", withEnv({ CG_ACCOUNT_SEATS: undefined, CG_ALL_FEATURES: "true" }, async () => {
	assert.equal(lib.configuredAccountSeatLimit(), null);
	assert.equal(await lib.getAccountSeatLimit(env), null);
	assert.equal(await lib.getAccountSeatFailure(env), null);
}));

test("CG_USER_QUOTA_GB is the per-user default", withEnv({ CG_USER_QUOTA_GB: "10", CG_DEFAULT_STORAGE_QUOTA_GB: undefined }, () => {
	assert.equal(lib.installationDefaultQuota(null), 10 * GB);
	assert.equal(lib.installationDefaultQuota(undefined), 10 * GB);
}));

test("CG_USER_QUOTA_GB wins over CG_DEFAULT_STORAGE_QUOTA_GB, and a stored default wins over both", withEnv({ CG_USER_QUOTA_GB: "30", CG_DEFAULT_STORAGE_QUOTA_GB: "20" }, () => {
	assert.equal(lib.installationDefaultQuota(null), 30 * GB);
	assert.equal(lib.installationDefaultQuota(50 * GB), 50 * GB);
}));

test("an invalid CG_USER_QUOTA_GB falls back to the older setting, then unlimited", withEnv({ CG_USER_QUOTA_GB: "abc", CG_DEFAULT_STORAGE_QUOTA_GB: "20" }, () => {
	assert.equal(lib.installationDefaultQuota(null), 20 * GB);
}));
test("with neither quota setting, an empty default is unlimited", withEnv({ CG_USER_QUOTA_GB: undefined, CG_DEFAULT_STORAGE_QUOTA_GB: undefined }, () => {
	assert.equal(lib.installationDefaultQuota(null), null);
}));

test("only CG_SUSPENDED=on suspends", withEnv({ CG_SUSPENDED: "on" }, () => {
	assert.equal(lib.isInstanceSuspended(), true);
}));
for (const value of [undefined, "", "true", "1", "off"]) {
	test(`CG_SUSPENDED=${JSON.stringify(value)} is normal`, withEnv({ CG_SUSPENDED: value }, () => {
		assert.equal(lib.isInstanceSuspended(), false);
	}));
}

test("the notice reads in English and Bulgarian and matches the sign-in error", () => {
	assert.equal(lib.SUSPENSION_NOTICE_EN, lib.AUTH_ERROR_MESSAGES.account_suspended);
	assert.ok(!lib.SUSPENSION_NOTICE_BG.includes("—"), "no em dash");
	assert.match(lib.SUSPENSION_NOTICE_BG, /Вашият/);
	assert.equal(lib.suspensionNotice("bg-BG"), lib.SUSPENSION_NOTICE_BG);
	assert.equal(lib.suspensionNotice("en"), lib.SUSPENSION_NOTICE_EN);
});

test("sign-in is refused while suspended, except for the primary admin", withEnv({ CG_SUSPENDED: "on" }, () => {
	assert.equal(lib.signInSuspensionError({ role: "user", isPrimaryAdmin: false }), lib.SUSPENSION_NOTICE_EN);
	assert.equal(lib.signInSuspensionError({ role: "admin", isPrimaryAdmin: false }), lib.SUSPENSION_NOTICE_EN);
	assert.equal(lib.signInSuspensionError(null), lib.SUSPENSION_NOTICE_EN);
	assert.equal(lib.signInSuspensionError({ role: "admin", isPrimaryAdmin: true }), null);
}));

test("suspended MFA verification is refused before the second factor is consumed", withEnv({ CG_SUSPENDED: "on" }, async () => {
	globalThis.__mfaUserId = "u1";
	globalThis.__mfaVerified = 0;
	globalThis.__completeLogin = 0;
	const response = await mfa.mfaVerifyPOST(new Request("http://localhost/api/auth/mfa/verify", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ challengeToken: "challenge-token-1", code: "123456" }),
	}));
	assert.equal(response.status, 403);
	assert.equal((await response.json()).code, "account_suspended");
	assert.equal(globalThis.__mfaVerified, 0, "a recovery code must not be consumed by a refused sign-in");
	assert.equal(globalThis.__completeLogin, 0);
}));

test("the primary admin may still finish MFA while suspended", withEnv({ CG_SUSPENDED: "on" }, async () => {
	globalThis.__mfaUserId = "adm";
	globalThis.__mfaVerified = 0;
	globalThis.__completeLogin = 0;
	const response = await mfa.mfaVerifyPOST(new Request("http://localhost/api/auth/mfa/verify", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ challengeToken: "challenge-token-1", code: "123456" }),
	}));
	assert.equal(response.status, 200);
	assert.equal(globalThis.__mfaVerified, 1);
	assert.equal(globalThis.__completeLogin, 1);
}));

test("JMAP refuses every request while suspended", withEnv({ CG_SUSPENDED: "on" }, async () => {
	const response = await lib.handleJmapRequest(new Request("http://localhost/jmap/session"), {});
	assert.equal(response.status, 403);
	const body = await response.json();
	assert.equal(body.error, lib.SUSPENSION_NOTICE_EN);
	assert.equal(body.code, "account_suspended");
}));

test("the SES door refuses every request while suspended", withEnv({ CG_SUSPENDED: "on" }, async () => {
	const request = new Request("http://localhost/ses/", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: "Action=SendEmail&Version=2010-12-01",
	});
	const response = await lib.handleSesFetch({}, request, "/ses");
	assert.equal(response.status, 403);
	assert.match(await response.text(), /paused because of an unpaid invoice/);
}));

test("suspended mode still accepts and stores inbound mail", withEnv({ CG_SUSPENDED: "on", CG_ALL_FEATURES: "true" }, async () => {
	const stored = [];
	const queued = [];
	const inboundEnv = {
		DB: database,
		BUCKET: {
			async put(key, value) {
				stored.push({ key, bytes: value.byteLength ?? value.length });
				return { key };
			},
		},
		INBOUND_QUEUE: { async send(message) { queued.push(message); } },
	};
	const raw = new TextEncoder().encode("From: sender@example.net\r\nTo: ana@example.com\r\nSubject: Kept\r\n\r\nHello\r\n");
	const result = await lib.intakeIncomingMail(inboundEnv, {
		from: "sender@example.net",
		to: "ana@example.com",
		raw: raw.buffer,
		headers: { subject: "Kept" },
	}, {}, { quota: "skip" });
	assert.equal(result.action, "store");
	assert.equal(stored.length, 1, "the raw MIME is stored");
	assert.equal(queued.length, 1, "the message is queued for parsing");
	assert.equal(queued[0].to, "ana@example.com");
}));

test("sendEmail refuses while suspended, before touching the database", withEnv({ CG_SUSPENDED: "on" }, async () => {
	await assert.rejects(
		() => lib.sendEmail({}, { userId: "u1", from: "ana@example.com", to: "x@example.net", subject: "Hi", text: "Hi", mailboxId: "mb" }),
		new RegExp(lib.SUSPENDED_SEND_ERROR),
	);
}));

test("the provider choke point refuses while suspended, so system mail stops too", withEnv({ CG_SUSPENDED: "on" }, async () => {
	await assert.rejects(
		() => lib.sendThroughProvider({}, { provider: "cloudflare" }, { from: "ana@example.com", to: ["x@example.net"], subject: "Hi", text: "Hi" }),
		new RegExp(lib.SUSPENDED_SEND_ERROR),
	);
}));

test("API keys are refused while suspended, except for the billing reader", withEnv({ CG_SUSPENDED: "on" }, async () => {
	assert.equal(await lib.authenticateApiKeyValue(env, billingKey.fullKey), null);
	const allowed = await lib.authenticateApiKeyValue(env, billingKey.fullKey, { allowSuspended: true });
	assert.ok(allowed);
	assert.equal(allowed.userId, "adm");
}));

test("GET /api/v1/billing/usage returns seats, per-account storage and the suspended state", withEnv({ CG_SUSPENDED: "on", CG_ACCOUNT_SEATS: "5" }, async () => {
	const response = await lib.billingUsageGET(new Request("http://localhost/api/v1/billing/usage", {
		headers: { Authorization: `Bearer ${billingKey.fullKey}` },
	}));
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.suspended, true);
	assert.deepEqual(body.seats, { limit: 5, used: 3 });
	assert.deepEqual(body.accounts.map((account) => account.email), ["admin@example.com", "ana@example.com", "di@example.com"]);
	const admin = body.accounts.find((account) => account.id === "adm");
	assert.deepEqual({ mail: admin.mailBytes, drive: admin.driveBytes, total: admin.totalBytes }, { mail: 1000, drive: 500, total: 1500 });
	assert.equal(body.accounts.some((account) => account.id === "u2"), false, "disabled accounts are not billable seats");
	assert.equal(body.accounts.some((account) => account.id === "u4" && account.totalBytes === 3000), true);
}));

test("the usage endpoint needs an admin key with the billing:read scope", withEnv({ CG_SUSPENDED: "on" }, async () => {
	const withoutScope = await lib.billingUsageGET(new Request("http://localhost/api/v1/billing/usage", {
		headers: { Authorization: `Bearer ${accountsKey.fullKey}` },
	}));
	assert.equal(withoutScope.status, 401);
	const nonAdmin = await lib.billingUsageGET(new Request("http://localhost/api/v1/billing/usage", {
		headers: { Authorization: `Bearer ${userBillingKey.fullKey}` },
	}));
	assert.equal(nonAdmin.status, 401);
	const anonymous = await lib.billingUsageGET(new Request("http://localhost/api/v1/billing/usage"));
	assert.equal(anonymous.status, 401);
}));
