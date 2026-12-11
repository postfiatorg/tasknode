-- Historical IPFS v4 -> postfiat.message.v1 (X-Wing + ML-DSA-87 + Manifest + pf.ptr v5)
-- migration checkpoints and post-anchor legacy unpin audit trail.

CREATE TABLE IF NOT EXISTS account_history_port_checkpoints (
  port_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'pinned', 'anchored', 'unpinned', 'failed')),
  chain_id text NOT NULL DEFAULT 'postfiat-testnet-1',
  source_wallet text NOT NULL DEFAULT '',
  target_l1_address text NOT NULL,
  item_count integer NOT NULL DEFAULT 0,
  ported_context_count integer NOT NULL DEFAULT 0,
  ported_task_count integer NOT NULL DEFAULT 0,
  ported_doc_count integer NOT NULL DEFAULT 0,
  manifest_cid text NOT NULL DEFAULT '',
  chunk_cids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  legacy_cids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  unpinned_cids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  pointer_v5_memo_hex text NOT NULL DEFAULT '',
  provenance_hash text NOT NULL DEFAULT '',
  anchor_tx_hash text NOT NULL DEFAULT '',
  error_code text NOT NULL DEFAULT '',
  error_message text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS account_history_port_checkpoints_account_created_idx
  ON account_history_port_checkpoints (account_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS account_history_port_checkpoints_idempotent_idx
  ON account_history_port_checkpoints (account_id, provenance_hash)
  WHERE status IN ('pinned', 'anchored', 'unpinned') AND provenance_hash <> '';
