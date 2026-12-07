-- CraftGenie fork: a stored per-account storage usage counter.
--
-- Until now the quota summed a whole mailbox on every inbound message (docs/storage-quota.md).
-- These triggers keep `storage_usage` equal to the stored bytes in the same statement that changes
-- them, so the check is one indexed read.
--
-- `message_storage` holds the bytes a message stores outside its original MIME (the attachments that
-- have their own object). It is deliberately not a column on `messages`: updating `messages` from a
-- trigger would fire the JMAP change log and make every delivery look updated twice. The message
-- delete trigger reads the row back and removes it, so deleting mail returns every byte.
CREATE TABLE "storage_usage" (
	"user_id" text PRIMARY KEY NOT NULL,
	"mail_bytes" bigint DEFAULT 0 NOT NULL,
	"drive_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "storage_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE TABLE "message_storage" (
	"message_id" text PRIMARY KEY NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- A new message adds the larger of its original MIME size and its bodies to its owner's mail.
CREATE OR REPLACE FUNCTION "storage_usage_messages_ai_fn"() RETURNS trigger AS $$
DECLARE
	own bigint;
	owner_id text;
BEGIN
	own := GREATEST(COALESCE(NEW."raw_size", 0), COALESCE(octet_length(NEW."text_body"), 0) + COALESCE(octet_length(NEW."html_body"), 0));
	owner_id := COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = NEW."mailbox_id"), NEW."user_id");
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT owner_id, own, 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = owner_id
	ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_messages_ai" AFTER INSERT ON "messages" FOR EACH ROW EXECUTE FUNCTION "storage_usage_messages_ai_fn"();--> statement-breakpoint
-- A body, raw size, mailbox or owner change moves only the difference.
CREATE OR REPLACE FUNCTION "storage_usage_messages_au_fn"() RETURNS trigger AS $$
DECLARE
	old_own bigint;
	new_own bigint;
	extra bigint;
	old_owner text;
	new_owner text;
BEGIN
	old_own := GREATEST(COALESCE(OLD."raw_size", 0), COALESCE(octet_length(OLD."text_body"), 0) + COALESCE(octet_length(OLD."html_body"), 0));
	new_own := GREATEST(COALESCE(NEW."raw_size", 0), COALESCE(octet_length(NEW."text_body"), 0) + COALESCE(octet_length(NEW."html_body"), 0));
	-- The attachment bytes move with the message when its effective owner changes.
	extra := COALESCE((SELECT "bytes" FROM "message_storage" WHERE "message_id" = OLD."id"), 0);
	old_owner := COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = OLD."mailbox_id"), OLD."user_id");
	new_owner := COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = NEW."mailbox_id"), NEW."user_id");
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT old_owner, -(old_own + extra), 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = old_owner
	ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT new_owner, new_own + extra, 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = new_owner
	ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_messages_au" AFTER UPDATE OF "raw_size", "text_body", "html_body", "mailbox_id", "user_id" ON "messages" FOR EACH ROW EXECUTE FUNCTION "storage_usage_messages_au_fn"();--> statement-breakpoint
-- Deleting a message subtracts everything it stored, attachments included, and drops its row.
CREATE OR REPLACE FUNCTION "storage_usage_messages_ad_fn"() RETURNS trigger AS $$
DECLARE
	own bigint;
	extra bigint;
	owner_id text;
BEGIN
	own := GREATEST(COALESCE(OLD."raw_size", 0), COALESCE(octet_length(OLD."text_body"), 0) + COALESCE(octet_length(OLD."html_body"), 0));
	extra := COALESCE((SELECT "bytes" FROM "message_storage" WHERE "message_id" = OLD."id"), 0);
	owner_id := COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = OLD."mailbox_id"), OLD."user_id");
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT owner_id, -(own + extra), 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = owner_id
	ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
	DELETE FROM "message_storage" WHERE "message_id" = OLD."id";
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_messages_ad" AFTER DELETE ON "messages" FOR EACH ROW EXECUTE FUNCTION "storage_usage_messages_ad_fn"();--> statement-breakpoint
-- An attachment with its own object adds its size; one read from the original MIME adds nothing.
CREATE OR REPLACE FUNCTION "storage_usage_attachments_ai_fn"() RETURNS trigger AS $$
DECLARE
	owner_id text;
