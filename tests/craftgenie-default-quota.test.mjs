// CraftGenie fork (#19): CG_DEFAULT_STORAGE_QUOTA_GB is the storage quota of an
// installation that has set no default of its own.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "node_modules", "mailflare-default-quota-"));
await build({
	stdin: {
		contents: `
			export { installationDefaultQuota } from "./src/lib/quota/platform-default.ts";
			export { effectiveQuota } from "./src/lib/quota/quota-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "default-quota-entry.ts",
	},
	outfile: join(dir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const { installationDefaultQuota, effectiveQuota } = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

const GB = 1024 ** 3;
function withQuota(value, fn) {
	return () => {
		const before = process.env.CG_DEFAULT_STORAGE_QUOTA_GB;
		// CG_USER_QUOTA_GB wins over this setting; a developer's environment must not change the result.
		const beforeBilled = process.env.CG_USER_QUOTA_GB;
		delete process.env.CG_USER_QUOTA_GB;
		if (value === undefined) delete process.env.CG_DEFAULT_STORAGE_QUOTA_GB;
		else process.env.CG_DEFAULT_STORAGE_QUOTA_GB = value;
		try { fn(); } finally {
			if (before === undefined) delete process.env.CG_DEFAULT_STORAGE_QUOTA_GB;
			else process.env.CG_DEFAULT_STORAGE_QUOTA_GB = before;
			if (beforeBilled !== undefined) process.env.CG_USER_QUOTA_GB = beforeBilled;
		}
	};
}
const following = { storageQuotaOverride: false, storageQuotaBytes: null };

test("with no stored default, CG_DEFAULT_STORAGE_QUOTA_GB is the default", withQuota("20", () => {
	assert.equal(installationDefaultQuota(null), 20 * GB);
	assert.equal(installationDefaultQuota(undefined), 20 * GB);
	assert.equal(effectiveQuota(installationDefaultQuota(null), following), 20 * GB);
}));

test("a stored default wins over the setting", withQuota("20", () => {
	assert.equal(installationDefaultQuota(50 * GB), 50 * GB);
}));

test("an account override wins over both", withQuota("20", () => {
	assert.equal(effectiveQuota(installationDefaultQuota(null), { storageQuotaOverride: true, storageQuotaBytes: 5 * GB }), 5 * GB);
	assert.equal(effectiveQuota(installationDefaultQuota(null), { storageQuotaOverride: true, storageQuotaBytes: null }), null);
}));

test("fractional gigabytes are allowed", withQuota("0.5", () => {
	assert.equal(installationDefaultQuota(null), 0.5 * GB);
}));

for (const bad of ["", "abc", "0", "-3", "Infinity"]) {
	test(`an invalid value (${JSON.stringify(bad)}) is ignored: unlimited, as upstream`, withQuota(bad, () => {
		assert.equal(installationDefaultQuota(null), null);
	}));
}

test("unset: an empty default stays unlimited", withQuota(undefined, () => {
	assert.equal(installationDefaultQuota(null), null);
	assert.equal(installationDefaultQuota(7 * GB), 7 * GB);
}));
