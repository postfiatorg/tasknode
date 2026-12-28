-- One FastPay order per coin, for every device, tab and server process of a wallet (FP-1).
-- A validator's vote locks a coin version for one order for good. Two different orders for it split the votes, and
-- then neither can be paid or cancelled. A coin version is never used again, so a row needs no expiry: a coin that
-- was given back has the next version.
CREATE TABLE IF NOT EXISTS l1_fastpay_orders (
  genesis_hash text NOT NULL,
  owner_hash text NOT NULL,          -- sha256 of the owner's public key; the key itself signed the order
  lock_id text NOT NULL CHECK (lock_id ~ '^[0-9a-f]{96}$'),
  operation text NOT NULL CHECK (operation IN ('transfer', 'unwrap')),
  signed_order jsonb NOT NULL,       -- as sent, no key material; the owner's other devices settle it with this
  open_rounds integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (genesis_hash, owner_hash, lock_id)
);

CREATE TABLE IF NOT EXISTS l1_fastpay_coin_orders (
  genesis_hash text NOT NULL,
  owner_hash text NOT NULL,
  coin_id text NOT NULL,
  coin_version bigint NOT NULL,
  lock_id text NOT NULL,
  PRIMARY KEY (genesis_hash, owner_hash, coin_id, coin_version),
  FOREIGN KEY (genesis_hash, owner_hash, lock_id) REFERENCES l1_fastpay_orders ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS l1_fastpay_coin_orders_lock_idx
  ON l1_fastpay_coin_orders (genesis_hash, owner_hash, lock_id);
