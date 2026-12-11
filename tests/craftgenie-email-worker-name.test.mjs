// CraftGenie fork: CG_EMAIL_WORKER_NAME names the Email Routing Worker that an
// instance routes its addresses to. On the hosted mail VM every instance has its own
// relay Worker (its own HMAC secret), so the upstream name "mailflare" cannot be shared.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "node_modules", "mailflare-worker-name-"));
await build({
	stdin: {
		contents: `
			export { getEmailWorkerName } from "./src/lib/cloudflare-api-utils.ts";
			export { createEmailRoutingRuleToWorker } from "./src/lib/cloudflare-api.ts";
		`,
		resolveDir: root,
		sourcefile: "worker-name-entry.ts",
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
const { getEmailWorkerName, createEmailRoutingRuleToWorker } = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

function withName(value, fn) {
	return async () => {
		const before = process.env.CG_EMAIL_WORKER_NAME;
		if (value === undefined) delete process.env.CG_EMAIL_WORKER_NAME;
		else process.env.CG_EMAIL_WORKER_NAME = value;
		try { await fn(); } finally {
			if (before === undefined) delete process.env.CG_EMAIL_WORKER_NAME;
			else process.env.CG_EMAIL_WORKER_NAME = before;
		}
	};
}

test("unset keeps upstream's Worker name", withName(undefined, () => {
	assert.equal(getEmailWorkerName(), "mailflare");
}));

test("an instance's relay Worker is used when set", withName(" cgmail-relay-craftgenie ", () => {
	assert.equal(getEmailWorkerName(), "cgmail-relay-craftgenie");
}));

test("a name Cloudflare would refuse falls back to upstream's", withName("Not A Worker!", () => {
	assert.equal(getEmailWorkerName(), "mailflare");
}));

test("new routing rules send the address to that Worker", withName("cgmail-relay-craftgenie", async () => {
	const realFetch = globalThis.fetch;
	let body;
	globalThis.fetch = async (_url, init) => {
		body = JSON.parse(init.body);
		return new Response(JSON.stringify({ success: true, errors: [], messages: [], result: { id: "r1" } }), {
			headers: { "content-type": "application/json" },
		});
	};
	try {
		await createEmailRoutingRuleToWorker({ CF_TOKEN: "t" }, "zone1", "admin@mail.example.com");
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.deepEqual(body.actions, [{ type: "worker", value: ["cgmail-relay-craftgenie"] }]);
	assert.equal(body.name, "Route admin@mail.example.com to cgmail-relay-craftgenie");
}));
