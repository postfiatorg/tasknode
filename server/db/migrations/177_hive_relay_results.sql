-- Signed payloads stay in hive_group_channels and hive_group_messages.
CREATE TABLE hive_relay_publish_results (
  event_id text NOT NULL,
  relay_url text NOT NULL,
  attempts bigint NOT NULL DEFAULT 1,
  last_result text NOT NULL CHECK (last_result IN ('accepted','rejected','timeout','unavailable')),
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  PRIMARY KEY (event_id, relay_url)
);
