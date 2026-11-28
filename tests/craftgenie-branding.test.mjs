// CraftGenie fork: CG_BRANDING=craftgenie makes CraftGenie Mail the default name and icon.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-branding-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		service: join(root, "src/lib/branding/service.ts"),
		iconRoute: join(root, "src/app/api/branding/icon/route.ts"),
		manifest: join(root, "src/app/manifest.ts"),
		proxy: join(root, "src/proxy.ts"),
		systemMail: join(root, "src/lib/email/system-mail.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
		assets: join(root, "server/runtime/misc.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	// next has no "exports" map, so Node ESM needs the file name.
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts", "next/server": "next/server.js" },
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { getBranding, updateBranding } = await load("service");
const { GET: getIcon } = await load("iconRoute");
const { default: manifest } = await load("manifest");
const { proxy, config: proxyConfig } = await load("proxy");
const { pickSystemSender } = await load("systemMail");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");
const { openAssets } = await load("assets");
const { NextRequest } = await import("next/server.js");

const publicFile = (path) => readFileSync(join(root, "public", path));
const UPSTREAM_ICON = publicFile("icon-96.png");
const CRAFTGENIE_ICON = publicFile("craftgenie/icon-96.png");

function memoryBucket() {
	const objects = new Map();
	return {
		async put(key, value, options) {
			objects.set(key, { bytes: new Uint8Array(value), httpMetadata: options?.httpMetadata });
		},
		async get(key) {
			const object = objects.get(key);
			return object ? { body: new Blob([object.bytes]).stream(), httpMetadata: object.httpMetadata } : null;
		},
	};
}

/** A migrated SQLite database, as on a fresh install: app_settings holds the seeded "Mailflare" row. */
async function createEnv(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const env = { DB: database, BUCKET: memoryBucket(), ASSETS: openAssets(join(root, "public")) };
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	return { env, database };
}

function withEnv(values, fn) {
	return async (t) => {
		const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
		for (const [key, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try { await fn(t); } finally {
			for (const [key, value] of Object.entries(before)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};
}

const BRANDED = { CG_BRANDING: "craftgenie", CG_ALL_FEATURES: "true" };
const UPSTREAM = { CG_BRANDING: undefined, CG_ALL_FEATURES: "true" };

async function iconBytes() {
	const response = await getIcon();
	assert.equal(response.status, 200);
	return Buffer.from(await response.arrayBuffer());
}

function rewriteOf(path) {
	const response = proxy(new NextRequest(`http://localhost${path}`));
	const rewrite = response.headers.get("x-middleware-rewrite");
	return rewrite ? new URL(rewrite).pathname : null;
}

async function addSender(database) {
	database.db.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'admin@example.com', 'Admin', 'x', 'admin', 0);
		INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'manual', 'resend', 0);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m1', 'u1', 'd1', 'admin', 0);
	`);
}

test("the generated CraftGenie icons have the sizes their names promise", () => {
	for (const size of [48, 96, 192, 512]) {
		const png = publicFile(`craftgenie/icon-${size}.png`);
		assert.equal(png.readUInt32BE(16), size, `icon-${size}.png width`);
		assert.equal(png.readUInt32BE(20), size, `icon-${size}.png height`);
	}
	const ico = publicFile("craftgenie/favicon.ico");
	assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0], "favicon.ico is an ICO file");
	assert.notDeepEqual(CRAFTGENIE_ICON, UPSTREAM_ICON);
	// Every URL the proxy rewrites needs both upstream's file and its CraftGenie twin.
	for (const path of proxyConfig.matcher) {
		assert.ok(publicFile(path).length > 0, path);
		assert.ok(publicFile(`craftgenie${path}`).length > 0, `craftgenie${path}`);
	}
});

test("branding on, nothing set: CraftGenie Mail name, icon route, manifest and static icons", withEnv(BRANDED, async (t) => {
	const { env } = await createEnv(t);
	assert.deepEqual(await getBranding(env), { appName: "CraftGenie Mail", hasCustomIcon: false, canCustomizeBranding: true, craftgenie: { sourceUrl: null } });
	assert.deepEqual(await iconBytes(), CRAFTGENIE_ICON);
	const app = await manifest();
	assert.equal(app.name, "CraftGenie Mail");
	assert.equal(app.short_name, "CraftGenie");
	for (const path of proxyConfig.matcher) assert.equal(rewriteOf(path), `/craftgenie${path}`);
	assert.equal(rewriteOf("/robots.txt"), null);
}));

test("branding on without the licence switch still defaults to CraftGenie Mail", withEnv({ ...BRANDED, CG_ALL_FEATURES: undefined }, async (t) => {
	const { env } = await createEnv(t);
	assert.deepEqual(await getBranding(env), { appName: "CraftGenie Mail", hasCustomIcon: false, canCustomizeBranding: false, craftgenie: { sourceUrl: null } });
	assert.deepEqual(await iconBytes(), CRAFTGENIE_ICON);
}));

test("branding on: an admin-set name and icon win", withEnv(BRANDED, async (t) => {
	const { env } = await createEnv(t);
	const custom = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
	await updateBranding(env, { appName: "Acme Mail", icon: new File([custom], "acme.png", { type: "image/png" }) });
	assert.deepEqual(await getBranding(env), { appName: "Acme Mail", hasCustomIcon: true, canCustomizeBranding: true, craftgenie: { sourceUrl: null } });
	assert.deepEqual(await iconBytes(), Buffer.from(custom));
}));

test("branding on: the system mail sender without a display name is the installation's name", withEnv(BRANDED, async (t) => {
	const { env, database } = await createEnv(t);
	await addSender(database);
	assert.deepEqual(await pickSystemSender(env), { address: "admin@example.com", name: "CraftGenie Mail" });
	await updateBranding(env, { appName: "Acme Mail" });
	assert.equal((await pickSystemSender(env)).name, "Acme Mail");
}));

test("branding off: everything is upstream's", withEnv(UPSTREAM, async (t) => {
	const { env, database } = await createEnv(t);
	assert.deepEqual(await getBranding(env), { appName: "Mailflare", hasCustomIcon: false, canCustomizeBranding: true });
	assert.deepEqual(await iconBytes(), UPSTREAM_ICON);
	const app = await manifest();
	assert.equal(app.name, "Mailflare");
	assert.equal(app.short_name, "Mailflare");
	for (const path of proxyConfig.matcher) assert.equal(rewriteOf(path), null);
	await addSender(database);
	assert.equal((await pickSystemSender(env)).name, "Mailflare");
	await updateBranding(env, { appName: "Acme Mail" });
	assert.equal((await getBranding(env)).appName, "Acme Mail");
	assert.equal((await pickSystemSender(env)).name, "Mailflare");
}));

test("only the exact value craftgenie turns branding on", withEnv({ ...BRANDED, CG_BRANDING: "1" }, async (t) => {
	const { env } = await createEnv(t);
	assert.equal((await getBranding(env)).appName, "Mailflare");
	assert.equal(rewriteOf("/icon-96.png"), null);
}));
