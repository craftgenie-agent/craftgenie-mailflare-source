// CraftGenie fork: label chips in message lists. A narrow row moves them under
// the preview, both layouts hide the label whose view is open and fold the rest
// into a "+N" chip. These are the pure rules; the browser test checks the DOM.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-label-chips-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { MAX_VISIBLE_LABEL_CHIPS, summarizeLabelChips } from "./src/components/labels/label-chips-utils.ts";
			export { createTranslator } from "./src/lib/i18n/utils.ts";
		`,
		resolveDir: root,
		sourcefile: "label-chips-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const { MAX_VISIBLE_LABEL_CHIPS, summarizeLabelChips, createTranslator } = await import(
	pathToFileURL(join(outDir, "entry.mjs")).href
);

const en = JSON.parse(readFileSync(join(root, "src/lib/i18n/en.json"), "utf8"));
const bg = JSON.parse(readFileSync(join(root, "public/locales/bg.json"), "utf8"));
const t = createTranslator("en", en);
const tBg = createTranslator("bg", bg);

const label = (id, name) => ({ id, name, color: "#2563eb" });
const names = (chips) => chips.visible.map((chip) => chip.name);

test("the list shows at most two chips, then folds the rest", () => {
	assert.equal(MAX_VISIBLE_LABEL_CHIPS, 2);
	const summary = summarizeLabelChips(
		[label("a", "Billing"), label("b", "Ops"), label("c", "Urgent")],
		{ maxVisible: MAX_VISIBLE_LABEL_CHIPS },
	);
	assert.deepEqual(names(summary), ["Billing", "Ops"]);
	assert.deepEqual(summary.overflowNames, ["Urgent"]);
});

test("two or fewer labels render with no overflow chip", () => {
	for (const input of [[], [label("a", "Billing")], [label("a", "Billing"), label("b", "Ops")]]) {
		const summary = summarizeLabelChips(input, { maxVisible: MAX_VISIBLE_LABEL_CHIPS });
		assert.equal(summary.visible.length, input.length);
		assert.deepEqual(summary.overflowNames, []);
	}
});

test("the label whose view is open is not repeated on the row", () => {
	const input = [label("vendor", "Vendor-A"), label("b", "Billing"), label("c", "Ops"), label("d", "Urgent")];
	const summary = summarizeLabelChips(input, { hiddenLabelId: "vendor", maxVisible: MAX_VISIBLE_LABEL_CHIPS });
	assert.deepEqual(names(summary), ["Billing", "Ops"]);
	assert.deepEqual(summary.overflowNames, ["Urgent"]);
});

test("hiding the current label can leave no chip and no overflow", () => {
	const summary = summarizeLabelChips([label("vendor", "Vendor-A")], { hiddenLabelId: "vendor", maxVisible: 2 });
	assert.deepEqual(summary.visible, []);
	assert.deepEqual(summary.overflowNames, []);
	assert.equal(summarizeLabelChips(undefined, { maxVisible: 2 }).visible.length, 0);
});

test("without a cap the reading pane keeps every label, in order", () => {
	const input = [label("a", "Billing"), label("b", "Ops"), label("c", "Urgent")];
	const summary = summarizeLabelChips(input);
	assert.deepEqual(names(summary), ["Billing", "Ops", "Urgent"]);
	assert.deepEqual(summary.overflowNames, []);
});

test("the overflow chip text names the folded labels in English and Bulgarian", () => {
	assert.equal(t("labels.more", { names: "Urgent" }), "More labels: Urgent");
	assert.equal(tBg("labels.more", { names: "Спешно" }), "Още етикети: Спешно");
});
