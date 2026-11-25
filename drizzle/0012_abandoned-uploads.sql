ALTER TABLE "source_revisions" DROP CONSTRAINT "source_revisions_storage_check";--> statement-breakpoint
CREATE INDEX "source_revisions_upload_cleanup_idx" ON "source_revisions" USING btree ("updated_at","id") WHERE "source_revisions"."processing_state" in ('pending', 'abandoned') and "source_revisions"."upload_key" is not null;--> statement-breakpoint
ALTER TABLE "source_revisions" ADD CONSTRAINT "source_revisions_storage_check" CHECK ((
        "source_revisions"."s3_key" is not null and "source_revisions"."upload_key" is distinct from "source_revisions"."s3_key"
        and "source_revisions"."original_filename" is not null and "source_revisions"."replacement_text" is null
        and (
          ("source_revisions"."processing_state" = 'abandoned' and "source_revisions"."mime_type" is null)
          or ("source_revisions"."upload_key" is not null and (
            ("source_revisions"."processing_state" = 'pending' and "source_revisions"."mime_type" is null)
            or ("source_revisions"."processing_state" = 'stored' and "source_revisions"."mime_type" is not null)
          ))
        )
      ) or (
        "source_revisions"."upload_key" is null and "source_revisions"."s3_key" is null and "source_revisions"."original_filename" is null
        and "source_revisions"."replacement_text" is not null and "source_revisions"."processing_state" = 'stored'
        and "source_revisions"."mime_type" is not null and "source_revisions"."mime_type" = 'text/plain'
      ));