import { sql } from "drizzle-orm";
import { schemaDialect } from "@/db/dialect";

/** How long one search may run before PostgreSQL cancels it. */
export const SEARCH_STATEMENT_TIMEOUT_MS = 5_000;

/** What the user sees when a search hits the timeout. */
export const SEARCH_TIMEOUT_MESSAGE = "Search took too long. Narrow your search by adding a word, a sender or a date, then try again.";

export class SearchTimeoutError extends Error {
	constructor() {
		super(SEARCH_TIMEOUT_MESSAGE);
		this.name = "SearchTimeoutError";
	}
}

/**
 * PostgreSQL's query_canceled (SQLSTATE 57014), the driver-specific wording around it, and our own
 * translated error, which the routes see after `runSearchQueries` wraps the driver error.
 */
export function isSearchTimeoutError(error: unknown): boolean {
	if (error instanceof SearchTimeoutError) return true;
	const record = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
	const cause = record?.cause as { code?: unknown; message?: unknown } | null;
	if (String(record?.code ?? cause?.code ?? "") === "57014") return true;
	const text = [record?.code, record?.message, cause?.code, cause?.message].filter(Boolean).join(" ");
	return /statement timeout|canceling statement due to statement timeout|query execution was interrupted|max_execution_time/i.test(text);
}

/**
 * Runs the search's statements in one transaction with a PostgreSQL statement timeout, so one slow
 * search cannot hold a core and slow other accounts. A transaction is also where `set_config(...,
 * true)` has meaning.
 *
 * `db.batch` keeps the timeout and the queries in one transaction: interactively where the driver can
 * hold one open, and on Neon's HTTP protocol as a single request, because that protocol cannot keep a
 * transaction open between calls (see `wrapDatabase`). Other dialects have no statement timeout here:
 * SQLite uses FTS5 and MySQL the bounded LIKE scan.
 */
export async function runSearchQueries<T>(db: unknown, queries: Array<PromiseLike<T>>, timeoutMs = SEARCH_STATEMENT_TIMEOUT_MS): Promise<T[]> {
	if (schemaDialect() !== "postgres") return Promise.all(queries);
	const database = db as { batch?: (items: PromiseLike<unknown>[]) => Promise<unknown[]>; execute?: (query: unknown) => PromiseLike<unknown> };
	if (typeof database.batch !== "function" || typeof database.execute !== "function") return Promise.all(queries);
	const set = database.execute(sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`);
	try {
		const results = await database.batch([set, ...queries]);
		return results.slice(1) as T[];
	} catch (error) {
		if (isSearchTimeoutError(error)) throw new SearchTimeoutError();
		throw error;
	}
}
