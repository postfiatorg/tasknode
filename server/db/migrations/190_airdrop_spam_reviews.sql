-- One row per spam verdict. A flagged account receives no daily airdrop until
-- the flag is cleared by an appeal, a later check or an operator.
CREATE TABLE airdrop_spam_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('spam','not_spam','unsure')),
  status text NOT NULL CHECK (status IN ('flagged','clear')),
  confidence integer NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT '',
  signals jsonb NOT NULL DEFAULT '{}'::jsonb,
  model text NOT NULL DEFAULT '',
  prompt_digest text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz NOT NULL DEFAULT now(),
  appeal text NOT NULL DEFAULT '',
  appealed_at timestamptz,
  appeal_attempts integer NOT NULL DEFAULT 0,
  appeal_verdict text CHECK (appeal_verdict IN ('accepted','rejected')),
  appeal_reason text NOT NULL DEFAULT '',
  appeal_decided_at timestamptz,
  cleared_at timestamptz,
  cleared_by text NOT NULL DEFAULT '', -- appeal, reviewer, later_check, volume_ended, operator
  cleared_account text NOT NULL DEFAULT ''
);
-- People who may reinstate a flagged account from the leaderboard. One is enough.
CREATE TABLE airdrop_spam_reviewers (
  account_id text PRIMARY KEY REFERENCES app_accounts(account_id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX airdrop_spam_one_flag ON airdrop_spam_reviews(account_id) WHERE status='flagged';
CREATE INDEX airdrop_spam_account ON airdrop_spam_reviews(account_id, created_at DESC);
