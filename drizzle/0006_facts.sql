CREATE TABLE "fact_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"fact_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"status" text NOT NULL,
	"statement" text NOT NULL,
	"type" text NOT NULL,
	"source" text DEFAULT 'user_statement' NOT NULL,
	"public_use" text NOT NULL,
	"condition" text,
	"valid_from" date,
	"valid_to" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fact_revisions_fact_revision_unique" UNIQUE("fact_id","revision"),
	CONSTRAINT "fact_revisions_revision_check" CHECK ("fact_revisions"."revision" >= 1),
	CONSTRAINT "fact_revisions_status_check" CHECK ("fact_revisions"."status" in ('unconfirmed', 'confirmed', 'retired')),
	CONSTRAINT "fact_revisions_type_check" CHECK ("fact_revisions"."type" in ('offer', 'number', 'proof', 'policy', 'credential', 'partnership', 'testimonial', 'claim_of_belief', 'date')),
	CONSTRAINT "fact_revisions_source_check" CHECK ("fact_revisions"."source" in ('user_statement')),
	CONSTRAINT "fact_revisions_public_use_check" CHECK ("fact_revisions"."public_use" in ('yes', 'internal', 'conditional')),
	CONSTRAINT "fact_revisions_condition_check" CHECK (("fact_revisions"."public_use" = 'conditional') = ("fact_revisions"."condition" is not null)),
	CONSTRAINT "fact_revisions_dates_check" CHECK ("fact_revisions"."valid_from" is null or "fact_revisions"."valid_to" is null or "fact_revisions"."valid_from" <= "fact_revisions"."valid_to")
);
--> statement-breakpoint
CREATE TABLE "facts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facts_id_brand_unique" UNIQUE("id","brand_id")
);
--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD CONSTRAINT "fact_revisions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fact_revisions" ADD CONSTRAINT "fact_revisions_fact_brand_fk" FOREIGN KEY ("fact_id","brand_id") REFERENCES "public"."facts"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fact_revisions_brand_fact_idx" ON "fact_revisions" USING btree ("brand_id","fact_id","revision");