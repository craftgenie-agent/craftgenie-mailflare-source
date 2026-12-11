// CraftGenie fork: behind a reverse proxy the Node server sees its own address
// (http://0.0.0.0:3000), so JMAP discovery redirected mail apps there. The
// public origin must come from APP_URL, or from X-Forwarded-* only when the
// deployment opted into TRUST_PROXY.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-jmap-origin-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { discoveryRedirectUrl, resolvePublicOrigin } from "./src/lib/jmap/origin-utils.ts";
			export { buildSession } from "./src/lib/jmap/session.ts";
		`,
		resolveDir: root,
		sourcefile: "jmap-origin-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const { discoveryRedirectUrl, resolvePublicOrigin, buildSession } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const PROXY_URL = new URL("http://0.0.0.0:3000/.well-known/jmap");
const forwarded = (proto, host) => ({ proto, host });

test("APP_URL wins behind a proxy for the discovery redirect", () => {
	const env = { APP_URL: "https://mail.example.com" };
	assert.equal(discoveryRedirectUrl(PROXY_URL, env, forwarded("http", "proxy.internal")), "https://mail.example.com/jmap/session");
});

test("APP_URL is normalised: trailing slash and path do not leak into the URLs", () => {
	assert.equal(resolvePublicOrigin(PROXY_URL, { APP_URL: "https://mail.example.com/" }), "https://mail.example.com");
	assert.equal(resolvePublicOrigin(PROXY_URL, { APP_URL: " https://mail.example.com/app " }), "https://mail.example.com");
});

test("the session object uses the public origin for every absolute URL", () => {
	const origin = resolvePublicOrigin(PROXY_URL, { APP_URL: "https://mail.example.com" });
	const session = buildSession({ origin, accountId: "u1", auth: { email: "user@example.com" } }, "c1:0:fp");
	assert.equal(session.apiUrl, "https://mail.example.com/jmap/api");
	assert.equal(session.downloadUrl, "https://mail.example.com/jmap/download/{accountId}/{blobId}/{name}?type={type}");
	assert.equal(session.uploadUrl, "https://mail.example.com/jmap/upload/{accountId}");
	assert.equal(session.eventSourceUrl, "https://mail.example.com/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}");
});

test("no APP_URL and no TRUST_PROXY keeps today's behaviour: forwarded headers are ignored", () => {
	const env = {};
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("https", "mail.example.com")), "http://0.0.0.0:3000");
	assert.equal(discoveryRedirectUrl(PROXY_URL, env, forwarded("https", "mail.example.com")), "http://0.0.0.0:3000/jmap/session");
});

test("TRUST_PROXY opts in to X-Forwarded-Proto and X-Forwarded-Host", () => {
	const env = { TRUST_PROXY: "1" };
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("https", "mail.example.com")), "https://mail.example.com");
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("https", "mail.example.com:8443")), "https://mail.example.com:8443");
});

test("TRUST_PROXY accepts the documented spellings, case-insensitively", () => {
	for (const value of ["1", "true", "TRUE", "yes", " Yes "]) {
		assert.equal(resolvePublicOrigin(PROXY_URL, { TRUST_PROXY: value }, forwarded("https", "mail.example.com")), "https://mail.example.com", value);
	}
	for (const value of ["", "0", "false", "no", "off"]) {
		assert.equal(resolvePublicOrigin(PROXY_URL, { TRUST_PROXY: value }, forwarded("https", "mail.example.com")), "http://0.0.0.0:3000", value);
	}
});

test("forwarded headers are never trusted blindly, even under TRUST_PROXY", () => {
	const env = { TRUST_PROXY: "1" };
	const requestOrigin = "http://0.0.0.0:3000";
	// A missing or non-HTTP scheme cannot make a fake host trustworthy.
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded(undefined, "mail.example.com")), requestOrigin);
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("", "mail.example.com")), requestOrigin);
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("javascript", "mail.example.com")), requestOrigin);
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("https", undefined)), requestOrigin);
	// The value must be a bare host: userinfo, paths, queries and fragments are refused.
	for (const host of ["user@evil.example", "evil.example/path", "evil.example?x=1", "evil.example#frag", "evil example"]) {
		assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("https", host)), requestOrigin, host);
	}
});

test("a comma-separated forwarding header uses its first hop", () => {
	const env = { TRUST_PROXY: "1" };
	assert.equal(resolvePublicOrigin(PROXY_URL, env, forwarded("https, http", "mail.example.com, proxy.internal")), "https://mail.example.com");
});

test("an unusable APP_URL falls through instead of breaking discovery", () => {
	const requestOrigin = "http://0.0.0.0:3000";
	assert.equal(resolvePublicOrigin(PROXY_URL, { APP_URL: "not a url" }), requestOrigin);
	assert.equal(resolvePublicOrigin(PROXY_URL, { APP_URL: "ftp://mail.example.com" }), requestOrigin);
	// With TRUST_PROXY it can still use the trusted forwarded values.
	assert.equal(resolvePublicOrigin(PROXY_URL, { APP_URL: "ftp://mail.example.com", TRUST_PROXY: "1" }, forwarded("https", "mail.example.com")), "https://mail.example.com");
});
