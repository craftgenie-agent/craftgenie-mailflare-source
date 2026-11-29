// CraftGenie fork: on Node, Mailflare sends through Cloudflare Email Sending's REST API.
// That API refuses any Message-ID header (400, code 10202 "email.sending.error.email.invalid",
// seen on the hosted staging instance 2026-11-28), so every send failed. Cloudflare assigns
// the Message-ID itself and returns it; that is the one replies will carry.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "node_modules", "mailflare-cf-message-id-"));
await build({
	stdin: {
		contents: `export { Mailer } from "./server/runtime/mailer.ts";`,
		resolveDir: root,
		sourcefile: "cf-message-id-entry.ts",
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
const { Mailer } = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

function withFetch(answer, fn) {
	return async () => {
		const before = globalThis.fetch;
		const calls = [];
		globalThis.fetch = async (url, init) => {
			calls.push({ url: String(url), body: JSON.parse(init.body) });
			return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
		};
		try { await fn(calls); } finally { globalThis.fetch = before; }
	};
}

const cloudflare = { kind: "cloudflare", accountId: "acc", token: "tok" };
const message = {
	from: "admin@mail.example.com",
	to: "someone@example.net",
	subject: "Hello",
	text: "Hi",
	headers: { "Message-ID": "<ours@mail.example.com>", "In-Reply-To": "<parent@example.net>", References: "<parent@example.net>" },
};
const sent = { success: true, errors: [], result: { message_id: "<cf-assigned@mail.example.com>", queued: ["someone@example.net"] } };

test("no Message-ID header goes to Cloudflare Email Sending", withFetch(sent, async (calls) => {
	await new Mailer(cloudflare).send(message);
	assert.equal(calls.length, 1);
	const names = Object.keys(calls[0].body.headers ?? {}).map((name) => name.toLowerCase());
	assert.ok(!names.includes("message-id"), `headers sent: ${names.join(", ")}`);
}));

test("reply headers still go to Cloudflare", withFetch(sent, async (calls) => {
	await new Mailer(cloudflare).send(message);
	assert.equal(calls[0].body.headers["In-Reply-To"], "<parent@example.net>");
	assert.equal(calls[0].body.headers.References, "<parent@example.net>");
}));

test("a lower-case message-id header is dropped too", withFetch(sent, async (calls) => {
	await new Mailer(cloudflare).send({ ...message, headers: { "message-id": "<x@mail.example.com>" } });
	assert.deepEqual(Object.keys(calls[0].body.headers ?? {}).map((name) => name.toLowerCase()), []);
}));

test("the Message-ID Cloudflare assigned is returned", withFetch(sent, async () => {
	const { messageId } = await new Mailer(cloudflare).send(message);
	assert.equal(messageId, "<cf-assigned@mail.example.com>");
}));

test("without one in the answer, a generated Message-ID is returned", withFetch({ success: true, errors: [], result: {} }, async () => {
	const { messageId } = await new Mailer(cloudflare).send({ ...message, headers: {} });
	assert.match(messageId, /^<[0-9a-f-]{36}@mail\.example\.com>$/);
}));
