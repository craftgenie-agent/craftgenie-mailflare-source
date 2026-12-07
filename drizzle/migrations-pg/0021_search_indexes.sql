-- CraftGenie fork: index-backed message search on PostgreSQL.
--
-- Search used to be a LIKE scan of the mailbox: a rare word took about 50 s at 60,000 messages,
-- and a common word about 35 s (see docs/databases.md). Two index families fix it:
--   * a GIN tsvector index for whole words, using the 'simple' configuration so Bulgarian and
--     English tokenise the same way without stemming;
--   * GIN trigram indexes for substring and partial-word matching, the behaviour the search
--     grammar has always had ("inv" finds "invoice").
-- Both keep the current semantics: the query ORs its existing LIKE predicates with the tsvector
-- match, so a term still matches anywhere in the subject, a sender or recipient, or the body.
--
-- The document is bounded: PostgreSQL rejects a tsvector of 1 MB or more, and a 25 MiB message
-- with many distinct words would exceed it, failing the index maintenance on delivery. Truncating
-- the indexed text loses only the word-index path for the tail of an unusually long message;
-- the LIKE predicates still cover the whole column.
CREATE INDEX IF NOT EXISTS "messages_search_tsv_idx" ON "messages" USING gin (to_tsvector('simple', left(coalesce("subject", ''), 2000) || ' ' || left(coalesce("from_addr", ''), 2000) || ' ' || left(coalesce("to_addr", ''), 2000) || ' ' || left(coalesce("cc_addr", ''), 2000) || ' ' || left(coalesce("text_body", "html_body", ''), 50000)));--> statement-breakpoint
DO $$
BEGIN
	CREATE EXTENSION IF NOT EXISTS pg_trgm;
	CREATE INDEX IF NOT EXISTS messages_subject_trgm_idx ON messages USING gin (lower(subject) gin_trgm_ops);
	CREATE INDEX IF NOT EXISTS messages_from_addr_trgm_idx ON messages USING gin (lower(from_addr) gin_trgm_ops);
	CREATE INDEX IF NOT EXISTS messages_to_addr_trgm_idx ON messages USING gin (lower(to_addr) gin_trgm_ops);
	CREATE INDEX IF NOT EXISTS messages_cc_addr_trgm_idx ON messages USING gin (lower(cc_addr) gin_trgm_ops);
	CREATE INDEX IF NOT EXISTS messages_text_body_trgm_idx ON messages USING gin (lower(text_body) gin_trgm_ops);
	CREATE INDEX IF NOT EXISTS messages_html_body_trgm_idx ON messages USING gin (lower(html_body) gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
	RAISE NOTICE 'pg_trgm is unavailable; substring search will scan with LIKE (%).', SQLERRM;
END;
$$;--> statement-breakpoint
-- Mailbox-scoped listing and search ordered newest first: with only messages_inbox_page_idx,
-- a search that spans statuses or folders had to sort.
CREATE INDEX IF NOT EXISTS "messages_mailbox_created_idx" ON "messages" ("mailbox_id", "created_at" DESC, "id" DESC);
