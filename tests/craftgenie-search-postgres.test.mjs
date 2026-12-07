// CraftGenie fork: indexed message search on PostgreSQL, the database production uses.
//
// PGlite runs the shipped PostgreSQL migrations and a seeded 50,000-row mailbox in-process. The
// tests prove the compiled search query uses the new GIN indexes, that Bulgarian Cyrillic words are
// found, and that the statement-timeout plumbing turns PostgreSQL's cancellation into a clear error.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The schema and search builder pick their dialect when first imported.
process.env.MAILFLARE_DB_DIALECT = "postgres";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-search-pg-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { buildSearchConditions } from "./src/lib/search/conditions";
			export { isSearchTimeoutError, runSearchQueries, SEARCH_TIMEOUT_MESSAGE, SEARCH_STATEMENT_TIMEOUT_MS, SearchTimeoutError } from "./src/lib/search/timeout";
			export { getDatabaseConfig } from "./src/db/with-database";
			export { openExternalDatabase } from "./src/db/external";
			export { createDb } from "./src/db";
			export { neonExecutor } from "./src/db/drivers/postgres";
			export { wrapDatabase } from "./src/db/compat";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "search.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	external: ["drizzle-orm", "drizzle-orm/*", "@electric-sql/pglite", "@electric-sql/pglite/*", "pg", "postgres", "mysql2", "@libsql/client", "@neondatabase/serverless", "@planetscale/database", "better-sqlite3", "postal-mime", "mimetext", "zod"],
	alias: { "cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts") },
	logLevel: "silent",
});

const lib = await import(pathToFileURL(join(outDir, "search.mjs")).href);
const { and, sql } = await import("drizzle-orm");
const { PgDialect } = await import("drizzle-orm/pg-core");
const pgDialect = new PgDialect();

/** The search WHERE clause compiled exactly as the route sends it, wrapped in the list's SELECT. */
function searchQuery(text) {
	const query = pgDialect.sqlToQuery(and(...lib.buildSearchConditions(text)));
	return { ...query, select: `select id from "messages" where ${query.sql}` };
}

let pg;
let pgTrgm = false;

