-- CraftGenie fork: stored per-mailbox folder counters.
--
-- `/api/messages/counts` grouped every message in the accessible mailboxes on each refresh. At the
-- million-message pricing mailbox that is the worst whole-mailbox read left. These triggers keep one
-- `message_counts` row per (mailbox, account, bucket) and custom folder in the same statement that
-- inserts, deletes or moves a message, so the endpoint reads a handful of rows: O(folders).
--
-- `bucket` is a system folder (inbox, snoozed, sent, drafts, archived, spam, trash), `starred`, `all`
-- (the mailbox total) or `folder` with `folder_id` set. A null mailbox or folder id is stored as ''.
-- Only inbound mail is unread. `snoozed` means `snoozed_until IS NOT NULL`; the five-minute wake clears
-- expired snoozes, so a message returns to its folder when its time passes.
CREATE TABLE "message_counts" (
	"mailbox_id" text DEFAULT '' NOT NULL,
	"user_id" text NOT NULL,
	"bucket" text NOT NULL,
	"folder_id" text DEFAULT '' NOT NULL,
	"total" bigint DEFAULT 0 NOT NULL,
	"unread" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "message_counts_mailbox_id_user_id_bucket_folder_id" PRIMARY KEY ("mailbox_id","user_id","bucket","folder_id"),
	CONSTRAINT "message_counts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "message_counts_user_idx" ON "message_counts" USING btree ("user_id");
--> statement-breakpoint
-- The snooze wake clears expired snoozes with a range scan instead of a full table scan.
CREATE INDEX IF NOT EXISTS "messages_snoozed_idx" ON "messages" USING btree ("snoozed_until");
--> statement-breakpoint
-- A new message adds itself to the mailbox total, its folder, the starred bucket and its custom folder.
CREATE OR REPLACE FUNCTION "message_counts_messages_ai_fn"() RETURNS trigger AS $$
DECLARE
	mb text;
	u bigint;
	b text;
BEGIN
	mb := COALESCE(NEW."mailbox_id", '');
	u := CASE WHEN NEW."direction" = 'inbound' AND NOT NEW."read" THEN 1 ELSE 0 END;
	INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
	VALUES (mb, NEW."user_id", 'all', '', 1, u)
	ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	b := CASE
		WHEN NEW."snoozed_until" IS NOT NULL THEN 'snoozed'
		WHEN NEW."status" = 'trash' THEN 'trash'
		WHEN NEW."status" = 'spam' THEN 'spam'
		WHEN NEW."status" = 'archived' THEN 'archived'
		WHEN NEW."direction" = 'inbound' AND NEW."status" = 'received' AND NEW."folder_id" IS NULL THEN 'inbox'
		WHEN NEW."direction" = 'outbound' AND NEW."status" = 'sent' THEN 'sent'
		WHEN NEW."direction" = 'outbound' AND NEW."status" = 'draft' THEN 'drafts'
		ELSE NULL
	END;
	IF b IS NOT NULL THEN
		INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
		VALUES (mb, NEW."user_id", b, '', 1, u)
		ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	END IF;
	IF NEW."starred" THEN
		INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
		VALUES (mb, NEW."user_id", 'starred', '', 1, u)
		ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	END IF;
	IF NEW."folder_id" IS NOT NULL THEN
		INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
		VALUES (mb, NEW."user_id", 'folder', NEW."folder_id", 1, u)
		ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "message_counts_messages_ai" AFTER INSERT ON "messages" FOR EACH ROW EXECUTE FUNCTION "message_counts_messages_ai_fn"();--> statement-breakpoint
-- A move, a read/unread change or a flag change takes the row out of the old buckets and adds it to the
-- new ones in the same statement. Buckets the message stays in get -1 then +1, which nets out and
-- adjusts only their unread count.
CREATE OR REPLACE FUNCTION "message_counts_messages_au_fn"() RETURNS trigger AS $$
DECLARE
	old_mb text;
	new_mb text;
	old_u bigint;
	new_u bigint;
	old_b text;
	new_b text;
BEGIN
	old_mb := COALESCE(OLD."mailbox_id", '');
	new_mb := COALESCE(NEW."mailbox_id", '');
	old_u := CASE WHEN OLD."direction" = 'inbound' AND NOT OLD."read" THEN 1 ELSE 0 END;
	new_u := CASE WHEN NEW."direction" = 'inbound' AND NOT NEW."read" THEN 1 ELSE 0 END;
	UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - old_u
	WHERE "mailbox_id" = old_mb AND "user_id" = OLD."user_id" AND "bucket" = 'all' AND "folder_id" = '';
	old_b := CASE
		WHEN OLD."snoozed_until" IS NOT NULL THEN 'snoozed'
		WHEN OLD."status" = 'trash' THEN 'trash'
		WHEN OLD."status" = 'spam' THEN 'spam'
		WHEN OLD."status" = 'archived' THEN 'archived'
		WHEN OLD."direction" = 'inbound' AND OLD."status" = 'received' AND OLD."folder_id" IS NULL THEN 'inbox'
		WHEN OLD."direction" = 'outbound' AND OLD."status" = 'sent' THEN 'sent'
		WHEN OLD."direction" = 'outbound' AND OLD."status" = 'draft' THEN 'drafts'
		ELSE NULL
	END;
	IF old_b IS NOT NULL THEN
		UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - old_u
		WHERE "mailbox_id" = old_mb AND "user_id" = OLD."user_id" AND "bucket" = old_b AND "folder_id" = '';
	END IF;
	IF OLD."starred" THEN
		UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - old_u
		WHERE "mailbox_id" = old_mb AND "user_id" = OLD."user_id" AND "bucket" = 'starred' AND "folder_id" = '';
	END IF;
	IF OLD."folder_id" IS NOT NULL THEN
		UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - old_u
		WHERE "mailbox_id" = old_mb AND "user_id" = OLD."user_id" AND "bucket" = 'folder' AND "folder_id" = OLD."folder_id";
	END IF;
	INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
	VALUES (new_mb, NEW."user_id", 'all', '', 1, new_u)
	ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	new_b := CASE
		WHEN NEW."snoozed_until" IS NOT NULL THEN 'snoozed'
		WHEN NEW."status" = 'trash' THEN 'trash'
		WHEN NEW."status" = 'spam' THEN 'spam'
		WHEN NEW."status" = 'archived' THEN 'archived'
		WHEN NEW."direction" = 'inbound' AND NEW."status" = 'received' AND NEW."folder_id" IS NULL THEN 'inbox'
		WHEN NEW."direction" = 'outbound' AND NEW."status" = 'sent' THEN 'sent'
		WHEN NEW."direction" = 'outbound' AND NEW."status" = 'draft' THEN 'drafts'
		ELSE NULL
	END;
	IF new_b IS NOT NULL THEN
		INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
		VALUES (new_mb, NEW."user_id", new_b, '', 1, new_u)
		ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	END IF;
	IF NEW."starred" THEN
		INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
		VALUES (new_mb, NEW."user_id", 'starred', '', 1, new_u)
		ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	END IF;
	IF NEW."folder_id" IS NOT NULL THEN
		INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
		VALUES (new_mb, NEW."user_id", 'folder', NEW."folder_id", 1, new_u)
		ON CONFLICT ("mailbox_id","user_id","bucket","folder_id") DO UPDATE SET "total" = "message_counts"."total" + excluded."total", "unread" = "message_counts"."unread" + excluded."unread";
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "message_counts_messages_au" AFTER UPDATE OF "user_id","mailbox_id","folder_id","direction","status","read","starred","snoozed_until" ON "messages" FOR EACH ROW
WHEN (OLD."user_id" IS DISTINCT FROM NEW."user_id"
	OR OLD."mailbox_id" IS DISTINCT FROM NEW."mailbox_id"
	OR OLD."folder_id" IS DISTINCT FROM NEW."folder_id"
	OR OLD."direction" IS DISTINCT FROM NEW."direction"
	OR OLD."status" IS DISTINCT FROM NEW."status"
	OR OLD."read" IS DISTINCT FROM NEW."read"
	OR OLD."starred" IS DISTINCT FROM NEW."starred"
	OR (OLD."snoozed_until" IS NULL) IS DISTINCT FROM (NEW."snoozed_until" IS NULL))
EXECUTE FUNCTION "message_counts_messages_au_fn"();--> statement-breakpoint
-- Deleting a message takes it out of every bucket.
CREATE OR REPLACE FUNCTION "message_counts_messages_ad_fn"() RETURNS trigger AS $$
DECLARE
	mb text;
	u bigint;
	b text;
BEGIN
	mb := COALESCE(OLD."mailbox_id", '');
	u := CASE WHEN OLD."direction" = 'inbound' AND NOT OLD."read" THEN 1 ELSE 0 END;
	UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - u
	WHERE "mailbox_id" = mb AND "user_id" = OLD."user_id" AND "bucket" = 'all' AND "folder_id" = '';
	b := CASE
		WHEN OLD."snoozed_until" IS NOT NULL THEN 'snoozed'
		WHEN OLD."status" = 'trash' THEN 'trash'
		WHEN OLD."status" = 'spam' THEN 'spam'
		WHEN OLD."status" = 'archived' THEN 'archived'
		WHEN OLD."direction" = 'inbound' AND OLD."status" = 'received' AND OLD."folder_id" IS NULL THEN 'inbox'
		WHEN OLD."direction" = 'outbound' AND OLD."status" = 'sent' THEN 'sent'
		WHEN OLD."direction" = 'outbound' AND OLD."status" = 'draft' THEN 'drafts'
		ELSE NULL
	END;
	IF b IS NOT NULL THEN
		UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - u
		WHERE "mailbox_id" = mb AND "user_id" = OLD."user_id" AND "bucket" = b AND "folder_id" = '';
	END IF;
	IF OLD."starred" THEN
		UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - u
		WHERE "mailbox_id" = mb AND "user_id" = OLD."user_id" AND "bucket" = 'starred' AND "folder_id" = '';
	END IF;
	IF OLD."folder_id" IS NOT NULL THEN
		UPDATE "message_counts" SET "total" = "total" - 1, "unread" = "unread" - u
		WHERE "mailbox_id" = mb AND "user_id" = OLD."user_id" AND "bucket" = 'folder' AND "folder_id" = OLD."folder_id";
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "message_counts_messages_ad" AFTER DELETE ON "messages" FOR EACH ROW EXECUTE FUNCTION "message_counts_messages_ad_fn"();--> statement-breakpoint
-- Deleting a mailbox cascades to its folders; their messages lose the custom-folder bucket. The
-- storage counter's own BEFORE DELETE trigger nulls "mailbox_id" (which moves the message to the
-- empty-mailbox rows), and this clears "folder_id" too, in either firing order.
CREATE OR REPLACE FUNCTION "message_counts_mailboxes_bd_fn"() RETURNS trigger AS $$
BEGIN
	UPDATE "messages" SET "folder_id" = NULL WHERE "folder_id" IN (SELECT "id" FROM "folders" WHERE "mailbox_id" = OLD."id");
	RETURN OLD;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "message_counts_mailboxes_bd" BEFORE DELETE ON "mailboxes" FOR EACH ROW EXECUTE FUNCTION "message_counts_mailboxes_bd_fn"();--> statement-breakpoint
