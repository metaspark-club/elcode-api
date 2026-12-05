CREATE TABLE "post_brief_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"package_version_id" uuid NOT NULL,
	"objective_id" text,
	"segment_id" text,
	"pillar_id" text,
	"campaign_id" text,
	"cta_id" text,
	"customer_action" text NOT NULL,
	"prices" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_brief_revisions_post_revision_unique" UNIQUE("post_id","revision"),
	CONSTRAINT "post_brief_revisions_revision_check" CHECK ("post_brief_revisions"."revision" >= 1),
	CONSTRAINT "post_brief_revisions_customer_action_check" CHECK ("post_brief_revisions"."customer_action" in ('book', 'call', 'message', 'visit', 'none')),
	CONSTRAINT "post_brief_revisions_prices_check" CHECK (jsonb_typeof("post_brief_revisions"."prices") = 'array' and jsonb_array_length("post_brief_revisions"."prices") <= 20)
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"name" text NOT NULL,
	"state" text DEFAULT 'drafting' NOT NULL,
	"current_brief_revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "posts_id_brand_unique" UNIQUE("id","brand_id"),
	CONSTRAINT "posts_current_brief_revision_check" CHECK ("posts"."current_brief_revision" >= 1),
	CONSTRAINT "posts_state_check" CHECK ("posts"."state" in ('drafting', 'caption_approved', 'design_editing', 'final_review', 'approved'))
);
--> statement-breakpoint
ALTER TABLE "post_brief_revisions" ADD CONSTRAINT "post_brief_revisions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_brief_revisions" ADD CONSTRAINT "post_brief_revisions_post_fk" FOREIGN KEY ("post_id","brand_id") REFERENCES "public"."posts"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_brief_revisions" ADD CONSTRAINT "post_brief_revisions_package_version_fk" FOREIGN KEY ("package_version_id","brand_id") REFERENCES "public"."strategy_package_versions"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;