import { and, eq, exists, gte, lt, not, or, sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";
import { labels, messageAttachments, messageLabels, messages } from "@/db/schema";
import { schemaDialect } from "@/db/dialect";
import { buildFtsMatch, parseSearchQuery, tokenizeSearchText } from "./query-utils";
import { labelNameKey } from "@/lib/labels/labels-utils";
import type { ParsedSearchQuery } from "./types";

/** `!` is the escape character because it needs no escaping itself in either SQL string syntax. */
const likePattern = (term: string) => `%${term.toLowerCase().replace(/[!%_]/g, "!$&")}%`;
const contains = (column: SQL | AnyColumn, term: string) => sql`lower(${column}) like ${likePattern(term)} escape '!'`;

/**
 * The tsvector document indexed by `messages_search_tsv_idx` (migration 0021). The expression must stay
 * byte-for-byte equivalent to the index's, or PostgreSQL will not use it. Text uses `text_body` when
 * present and `html_body` only when it is null, matching the LIKE predicates beside it. It is bounded
 * exactly as the index is: PostgreSQL rejects a tsvector of 1 MB or more, which a 25 MiB message with
 * many distinct words would otherwise produce during index maintenance. LIKE still covers the whole
 * column, so truncating only costs the word-index path for the tail of an extremely long message.
 */
function postgresDocument(): SQL {
	return sql`to_tsvector('simple', left(coalesce(${messages.subject}, ''), 2000) || ' ' || left(coalesce(${messages.fromAddr}, ''), 2000) || ' ' || left(coalesce(${messages.toAddr}, ''), 2000) || ' ' || left(coalesce(${messages.ccAddr}, ''), 2000) || ' ' || left(coalesce(${messages.textBody}, ${messages.htmlBody}, ''), 50000))`;
}

/**
 * Text search for databases without FTS5 (PostgreSQL, MySQL): every term must appear as a substring of the
 * subject, an address or the body. On PostgreSQL a single-word tsvector match is OR'd in, so the tsvector
 * and trigram indexes (migration 0021) can answer the query; MySQL keeps the plain substring scan.
 */
function buildLikeConditions(parsed: ParsedSearchQuery, fullText = false): SQL[] {
	const conditions: SQL[] = [];
	for (const token of tokenizeSearchText(parsed.text)) {
		const substring = or(
			contains(messages.subject, token.term),
			contains(messages.fromAddr, token.term),
			contains(messages.toAddr, token.term),
			contains(messages.ccAddr, token.term),
			contains(messages.textBody, token.term),
			and(sql`${messages.textBody} is null`, contains(messages.htmlBody, token.term)),
		)!;
		// Only a single word preserves the substring meaning: for one lexeme, a tsvector match means the
		// word appears in a field, so it cannot add a row the LIKE predicates miss. A quoted phrase or a
		// punctuated term is tokenised by the text search parser (words ANDed, possibly across fields), so
		// it stays on the LIKE predicates, which is what "..." means here.
		const fullTextSafe = fullText && !token.phrase && /^[\p{L}\p{N}]+$/u.test(token.term);
		const match = fullTextSafe ? or(substring, sql`${postgresDocument()} @@ plainto_tsquery('simple', ${token.term})`)! : substring;
		conditions.push(token.negate ? not(match) : match);
	}
	const column = (columns: Array<SQL | AnyColumn>, value: string | undefined) => {
		if (!value) return;
		for (const token of tokenizeSearchText(value)) conditions.push(or(...columns.map((c) => contains(c, token.term)))!);
	};
	column([messages.subject], parsed.subject);
	column([messages.fromAddr], parsed.from);
	column([messages.toAddr, messages.ccAddr], parsed.to);
	return conditions;
}

/**
 * Translate a search string into WHERE conditions on `messages`. Text goes to
 * the FTS5 index by rowid; everything else is a plain column predicate, so the
 * caller ANDs these with its own scope (mailbox access, folder, status).
 */
export function buildSearchConditions(raw: string, timeZone = "UTC"): SQL[] {
	const parsed = parseSearchQuery(raw, timeZone);
	const conditions: SQL[] = [];

	if (schemaDialect() === "sqlite") {
		const match = buildFtsMatch(parsed);
		if (match) {
			conditions.push(sql`${messages}.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${match})`);
		}
	} else {
		conditions.push(...buildLikeConditions(parsed, schemaDialect() === "postgres"));
	}
	if (parsed.hasAttachment) {
		conditions.push(
			exists(
				sql`(SELECT 1 FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id} AND ${messageAttachments.disposition} = 'attachment')`,
			),
		);
	}
	for (const name of parsed.labels ?? []) {
		conditions.push(
			exists(
				sql`(SELECT 1 FROM ${messageLabels} INNER JOIN ${labels} ON ${labels.id} = ${messageLabels.labelId} WHERE ${messageLabels.messageId} = ${messages.id} AND ${labels.nameKey} = ${labelNameKey(name)})`,
			),
		);
	}
	if (parsed.read === "read") conditions.push(eq(messages.read, true));
	if (parsed.read === "unread") conditions.push(eq(messages.read, false));
	if (parsed.starred) conditions.push(eq(messages.starred, true));
	if (parsed.after) conditions.push(gte(messages.createdAt, parsed.after));
	if (parsed.before) conditions.push(lt(messages.createdAt, parsed.before));

	return conditions.length ? [and(...conditions)!] : [];
}
