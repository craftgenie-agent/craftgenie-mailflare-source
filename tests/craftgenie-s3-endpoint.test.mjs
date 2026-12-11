// CraftGenie fork: S3_ENDPOINT points the S3 storage at any S3-compatible service,
// such as Google Cloud Storage's XML API (storage.googleapis.com) with an HMAC key.
// Without it, S3 storage stays AWS (s3.<region>.amazonaws.com), as upstream.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-s3-endpoint-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "src/lib/storage/b2-config.ts")], outfile: join(outDir, "config.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent", alias: { "@": join(root, "src") } });
const { getS3Config, getObjectStorageConfig, getStorageStatus, describeB2Problem } = await import(pathToFileURL(join(outDir, "config.mjs")).href);

const gcs = { S3_BUCKET: "mail-pt", S3_ACCESS_KEY_ID: "GOOG1EXAMPLE", S3_SECRET_ACCESS_KEY: "secret", S3_ENDPOINT: "https://storage.googleapis.com/" };

test("S3_ENDPOINT replaces the AWS host, and the region defaults to auto", () => {
	const config = getS3Config(gcs);
	assert.equal(config?.endpoint, "storage.googleapis.com");
	assert.equal(config?.region, "auto");
	assert.equal(config?.bucket, "mail-pt");
	assert.equal(getObjectStorageConfig(gcs)?.provider, "s3");
	assert.equal(getStorageStatus(gcs).endpoint, "storage.googleapis.com");
	assert.equal(describeB2Problem(gcs), null);
});

test("with S3_ENDPOINT, a non-AWS region name is used for signing", () => {
	assert.equal(getS3Config({ ...gcs, S3_REGION: "europe-west3" })?.region, "europe-west3");
});

test("without S3_ENDPOINT, S3 storage is AWS as before", () => {
	const aws = { S3_BUCKET: "b", S3_REGION: "eu-central-1", S3_ACCESS_KEY_ID: "k", S3_SECRET_ACCESS_KEY: "s" };
	assert.equal(getS3Config(aws)?.endpoint, "s3.eu-central-1.amazonaws.com");
	assert.equal(getS3Config({ ...aws, S3_REGION: "europe-west3" }), null);
	assert.equal(getS3Config({ ...aws, S3_REGION: undefined }), null);
});

test("an S3_ENDPOINT that is not a host name is refused and explained", () => {
	for (const bad of ["storage.googleapis.com/path", "evil.example.com@x", "a b", "-x.example.com"]) {
		const env = { ...gcs, S3_ENDPOINT: bad };
		assert.equal(getS3Config(env), null, bad);
		assert.match(describeB2Problem(env) ?? "", /S3_ENDPOINT/, bad);
	}
});

test("Backblaze still wins when both are configured", () => {
	const both = { ...gcs, B2_KEY_ID: "k", B2_APPLICATION_KEY: "s", B2_BUCKET: "b", B2_ENDPOINT: "s3.eu-central-003.backblazeb2.com" };
	assert.equal(getObjectStorageConfig(both)?.provider, "backblaze");
});