BEGIN
	IF NEW."r2_key" IS NULL THEN
		RETURN NULL;
	END IF;
	INSERT INTO "message_storage" ("message_id", "bytes") VALUES (NEW."message_id", NEW."size")
	ON CONFLICT ("message_id") DO UPDATE SET "bytes" = "message_storage"."bytes" + excluded."bytes";
	SELECT COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = m."mailbox_id"), m."user_id") INTO owner_id
	FROM "messages" m WHERE m."id" = NEW."message_id";
	IF owner_id IS NOT NULL THEN
		INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
		SELECT owner_id, NEW."size", 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
		FROM "users" WHERE "id" = owner_id
		ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_attachments_ai" AFTER INSERT ON "message_attachments" FOR EACH ROW EXECUTE FUNCTION "storage_usage_attachments_ai_fn"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "storage_usage_attachments_au_fn"() RETURNS trigger AS $$
DECLARE
	old_contribution bigint;
	new_contribution bigint;
	old_owner text;
	new_owner text;
BEGIN
	old_contribution := CASE WHEN OLD."r2_key" IS NULL THEN 0 ELSE OLD."size" END;
	new_contribution := CASE WHEN NEW."r2_key" IS NULL THEN 0 ELSE NEW."size" END;
	IF old_contribution <> 0 THEN
		UPDATE "message_storage" SET "bytes" = "bytes" - old_contribution WHERE "message_id" = OLD."message_id";
		SELECT COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = m."mailbox_id"), m."user_id") INTO old_owner
		FROM "messages" m WHERE m."id" = OLD."message_id";
		IF old_owner IS NOT NULL THEN
			INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
			SELECT old_owner, -old_contribution, 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
			FROM "users" WHERE "id" = old_owner
			ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
		END IF;
	END IF;
	IF new_contribution <> 0 THEN
		INSERT INTO "message_storage" ("message_id", "bytes") VALUES (NEW."message_id", new_contribution)
		ON CONFLICT ("message_id") DO UPDATE SET "bytes" = "message_storage"."bytes" + excluded."bytes";
		SELECT COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = m."mailbox_id"), m."user_id") INTO new_owner
		FROM "messages" m WHERE m."id" = NEW."message_id";
		IF new_owner IS NOT NULL THEN
			INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
			SELECT new_owner, new_contribution, 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
			FROM "users" WHERE "id" = new_owner
			ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
		END IF;
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_attachments_au" AFTER UPDATE OF "size", "r2_key", "message_id" ON "message_attachments" FOR EACH ROW EXECUTE FUNCTION "storage_usage_attachments_au_fn"();--> statement-breakpoint
-- Explicit attachment deletes subtract here; a cascade delete is covered by the message trigger, so
-- the parent row is gone and this finds nothing.
CREATE OR REPLACE FUNCTION "storage_usage_attachments_ad_fn"() RETURNS trigger AS $$
DECLARE
	owner_id text;
BEGIN
	IF OLD."r2_key" IS NULL THEN
		RETURN NULL;
	END IF;
	UPDATE "message_storage" SET "bytes" = "bytes" - OLD."size" WHERE "message_id" = OLD."message_id" AND EXISTS (SELECT 1 FROM "messages" WHERE "messages"."id" = OLD."message_id");
	SELECT COALESCE((SELECT "user_id" FROM "mailboxes" WHERE "id" = m."mailbox_id"), m."user_id") INTO owner_id
	FROM "messages" m WHERE m."id" = OLD."message_id";
	IF owner_id IS NOT NULL THEN
		INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
		SELECT owner_id, -OLD."size", 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
		FROM "users" WHERE "id" = owner_id
		ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = "storage_usage"."mail_bytes" + excluded."mail_bytes", "updated_at" = excluded."updated_at";
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_attachments_ad" AFTER DELETE ON "message_attachments" FOR EACH ROW EXECUTE FUNCTION "storage_usage_attachments_ad_fn"();--> statement-breakpoint
-- A deleted mailbox orphans its messages. Null the column here, while the mailbox row still exists, so the
-- message trigger above can move each message's accounting (and its attachment bytes) from the mailbox
-- owner to the account the message belongs to. The foreign key's own SET NULL then finds nothing to do.
CREATE OR REPLACE FUNCTION "storage_usage_mailboxes_bd_fn"() RETURNS trigger AS $$
BEGIN
	UPDATE "messages" SET "mailbox_id" = NULL WHERE "mailbox_id" = OLD."id";
	RETURN OLD;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_mailboxes_bd" BEFORE DELETE ON "mailboxes" FOR EACH ROW EXECUTE FUNCTION "storage_usage_mailboxes_bd_fn"();--> statement-breakpoint
