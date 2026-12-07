// CraftGenie fork (P1 item 6, ADR 0002 D17): per-instance and per-user daily send
// limits, and the automatic pause at a bounce or complaint rate, with the operator's
// environment override and the administrator's clear.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-send-limits-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

// A developer's DATABASE_URL must not redirect the bundle away from the test database.
for (const name of ["DATABASE_URL", "DATABASE_DRIVER", "MAILFLARE_DB_DIALECT"]) delete process.env[name];

await build({
	stdin: {
		contents: `
			export { getSendLimitConfig, startOfUtcDay, startOfRateWindow } from "./src/lib/send-limits/config.ts";
			export { computeDeliverabilityRates, evaluateDeliverability } from "./src/lib/send-limits/rates.ts";
			export { shouldRecordBounce } from "./src/lib/send-limits/bounce-policy.ts";
			export { ProviderSendError, isTransientProviderError, isTransientStatus, isTransientAwsCode } from "./src/lib/email/provider-send-error.ts";
			export {
				SEND_ACTION, BOUNCE_ACTION, COMPLAINT_ACTION,
				SEND_PAUSED_ERROR, SEND_DAILY_LIMIT_ERROR, SEND_COMPANY_LIMIT_ERROR, SendingRefusedError,
				getDailySendUsage, getSendLimitFailure, getDeliverabilityCounts, recordDeliveryEvent,
				getSendPauseState, maybeAutoPause, clearSendPause, assertSendingAllowed, getSendLimitStatus, canResumeSendPause,
			} from "./src/lib/send-limits/service.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "send-limits-entry.ts",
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

const database = new lib.SqliteDatabase(join(outDir, "send-limits.sqlite"));
after(() => database.db.close());
await lib.applyMigrations(database, join(root, "drizzle/migrations"));

const env = { DB: database };
globalThis.__mailflareNodeEnv = env;

const now = new Date("2026-11-29T12:00:00Z");
const seconds = (date) => Math.floor(date.getTime() / 1000);
const run = (sql, ...params) => database.db.prepare(sql).run(...params);

// Real accounts, so the audit rows' actor foreign key resolves.
run("INSERT INTO users (id, email, name, password_hash, role, is_primary_admin, created_at) VALUES ('adm', 'admin@example.com', 'Admin', 'x', 'admin', 1, ?)", seconds(now));
run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'ana@example.com', 'Ana', 'x', ?)", seconds(now));
run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'bo@example.com', 'Bo', 'x', ?)", seconds(now));

let auditSeq = 0;
/** Writes an audit row of one action at a given time; `createdAt` is stored in seconds. */
function audit(action, userId, at, metadata = null) {
	auditSeq += 1;
	run(
		"INSERT INTO audit_logs (id, actor_user_id, action, metadata, created_at) VALUES (?, ?, ?, ?, ?)",
		`aud-${auditSeq}`, userId, action, metadata, seconds(at),
	);
}
function clearAudit() {
	run("DELETE FROM audit_logs");
	auditSeq = 0;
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

const noLimits = {
	CG_SEND_DAILY_COMPANY: undefined,
	CG_SEND_DAILY_USER: undefined,
	CG_SEND_BOUNCE_PAUSE_PERCENT: undefined,
	CG_SEND_COMPLAINT_PAUSE_PERCENT: undefined,
	CG_SEND_RATE_WINDOW_HOURS: undefined,
	CG_SEND_MIN_SAMPLE: undefined,
	CG_SEND_PAUSE: undefined,
};

test("the defaults are the protective rates, with no daily limit", () => {
	const config = lib.getSendLimitConfig({});
	assert.deepEqual(config, {
		companyDaily: null,
		userDaily: null,
		bouncePercent: 5,
		complaintPercent: 0.1,
		windowHours: 24,
		minSample: 20,
		pauseMode: "auto",
	});
});

test("every value is read from the environment, and invalid values fall back", () => {
	const config = lib.getSendLimitConfig({
		CG_SEND_DAILY_COMPANY: "300",
		CG_SEND_DAILY_USER: "100",
		CG_SEND_BOUNCE_PAUSE_PERCENT: "4",
		CG_SEND_COMPLAINT_PAUSE_PERCENT: "0.2",
		CG_SEND_RATE_WINDOW_HOURS: "48",
		CG_SEND_MIN_SAMPLE: "10",
		CG_SEND_PAUSE: "off",
	});
	assert.deepEqual(config, { companyDaily: 300, userDaily: 100, bouncePercent: 4, complaintPercent: 0.2, windowHours: 48, minSample: 10, pauseMode: "off" });
	const fallback = lib.getSendLimitConfig({ CG_SEND_DAILY_COMPANY: "abc", CG_SEND_BOUNCE_PAUSE_PERCENT: "0", CG_SEND_PAUSE: "sometimes" });
	assert.equal(fallback.companyDaily, null);
	assert.equal(fallback.bouncePercent, 5);
	assert.equal(fallback.pauseMode, "auto");
});

test("the UTC day and the window start where they should", () => {
	assert.equal(lib.startOfUtcDay(now).toISOString(), "2026-11-29T00:00:00.000Z");
	assert.equal(lib.startOfRateWindow(now, 24).toISOString(), "2026-11-28T12:00:00.000Z");
});

test("rates are percentages of attempts and of accepted sends", () => {
	const rates = lib.computeDeliverabilityRates({ sent: 95, bounces: 5, complaints: 1 });
	assert.equal(rates.bouncePercent, 5);
	assert.equal(rates.complaintPercent, (1 / 95) * 100);
	assert.deepEqual(lib.computeDeliverabilityRates({ sent: 0, bounces: 0, complaints: 0 }), { sent: 0, bounces: 0, complaints: 0, bouncePercent: 0, complaintPercent: 0 });
});

test("a rate pauses only after the minimum sample, and at exactly the threshold", () => {
	const config = lib.getSendLimitConfig({ CG_SEND_MIN_SAMPLE: "10" });
	// 9 attempts is below the 10-send minimum, so the 11% bounce rate is not judged yet.
	assert.deepEqual(lib.evaluateDeliverability({ sent: 8, bounces: 1, complaints: 0 }, config), { paused: false, reason: null });
	assert.deepEqual(lib.evaluateDeliverability({ sent: 10, bounces: 0, complaints: 0 }, config), { paused: false, reason: null });
	assert.deepEqual(lib.evaluateDeliverability({ sent: 19, bounces: 1, complaints: 0 }, config), { paused: true, reason: "bounces" });
	const complaints = lib.evaluateDeliverability({ sent: 2000, bounces: 0, complaints: 2 }, config);
	assert.deepEqual(complaints, { paused: true, reason: "complaints" });
	assert.deepEqual(lib.evaluateDeliverability({ sent: 1999, bounces: 0, complaints: 1 }, config), { paused: false, reason: null });
	const both = lib.evaluateDeliverability({ sent: 10, bounces: 1, complaints: 1 }, config);
	assert.deepEqual(both, { paused: true, reason: "bounces_and_complaints" });
});

test("today's sends are counted for the company and per user, and yesterday is excluded", withEnv(noLimits, async () => {
	clearAudit();
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 2 * 60 * 60 * 1000));
	audit(lib.SEND_ACTION, "u2", new Date(now.getTime() - 3 * 60 * 60 * 1000));
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 30 * 60 * 60 * 1000));
	assert.deepEqual(await lib.getDailySendUsage(env, "u1", now), { company: 3, user: 2 });
	assert.deepEqual(await lib.getDailySendUsage(env, "u2", now), { company: 3, user: 1 });
}));

test("the daily limits refuse the next send, per user and per company", withEnv({ ...noLimits, CG_SEND_DAILY_USER: "2" }, async () => {
	clearAudit();
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 2 * 60 * 60 * 1000));
	assert.equal(await lib.getSendLimitFailure(env, "u1", now), lib.SEND_DAILY_LIMIT_ERROR);
	assert.equal(await lib.getSendLimitFailure(env, "u2", now), null);
}));

test("the company limit applies even when one user is under its own allowance", withEnv({ ...noLimits, CG_SEND_DAILY_COMPANY: "1", CG_SEND_DAILY_USER: "10" }, async () => {
	clearAudit();
	audit(lib.SEND_ACTION, "u2", new Date(now.getTime() - 60 * 60 * 1000));
	assert.equal(await lib.getSendLimitFailure(env, "u1", now), lib.SEND_COMPANY_LIMIT_ERROR);
}));

test("a recorded bounce or complaint is in the window's counts", withEnv(noLimits, async () => {
	clearAudit();
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 2 * 60 * 60 * 1000));
	await lib.recordDeliveryEvent(env, { userId: "u1", kind: "bounce", providerMessageId: "<x@example.net>" });
	await lib.recordDeliveryEvent(env, { userId: "u1", kind: "complaint" });
	assert.deepEqual(await lib.getDeliverabilityCounts(env, now), { sent: 2, bounces: 1, complaints: 1 });
}));

test("only a permanent failure at the provider boundary is a bounce", () => {
	const base = { providerAttempted: true, providerAccepted: false, refused: false, transient: false };
	assert.equal(lib.shouldRecordBounce(base), true);
	// A database or webhook failure after the provider accepted the mail.
	assert.equal(lib.shouldRecordBounce({ ...base, providerAccepted: true }), false);
	// Our own pause or daily-limit refusal, or a suspended instance.
	assert.equal(lib.shouldRecordBounce({ ...base, refused: true }), false);
	// A configuration or attachment-preparation failure before the provider was called.
	assert.equal(lib.shouldRecordBounce({ ...base, providerAttempted: false }), false);
	// Throttling, an outage or a network error says nothing about the recipient.
	assert.equal(lib.shouldRecordBounce({ ...base, transient: true }), false);

	// The provider adapters classify a status the same way.
	assert.equal(lib.isTransientStatus(429), true);
	assert.equal(lib.isTransientStatus(503), true);
	assert.equal(lib.isTransientStatus(null), true);
	assert.equal(lib.isTransientStatus(422), false);
	assert.equal(lib.isTransientAwsCode("Throttling"), true);
	assert.equal(lib.isTransientAwsCode("ServiceUnavailable"), true);
	assert.equal(lib.isTransientAwsCode("MessageRejected"), false);
	const outage = new lib.ProviderSendError("Resend: rate limited", "resend", 429, lib.isTransientStatus(429));
	const rejection = new lib.ProviderSendError("Resend: invalid recipient", "resend", 422, lib.isTransientStatus(422));
	assert.equal(lib.isTransientProviderError(outage), true);
	assert.equal(lib.isTransientProviderError(rejection), false);
	assert.equal(lib.shouldRecordBounce({ ...base, transient: lib.isTransientProviderError(outage) }), false);
	assert.equal(lib.shouldRecordBounce({ ...base, transient: lib.isTransientProviderError(rejection) }), true);
});

test("early failures under the minimum sample still pause once later successes reach it", withEnv({ ...noLimits, CG_SEND_MIN_SAMPLE: "20" }, async () => {
	clearAudit();
	// Two bounces arrive while the window has too few attempts to judge.
	audit(lib.BOUNCE_ACTION, "u1", new Date(now.getTime() - 2 * 60 * 60 * 1000));
	audit(lib.BOUNCE_ACTION, "u1", new Date(now.getTime() - 2 * 60 * 60 * 1000));
	assert.deepEqual(await lib.maybeAutoPause(env, now), { paused: false, reason: null });
	// Eighteen successes bring the window to 20 attempts, so 2 of 20 is 10%.
	for (let index = 0; index < 18; index += 1) audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	// This is what `deliverEmail` now runs after each successful send.
	assert.deepEqual(await lib.maybeAutoPause(env, now), { paused: true, reason: "bounces" });
	await lib.clearSendPause(env);
}));

test("crossing a rate latches a pause, and clearing it resumes sending", withEnv({ ...noLimits, CG_SEND_MIN_SAMPLE: "10" }, async () => {
	clearAudit();
	// 19 accepted sends and 1 bounce is exactly 5% of 20 attempts.
	for (let index = 0; index < 18; index += 1) audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.BOUNCE_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	assert.deepEqual(await lib.getSendPauseState(env), { paused: false, reason: null });

	const decision = await lib.maybeAutoPause(env, now);
	assert.deepEqual(decision, { paused: true, reason: "bounces" });
	const paused = await lib.getSendPauseState(env);
	assert.equal(paused.paused, true);
	assert.equal(paused.reason, "bounces");

	// The refusal carries its own type so the send path does not count it as a bounce.
	await assert.rejects(() => lib.assertSendingAllowed(env, "u1", now), (error) => error instanceof lib.SendingRefusedError && error.reason === "paused");

	await lib.clearSendPause(env);
	assert.deepEqual(await lib.getSendPauseState(env), { paused: false, reason: null });
	await lib.assertSendingAllowed(env, "u1", now);
}));

test("the operator's CG_SEND_PAUSE=on forces a pause and =off is the unpause", withEnv({ ...noLimits, CG_SEND_PAUSE: "on" }, async () => {
	clearAudit();
	const state = await lib.getSendPauseState(env);
	assert.deepEqual(state, { paused: true, reason: "manual" });
	// The Resume control cannot clear an environment pause, so it must not be offered.
	assert.equal(lib.canResumeSendPause(state, true), false);
	assert.equal(lib.canResumeSendPause({ paused: true, reason: "bounces" }, true), true);
	assert.equal(lib.canResumeSendPause({ paused: true, reason: "complaints" }, false), false);
	assert.equal(lib.canResumeSendPause({ paused: false, reason: null }, true), true);
}));

test("the automatic pause is one app_settings row, and CG_SEND_PAUSE=off overrides it", withEnv(noLimits, async () => {
	clearAudit();
	for (let index = 0; index < 18; index += 1) audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.BOUNCE_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	audit(lib.BOUNCE_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	assert.deepEqual(await lib.maybeAutoPause(env, now), { paused: true, reason: "bounces" });
	assert.deepEqual(await lib.getSendPauseState(env), { paused: true, reason: "bounces" });

	// The latch is directly addressed, not a marker found by scanning the audit history.
	const row = database.db.prepare("SELECT send_paused_at, send_pause_reason FROM app_settings WHERE id = 'default'").get();
	assert.ok(row.send_paused_at > 0);
	assert.equal(row.send_pause_reason, "bounces");

	process.env.CG_SEND_PAUSE = "off";
	try {
		assert.deepEqual(await lib.getSendPauseState(env), { paused: false, reason: null });
	} finally {
		delete process.env.CG_SEND_PAUSE;
	}
	// Off overrides without clearing: automatic mode still sees the latch.
	assert.deepEqual(await lib.getSendPauseState(env), { paused: true, reason: "bounces" });

	await lib.clearSendPause(env);
	const cleared = database.db.prepare("SELECT send_paused_at, send_pause_reason FROM app_settings WHERE id = 'default'").get();
	assert.equal(cleared.send_paused_at, null);
	assert.equal(cleared.send_pause_reason, null);
	assert.deepEqual(await lib.getSendPauseState(env), { paused: false, reason: null });
}));

test("the status combines the pause, today's usage, the window and the limits", withEnv({ ...noLimits, CG_SEND_DAILY_USER: "100" }, async () => {
	clearAudit();
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	const status = await lib.getSendLimitStatus(env, "u1", now);
	assert.equal(status.paused, false);
	assert.deepEqual(status.today, { company: 1, user: 1 });
	assert.deepEqual(status.window, { sent: 1, bounces: 0, complaints: 0 });
	assert.equal(status.limits.userDaily, 100);
	assert.equal(status.limits.bouncePercent, 5);
}));

test("a pool of clean sends never pauses and a daily limit refusal carries its reason", withEnv({ ...noLimits, CG_SEND_DAILY_USER: "1" }, async () => {
	clearAudit();
	audit(lib.SEND_ACTION, "u1", new Date(now.getTime() - 60 * 60 * 1000));
	assert.deepEqual(await lib.maybeAutoPause(env, now), { paused: false, reason: null });
	await assert.rejects(() => lib.assertSendingAllowed(env, "u1", now), (error) => error instanceof lib.SendingRefusedError && error.reason === "daily_limit");
}));
