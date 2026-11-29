// CraftGenie fork: CG_ALL_FEATURES grants every licence entitlement without a licence.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = mkdtempSync(join(root, "node_modules", "mailflare-all-features-"));
await build({
	stdin: {
		contents: `
			export { getLicenseEntitlements } from "./src/lib/licenses/service.ts";
			export { isTeamMailboxSharingEnabled } from "./src/lib/mailboxes/access-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "all-features-entry.ts",
	},
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
const { getLicenseEntitlements, isTeamMailboxSharingEnabled } = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

// A database that must not be touched: the switch has to decide before any query.
const untouchable = new Proxy({}, { get() { throw new Error("database accessed"); } });

function withSwitch(value, fn) {
	return async () => {
		const before = process.env.CG_ALL_FEATURES;
		if (value === undefined) delete process.env.CG_ALL_FEATURES;
		else process.env.CG_ALL_FEATURES = value;
		try { await fn(); } finally {
			if (before === undefined) delete process.env.CG_ALL_FEATURES;
			else process.env.CG_ALL_FEATURES = before;
		}
	};
}

test("CG_ALL_FEATURES=true grants every entitlement with no seat limit, without a licence", withSwitch("true", async () => {
	assert.deepEqual(await getLicenseEntitlements(untouchable), {
		plan: "team",
		canCustomizeBranding: true,
		canManageAccounts: true,
		canShareMailboxes: true,
		accountSeatLimit: null,
		canForwardEmail: true,
	});
}));

test("CG_ALL_FEATURES=true enables shared mailboxes without reading the licence", withSwitch("true", async () => {
	assert.equal(await isTeamMailboxSharingEnabled(untouchable), true);
}));

test("without CG_ALL_FEATURES a missing licence stays Community", withSwitch(undefined, async () => {
	const entitlements = await getLicenseEntitlements(untouchable);
	assert.equal(entitlements.plan, "community");
	assert.equal(entitlements.canManageAccounts, false);
	assert.equal(entitlements.accountSeatLimit, 0);
	assert.equal(await isTeamMailboxSharingEnabled(untouchable), false);
}));

test("only the exact value true unlocks", withSwitch("1", async () => {
	assert.equal((await getLicenseEntitlements(untouchable)).canManageAccounts, false);
}));
