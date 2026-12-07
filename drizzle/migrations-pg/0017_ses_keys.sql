CREATE TABLE "ses_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mailbox_id" text NOT NULL,
	"name" text NOT NULL,
	"access_key_id" text NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"allowed_from" text DEFAULT '[]' NOT NULL,
	"created_at" bigint NOT NULL,
	"last_used_at" bigint
);--> statement-breakpoint
CREATE TABLE "ses_key_sends" (
	"id" text PRIMARY KEY NOT NULL,
	"key_id" text,
	"user_id" text NOT NULL,
	"signature" text NOT NULL,
	"message_id" text,
	"created_at" bigint NOT NULL
);--> statement-breakpoint
ALTER TABLE "ses_keys" ADD CONSTRAINT "ses_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ses_keys" ADD CONSTRAINT "ses_keys_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ses_key_sends" ADD CONSTRAINT "ses_key_sends_key_id_ses_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."ses_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ses_key_sends" ADD CONSTRAINT "ses_key_sends_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ses_keys_access_key_idx" ON "ses_keys" USING btree ("access_key_id");--> statement-breakpoint
CREATE INDEX "ses_keys_user_idx" ON "ses_keys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "ses_keys_mailbox_idx" ON "ses_keys" USING btree ("mailbox_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ses_key_sends_signature_idx" ON "ses_key_sends" USING btree ("signature");--> statement-breakpoint
CREATE INDEX "ses_key_sends_user_idx" ON "ses_key_sends" USING btree ("user_id","created_at");
