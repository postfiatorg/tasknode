-- How many times a burn has been recorded as sent for the current claim of an NFT move.
-- 0: none. 1: the first. More: repeats for the same claim after the relay could not find a burn.
-- It lets a definitively refused FIRST burn be told apart from one that was followed by a repeat,
-- so only the former can put the claim back, and lets one repeat at a time take its turn.
ALTER TABLE profile_nft_migrations
  ADD COLUMN IF NOT EXISTS burn_attempts integer NOT NULL DEFAULT 0;
