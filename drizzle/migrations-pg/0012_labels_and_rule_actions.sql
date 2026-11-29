CREATE TABLE "labels" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"color" text DEFAULT '#64748b' NOT NULL,
	"sort_order" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "message_labels" (
	"message_id" text NOT NULL,
	"label_id" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rule_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mailbox_id" text NOT NULL,
	"rule_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"total" bigint DEFAULT 0 NOT NULL,
	"processed" bigint DEFAULT 0 NOT NULL,
	"changed" bigint DEFAULT 0 NOT NULL,
	"cursor" text,
	"error" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "label_id" text;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "mark_read" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "mark_starred" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_labels" ADD CONSTRAINT "message_labels_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_labels" ADD CONSTRAINT "message_labels_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_jobs" ADD CONSTRAINT "rule_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_jobs" ADD CONSTRAINT "rule_jobs_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_jobs" ADD CONSTRAINT "rule_jobs_rule_id_routing_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."routing_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "labels_user_name_key_idx" ON "labels" USING btree ("user_id","name_key");--> statement-breakpoint
CREATE INDEX "labels_user_sort_idx" ON "labels" USING btree ("user_id","sort_order");--> statement-breakpoint
CREATE UNIQUE INDEX "message_labels_message_label_idx" ON "message_labels" USING btree ("message_id","label_id");--> statement-breakpoint
CREATE INDEX "message_labels_label_idx" ON "message_labels" USING btree ("label_id");--> statement-breakpoint
CREATE INDEX "rule_jobs_rule_idx" ON "rule_jobs" USING btree ("rule_id","created_at");--> statement-breakpoint
CREATE INDEX "rule_jobs_status_idx" ON "rule_jobs" USING btree ("status","updated_at");--> statement-breakpoint
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."labels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routing_rules_label_idx" ON "routing_rules" USING btree ("label_id");
--> statement-breakpoint
-- Labels are JMAP keywords ($label:<name>): adding, removing or renaming one changes the Email
-- like a flag does. Twins of SQLite migration 0088; same bookkeeping as mailflare_messages_changed.
CREATE FUNCTION mailflare_message_labels_changed() RETURNS trigger AS $$
DECLARE
	target text;
BEGIN
	IF TG_OP = 'INSERT' THEN
		target := NEW.message_id;
	ELSE
		target := OLD.message_id;
	END IF;
	PERFORM mailflare_bump_revision(m.mailbox_id) FROM messages m WHERE m.id = target AND m.mailbox_id IS NOT NULL;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM messages m WHERE m.id = target AND m.mailbox_id IS NOT NULL;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER message_labels_jmap_changed AFTER INSERT OR DELETE ON message_labels
FOR EACH ROW EXECUTE FUNCTION mailflare_message_labels_changed();--> statement-breakpoint
CREATE FUNCTION mailflare_labels_renamed() RETURNS trigger AS $$
BEGIN
	PERFORM mailflare_bump_revision(mailbox_id) FROM (
		SELECT DISTINCT m.mailbox_id FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = NEW.id AND m.mailbox_id IS NOT NULL
	) touched;
	INSERT INTO jmap_changes (mailbox_id, object_type, object_id, thread_id, change)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated' FROM message_labels ml JOIN messages m ON m.id = ml.message_id WHERE ml.label_id = NEW.id AND m.mailbox_id IS NOT NULL;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER labels_jmap_renamed AFTER UPDATE OF name ON labels
FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name) EXECUTE FUNCTION mailflare_labels_renamed();