before(async () => {
	const { PGlite } = await import("@electric-sql/pglite");
	let extensions = {};
	try {
		const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
		extensions = { pg_trgm };
		pgTrgm = true;
	} catch {
		// The extension is not packaged with this PGlite build; only the tsvector index is exercised.
	}
	pg = await PGlite.create(undefined, { extensions });
	const directory = join(root, "drizzle/migrations-pg");
	for (const name of readdirSync(directory).filter((file) => file.endsWith(".sql")).sort()) {
		const statements = readFileSync(join(directory, name), "utf8").split(/-->\s*statement-breakpoint/g).map((statement) => statement.trim()).filter(Boolean);
		for (const statement of statements) await pg.exec(statement);
	}
	// The JMAP and trashed_at triggers are irrelevant here and cost a row each per message.
	await pg.exec("ALTER TABLE messages DISABLE TRIGGER ALL").catch(() => undefined);
	await pg.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('u1', 'owner@example.test', 'x', 'Owner', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'u1', 'example.test', 'z', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'owner', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, starred, has_unsubscribe, created_at)
		SELECT
			'm' || g, 'u1', 'mb1', 'inbound',
			'sender' || (g % 97) || '@example.test', 'owner@example.test',
			CASE WHEN g = 12345 THEN 'Фактура за март' ELSE 'Subject ' || g END,
			CASE WHEN g = 12345 THEN 'Плащане по фактура номер 42.' ELSE 'plain body text number ' || g END,
			'received', false, false, false, g
		FROM generate_series(1, 50000) g;
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, starred, has_unsubscribe, created_at) VALUES
			('m-phrase1', 'u1', 'mb1', 'inbound', 'x@example.test', 'owner@example.test', 'annual', 'report', 'received', false, false, false, 50001),
			('m-phrase2', 'u1', 'mb1', 'inbound', 'x@example.test', 'owner@example.test', '', 'report annual', 'received', false, false, false, 50002),
			('m-phrase3', 'u1', 'mb1', 'inbound', 'x@example.test', 'owner@example.test', 'the annual report', 'x', 'received', false, false, false, 50003);
		ANALYZE messages;
	`);
	await pg.exec("ALTER TABLE messages ENABLE TRIGGER ALL").catch(() => undefined);
});

after(async () => {
	await pg?.close();
});

test("postgres: the search query uses the tsvector or trigram index, not a scan", async () => {
	const query = searchQuery("фактура");
	const explained = await pg.query(`EXPLAIN (FORMAT JSON) ${query.select}`, query.params);
	const plan = JSON.stringify(explained.rows[0]["QUERY PLAN"]);
	assert.match(
		plan,
		/messages_search_tsv_idx|messages_subject_trgm_idx|messages_text_body_trgm_idx|messages_from_addr_trgm_idx|messages_to_addr_trgm_idx/,
		`expected an index scan, got: ${plan}`,
	);
	assert.doesNotMatch(plan, /Seq Scan on messages/, `expected an index scan, got: ${plan}`);
});

test("postgres: Bulgarian Cyrillic words are found, in any case", async () => {
	for (const term of ["фактура", "ФАКТУРА", "Фактура"]) {
		const query = searchQuery(term);
		const result = await pg.query(query.select, query.params);
		const ids = result.rows.map((row) => row.id);
		assert.ok(ids.includes("m12345"), `${term} did not find the message (${ids.length} rows)`);
	}
	// A Bulgarian word in the plain-text body is found too, not only in the subject.
	const body = searchQuery("плащане");
	const found = await pg.query(body.select, body.params);
	assert.deepEqual(found.rows.map((row) => row.id), ["m12345"]);
});

test("postgres: a quoted phrase still means the exact substring", async () => {
	// The words are in separate fields on m-phrase1 and reversed on m-phrase2; only m-phrase3 contains
	// the phrase itself. The full-text branch must not widen a phrase to its words.
	const phrase = searchQuery('"annual report"');
	const phraseRows = await pg.query(phrase.select, phrase.params);
	assert.deepEqual(phraseRows.rows.map((row) => row.id), ["m-phrase3"]);
	// Unquoted, each word may appear anywhere.
	const words = searchQuery("annual report");
	const wordRows = await pg.query(words.select, words.params);
	assert.deepEqual(wordRows.rows.map((row) => row.id).sort(), ["m-phrase1", "m-phrase2", "m-phrase3"]);
});

test("postgres: a message larger than the tsvector limit is stored and searchable", async () => {
	// A 25 MiB message is allowed; many distinct words would make a tsvector over PostgreSQL's 1 MB
	// limit and fail index maintenance on delivery. The indexed document is bounded, and LIKE still
	// covers the whole body, so a word in the tail is found even though it is not in the tsvector.
	await pg.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, starred, has_unsubscribe, created_at)
		SELECT 'm-big', 'u1', 'mb1', 'inbound', 'x@example.test', 'owner@example.test', 'big',
			(SELECT string_agg('term' || g, ' ') FROM generate_series(1, 150000) g),
			'received', false, false, false, 50004;
	`);
	const early = searchQuery("term5000");
	const earlyRows = await pg.query(early.select, early.params);
	assert.ok(earlyRows.rows.some((row) => row.id === "m-big"), "a word in the indexed prefix is found");
	const late = searchQuery("term140000");
	const lateRows = await pg.query(late.select, late.params);
	assert.ok(lateRows.rows.some((row) => row.id === "m-big"), "LIKE still covers the rest of the body");
});

test("postgres: a substring that is not a whole word still matches", async () => {
	// The grammar has always matched partial words; the trigram indexes keep that fast.
	assert.ok(pgTrgm, "pg_trgm is available for the substring path");
	const partial = searchQuery("фактур");
	const rows = await pg.query(partial.select, partial.params);
	assert.ok(rows.rows.some((row) => row.id === "m12345"));
});

test("postgres: a search statement timeout becomes a clear error", async () => {
	// The batch sets the timeout first; PostgreSQL then cancels a slow statement with SQLSTATE 57014.
	const seen = [];
	const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
	const fake = {
		execute(query) {
			seen.push(query);
			return Promise.resolve([]);
		},
		async batch(items) {
			assert.equal(items.length, 2, "the timeout is set in the same batch as the search");
			return Promise.all(items);
		},
	};
	await assert.rejects(
		() => lib.runSearchQueries(fake, [Promise.reject(timeout)], 50),
		(error) => error instanceof lib.SearchTimeoutError && /narrow your search/i.test(error.message),
	);
	assert.equal(seen.length, 1, "SET LOCAL statement_timeout runs before the search");
});

