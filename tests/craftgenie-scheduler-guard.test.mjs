// CraftGenie fork (P1 item 6): CG_DISABLE_SCHEDULER=on keeps every periodic job off a
// scratch or restore instance.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "node_modules", "mailflare-scheduler-guard-"));
await build({
	stdin: {
		contents: `export { isSchedulerDisabled } from "./src/lib/scheduler/guard.ts";`,
		resolveDir: root,
		sourcefile: "scheduler-guard-entry.ts",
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
const { isSchedulerDisabled } = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

test("only an explicit on disables the scheduler", () => {
	for (const value of ["on", "ON", " On "]) assert.equal(isSchedulerDisabled(value), true, JSON.stringify(value));
	for (const value of [undefined, "", "off", "1", "true", "no", "disabled"]) assert.equal(isSchedulerDisabled(value), false, JSON.stringify(value));
});

test("the default reads CG_DISABLE_SCHEDULER", () => {
	const before = process.env.CG_DISABLE_SCHEDULER;
	try {
		process.env.CG_DISABLE_SCHEDULER = "on";
		assert.equal(isSchedulerDisabled(), true);
		delete process.env.CG_DISABLE_SCHEDULER;
		assert.equal(isSchedulerDisabled(), false);
	} finally {
		if (before === undefined) delete process.env.CG_DISABLE_SCHEDULER;
		else process.env.CG_DISABLE_SCHEDULER = before;
	}
});
