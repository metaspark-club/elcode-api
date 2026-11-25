CREATE TABLE "source_usage_decision_log" (
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"source_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"decision" text NOT NULL,
	"rights_confirmed" boolean NOT NULL,
	"people_present" boolean,
	"people_consent" text,
	"reuse" text,
	"avoid" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "source_usage_decision_log_pk" PRIMARY KEY("brand_id","file_id","source_revision","revision")
);
--> statement-breakpoint
CREATE TABLE "source_usage_decisions" (
	"brand_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"source_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"decision" text NOT NULL,
	"rights_confirmed" boolean NOT NULL,
	"people_present" boolean,
	"people_consent" text,
	"reuse" text,
	"avoid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_usage_decisions_pk" PRIMARY KEY("brand_id","file_id","source_revision"),
	CONSTRAINT "source_usage_decisions_revision_check" CHECK ("source_usage_decisions"."revision" >= 1),
	CONSTRAINT "source_usage_decisions_decision_check" CHECK ("source_usage_decisions"."decision" in ('use_in_posts', 'reference_only', 'do_not_use')),
	CONSTRAINT "source_usage_decisions_consent_check" CHECK ("source_usage_decisions"."people_consent" in ('yes', 'no', 'unknown')),
	CONSTRAINT "source_usage_decisions_post_use_check" CHECK ("source_usage_decisions"."decision" <> 'use_in_posts' or (
        "source_usage_decisions"."rights_confirmed"
        and "source_usage_decisions"."people_consent" is distinct from 'unknown'
        and ("source_usage_decisions"."people_present" is not true or "source_usage_decisions"."people_consent" is not distinct from 'yes')
      ))
);
--> statement-breakpoint
ALTER TABLE "source_usage_decision_log" ADD CONSTRAINT "source_usage_decision_log_decision_fk" FOREIGN KEY ("brand_id","file_id","source_revision") REFERENCES "public"."source_usage_decisions"("brand_id","file_id","source_revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_usage_decisions" ADD CONSTRAINT "source_usage_decisions_brand_file_revision_fk" FOREIGN KEY ("brand_id","file_id","source_revision") REFERENCES "public"."source_revisions"("brand_id","file_id","revision") ON DELETE no action ON UPDATE no action;