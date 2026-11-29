// CraftGenie fork: the gentle passkey prompt after a password sign-in. It appears only
// for accounts without a passkey, "Not now" hides it for 30 days, and "Add passkey"
// reuses the existing registration flow.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");

const dir = mkdtempSync(join(root, "node_modules", "mailflare-passkey-nudge-"));
await build({
	stdin: {
		contents: `export * from "./src/lib/auth/webauthn/nudge-utils.ts";`,
		resolveDir: root,
		sourcefile: "passkey-nudge-entry.ts",
		loader: "ts",
	},
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	alias: { "@": join(root, "src") },
	packages: "external",
	logLevel: "silent",
});
const nudge = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date("2026-11-27T12:00:00Z");
const daysAgo = (days) => new Date(now.getTime() - days * DAY_MS);

test("the prompt is offered only after a password sign-in and only without a passkey", () => {
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 0, passwordSignIn: true, now }), true);
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 1, passwordSignIn: true, now }), false);
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 5, passwordSignIn: true, now }), false);
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 0, passwordSignIn: false, now }), false);
});

test("Not now hides the prompt for 30 days", () => {
	assert.equal(nudge.PASSKEY_NUDGE_DISMISS_DAYS, 30);
	assert.equal(nudge.isPasskeyNudgeDismissed(daysAgo(29), now), true);
	assert.equal(nudge.isPasskeyNudgeDismissed(daysAgo(30), now), false);
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 0, passwordSignIn: true, dismissedAt: daysAgo(29), now }), false);
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 0, passwordSignIn: true, dismissedAt: daysAgo(31), now }), true);
	assert.equal(nudge.shouldOfferPasskeyNudge({ passkeyCount: 0, passwordSignIn: true, dismissedAt: null, now }), true);
});

test("shared, kiosk, step-up and repeat contexts never see the prompt", () => {
	for (const context of [
		{ sharedDevice: true },
		{ kiosk: true },
		{ inStepUp: true },
		{ alreadyShownThisSignIn: true },
	]) {
		assert.equal(
			nudge.shouldOfferPasskeyNudge({ passkeyCount: 0, passwordSignIn: true, now, ...context }),
			false,
			JSON.stringify(context),
		);
	}
});

test("the one-shot marker is read from the cookie header", () => {
	assert.equal(nudge.hasPasskeyNudgeCookie("a=1; ep_passkey_nudge=1; b=2"), true);
	assert.equal(nudge.hasPasskeyNudgeCookie("ep_passkey_nudge=1"), true);
	assert.equal(nudge.hasPasskeyNudgeCookie("ep_passkey_nudge=0"), false);
	assert.equal(nudge.hasPasskeyNudgeCookie("ep_passkey_nudge_other=1"), false);
	assert.equal(nudge.hasPasskeyNudgeCookie(""), false);
	assert.equal(nudge.hasPasskeyNudgeCookie(null), false);
});

test("the users table and every dialect store the dismissal", () => {
	assert.match(read("src/db/schema/index.ts"), /passkeyNudgeDismissedAt: timestamp\("passkey_nudge_dismissed_at"\)/);
	for (const directory of ["drizzle/migrations", "drizzle/migrations-pg", "drizzle/migrations-mysql"]) {
		const sql = readdirSync(join(root, directory))
			.filter((name) => name.endsWith(".sql"))
			.map((name) => readFileSync(join(root, directory, name), "utf8"))
			.join("\n");
		assert.match(sql, /ALTER TABLE [`"]users[`"] ADD (COLUMN )?[`"]passkey_nudge_dismissed_at[`"]/, directory);
	}
});

test("password sign-in offers the prompt and the response marks it once", () => {
	assert.match(
		read("src/app/api/auth/login/route.ts"),
		/shouldOfferPasskeyNudge\(\{[\s\S]*?passkeyCount: user\.passkeyCount[\s\S]*?passwordSignIn: true/,
	);
	assert.match(read("src/app/api/auth/mfa/verify/route.ts"), /shouldOfferPasskeyNudge\(\{[\s\S]*?passwordSignIn: true/);
	const response = read("src/lib/auth/login-response.ts");
	assert.match(response, /PASSKEY_NUDGE_COOKIE/);
	assert.match(response, /httpOnly: false/);
	// A sign-in that must not show the prompt also expires a stale marker.
	assert.match(response, /maxAge: options\.passkeyNudge \? PASSKEY_NUDGE_COOKIE_MAX_AGE : 0/);
});

test("a passkey sign-in never offers the prompt", () => {
	for (const path of [
		"src/app/api/auth/passkey/verify/route.ts",
		"src/app/api/auth/passkey/mfa/verify/route.ts",
		"src/app/api/auth/passkey/setup/verify/route.ts",
	]) {
		assert.doesNotMatch(read(path), /shouldOfferPasskeyNudge|passkeyNudge:/, path);
	}
});

test("Not now is stored on the account for the server to enforce", () => {
	const route = read("src/app/api/settings/passkeys/nudge/route.ts");
	assert.match(route, /passkeyNudgeDismissedAt: new Date\(\)/);
	assert.match(route, /eq\(users\.id, auth\.user\.id\)/);
	assert.match(read("src/components/auth/passkey-nudge-utils.ts"), /action: "dismiss"/);
});

test("Add passkey reuses the existing registration flow", () => {
	const component = read("src/components/auth/passkey-nudge.tsx");
	assert.match(component, /addPasskey\("", token\)/);
	assert.match(component, /action="passkey\.add"/);
	assert.match(component, /<StepUpDialog/);
});

test("the prompt removes its one-shot marker before it can run twice", () => {
	const component = read("src/components/auth/passkey-nudge.tsx");
	const cleared = component.indexOf("clearPasskeyNudgeMarker()");
	const readStatus = component.indexOf("loadSecurityStatus()");
	assert.ok(cleared !== -1 && readStatus !== -1, "the prompt must clear the marker and re-check the account");
	assert.ok(cleared < readStatus, "the marker must be removed before the asynchronous status read");
});

test("a step-up opened while the status loads still keeps the prompt away", () => {
	const component = read("src/components/auth/passkey-nudge.tsx");
	const statusRead = component.indexOf("await loadSecurityStatus()");
	const lateCheck = component.indexOf("isStepUpDialogVisible()", statusRead);
	assert.ok(statusRead !== -1, "the prompt must load the security status");
	assert.ok(lateCheck > statusRead, "step-up visibility must be rechecked after the status read");
});

test("the prompt is mounted only inside the authenticated guard", () => {
	const guard = read("src/components/auth/auth-guard.tsx");
	assert.match(guard, /<PasskeyNudge \/>/);
	const publicReturn = guard.indexOf('if (mode === "public") return <>{children}</>;');
	const mounted = guard.indexOf("<PasskeyNudge />");
	assert.ok(publicReturn !== -1 && publicReturn < mounted, "public pages must not mount the prompt");
});

test("the security settings explain why passkeys are safer and keep the Add passkey button", () => {
	const settings = read("src/components/settings/passkey-settings.tsx");
	assert.match(settings, /passkey\.whySafer/);
	assert.match(settings, /t\("passkey\.add"\)/);
});
