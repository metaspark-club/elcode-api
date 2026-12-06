CREATE TABLE "post_caption_rewrites" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"caption_revision" integer NOT NULL,
	"field_role" text NOT NULL,
	"current_text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_caption_rewrites_operation_unique" UNIQUE("operation_id"),
	CONSTRAINT "post_caption_rewrites_field_role_check" CHECK ("post_caption_rewrites"."field_role" in ('hook', 'cta'))
);
--> statement-breakpoint
ALTER TABLE "post_caption_revisions" ADD COLUMN "fact_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "post_caption_rewrites" ADD CONSTRAINT "post_caption_rewrites_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_caption_rewrites" ADD CONSTRAINT "post_caption_rewrites_post_fk" FOREIGN KEY ("post_id","brand_id") REFERENCES "public"."posts"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_caption_rewrites_post_index" ON "post_caption_rewrites" USING btree ("brand_id","post_id","created_at");