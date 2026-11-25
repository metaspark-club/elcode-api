CREATE TABLE "evidence_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"passage_ordinal" integer NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"statement" text NOT NULL,
	"quote" text NOT NULL,
	"type" text NOT NULL,
	"support_level" text NOT NULL,
	"condition" text,
	"valid_from" date,
	"valid_to" date,
	"entities" jsonb NOT NULL,
	"field_hints" jsonb NOT NULL,
	"sensitivity" text NOT NULL,
	"confidence" double precision NOT NULL,
	CONSTRAINT "evidence_items_status_check" CHECK ("evidence_items"."status" = 'proposed'),
	CONSTRAINT "evidence_items_validity_check" CHECK ("evidence_items"."valid_to" >= "evidence_items"."valid_from"),
	CONSTRAINT "evidence_items_confidence_check" CHECK ("evidence_items"."confidence" between 0 and 1)
);
--> statement-breakpoint
CREATE TABLE "ingestion_step_results" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"brand_id" uuid NOT NULL,
	"provenance" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source_classifications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"classification" jsonb NOT NULL,
	CONSTRAINT "source_classifications_revision_unique" UNIQUE("brand_id","file_id","revision")
);
--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" DROP CONSTRAINT "ai_operation_diagnostics_kind_check";--> statement-breakpoint
ALTER TABLE "ingestion_jobs" DROP CONSTRAINT "ingestion_jobs_step_check";--> statement-breakpoint
ALTER TABLE "source_passages" ADD COLUMN "instruction_like" boolean;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_passage_fk" FOREIGN KEY ("brand_id","file_id","revision","passage_ordinal") REFERENCES "public"."source_passages"("brand_id","file_id","revision","ordinal") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_step_results" ADD CONSTRAINT "ingestion_step_results_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_classifications" ADD CONSTRAINT "source_classifications_job_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."ingestion_jobs"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "evidence_items_revision_idx" ON "evidence_items" USING btree ("brand_id","file_id","revision","passage_ordinal");--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" ADD CONSTRAINT "ai_operation_diagnostics_kind_check" CHECK ("ai_operation_diagnostics"."kind" in ('ai_failed', 'invalid_output', 'invalid_content', 'dropped_evidence'));--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_step_check" CHECK ("ingestion_jobs"."step" in ('parse_document', 'screen_passages', 'classify_source', 'extract_evidence'));