-- Drive files count their size (folders are 0).
CREATE OR REPLACE FUNCTION "storage_usage_drive_ai_fn"() RETURNS trigger AS $$
BEGIN
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT NEW."owner_id", 0, NEW."size", CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = NEW."owner_id"
	ON CONFLICT ("user_id") DO UPDATE SET "drive_bytes" = "storage_usage"."drive_bytes" + excluded."drive_bytes", "updated_at" = excluded."updated_at";
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_drive_ai" AFTER INSERT ON "drive_items" FOR EACH ROW EXECUTE FUNCTION "storage_usage_drive_ai_fn"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "storage_usage_drive_au_fn"() RETURNS trigger AS $$
BEGIN
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT OLD."owner_id", 0, -OLD."size", CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = OLD."owner_id"
	ON CONFLICT ("user_id") DO UPDATE SET "drive_bytes" = "storage_usage"."drive_bytes" + excluded."drive_bytes", "updated_at" = excluded."updated_at";
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT NEW."owner_id", 0, NEW."size", CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = NEW."owner_id"
	ON CONFLICT ("user_id") DO UPDATE SET "drive_bytes" = "storage_usage"."drive_bytes" + excluded."drive_bytes", "updated_at" = excluded."updated_at";
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_drive_au" AFTER UPDATE OF "size", "owner_id" ON "drive_items" FOR EACH ROW EXECUTE FUNCTION "storage_usage_drive_au_fn"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "storage_usage_drive_ad_fn"() RETURNS trigger AS $$
BEGIN
	INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
	SELECT OLD."owner_id", 0, -OLD."size", CAST(EXTRACT(EPOCH FROM now()) AS bigint)
	FROM "users" WHERE "id" = OLD."owner_id"
	ON CONFLICT ("user_id") DO UPDATE SET "drive_bytes" = "storage_usage"."drive_bytes" + excluded."drive_bytes", "updated_at" = excluded."updated_at";
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "storage_usage_drive_ad" AFTER DELETE ON "drive_items" FOR EACH ROW EXECUTE FUNCTION "storage_usage_drive_ad_fn"();--> statement-breakpoint
-- Fill the per-message attachment bytes for mail stored before this migration, then the counters.
INSERT INTO "message_storage" ("message_id", "bytes")
SELECT "message_id", sum("size") FROM "message_attachments" WHERE "r2_key" IS NOT NULL GROUP BY "message_id"
ON CONFLICT ("message_id") DO UPDATE SET "bytes" = excluded."bytes";--> statement-breakpoint
INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
SELECT o."owner", sum(o."mail"), 0, CAST(EXTRACT(EPOCH FROM now()) AS bigint)
FROM (
	SELECT COALESCE((SELECT mb."user_id" FROM "mailboxes" mb WHERE mb."id" = m."mailbox_id"), m."user_id") AS "owner",
		GREATEST(COALESCE(m."raw_size", 0), COALESCE(octet_length(m."text_body"), 0) + COALESCE(octet_length(m."html_body"), 0)) + COALESCE((SELECT ms."bytes" FROM "message_storage" ms WHERE ms."message_id" = m."id"), 0) AS "mail"
	FROM "messages" m
) o
GROUP BY o."owner"
ON CONFLICT ("user_id") DO UPDATE SET "mail_bytes" = excluded."mail_bytes", "updated_at" = excluded."updated_at";--> statement-breakpoint
INSERT INTO "storage_usage" ("user_id", "mail_bytes", "drive_bytes", "updated_at")
SELECT "owner_id", 0, sum("size"), CAST(EXTRACT(EPOCH FROM now()) AS bigint)
FROM "drive_items"
GROUP BY "owner_id"
ON CONFLICT ("user_id") DO UPDATE SET "drive_bytes" = excluded."drive_bytes", "updated_at" = excluded."updated_at";
