CREATE TABLE "strategy_package_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"content" jsonb NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strategy_package_versions_brand_number_unique" UNIQUE("brand_id","number"),
	CONSTRAINT "strategy_package_versions_number_check" CHECK ("strategy_package_versions"."number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "strategy_section_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"section_id" text NOT NULL,
	"answer_revisions" jsonb NOT NULL,
	"with_gaps" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "strategy_section_reviews_section_check" CHECK ("strategy_section_reviews"."section_id" in ('s1', 's2', 's3', 's4', 's5', 's6', 's7'))
);
--> statement-breakpoint
ALTER TABLE "strategy_package_versions" ADD CONSTRAINT "strategy_package_versions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategy_section_reviews" ADD CONSTRAINT "strategy_section_reviews_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "strategy_section_reviews_brand_section_idx" ON "strategy_section_reviews" USING btree ("brand_id","section_id","created_at");
--> statement-breakpoint
CREATE FUNCTION reject_strategy_package_version_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published strategy package versions are immutable' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER strategy_package_versions_immutable
BEFORE UPDATE OR DELETE ON strategy_package_versions
FOR EACH ROW EXECUTE FUNCTION reject_strategy_package_version_change();
--> statement-breakpoint
CREATE TRIGGER strategy_package_versions_no_truncate
BEFORE TRUNCATE ON strategy_package_versions
FOR EACH STATEMENT EXECUTE FUNCTION reject_strategy_package_version_change();
