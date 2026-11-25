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
ALTER TABLE "follow_up_question_batches" ADD CONSTRAINT "follow_up_question_batches_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_questions" ADD CONSTRAINT "follow_up_questions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_questions" ADD CONSTRAINT "follow_up_questions_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_up_questions" ADD CONSTRAINT "follow_up_questions_answer_fk" FOREIGN KEY ("brand_id","question_id","answer_revision") REFERENCES "public"."strategy_answer_revisions"("brand_id","question_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "follow_up_questions_brand_status_idx" ON "follow_up_questions" USING btree ("brand_id","status");