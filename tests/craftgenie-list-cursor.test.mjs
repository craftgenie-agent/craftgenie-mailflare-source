// CraftGenie fork: keyset cursor for the message list. An empty page (for example limit=0) must not
// produce a cursor or throw; a full page produces the last row's cursor; a short or grouped page none.
// A cursor bounds the page only: the total stays the count of everything matching the filters.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The schema and cursor helper pick their dialect when first imported.
process.env.MAILFLARE_DB_DIALECT = "postgres";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-list-cursor-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: { contents: `export { nextListCursor, listFilters } from "./src/lib/search/cursor"; export { messages } from "./src/db/schema";`, resolveDir: root, loader: "ts" },
	outfile: join(outDir, "cursor.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	external: ["drizzle-orm", "drizzle-orm/*", "@electric-sql/pglite", "@electric-sql/pglite/*", "pg", "postgres", "mysql2", "@libsql/client", "@neondatabase/serverless", "@planetscale/database", "better-sqlite3", "postal-mime", "mimetext", "zod"],
	alias: { "cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts") },
	logLevel: "silent",
});
const { nextListCursor, listFilters, messages } = await import(pathToFileURL(join(outDir, "cursor.mjs")).href);
const { and, eq } = await import("drizzle-orm");
const { PgDialect } = await import("drizzle-orm/pg-core");
const pgDialect = new PgDialect();

const row = (s, id) => ({ createdAt: new Date(s * 1000), id });

test("an empty page with limit 0 gives no cursor and does not throw", () => {
	assert.equal(nextListCursor([], 0, false), null);
});

test("a full ungrouped page gives the last row's cursor", () => {
	assert.equal(nextListCursor([row(20, "b"), row(10, "a")], 2, false), "10.a");
});

test("a short page gives no cursor", () => {
	assert.equal(nextListCursor([row(20, "b")], 2, false), null);
});

test("a grouped page gives no cursor", () => {
	assert.equal(nextListCursor([row(20, "b"), row(10, "a")], 2, true), null);
});

test("a cursor bounds the page but not the total", () => {
	const filters = and(eq(messages.userId, "u1"));
	const cursor = { createdAt: new Date(20_000), id: "m20" };
	const { total, page } = listFilters(filters, cursor);
	const totalQuery = pgDialect.sqlToQuery(total);
	const pageQuery = pgDialect.sqlToQuery(page);
	// The total keeps the request's filters only: paging does not shrink it.
	assert.doesNotMatch(totalQuery.sql, /created_at/);
	assert.equal(totalQuery.params.length, 1);
	// The page adds the keyset boundary below the cursor's row.
	assert.match(pageQuery.sql, /created_at/);
	assert.equal(pageQuery.params.length, 4);
});

test("without a cursor the total and the page share the same filters", () => {
	const filters = and(eq(messages.userId, "u1"));
	const { total, page } = listFilters(filters, null);
	assert.equal(total, filters);
	assert.equal(page, filters);
});
