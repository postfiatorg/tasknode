-- Operator input is a reviewed JSON object mapping account ID to the approved Nostr key.
-- Pin both. Account signup and key rotation cannot grant a new key admission.
WITH vetted AS (
  SELECT key AS account_id, value AS pubkey FROM jsonb_each_text(:'vetted'::jsonb)
), board AS (
  SELECT bot_pubkey FROM hive_group_channels
  WHERE id='tasknode-hive-v1' AND bot_pubkey=:'board'
), writers AS (
  SELECT bot_pubkey AS pubkey, now()+interval '10 minutes' AS until FROM board
  UNION ALL
  SELECT v.pubkey, least(i.expires_at, now()+interval '10 minutes')
  FROM vetted v
  JOIN account_nostr_identities i ON i.account_id=v.account_id AND i.nostr_pubkey_hex=v.pubkey
  JOIN app_accounts a ON a.account_id=i.account_id AND a.status='active'
  JOIN account_linked_wallets w ON w.account_id=i.account_id AND w.wallet_address=i.source_wallet_address AND w.status='linked'
  WHERE i.status='active' AND i.visibility='public' AND i.expires_at>now()
    AND a.account_json->>'profileDiscoverable'='true' AND a.account_json->>'profileVisibility'='public'
    AND NOT EXISTS (SELECT FROM account_blacklist b WHERE b.status='active'
      AND (b.account_id=v.account_id OR EXISTS (SELECT FROM account_linked_wallets linked
        WHERE linked.account_id=v.account_id AND linked.wallet_address=ANY(b.wallet_addresses))))
)
SELECT jsonb_build_object('board',bot_pubkey,'until',extract(epoch FROM now()+interval '10 minutes')::bigint,
  'authors',(SELECT jsonb_object_agg(pubkey,extract(epoch FROM until)::bigint) FROM writers),
  'roots',(SELECT jsonb_agg(root_event->>'id') FROM hive_group_channels))
FROM board;
