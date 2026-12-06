CREATE TABLE "post_caption_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"brief_revision" integer NOT NULL,
	"text" text NOT NULL,
	"approved" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_caption_revisions_post_revision_unique" UNIQUE("post_id","revision"),
	CONSTRAINT "post_caption_revisions_revision_check" CHECK ("post_caption_revisions"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "post_caption_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"brief_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_caption_runs_operation_unique" UNIQUE("operation_id")
);
--> statement-breakpoint
ALTER TABLE "post_caption_revisions" ADD CONSTRAINT "post_caption_revisions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_caption_revisions" ADD CONSTRAINT "post_caption_revisions_post_fk" FOREIGN KEY ("post_id","brand_id") REFERENCES "public"."posts"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_caption_runs" ADD CONSTRAINT "post_caption_runs_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_caption_runs" ADD CONSTRAINT "post_caption_runs_post_fk" FOREIGN KEY ("post_id","brand_id") REFERENCES "public"."posts"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_caption_runs_post_index" ON "post_caption_runs" USING btree ("brand_id","post_id","created_at");