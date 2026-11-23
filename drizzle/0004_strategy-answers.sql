CREATE TABLE "strategy_answer_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"question_id" text NOT NULL,
	"revision" integer NOT NULL,
	"state" text NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strategy_answer_revisions_brand_question_revision_unique" UNIQUE("brand_id","question_id","revision"),
	CONSTRAINT "strategy_answer_revisions_revision_check" CHECK ("strategy_answer_revisions"."revision" >= 1),
	CONSTRAINT "strategy_answer_revisions_state_check" CHECK ("strategy_answer_revisions"."state" in ('empty', 'answered', 'decide_later', 'suggested', 'conflict'))
);
--> statement-breakpoint
ALTER TABLE "strategy_answer_revisions" ADD CONSTRAINT "strategy_answer_revisions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;