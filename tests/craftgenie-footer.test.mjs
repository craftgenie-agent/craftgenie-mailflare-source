// CraftGenie fork (#17): under CG_BRANDING=craftgenie the sidebar footer shows the
// installation's own name and the AGPL source link, never the Mailflare credit.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = mkdtempSync(join(root, "node_modules", "mailflare-footer-"));
await build({
	stdin: {
		contents: `
			import { createElement } from "react";
			import { renderToStaticMarkup } from "react-dom/server";
			import { BrandingProvider } from "./src/components/branding-provider.tsx";
			import { LanguageProvider } from "./src/components/language-provider.tsx";
			import { PoweredBy } from "./src/components/sidebar-footer.tsx";
			export { craftgenieBrandingFields } from "./src/lib/branding/craftgenie.ts";
			export function renderFooter(branding) {
				return renderToStaticMarkup(
					createElement(LanguageProvider, { initialLocale: "en" },
						createElement(BrandingProvider, { initialBranding: branding }, createElement(PoweredBy))));
			}
		`,
		resolveDir: root,
		sourcefile: "footer-entry.tsx",
		loader: "tsx",
	},
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	jsx: "automatic",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	// The footer's module imports next/navigation; Node's ESM loader needs the file name.
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts", "next/navigation": "next/navigation.js" },
	loader: { ".json": "json" },
	logLevel: "silent",
});
const { renderFooter, craftgenieBrandingFields } = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);
// Removed after the import, as upstream's SSR tests do: a top-level after() can run before it.
rmSync(bundleDirectory, { recursive: true, force: true });

function withEnv(vars, fn) {
	return async () => {
		const saved = {};
		for (const [k, v] of Object.entries(vars)) {
			saved[k] = process.env[k];
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		try { await fn(); } finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	};
}

const base = { appName: "Acme Mail", hasCustomIcon: false, canCustomizeBranding: true };

test("branding on: the customer's name and the source link, no Mailflare credit", withEnv({ CG_BRANDING: "craftgenie", CG_SOURCE_URL: "https://github.com/craftgenie-agent/craftgenie-mailflare-source" }, () => {
	const html = renderFooter({ ...base, ...craftgenieBrandingFields() });
	assert.match(html, /Acme Mail/);
	assert.match(html, /href="https:\/\/github\.com\/craftgenie-agent\/craftgenie-mailflare-source"/);
	assert.match(html, /Source code/);
	assert.doesNotMatch(html, /Mailflare v/);
	assert.doesNotMatch(html, /mailflare\.co/);
}));

test("branding on without CG_SOURCE_URL: the name only", withEnv({ CG_BRANDING: "craftgenie", CG_SOURCE_URL: undefined }, () => {
	const html = renderFooter({ ...base, ...craftgenieBrandingFields() });
	assert.match(html, /Acme Mail/);
	assert.doesNotMatch(html, /<a /);
	assert.doesNotMatch(html, /mailflare\.co/);
}));

test("branding off: upstream's credit", withEnv({ CG_BRANDING: undefined, CG_SOURCE_URL: "https://example.org/src" }, () => {
	const fields = craftgenieBrandingFields();
	assert.deepEqual(fields, {});
	const html = renderFooter({ ...base, ...fields });
	assert.match(html, /Powered by/);
	assert.match(html, /Mailflare v\d/);
	assert.match(html, /mailflare\.co/);
}));
