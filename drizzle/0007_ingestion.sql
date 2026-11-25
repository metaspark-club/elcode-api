CREATE TABLE "conflict_detection_cursors" (
	"brand_id" uuid PRIMARY KEY NOT NULL,
	"next_offset" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fact_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"statement_key" text NOT NULL,
	"statements" jsonb NOT NULL,
	"topic" text NOT NULL,
	"explanation" text NOT NULL,
	"severity" text NOT NULL,
	"suggested_question" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"resolution" jsonb,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fact_conflicts_brand_statement_key_unique" UNIQUE("brand_id","statement_key"),
	CONSTRAINT "fact_conflicts_statement_count_check" CHECK (jsonb_array_length("fact_conflicts"."statements") between 2 and 8),
	CONSTRAINT "fact_conflicts_status_check" CHECK ("fact_conflicts"."status" in ('open', 'resolved', 'dismissed')),
	CONSTRAINT "fact_conflicts_severity_check" CHECK ("fact_conflicts"."severity" in ('material', 'minor')),
	CONSTRAINT "fact_conflicts_revision_check" CHECK ("fact_conflicts"."revision" >= 1),
	CONSTRAINT "fact_conflicts_decision_check" CHECK ((
      ("fact_conflicts"."status" = 'open' and "fact_conflicts"."decided_at" is null and "fact_conflicts"."decided_by" is null) or
      ("fact_conflicts"."status" <> 'open' and "fact_conflicts"."decided_at" is not null and "fact_conflicts"."decided_by" is not null)
    ) and (("fact_conflicts"."status" = 'resolved') = ("fact_conflicts"."resolution" is not null)))
);
--> statement-breakpoint
CREATE TABLE "follow_up_question_batches" (
	"brand_id" uuid PRIMARY KEY NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "follow_up_questions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"question_id" text NOT NULL,
	"field_keys" text[] NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"answer_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "follow_up_questions_fields_check" CHECK (cardinality("follow_up_questions"."field_keys") > 0),
	CONSTRAINT "follow_up_questions_revision_check" CHECK ("follow_up_questions"."revision" >= 1),
	CONSTRAINT "follow_up_questions_status_check" CHECK (("follow_up_questions"."status" = 'answered' and "follow_up_questions"."answer_revision" is not null)
        or ("follow_up_questions"."status" in ('open', 'dismissed') and "follow_up_questions"."answer_revision" is null))
);
--> statement-breakpoint
CREATE TABLE "evidence_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"passage_ordinal" integer NOT NULL,
	"run_number" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"review_revision" integer DEFAULT 1 NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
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
	CONSTRAINT "evidence_items_brand_id_unique" UNIQUE("brand_id","id"),
	CONSTRAINT "evidence_items_status_check" CHECK ("evidence_items"."status" in ('proposed', 'confirmed', 'rejected')),
	CONSTRAINT "evidence_items_review_revision_check" CHECK ("evidence_items"."review_revision" >= 1),
	CONSTRAINT "evidence_items_validity_check" CHECK ("evidence_items"."valid_to" >= "evidence_items"."valid_from"),
	CONSTRAINT "evidence_items_confidence_check" CHECK ("evidence_items"."confidence" between 0 and 1)
);
--> statement-breakpoint
CREATE TABLE "evidence_review_log" (
	"brand_id" uuid NOT NULL,
	"evidence_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"status" text NOT NULL,
	"reviewed_by" text NOT NULL,
	"reviewed_at" timestamp with time zone NOT NULL,
	"condition_decision" text,
	"confirmation" jsonb,
	CONSTRAINT "evidence_review_log_brand_id_evidence_id_revision_pk" PRIMARY KEY("brand_id","evidence_id","revision"),
	CONSTRAINT "evidence_review_log_condition_decision_check" CHECK ("evidence_review_log"."condition_decision" in ('keep', 'dismiss'))
);
--> statement-breakpoint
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
	"warning" text,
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
	CONSTRAINT "ingestion_jobs_step_check" CHECK ("ingestion_jobs"."step" in ('parse_document', 'screen_passages', 'classify_source', 'extract_evidence', 'describe_photo'))
);
--> statement-breakpoint
CREATE TABLE "ingestion_step_results" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"brand_id" uuid NOT NULL,
	"provenance" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_ingestion_batches" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activity_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"settlement_failures" integer DEFAULT 0 NOT NULL,
	"next_settlement_at" timestamp with time zone,
	CONSTRAINT "pending_ingestion_batches_brand_id_unique" UNIQUE("brand_id")
);
--> statement-breakpoint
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
CREATE TABLE "source_classifications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"classification" jsonb NOT NULL,
	CONSTRAINT "source_classifications_revision_unique" UNIQUE("brand_id","file_id","revision")
);
--> statement-breakpoint
CREATE TABLE "source_passages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ordinal" integer NOT NULL,
	"run_number" integer DEFAULT 1 NOT NULL,
	"retired" boolean DEFAULT false NOT NULL,
	"text" text NOT NULL,
	"locator" jsonb NOT NULL,
	"language" text NOT NULL,
	"instruction_like" boolean,
	CONSTRAINT "source_passages_run_ordinal_unique" UNIQUE("brand_id","file_id","revision","run_number","ordinal"),
	CONSTRAINT "source_passages_ordinal_check" CHECK ("source_passages"."ordinal" >= 1)
);
--> statement-breakpoint
CREATE TABLE "source_usage_decision_log" (
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"source_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"decision" text NOT NULL,
	"rights_confirmed" boolean NOT NULL,
	"people_present" boolean,
	"people_consent" text,
	"reuse" text,
	"avoid" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "source_usage_decision_log_pk" PRIMARY KEY("brand_id","file_id","source_revision","revision")
);
--> statement-breakpoint
CREATE TABLE "source_usage_decisions" (
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"source_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"decision" text NOT NULL,
	"rights_confirmed" boolean NOT NULL,
	"people_present" boolean,
	"people_consent" text,
	"reuse" text,
	"avoid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_usage_decisions_pk" PRIMARY KEY("brand_id","file_id","source_revision"),
	CONSTRAINT "source_usage_decisions_revision_check" CHECK ("source_usage_decisions"."revision" >= 1),
	CONSTRAINT "source_usage_decisions_decision_check" CHECK ("source_usage_decisions"."decision" in ('use_in_posts', 'reference_only', 'do_not_use')),
	CONSTRAINT "source_usage_decisions_consent_check" CHECK ("source_usage_decisions"."people_consent" in ('yes', 'no', 'unknown')),
	CONSTRAINT "source_usage_decisions_post_use_check" CHECK ("source_usage_decisions"."decision" <> 'use_in_posts' or (
        "source_usage_decisions"."rights_confirmed"
        and "source_usage_decisions"."people_consent" is distinct from 'unknown'
        and ("source_usage_decisions"."people_present" is not true or "source_usage_decisions"."people_consent" is not distinct from 'yes')
      ))
);
--> statement-breakpoint
CREATE TABLE "source_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"current_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_files_brand_id_unique" UNIQUE("brand_id","id"),
	CONSTRAINT "source_files_kind_check" CHECK ("source_files"."kind" in ('document', 'photo', 'note')),
	CONSTRAINT "source_files_current_revision_check" CHECK ("source_files"."current_revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "source_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"original_filename" text,
	"mime_type" text,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"upload_key" text,
	"s3_key" text,
	"processing_state" text NOT NULL,
	"replacement_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_revisions_upload_key_unique" UNIQUE("upload_key"),
	CONSTRAINT "source_revisions_s3_key_unique" UNIQUE("s3_key"),
	CONSTRAINT "source_revisions_brand_file_revision_unique" UNIQUE("brand_id","file_id","revision"),
	CONSTRAINT "source_revisions_revision_check" CHECK ("source_revisions"."revision" >= 1),
	CONSTRAINT "source_revisions_size_check" CHECK ("source_revisions"."size_bytes" between 1 and 20971520),
	CONSTRAINT "source_revisions_sha256_check" CHECK ("source_revisions"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "source_revisions_storage_check" CHECK ((
        "source_revisions"."s3_key" is not null and "source_revisions"."upload_key" is distinct from "source_revisions"."s3_key"
        and "source_revisions"."original_filename" is not null and "source_revisions"."replacement_text" is null
        and (
          ("source_revisions"."processing_state" = 'abandoned' and "source_revisions"."mime_type" is null)
          or ("source_revisions"."upload_key" is not null and (
            ("source_revisions"."processing_state" = 'pending' and "source_revisions"."mime_type" is null)
            or ("source_revisions"."processing_state" = 'stored' and "source_revisions"."mime_type" is not null)
          ))
        )
      ) or (
        "source_revisions"."upload_key" is null and "source_revisions"."s3_key" is null and "source_revisions"."original_filename" is null
        and "source_revisions"."replacement_text" is not null and "source_revisions"."processing_state" = 'stored'
        and "source_revisions"."mime_type" is not null and "source_revisions"."mime_type" = 'text/plain'
      ))
);
--> statement-breakpoint
CREATE TABLE "answer_analyses" (
	"brand_id" uuid NOT NULL,
	"question_id" text NOT NULL,
	"answer_revision" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"statements" jsonb NOT NULL,
	"claims" jsonb NOT NULL,
	"gaps" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_analyses_brand_id_question_id_answer_revision_pk" PRIMARY KEY("brand_id","question_id","answer_revision"),
	CONSTRAINT "answer_analyses_operation_unique" UNIQUE("operation_id")
);
--> statement-breakpoint
CREATE TABLE "strategy_suggestion_batches" (
	"brand_id" uuid NOT NULL,
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"targets" jsonb NOT NULL,
	"gaps" jsonb NOT NULL,
	"sources" jsonb NOT NULL,
	CONSTRAINT "strategy_suggestion_batches_brand_operation_unique" UNIQUE("brand_id","operation_id")
);
--> statement-breakpoint
CREATE TABLE "strategy_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"question_id" text NOT NULL,
	"field_key" text NOT NULL,
	"answer_revision" integer NOT NULL,
	"text" text NOT NULL,
	"sources" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"stale" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strategy_suggestions_operation_field_unique" UNIQUE("operation_id","field_key"),
	CONSTRAINT "strategy_suggestions_revision_check" CHECK ("strategy_suggestions"."answer_revision" >= 0),
	CONSTRAINT "strategy_suggestions_status_check" CHECK ("strategy_suggestions"."status" in ('open', 'accepted', 'dismissed'))
);
--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" DROP CONSTRAINT "ai_operation_diagnostics_kind_check";--> statement-breakpoint
ALTER TABLE "fact_revisions" DROP CONSTRAINT "fact_revisions_source_check";--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD COLUMN "source_locator" jsonb;--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD COLUMN "support_level" text DEFAULT 'stated' NOT NULL;--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD COLUMN "linked_fields" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD COLUMN "needs_recheck" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "facts" ADD COLUMN "evidence_id" uuid;--> statement-breakpoint
ALTER TABLE "facts" ADD COLUMN "current_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- Facts saved before this migration point at their latest revision.
UPDATE "facts" SET "current_revision" = latest.revision
FROM (SELECT "fact_id", max("revision") AS revision FROM "fact_revisions" GROUP BY "fact_id") AS latest
WHERE latest."fact_id" = "facts"."id";--> statement-breakpoint
ALTER TABLE "conflict_detection_cursors" ADD CONSTRAINT "conflict_detection_cursors_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fact_conflicts" ADD CONSTRAINT "fact_conflicts_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_question_batches" ADD CONSTRAINT "follow_up_question_batches_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_questions" ADD CONSTRAINT "follow_up_questions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_questions" ADD CONSTRAINT "follow_up_questions_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_questions" ADD CONSTRAINT "follow_up_questions_answer_fk" FOREIGN KEY ("brand_id","question_id","answer_revision") REFERENCES "public"."strategy_answer_revisions"("brand_id","question_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_passage_fk" FOREIGN KEY ("brand_id","file_id","revision","run_number","passage_ordinal") REFERENCES "public"."source_passages"("brand_id","file_id","revision","run_number","ordinal") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_review_log" ADD CONSTRAINT "evidence_review_log_item_fk" FOREIGN KEY ("brand_id","evidence_id") REFERENCES "public"."evidence_items"("brand_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_revision_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."source_revisions"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_step_results" ADD CONSTRAINT "ingestion_step_results_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_ingestion_batches" ADD CONSTRAINT "pending_ingestion_batches_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "photo_descriptions" ADD CONSTRAINT "photo_descriptions_job_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."ingestion_jobs"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "photo_descriptions" ADD CONSTRAINT "photo_descriptions_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_classifications" ADD CONSTRAINT "source_classifications_job_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."ingestion_jobs"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_passages" ADD CONSTRAINT "source_passages_job_fk" FOREIGN KEY ("brand_id","file_id","revision") REFERENCES "public"."ingestion_jobs"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_usage_decision_log" ADD CONSTRAINT "source_usage_decision_log_decision_fk" FOREIGN KEY ("brand_id","file_id","source_revision") REFERENCES "public"."source_usage_decisions"("brand_id","file_id","source_revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_usage_decisions" ADD CONSTRAINT "source_usage_decisions_brand_file_revision_fk" FOREIGN KEY ("brand_id","file_id","source_revision") REFERENCES "public"."source_revisions"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_files" ADD CONSTRAINT "source_files_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_revisions" ADD CONSTRAINT "source_revisions_brand_file_fk" FOREIGN KEY ("brand_id","file_id") REFERENCES "public"."source_files"("brand_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer_analyses" ADD CONSTRAINT "answer_analyses_answer_fk" FOREIGN KEY ("brand_id","question_id","answer_revision") REFERENCES "public"."strategy_answer_revisions"("brand_id","question_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer_analyses" ADD CONSTRAINT "answer_analyses_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_suggestion_batches" ADD CONSTRAINT "strategy_suggestion_batches_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_suggestions" ADD CONSTRAINT "strategy_suggestions_batch_fk" FOREIGN KEY ("brand_id","operation_id") REFERENCES "public"."strategy_suggestion_batches"("brand_id","operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fact_conflicts_brand_status_idx" ON "fact_conflicts" USING btree ("brand_id","status");--> statement-breakpoint
CREATE INDEX "follow_up_questions_brand_status_idx" ON "follow_up_questions" USING btree ("brand_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "evidence_items_revision_idx" ON "evidence_items" USING btree ("brand_id","file_id","revision","passage_ordinal");--> statement-breakpoint
CREATE INDEX "evidence_items_brand_status_id_idx" ON "evidence_items" USING btree ("brand_id","status","id");--> statement-breakpoint
CREATE INDEX "source_files_brand_archive_idx" ON "source_files" USING btree ("brand_id","archived","created_at","id");--> statement-breakpoint
CREATE INDEX "source_revisions_upload_cleanup_idx" ON "source_revisions" USING btree ("updated_at","id") WHERE "source_revisions"."processing_state" in ('pending', 'abandoned') and "source_revisions"."upload_key" is not null;--> statement-breakpoint
CREATE INDEX "strategy_suggestions_brand_created_idx" ON "strategy_suggestions" USING btree ("brand_id","created_at","id");--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_evidence_fk" FOREIGN KEY ("brand_id","evidence_id") REFERENCES "public"."evidence_items"("brand_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fact_revisions_brand_source_revision_idx" ON "fact_revisions" USING btree ("brand_id",("source_locator"->>'source_revision_id'));--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_brand_evidence_unique" UNIQUE("brand_id","evidence_id");--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" ADD CONSTRAINT "ai_operation_diagnostics_kind_check" CHECK ("ai_operation_diagnostics"."kind" in ('ai_failed', 'invalid_output', 'invalid_content', 'dropped_evidence'));--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD CONSTRAINT "fact_revisions_support_level_check" CHECK ("fact_revisions"."support_level" in ('documented', 'stated', 'aspirational'));--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD CONSTRAINT "fact_revisions_source_check" CHECK (("fact_revisions"."source" = 'user_statement' and "fact_revisions"."source_locator" is null) or ("fact_revisions"."source" = 'evidence' and "fact_revisions"."source_locator" is not null));--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_current_revision_check" CHECK ("facts"."current_revision" >= 1);--> statement-breakpoint
CREATE VIEW "public"."current_facts" AS (select f.id, f.brand_id, f.evidence_id, r.revision, r.status, r.statement, r.type,
  r.source, r.source_locator, r.public_use, r.condition, r.valid_from, r.valid_to,
  r.support_level, r.linked_fields, r.needs_recheck, f.created_at, r.created_at as updated_at
  from "facts" f
  join "fact_revisions" r
    on r.fact_id = f.id and r.brand_id = f.brand_id and r.revision = f.current_revision);
--> statement-breakpoint
CREATE FUNCTION reject_history_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable history', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER fact_revisions_immutable
BEFORE UPDATE OR DELETE ON fact_revisions
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER fact_revisions_no_truncate
BEFORE TRUNCATE ON fact_revisions
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER source_usage_decision_log_immutable
BEFORE UPDATE OR DELETE ON source_usage_decision_log
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER source_usage_decision_log_no_truncate
BEFORE TRUNCATE ON source_usage_decision_log
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER evidence_review_log_immutable
BEFORE UPDATE OR DELETE ON evidence_review_log
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER evidence_review_log_no_truncate
BEFORE TRUNCATE ON evidence_review_log
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
