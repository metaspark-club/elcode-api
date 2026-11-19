CREATE TABLE "ai_operations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"type" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"request_id" text NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"input_hash" text NOT NULL,
	"ai_operation_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"deadline_at" timestamp with time zone NOT NULL,
	"failure_code" text,
	"failure_reason" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_operations_request_id_unique" UNIQUE("request_id"),
	CONSTRAINT "ai_operations_id_brand_id_unique" UNIQUE("id","brand_id"),
	CONSTRAINT "ai_operations_state_check" CHECK ("ai_operations"."state" in ('queued', 'running', 'succeeded', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "ai_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"state" text DEFAULT 'available' NOT NULL,
	"output" jsonb NOT NULL,
	"provenance" jsonb NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_proposals_state_check" CHECK ("ai_proposals"."state" in ('available', 'applied', 'rejected', 'stale'))
);
--> statement-breakpoint
CREATE TABLE "ai_input_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"input" jsonb NOT NULL,
	"depends_on" jsonb NOT NULL,
	"input_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_input_snapshots_id_brand_id_unique" UNIQUE("id","brand_id")
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"brand_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"dispatch_sequence" bigint GENERATED ALWAYS AS IDENTITY (sequence name "outbox_events_dispatch_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"dispatched_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_events_dispatch_sequence_unique" UNIQUE("dispatch_sequence"),
	CONSTRAINT "outbox_events_state_check" CHECK ("outbox_events"."state" in ('pending', 'dispatched'))
);
--> statement-breakpoint
CREATE TABLE "brands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brands_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "ai_operations" ADD CONSTRAINT "ai_operations_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_operations" ADD CONSTRAINT "ai_operations_snapshot_id_brand_id_ai_input_snapshots_id_brand_id_fk" FOREIGN KEY ("snapshot_id","brand_id") REFERENCES "public"."ai_input_snapshots"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_proposals" ADD CONSTRAINT "ai_proposals_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_proposals" ADD CONSTRAINT "ai_proposals_operation_id_brand_id_ai_operations_id_brand_id_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_input_snapshots" ADD CONSTRAINT "ai_input_snapshots_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_operation_id_brand_id_ai_operations_id_brand_id_fk" FOREIGN KEY ("operation_id","brand_id") REFERENCES "public"."ai_operations"("id","brand_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_operations_brand_id_index" ON "ai_operations" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "ai_operations_state_index" ON "ai_operations" USING btree ("state");--> statement-breakpoint
CREATE INDEX "ai_proposals_brand_id_index" ON "ai_proposals" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "ai_proposals_operation_id_index" ON "ai_proposals" USING btree ("operation_id");--> statement-breakpoint
CREATE INDEX "ai_proposals_state_index" ON "ai_proposals" USING btree ("state");--> statement-breakpoint
CREATE INDEX "ai_input_snapshots_brand_id_index" ON "ai_input_snapshots" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "outbox_events_brand_id_index" ON "outbox_events" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "outbox_events_operation_id_index" ON "outbox_events" USING btree ("operation_id");--> statement-breakpoint
CREATE INDEX "outbox_pending_sequence_idx" ON "outbox_events" USING btree ("dispatch_sequence") WHERE "outbox_events"."state" = 'pending';