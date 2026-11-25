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
ALTER TABLE "answer_analyses" ADD CONSTRAINT "answer_analyses_answer_fk" FOREIGN KEY ("brand_id","question_id","answer_revision") REFERENCES "public"."strategy_answer_revisions"("brand_id","question_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer_analyses" ADD CONSTRAINT "answer_analyses_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_suggestion_batches" ADD CONSTRAINT "strategy_suggestion_batches_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_suggestions" ADD CONSTRAINT "strategy_suggestions_batch_fk" FOREIGN KEY ("brand_id","operation_id") REFERENCES "public"."strategy_suggestion_batches"("brand_id","operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "strategy_suggestions_brand_created_idx" ON "strategy_suggestions" USING btree ("brand_id","created_at","id");