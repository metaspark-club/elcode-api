CREATE TABLE "ai_operation_usage" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"model" text NOT NULL,
	"requests" integer NOT NULL,
	"unpriced_requests" integer NOT NULL,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cost" numeric(24, 10),
	"currency" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_operation_usage_entry_unique" UNIQUE("operation_id","kind","model"),
	CONSTRAINT "ai_operation_usage_kind_check" CHECK ("ai_operation_usage"."kind" in ('text', 'vision', 'image', 'embedding')),
	CONSTRAINT "ai_operation_usage_requests_check" CHECK ("ai_operation_usage"."requests" >= 1 and "ai_operation_usage"."unpriced_requests" between 0 and "ai_operation_usage"."requests"),
	CONSTRAINT "ai_operation_usage_tokens_check" CHECK (coalesce("ai_operation_usage"."input_tokens", 0) >= 0 and coalesce("ai_operation_usage"."output_tokens", 0) >= 0),
	CONSTRAINT "ai_operation_usage_cost_check" CHECK (("ai_operation_usage"."cost" is null) = ("ai_operation_usage"."currency" is null) and coalesce("ai_operation_usage"."cost", 0) >= 0 and coalesce("ai_operation_usage"."currency", 'AAA') ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "ai_operations" ADD COLUMN "first_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_operations" ADD COLUMN "ai_duration_ms" integer;--> statement-breakpoint
ALTER TABLE "ai_operations" ADD COLUMN "finish_logged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_operation_usage" ADD CONSTRAINT "ai_operation_usage_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_operation_usage" ADD CONSTRAINT "ai_operation_usage_operation_id_brand_id_ai_operations_id_brand_id_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_operation_usage_brand_id_index" ON "ai_operation_usage" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "ai_operations_finish_unlogged_idx" ON "ai_operations" USING btree ("id") WHERE "ai_operations"."finish_logged_at" is null and "ai_operations"."state" in ('succeeded', 'failed', 'cancelled');--> statement-breakpoint
ALTER TABLE "ai_operations" ADD CONSTRAINT "ai_operations_ai_duration_ms_check" CHECK ("ai_operations"."ai_duration_ms" >= 0);