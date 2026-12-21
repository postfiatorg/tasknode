-- No cursor exists until the first configured poll. Keep the activation
-- boundary even when reconciling transactions which committed out of order.
CREATE TABLE deathmarch_cursors (
  manager_account_id text PRIMARY KEY REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  live_since timestamptz NOT NULL DEFAULT now(),
  scanned_until timestamptz NOT NULL DEFAULT now(),
  reconciled_at timestamptz NOT NULL DEFAULT now()
);

-- One destination. Preserve receipts across manager changes and event pruning.
-- No rendered content, wallet, handle or Discord credentials are persisted.
CREATE TABLE deathmarch_deliveries (
  event_id text PRIMARY KEY,
  event_key bytea NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'unknown', 'rejected')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  sent_at timestamptz
);

CREATE INDEX deathmarch_pending ON deathmarch_deliveries (next_attempt_at, event_id)
  WHERE status = 'pending';
