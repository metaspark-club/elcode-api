CREATE TABLE "conflict_detection_cursors" (
	"brand_id" uuid PRIMARY KEY NOT NULL,
	"next_offset" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "evidence_review_log" ADD COLUMN "condition_decision" text;--> statement-breakpoint
ALTER TABLE "evidence_review_log" ADD COLUMN "confirmation" jsonb;--> statement-breakpoint
ALTER TABLE "pending_ingestion_batches" ADD COLUMN "settlement_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_ingestion_batches" ADD COLUMN "next_settlement_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conflict_detection_cursors" ADD CONSTRAINT "conflict_detection_cursors_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_review_log" ADD CONSTRAINT "evidence_review_log_condition_decision_check" CHECK ("evidence_review_log"."condition_decision" in ('keep', 'dismiss'));