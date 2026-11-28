// CraftGenie fork: an attachment stored inside the original MIME is read with a ranged GET and
// decoded as it streams (decodePartStream). On the hosted staging instance with GCS storage
// (2026-11-28) the download sent every byte and then never ended: the stream waited for the S3
// fetch body's cancel(), which did not settle on Node. A finished part must close at once.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(root, "node_modules", "mailflare-part-close-"));
await build({
	stdin: {
		contents: `export { decodePartStream } from "./src/lib/email/mime-parts.ts";`,
		resolveDir: root,
		sourcefile: "part-close-entry.ts",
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
const { decodePartStream } = await import(pathToFileURL(join(dir, "entry.mjs")).href);
rmSync(dir, { recursive: true, force: true });

/** A source like an HTTP body that has more bytes than the part and whose cancel() never settles. */
function stuckSource(text) {
	const bytes = new TextEncoder().encode(text);
	let sent = false;
	return new ReadableStream({
		pull(controller) {
			if (!sent) { sent = true; controller.enqueue(bytes); }
			// Never closes on its own: the rest of the body is still "coming".
		},
		cancel() { return new Promise(() => {}); },
	});
}

const within = (ms, promise) =>
	Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`not done within ${ms} ms`)), ms))]);

test("a part that reached its limit closes without waiting for the source's cancel", async () => {
	const decoded = decodePartStream(stuckSource("aGVsbG8gd29ybGQ=\r\n--boundary--\r\n"), "base64", { limit: 11 });
	const out = await within(1000, new Response(decoded).text());
	assert.equal(out, "hello world");
}, { timeout: 5000 });

test("an empty window closes at once too", async () => {
	const decoded = decodePartStream(stuckSource("aGVsbG8="), "base64", { limit: 0 });
	assert.equal(await within(1000, new Response(decoded).text()), "");
}, { timeout: 5000 });
