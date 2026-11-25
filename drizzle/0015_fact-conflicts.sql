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
CREATE TABLE "pending_ingestion_batches" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activity_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "pending_ingestion_batches_brand_id_unique" UNIQUE("brand_id")
);
--> statement-breakpoint
ALTER TABLE "fact_conflicts" ADD CONSTRAINT "fact_conflicts_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_ingestion_batches" ADD CONSTRAINT "pending_ingestion_batches_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fact_conflicts_brand_status_idx" ON "fact_conflicts" USING btree ("brand_id","status");