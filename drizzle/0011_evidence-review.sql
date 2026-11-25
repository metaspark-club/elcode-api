CREATE TABLE "evidence_review_log" (
	"brand_id" uuid NOT NULL,
	"evidence_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"status" text NOT NULL,
	"reviewed_by" text NOT NULL,
	"reviewed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "evidence_review_log_brand_id_evidence_id_revision_pk" PRIMARY KEY("brand_id","evidence_id","revision")
);
--> statement-breakpoint
ALTER TABLE "evidence_items" DROP CONSTRAINT "evidence_items_passage_fk";--> statement-breakpoint
ALTER TABLE "source_passages" DROP CONSTRAINT "source_passages_ordinal_unique";--> statement-breakpoint
ALTER TABLE "facts" DROP CONSTRAINT "facts_source_check";--> statement-breakpoint
ALTER TABLE "evidence_items" DROP CONSTRAINT "evidence_items_status_check";--> statement-breakpoint
ALTER TABLE "facts" ADD COLUMN "evidence_id" uuid;--> statement-breakpoint
ALTER TABLE "facts" ADD COLUMN "needs_recheck" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD COLUMN "run_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD COLUMN "review_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_passages" ADD COLUMN "run_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_passages" ADD COLUMN "retired" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_brand_id_unique" UNIQUE("brand_id","id");--> statement-breakpoint
ALTER TABLE "evidence_review_log" ADD CONSTRAINT "evidence_review_log_item_fk" FOREIGN KEY ("brand_id","evidence_id") REFERENCES "public"."evidence_items"("brand_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_evidence_fk" FOREIGN KEY ("brand_id","evidence_id") REFERENCES "public"."evidence_items"("brand_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_passages" ADD CONSTRAINT "source_passages_run_ordinal_unique" UNIQUE("brand_id","file_id","revision","run_number","ordinal");--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_passage_fk" FOREIGN KEY ("brand_id","file_id","revision","run_number","passage_ordinal") REFERENCES "public"."source_passages"("brand_id","file_id","revision","run_number","ordinal") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facts_brand_source_revision_idx" ON "facts" USING btree ("brand_id",("source_locator"->>'source_revision_id'));--> statement-breakpoint
CREATE INDEX "evidence_items_brand_status_id_idx" ON "evidence_items" USING btree ("brand_id","status","id");--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_brand_evidence_unique" UNIQUE("brand_id","evidence_id");--> statement-breakpoint
ALTER TABLE "facts" ADD CONSTRAINT "facts_source_check" CHECK ((
      ("facts"."source" = 'user_statement' and "facts"."evidence_id" is null)
      or ("facts"."source" = 'evidence' and "facts"."evidence_id" is not null and "facts"."source_locator" is not null)
    ));--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_review_revision_check" CHECK ("evidence_items"."review_revision" >= 1);--> statement-breakpoint
ALTER TABLE "evidence_items" ADD CONSTRAINT "evidence_items_status_check" CHECK ("evidence_items"."status" in ('proposed', 'confirmed', 'rejected'));