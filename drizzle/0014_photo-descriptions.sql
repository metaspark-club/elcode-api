CREATE TABLE "photo_descriptions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"output" jsonb NOT NULL,
	"people_present" boolean GENERATED ALWAYS AS (("photo_descriptions"."output"->'people'->>'count')::numeric > 0) STORED NOT NULL,
	CONSTRAINT "photo_descriptions_revision_unique" UNIQUE("brand_id","file_id","revision")
);
--> statement-breakpoint
ALTER TABLE "ingestion_jobs" DROP CONSTRAINT "ingestion_jobs_step_check";--> statement-breakpoint
ALTER TABLE "photo_descriptions" ADD CONSTRAINT "photo_descriptions_job_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."ingestion_jobs"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "photo_descriptions" ADD CONSTRAINT "photo_descriptions_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_step_check" CHECK ("ingestion_jobs"."step" in ('parse_document', 'screen_passages', 'classify_source', 'extract_evidence', 'describe_photo'));