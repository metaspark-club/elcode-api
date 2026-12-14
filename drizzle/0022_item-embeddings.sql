CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "item_embeddings" (
	"brand_id" uuid NOT NULL,
	"item_type" text NOT NULL,
	"item_id" uuid NOT NULL,
	"item_revision" integer NOT NULL,
	"input_hash" text NOT NULL,
	"embedding" vector(1024),
	"model" text,
	"pipeline_version" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_embeddings_brand_id_item_type_item_id_pk" PRIMARY KEY("brand_id","item_type","item_id"),
	CONSTRAINT "item_embeddings_item_type_check" CHECK ("item_embeddings"."item_type" in ('fact', 'passage', 'photo_description', 'query')),
	CONSTRAINT "item_embeddings_item_revision_check" CHECK ("item_embeddings"."item_revision" >= 1),
	CONSTRAINT "item_embeddings_provenance_check" CHECK (("item_embeddings"."embedding" is null) = ("item_embeddings"."model" is null) and ("item_embeddings"."embedding" is null) = ("item_embeddings"."pipeline_version" is null))
);
--> statement-breakpoint
ALTER TABLE "item_embeddings" ADD CONSTRAINT "item_embeddings_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "item_embeddings_input_hash_idx" ON "item_embeddings" USING btree ("brand_id","input_hash");