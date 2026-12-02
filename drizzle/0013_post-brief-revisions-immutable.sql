-- Brief revisions are append-only history (D-33): a caption operation depends on an exact one.
CREATE TRIGGER post_brief_revisions_immutable
BEFORE UPDATE OR DELETE ON post_brief_revisions
FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER post_brief_revisions_no_truncate
BEFORE TRUNCATE ON post_brief_revisions
FOR EACH STATEMENT EXECUTE FUNCTION reject_history_change();