-- Fill the counters for mail that exists before this migration.
INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
SELECT COALESCE(m."mailbox_id", ''), m."user_id", 'all', '', count(*), sum(CASE WHEN m."direction" = 'inbound' AND NOT m."read" THEN 1 ELSE 0 END)
FROM "messages" m
GROUP BY COALESCE(m."mailbox_id", ''), m."user_id";--> statement-breakpoint
INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
SELECT t."mailbox_id", t."user_id", t."bucket", '', count(*), sum(t."unread")
FROM (
	SELECT COALESCE(m."mailbox_id", '') AS "mailbox_id", m."user_id" AS "user_id",
		CASE
			WHEN m."snoozed_until" IS NOT NULL THEN 'snoozed'
			WHEN m."status" = 'trash' THEN 'trash'
			WHEN m."status" = 'spam' THEN 'spam'
			WHEN m."status" = 'archived' THEN 'archived'
			WHEN m."direction" = 'inbound' AND m."status" = 'received' AND m."folder_id" IS NULL THEN 'inbox'
			WHEN m."direction" = 'outbound' AND m."status" = 'sent' THEN 'sent'
			WHEN m."direction" = 'outbound' AND m."status" = 'draft' THEN 'drafts'
			ELSE NULL
		END AS "bucket",
		CASE WHEN m."direction" = 'inbound' AND NOT m."read" THEN 1 ELSE 0 END AS "unread"
	FROM "messages" m
) t
WHERE t."bucket" IS NOT NULL
GROUP BY t."mailbox_id", t."user_id", t."bucket";--> statement-breakpoint
INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
SELECT t."mailbox_id", t."user_id", 'starred', '', count(*), sum(t."unread")
FROM (
	SELECT COALESCE(m."mailbox_id", '') AS "mailbox_id", m."user_id" AS "user_id",
		CASE WHEN m."direction" = 'inbound' AND NOT m."read" THEN 1 ELSE 0 END AS "unread"
	FROM "messages" m
	WHERE m."starred"
) t
GROUP BY t."mailbox_id", t."user_id";--> statement-breakpoint
INSERT INTO "message_counts" ("mailbox_id","user_id","bucket","folder_id","total","unread")
SELECT COALESCE(m."mailbox_id", ''), m."user_id", 'folder', m."folder_id", count(*), sum(CASE WHEN m."direction" = 'inbound' AND NOT m."read" THEN 1 ELSE 0 END)
FROM "messages" m
WHERE m."folder_id" IS NOT NULL
GROUP BY COALESCE(m."mailbox_id", ''), m."user_id", m."folder_id";