test("postgres: the Neon HTTP driver sends the timeout and the searches as one transaction", async () => {
	// Neon's HTTP protocol cannot hold an interactive transaction open: each statement is its own HTTP
	// call, so a transaction-local set_config would expire before the search runs. The driver does accept
	// an array of statements as one transaction, which is where the timeout has meaning.
	const calls = [];
	const fakeSql = {
		query(text, params, options) {
			return { text, params, options };
		},
		async transaction(queries) {
			calls.push(queries);
			return queries.map((query) => ({ rows: [{ text: query.text }], rowCount: 1, fields: [] }));
		},
	};
	const executor = lib.neonExecutor(fakeSql);
	const results = await executor.batch([
		{ text: "select set_config('statement_timeout', $1, true)", params: ["5000"], mode: "object" },
		{ text: 'select 1 as "one"', params: [], mode: "object" },
		{ text: 'select 2 as "two"', params: [], mode: "object" },
	]);
	assert.equal(calls.length, 1, "one transaction call, not one HTTP request per statement");
	assert.deepEqual(
		calls[0].map((query) => query.text),
		["select set_config('statement_timeout', $1, true)", 'select 1 as "one"', 'select 2 as "two"'],
	);
	assert.deepEqual(
		results.map((result) => result.rows),
		[[{ text: "select set_config('statement_timeout', $1, true)" }], [{ text: 'select 1 as "one"' }], [{ text: 'select 2 as "two"' }]],
	);
});

test("postgres: a Neon batch runs the timeout and the searches in one transaction and still maps rows", async () => {
	// The wrapper compiles each drizzle builder, sends the whole array to the Neo-style executor as one
	// transaction, then replays each result through its own builder so field mapping and decoders run.
	// The first statement is the timeout, as runSearchQueries builds it.
	const calls = [];
	const base = {
		dialect: "postgres",
		async query() {
			throw new Error("a batched statement must not run on its own");
		},
		async batch(statements) {
			calls.push(statements);
			return statements.map((statement) => ({ rows: [[statement.text]], affectedRows: 0 }));
		},
	};
	const ctx = { base, tx: null };
	const db = lib.wrapDatabase({ dialect: { sqlToQuery: (query) => ({ sql: query, params: [] }) } }, "postgres", ctx);
	// A builder that executes through the current executor and maps its rows, as drizzle's proxy session does.
	const builder = (text) => ({
		getSQL: () => text,
		then(onFulfilled, onRejected) {
			return Promise.resolve((ctx.tx ?? ctx.base).query(text, [], "array"))
				.then((result) => result.rows.map(([value]) => value.toUpperCase()))
				.then(onFulfilled, onRejected);
		},
	});
	const timeout = builder("select set_config('statement_timeout', '5000', true)");
	const first = builder("select 1");
	const second = builder("select 2");
	const rows = await db.batch([timeout, first, second]);
	assert.equal(calls.length, 1, "the timeout and the searches go in one transaction call");
	assert.deepEqual(calls[0], [
		{ text: "select set_config('statement_timeout', '5000', true)", params: [], mode: "array" },
		{ text: "select 1", params: [], mode: "array" },
		{ text: "select 2", params: [], mode: "array" },
	]);
	// Mapped, not the raw rows the executor returned: mapping must not be bypassed.
	assert.deepEqual(rows, [
		["SELECT SET_CONFIG('STATEMENT_TIMEOUT', '5000', TRUE)"],
		["SELECT 1"],
		["SELECT 2"],
	]);
});

test("postgres: the real database honours the timeout", async (t) => {
	const database = lib.openExternalDatabase(lib.getDatabaseConfig({ DATABASE_URL: "pglite://memory" }), false);
	const db = lib.createDb(database);
	try {
		const started = Date.now();
		try {
			await lib.runSearchQueries(db, [db.execute(sql`select pg_sleep(2)`)], 50);
		} catch (error) {
			assert.ok(lib.isSearchTimeoutError(error), `expected a cancellation, got ${error?.message ?? error}`);
			assert.ok(Date.now() - started < 2_000, "the query was cancelled, not merely slow");
			return;
		}
		// PGlite is single-threaded and may not deliver the backend's timeout interrupt mid-statement.
		t.skip("this PGlite build does not interrupt a running statement");
	} finally {
		await database.close();
	}
});

test("postgres: timeout detection understands the driver's error shapes", () => {
	assert.equal(lib.isSearchTimeoutError({ code: "57014" }), true);
	// runSearchQueries translates the driver error; the routes must still recognise it.
	assert.equal(lib.isSearchTimeoutError(new lib.SearchTimeoutError()), true);
	assert.equal(lib.isSearchTimeoutError(new Error("canceling statement due to statement timeout")), true);
	assert.equal(lib.isSearchTimeoutError({ cause: { code: "57014" } }), true);
	assert.equal(lib.isSearchTimeoutError(new Error("syntax error at or near select")), false);
	assert.ok(lib.SEARCH_STATEMENT_TIMEOUT_MS <= 5_000);
	assert.match(lib.SEARCH_TIMEOUT_MESSAGE, /narrow your search/i);
});
