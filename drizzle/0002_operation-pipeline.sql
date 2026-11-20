CREATE TABLE "ai_operation_diagnostics" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"details" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_operation_diagnostics_kind_check" CHECK ("ai_operation_diagnostics"."kind" in ('ai_failed', 'invalid_output', 'invalid_content'))
);
--> statement-breakpoint
ALTER TABLE "ai_operations" ADD COLUMN "step" text;--> statement-breakpoint
ALTER TABLE "brands" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" ADD CONSTRAINT "ai_operation_diagnostics_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" ADD CONSTRAINT "ai_operation_diagnostics_operation_id_brand_id_ai_operations_id_brand_id_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_operation_diagnostics_brand_id_index" ON "ai_operation_diagnostics" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "ai_operation_diagnostics_operation_id_index" ON "ai_operation_diagnostics" USING btree ("operation_id");--> statement-breakpoint
ALTER TABLE "ai_operations" ADD CONSTRAINT "ai_operations_step_check" CHECK ("ai_operations"."step" in ('submitted', 'checking', 'accepting'));--> statement-breakpoint
ALTER TABLE "brands" ADD CONSTRAINT "brands_revision_check" CHECK ("brands"."revision" >= 1);