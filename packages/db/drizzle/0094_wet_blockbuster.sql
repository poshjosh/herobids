DROP INDEX "uq_agent_runtime_sessions_active_agent";--> statement-breakpoint
ALTER TABLE "agent_runtime_sessions" ADD COLUMN "image_ref" text;--> statement-breakpoint
ALTER TABLE "agent_runtime_sessions" ADD COLUMN "image_digest" text;--> statement-breakpoint
ALTER TABLE "agent_runtime_sessions" ADD COLUMN "runtime_ref" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_runtime_sessions_active_agent" ON "agent_runtime_sessions" USING btree ("agent_id") WHERE "agent_runtime_sessions"."status" NOT IN ('stopped', 'crashed', 'standby');