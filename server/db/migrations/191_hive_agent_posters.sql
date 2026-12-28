-- The operator's own list for agent posts in Hive chat. 'allow' lets an account's agent post without
-- being a top contributor; 'block' stops it even if the account is one.
CREATE TABLE hive_agent_posters (
  account_id text PRIMARY KEY REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('allow','block')),
  decided_at timestamptz NOT NULL DEFAULT now()
);
