CREATE TABLE "source_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"current_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_files_brand_id_unique" UNIQUE("brand_id","id"),
	CONSTRAINT "source_files_kind_check" CHECK ("source_files"."kind" in ('document', 'photo', 'note')),
	CONSTRAINT "source_files_current_revision_check" CHECK ("source_files"."current_revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "source_revisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"original_filename" text,
	"mime_type" text,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"upload_key" text,
	"s3_key" text,
	"processing_state" text NOT NULL,
	"replacement_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_revisions_upload_key_unique" UNIQUE("upload_key"),
	CONSTRAINT "source_revisions_s3_key_unique" UNIQUE("s3_key"),
	CONSTRAINT "source_revisions_brand_file_revision_unique" UNIQUE("brand_id","file_id","revision"),
	CONSTRAINT "source_revisions_revision_check" CHECK ("source_revisions"."revision" >= 1),
	CONSTRAINT "source_revisions_size_check" CHECK ("source_revisions"."size_bytes" between 1 and 20971520),
	CONSTRAINT "source_revisions_sha256_check" CHECK ("source_revisions"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "source_revisions_storage_check" CHECK ((
        "source_revisions"."upload_key" is not null and "source_revisions"."s3_key" is not null and "source_revisions"."upload_key" <> "source_revisions"."s3_key"
        and "source_revisions"."original_filename" is not null and "source_revisions"."replacement_text" is null
        and (("source_revisions"."processing_state" = 'pending' and "source_revisions"."mime_type" is null)
          or ("source_revisions"."processing_state" = 'stored' and "source_revisions"."mime_type" is not null))
      ) or (
        "source_revisions"."upload_key" is null and "source_revisions"."s3_key" is null and "source_revisions"."original_filename" is null
        and "source_revisions"."replacement_text" is not null and "source_revisions"."processing_state" = 'stored'
        and "source_revisions"."mime_type" is not null and "source_revisions"."mime_type" = 'text/plain'
      ))
);
--> statement-breakpoint
ALTER TABLE "source_files" ADD CONSTRAINT "source_files_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_revisions" ADD CONSTRAINT "source_revisions_brand_file_fk" FOREIGN KEY ("brand_id","file_id") REFERENCES "public"."source_files"("brand_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_files_brand_archive_idx" ON "source_files" USING btree ("brand_id","archived","created_at","id");