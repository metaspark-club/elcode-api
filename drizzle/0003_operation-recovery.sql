DROP INDEX "ai_proposals_operation_id_index";--> statement-breakpoint
ALTER TABLE "ai_operations" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_proposals_operation_id_unique" ON "ai_proposals" USING btree ("operation_id");