-- Durable Option D postfiatl1v2 (pf<64-hex> + ML-DSA-87) wallet and X-Wing
-- encryption key bootstrap links. Keeps account_linked_wallets (XRPL
-- wallet_address) completely intact and backward compatible.

CREATE TABLE IF NOT EXISTS account_l1_wallets (
  account_id text NOT NULL,
  chain_id text NOT NULL DEFAULT 'postfiat-testnet-1',
  l1_address text NOT NULL CHECK (l1_address ~ '^pf[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'linked' CHECK (status IN ('linked', 'delinked')),
  everyday_pubkey_hex text NOT NULL,
  key_epoch integer NOT NULL DEFAULT 1 CHECK (key_epoch >= 1),
  xwing_pubkey_hex text NOT NULL DEFAULT '',
  xwing_key_id text NOT NULL DEFAULT '',
  xwing_bind_sig_hex text NOT NULL DEFAULT '',
  proof_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  linked_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, chain_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS account_l1_wallets_active_addr_unique_idx
  ON account_l1_wallets (chain_id, l1_address)
  WHERE status = 'linked';

CREATE INDEX IF NOT EXISTS account_l1_wallets_l1_address_idx
  ON account_l1_wallets (l1_address);

CREATE INDEX IF NOT EXISTS account_l1_wallets_xwing_key_id_idx
  ON account_l1_wallets (xwing_key_id)
  WHERE xwing_key_id <> '';
