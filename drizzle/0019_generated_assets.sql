CREATE TABLE "generated_assets" (
	"brand_id" uuid NOT NULL,
	"asset_id" text NOT NULL,
	"s3_key" text NOT NULL,
	"width" bigint NOT NULL,
	"height" bigint NOT NULL,
	"model" text NOT NULL,
	"model_version" text NOT NULL,
	"seed" bigint NOT NULL,
	"operation_id" uuid NOT NULL,
	CONSTRAINT "generated_assets_brand_id_asset_id_pk" PRIMARY KEY("brand_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "post_design_runs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "post_design_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"caption_revision_id" uuid NOT NULL,
	CONSTRAINT "post_design_runs_operation_unique" UNIQUE("operation_id")
);
--> statement-breakpoint
ALTER TABLE "generated_assets" ADD CONSTRAINT "generated_assets_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_design_runs" ADD CONSTRAINT "post_design_runs_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_design_runs" ADD CONSTRAINT "post_design_runs_caption_revision_fk" FOREIGN KEY ("brand_id","post_id","caption_revision_id") REFERENCES "public"."post_caption_revisions"("brand_id","post_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_design_runs_post_index" ON "post_design_runs" USING btree ("brand_id","post_id","id");
