ALTER TABLE "ai_operation_diagnostics" DROP CONSTRAINT "ai_operation_diagnostics_kind_check";--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_operation_diagnostics" ADD CONSTRAINT "ai_operation_diagnostics_kind_check" CHECK ("ai_operation_diagnostics"."kind" in ('ai_failed', 'invalid_output', 'invalid_content', 'dropped_evidence', 'invalid_request'));