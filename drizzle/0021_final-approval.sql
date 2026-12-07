CREATE TABLE "post_final_approvals" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "post_final_approvals_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"tags" text[] NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "post_final_approvals" ADD CONSTRAINT "post_final_approvals_version_fk" FOREIGN KEY ("brand_id","post_id","version_id") REFERENCES "public"."design_versions"("brand_id","post_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_final_approvals_post_index" ON "post_final_approvals" USING btree ("brand_id","post_id","id");--> statement-breakpoint
CREATE TRIGGER post_final_approvals_immutable
BEFORE UPDATE OR DELETE ON post_final_approvals
FOR EACH ROW EXECUTE FUNCTION reject_history_change();--> statement-breakpoint
CREATE TRIGGER post_final_approvals_no_truncate
BEFORE TRUNCATE ON post_final_approvals
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
