CREATE TABLE "agent_organize_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"mailbox_id" text NOT NULL,
	"request_key_id" text,
	"actor" text NOT NULL,
	"kind" text NOT NULL,
	"target_id" text,
	"payload" text NOT NULL,
	"summary" text NOT NULL,
	"match_count" bigint,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"expires_at" bigint NOT NULL,
	"decided_at" bigint,
	"created_at" bigint NOT NULL
);--> statement-breakpoint
ALTER TABLE "agent_organize_requests" ADD CONSTRAINT "agent_organize_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_organize_requests" ADD CONSTRAINT "agent_organize_requests_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_organize_requests" ADD CONSTRAINT "agent_organize_requests_request_key_id_api_keys_id_fk" FOREIGN KEY ("request_key_id") REFERENCES "public"."api_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_organize_requests_user_idx" ON "agent_organize_requests" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "agent_organize_requests_mailbox_idx" ON "agent_organize_requests" USING btree ("mailbox_id");--> statement-breakpoint
CREATE INDEX "agent_organize_requests_key_idx" ON "agent_organize_requests" USING btree ("request_key_id");--> statement-breakpoint
ALTER TABLE "rule_jobs" ADD COLUMN "rule_snapshot" text;
