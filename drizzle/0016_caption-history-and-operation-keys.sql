ALTER TABLE "post_caption_rewrites" ADD CONSTRAINT "post_caption_rewrites_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_caption_runs" ADD CONSTRAINT "post_caption_runs_operation_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Caption revisions are append-only history (FIX-08): approval appends an approved copy, so an
-- approved caption is never changed in place.
CREATE TRIGGER post_caption_revisions_immutable
BEFORE UPDATE OR DELETE ON post_caption_revisions
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER post_caption_revisions_no_truncate
BEFORE TRUNCATE ON post_caption_revisions
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
