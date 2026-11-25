CREATE TABLE "facts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"statement" text NOT NULL,
	"type" text NOT NULL,
	"source" text DEFAULT 'user_statement' NOT NULL,
	"source_locator" jsonb,
	"status" text DEFAULT 'draft' NOT NULL,
	"public_use" text DEFAULT 'internal' NOT NULL,
	"condition" text,
	"valid_from" date,
	"valid_to" date,
	"support_level" text DEFAULT 'stated' NOT NULL,
	"linked_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facts_statement_check" CHECK ("facts"."statement" ~ '[^[:space:]]'),
	CONSTRAINT "facts_type_check" CHECK ("facts"."type" in ('offer', 'number', 'proof', 'policy', 'credential', 'partnership', 'testimonial', 'claim_of_belief', 'date')),
	CONSTRAINT "facts_source_check" CHECK ("facts"."source" = 'user_statement'),
	CONSTRAINT "facts_status_check" CHECK ("facts"."status" in ('draft', 'confirmed')),
	CONSTRAINT "facts_public_use_check" CHECK ("facts"."public_use" in ('yes', 'internal', 'conditional')),
	CONSTRAINT "facts_support_level_check" CHECK ("facts"."support_level" in ('documented', 'stated', 'aspirational')),
	CONSTRAINT "facts_revision_check" CHECK ("facts"."revision" >= 1),
	CONSTRAINT "facts_valid_dates_check" CHECK ("facts"."valid_to" >= "facts"."valid_from"),
	CONSTRAINT "facts_conditional_use_check" CHECK ("facts"."public_use" <> 'conditional' OR ("facts"."condition" IS NOT NULL AND "facts"."condition" ~ '[^[:space:]]'))
);
--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facts_brand_status_id_idx" ON "facts" USING btree ("brand_id","status","id");