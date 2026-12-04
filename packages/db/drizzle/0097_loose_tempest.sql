ALTER TABLE "agent_skills" ADD COLUMN "focus_source" text;--> statement-breakpoint
ALTER TABLE "blueprint_revision_skills" ADD COLUMN "is_focus" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_skills_one_focus" ON "agent_skills" USING btree ("agent_id") WHERE "agent_skills"."focus_source" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_bprs_revision_one_focus" ON "blueprint_revision_skills" USING btree ("blueprint_revision_id") WHERE "blueprint_revision_skills"."is_focus";--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "ck_agent_skills_focus_source" CHECK ("agent_skills"."focus_source" IS NULL OR "agent_skills"."focus_source" IN ('creator', 'agent'));