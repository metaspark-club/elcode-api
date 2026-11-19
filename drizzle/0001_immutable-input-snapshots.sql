CREATE FUNCTION reject_ai_input_snapshot_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AI input snapshots are immutable' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER ai_input_snapshots_immutable
BEFORE UPDATE ON ai_input_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_ai_input_snapshot_update();
