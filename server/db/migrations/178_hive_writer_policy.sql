-- Approval pins both identities. Changing the Nostr key requires a new approval.
CREATE TABLE hive_relay_approvals (
  account_id text PRIMARY KEY,
  pubkey text NOT NULL CHECK (pubkey ~ '^[a-f0-9]{64}$')
);

CREATE VIEW hive_relay_writers AS
SELECT i.account_id, i.nostr_pubkey_hex AS pubkey, i.expires_at,
       approval.account_id IS NOT NULL AS vetted
FROM account_nostr_identities i
JOIN app_accounts a ON a.account_id=i.account_id AND a.status='active'
JOIN account_linked_wallets w ON w.account_id=i.account_id AND w.wallet_address=i.source_wallet_address AND w.status='linked'
LEFT JOIN hive_relay_approvals approval ON approval.account_id=i.account_id AND approval.pubkey=i.nostr_pubkey_hex
WHERE i.status='active' AND i.visibility='public' AND i.expires_at>now()
  AND a.hive_handle IS NOT NULL AND a.hive_handle <> ''
  AND COALESCE(a.account_json->>'profileVisibility','public') <> 'private'
  AND COALESCE(a.account_json->>'profileDiscoverable','true') <> 'false'
  AND NOT EXISTS (SELECT FROM account_blacklist b WHERE b.status='active'
    AND (b.account_id=i.account_id OR EXISTS (SELECT FROM account_linked_wallets linked
      WHERE linked.account_id=i.account_id AND linked.wallet_address=ANY(b.wallet_addresses))));

ALTER TABLE hive_group_messages
  DROP CONSTRAINT hive_group_messages_delivery_state_check,
  ADD CHECK (delivery_state IN ('pending','delivered','failed')),
  ADD COLUMN permanent_rejections integer NOT NULL DEFAULT 0;

-- Earlier receipt counts include timeouts and unavailable leases. Start a fresh rejection streak.
ALTER TABLE hive_relay_publish_results ADD COLUMN permanent_rejections integer NOT NULL DEFAULT 0;

CREATE INDEX hive_group_messages_fair_outbox ON hive_group_messages(channel_id,publish_attempts,next_publish_at,id)
  WHERE delivery_state='pending';
