CREATE TABLE "ingestion_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"run_number" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'stored' NOT NULL,
	"step" text DEFAULT 'parse_document' NOT NULL,
	"error_reason" text,
	"cancelled" boolean DEFAULT false NOT NULL,
	"replacement_text" text,
	"parse_metadata" jsonb,
	"provenance" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingestion_jobs_revision_unique" UNIQUE("brand_id","file_id","revision"),
	CONSTRAINT "ingestion_jobs_operation_unique" UNIQUE("brand_id","operation_id"),
	CONSTRAINT "ingestion_jobs_run_number_check" CHECK ("ingestion_jobs"."run_number" >= 1),
	CONSTRAINT "ingestion_jobs_state_check" CHECK ("ingestion_jobs"."state" in ('stored', 'analysing', 'ready_for_review', 'needs_english_text', 'needs_replacement_text', 'failed')),
	CONSTRAINT "ingestion_jobs_step_check" CHECK ("ingestion_jobs"."step" = 'parse_document')
);
--> statement-breakpoint
CREATE TABLE "source_passages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ordinal" integer NOT NULL,
	"text" text NOT NULL,
	"locator" jsonb NOT NULL,
	"language" text NOT NULL,
	CONSTRAINT "source_passages_ordinal_unique" UNIQUE("brand_id","file_id","revision","ordinal"),
	CONSTRAINT "source_passages_ordinal_check" CHECK ("source_passages"."ordinal" >= 1)
);
--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_revision_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."source_revisions"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_passages" ADD CONSTRAINT "source_passages_job_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."ingestion_jobs"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;