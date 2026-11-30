CREATE TABLE "agent_updates" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"state" text DEFAULT 'requested' NOT NULL,
	"source_session_id" text,
	"candidate_session_id" text,
	"promoted_session_id" text,
	"rollback_session_id" text,
	"target_image_ref" text,
	"target_image_digest" text,
	"failure_reason" text,
	"transferred_bytes" integer,
	"promoted_at" timestamp with time zone,
	"rollback_until" timestamp with time zone,
	"meta" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_updates" ADD CONSTRAINT "agent_updates_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_updates_agent_id" ON "agent_updates" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_updates_active_agent" ON "agent_updates" USING btree ("agent_id") WHERE "agent_updates"."state" NOT IN ('done', 'failed', 'cancelled', 'update_failed');