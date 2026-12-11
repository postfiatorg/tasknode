-- Per-account network preference ('legacy' on postfiatd vs 'l1_testnet_1' on postfiat-testnet-1).
-- Every account defaults to 'legacy' unless explicitly toggled or TASKNODE_L1_ONLY=true is set.

CREATE TABLE IF NOT EXISTS account_network_preferences (
  account_id text PRIMARY KEY REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  network_mode text NOT NULL DEFAULT 'legacy' CHECK (network_mode IN ('legacy', 'l1_testnet_1')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS account_network_preferences_mode_idx
  ON account_network_preferences (network_mode)
  WHERE network_mode <> 'legacy';
