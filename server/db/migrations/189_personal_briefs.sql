-- A row opts an account into briefing and doubles as its durable work queue.
CREATE TABLE IF NOT EXISTS personal_briefs (
  account_id text PRIMARY KEY REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  brief jsonb, corrections text NOT NULL DEFAULT '', made_at timestamptz,
  due_at timestamptz NOT NULL DEFAULT now(), turns integer NOT NULL DEFAULT 0,
  generation bigint NOT NULL DEFAULT 0, lease_until timestamptz, failures integer NOT NULL DEFAULT 0,
  source_count integer NOT NULL DEFAULT 0, cost_usd numeric(12,6) NOT NULL DEFAULT 0,
  allow_deep boolean NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS personal_briefs_due ON personal_briefs(due_at);
CREATE OR REPLACE FUNCTION personal_brief_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id text;
BEGIN
  IF TG_OP = 'DELETE' THEN owner_id := OLD.account_id; ELSE owner_id := NEW.account_id; END IF;
  IF TG_TABLE_NAME = 'chat_memory_entries' AND TG_OP = 'INSERT' THEN
    UPDATE personal_briefs SET
      turns = turns + (NEW.kind = 'turn_memory')::int,
      due_at = least(due_at, CASE WHEN turns + (NEW.kind = 'turn_memory')::int >= 10
        THEN now() ELSE coalesce(made_at + interval '6 hours', now()) END)
    WHERE account_id = owner_id;
  ELSE
    -- Reject in-flight results from before an edit or deletion.
    UPDATE personal_briefs SET brief = NULL, generation = generation + 1,
      due_at = now(), failures = 0,
      allow_deep = allow_deep AND NOT (TG_TABLE_NAME = 'chat_memory_entries' AND TG_OP = 'DELETE')
    WHERE account_id = owner_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER brief_memory_change AFTER INSERT OR DELETE ON chat_memory_entries
  FOR EACH ROW EXECUTE FUNCTION personal_brief_changed();
CREATE TRIGGER brief_document_change AFTER INSERT OR UPDATE OR DELETE ON context_documents
  FOR EACH ROW EXECUTE FUNCTION personal_brief_changed();
