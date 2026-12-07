// CraftGenie fork: a conversation row now looks up a display name for every sender
// in the thread, so `/api/messages` can hand `getContactDisplayNameMap` far more
// addresses than a page of rows. D1 binds at most 100 parameters per statement, so
// the lookup has to batch instead of failing the list on a long conversation.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-craftgenie-contact-lookup-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getContactDisplayNameMap } from "./src/lib/contacts/service.ts";
		`,
		resolveDir: root,
		sourcefile: "contact-lookup-entry.ts",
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

const { SqliteDatabase, applyMigrations, getContactDisplayNameMap } = await import(
	pathToFileURL(join(outDir, "entry.mjs")).href
);

/** The database as D1 sees it: D1 rejects a statement with more than 100 bound parameters. */
function withD1ParameterLimit(database) {
	return new Proxy(database, {
		get(target, property) {
			if (property === "prepare") {
				return (sql) => {
					const statement = target.prepare(sql);
					const bind = statement.bind.bind(statement);
					statement.bind = (...params) => {
						if (params.length > 100) throw new Error(`D1 allows 100 bound parameters, got ${params.length}`);
						return bind(...params);
					};
					return statement;
				};
			}
			const value = target[property];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at)
		VALUES ('owner', 'owner@one.test', 'hash', 'Owner', 'admin', 1);
	`);
	return database;
}

test("a conversation with more than 100 senders still loads its contact names", async (t) => {
	const database = await fixture(t);
	const addresses = Array.from({ length: 250 }, (_, index) => `sender${index}@example.test`);
	const insert = database.db.prepare(`
		INSERT INTO contacts (id, user_id, email, display_name, source, blocked, last_seen_at, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`);
	// Spread the named contacts across the batches so a query that only reads the
	// first chunk cannot pass.
	for (const [id, index, name] of [["c0", 0, "First"], ["c1", 95, "Middle"], ["c2", 249, "Last"]]) {
		insert.run(id, "owner", addresses[index], name, "manual", 0, null, 1);
	}

	const map = await getContactDisplayNameMap({ DB: withD1ParameterLimit(database) }, "owner", addresses);

	assert.equal(map.size, 3);
	assert.equal(map.get(addresses[0]).displayName, "First");
	assert.equal(map.get(addresses[95]).displayName, "Middle");
	assert.equal(map.get(addresses[249]).displayName, "Last");
});

test("a small lookup is unchanged", async (t) => {
	const database = await fixture(t);
	database.db
		.prepare(`
			INSERT INTO contacts (id, user_id, email, display_name, source, blocked, last_seen_at, created_at)
			VALUES ('c1', 'owner', 'ada@example.test', 'Ada', 'inbound', 0, null, 1)
		`)
		.run();

	const map = await getContactDisplayNameMap({ DB: withD1ParameterLimit(database) }, "owner", [
		'"Ada" <Ada@Example.test>',
		"unknown@example.test",
	]);

	assert.deepEqual([...map.keys()], ["ada@example.test"]);
	assert.equal(map.get("ada@example.test").displayName, "Ada");
});
