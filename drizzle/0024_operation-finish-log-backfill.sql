-- Custom SQL migration file, put your code below! --
-- Operations that finished before D-49 get no finish log line (MI-059).
UPDATE "ai_operations" SET "finish_logged_at" = coalesce("finished_at", "updated_at") WHERE "state" IN ('succeeded', 'failed', 'cancelled') AND "finish_logged_at" IS NULL;
