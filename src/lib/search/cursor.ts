import { and, eq, lt, or, type SQL } from "drizzle-orm";
import { messages } from "@/db/schema";

/**
 * Keyset pagination for the message list and search. A cursor is the last row's `created_at` in whole
 * seconds and its id, so the next page uses `created_at < ? OR (created_at = ? AND id < ?)` instead of
 * OFFSET, which PostgreSQL would otherwise have to count through on a large mailbox.
 */
export type ListCursor = { createdAt: Date; id: string };

/** The list is ordered by `created_at DESC, id DESC`, so the next page starts strictly below this row. */
export function listCursorCondition(cursor: ListCursor): SQL {
	return or(lt(messages.createdAt, cursor.createdAt), and(eq(messages.createdAt, cursor.createdAt), lt(messages.id, cursor.id)))!;
}

/**
 * The cursor bounds the page only. The total keeps the request's filters, so paging does not make it
 * shrink (120 matching messages stay 120 on the second page, not 70).
 */
export function listFilters(filters: SQL | undefined, cursor: ListCursor | null): { total: SQL | undefined; page: SQL | undefined } {
	if (!cursor) return { total: filters, page: filters };
	return { total: filters, page: and(filters, listCursorCondition(cursor)) };
}

export function parseListCursor(raw: string | null): ListCursor | null {
	if (!raw) return null;
	const separator = raw.indexOf(".");
	if (separator <= 0 || separator === raw.length - 1) return null;
	const seconds = Number(raw.slice(0, separator));
	if (!Number.isFinite(seconds) || seconds < 0) return null;
	return { createdAt: new Date(Math.floor(seconds) * 1000), id: raw.slice(separator + 1) };
}

export function listCursorFor(row: { createdAt: Date | string | number; id: string }): string {
	const date = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
	return `${Math.floor(date.getTime() / 1000)}.${row.id}`;
}

/** The next page's cursor: only for a full, non-empty, ungrouped page (limit 0 or a short page has none). */
export function nextListCursor(rows: ReadonlyArray<{ createdAt: Date | string | number; id: string }>, limit: number, groupByThread: boolean): string | null {
	if (groupByThread || limit <= 0 || rows.length === 0 || rows.length < limit) return null;
	return listCursorFor(rows[rows.length - 1]);
}
