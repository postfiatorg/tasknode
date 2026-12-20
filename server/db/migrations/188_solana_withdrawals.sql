-- Never expire a payout claim, including after an ambiguous upstream failure.
CREATE TABLE IF NOT EXISTS solana_withdrawal_claims (
  burn_tx_id text PRIMARY KEY CHECK (burn_tx_id ~ '^[0-9a-f]{96}$'),
  owner_address text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now()
);

-- Two bounded rolling windows per account, serialized by the primary key.
CREATE TABLE IF NOT EXISTS solana_withdrawal_limits (
  account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('create', 'status')),
  attempts timestamptz[] NOT NULL,
  PRIMARY KEY (account_id, kind)
);
