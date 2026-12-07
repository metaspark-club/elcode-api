ALTER TABLE "post_caption_revisions" ADD CONSTRAINT "post_caption_revisions_brand_post_id_unique" UNIQUE("brand_id","post_id","id");--> statement-breakpoint
CREATE TABLE "design_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"design_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"document" jsonb NOT NULL,
	"caption_revision_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_versions_design_number_unique" UNIQUE("design_id","number"),
	CONSTRAINT "design_versions_number_check" CHECK ("design_versions"."number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "designs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"caption_revision_id" uuid NOT NULL,
	"document" jsonb NOT NULL,
	"draft_revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "designs_brand_post_unique" UNIQUE("brand_id","post_id"),
	CONSTRAINT "designs_brand_post_id_unique" UNIQUE("brand_id","post_id","id"),
	CONSTRAINT "designs_draft_revision_check" CHECK ("designs"."draft_revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "design_versions" ADD CONSTRAINT "design_versions_design_fk" FOREIGN KEY ("brand_id","post_id","design_id") REFERENCES "public"."designs"("brand_id","post_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_versions" ADD CONSTRAINT "design_versions_caption_revision_fk" FOREIGN KEY ("brand_id","post_id","caption_revision_id") REFERENCES "public"."post_caption_revisions"("brand_id","post_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designs" ADD CONSTRAINT "designs_post_fk" FOREIGN KEY ("post_id","brand_id") REFERENCES "public"."posts"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designs" ADD CONSTRAINT "designs_caption_revision_fk" FOREIGN KEY ("brand_id","post_id","caption_revision_id") REFERENCES "public"."post_caption_revisions"("brand_id","post_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Use the same append-only guard as caption and brief revisions.
CREATE TRIGGER design_versions_immutable
BEFORE UPDATE OR DELETE ON design_versions
FOR EACH ROW EXECUTE FUNCTION reject_history_change();--> statement-breakpoint
CREATE TRIGGER design_versions_no_truncate
BEFORE TRUNCATE ON design_versions
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
