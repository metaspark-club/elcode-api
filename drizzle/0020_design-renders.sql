CREATE TYPE "public"."design_render_state" AS ENUM('queued', 'running', 'succeeded', 'failed');
--> statement-breakpoint
CREATE TABLE "design_renders" (
	"version_id" uuid PRIMARY KEY NOT NULL,
	"brand_id" uuid NOT NULL,
	"post_id" uuid NOT NULL,
	"state" "design_render_state" DEFAULT 'queued' NOT NULL,
	"s3_key" text,
	"width" integer,
	"height" integer,
	"sha256" text,
	"failure" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"generation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"dispatch_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "design_renders_attempts_check" CHECK ("design_renders"."attempts" between 0 and 3),
	CONSTRAINT "design_renders_lease_check" CHECK (("design_renders"."state" = 'running') = ("design_renders"."lease_until" is not null)),
	CONSTRAINT "design_renders_failure_check" CHECK ("design_renders"."state" <> 'failed' or "design_renders"."failure" is not null),
	CONSTRAINT "design_renders_output_check" CHECK (("design_renders"."state" = 'succeeded' and "design_renders"."s3_key" is not null and
        "design_renders"."width" is not null and "design_renders"."width" > 0 and
        "design_renders"."height" is not null and "design_renders"."height" > 0 and
        "design_renders"."sha256" is not null and "design_renders"."sha256" ~ '^[0-9a-f]{64}$')
        or ("design_renders"."state" <> 'succeeded' and "design_renders"."s3_key" is null and
          "design_renders"."width" is null and "design_renders"."height" is null and "design_renders"."sha256" is null))
);

--> statement-breakpoint
ALTER TABLE "design_versions" ADD CONSTRAINT "design_versions_brand_post_id_unique" UNIQUE("brand_id","post_id","id");
--> statement-breakpoint
ALTER TABLE "design_renders" ADD CONSTRAINT "design_renders_version_fk" FOREIGN KEY ("brand_id","post_id","version_id") REFERENCES "public"."design_versions"("brand_id","post_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "design_renders_dispatch_idx" ON "design_renders" USING btree ("dispatch_at") WHERE "design_renders"."state" = 'queued';
--> statement-breakpoint
CREATE INDEX "design_renders_lease_idx" ON "design_renders" USING btree ("lease_until") WHERE "design_renders"."state" = 'running';
--> statement-breakpoint
INSERT INTO "design_renders" ("brand_id", "post_id", "version_id")
SELECT "brand_id", "post_id", "id" FROM "design_versions";
