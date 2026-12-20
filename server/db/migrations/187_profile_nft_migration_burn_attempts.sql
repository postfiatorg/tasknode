-- Burns recorded as sent for the current claim of an NFT move, and how many of those the old
-- chain definitively refused (refused before sending, or validated with a failure code).
--   burn_attempts 0: none. 1: the first. More: repeats for the same claim.
-- When every recorded attempt was definitively refused and no burn was seen validated, nothing
-- was destroyed and nothing can be, so the claim is put back. While any attempt is outstanding or
-- its outcome unknown, the claim stays fixed.
ALTER TABLE profile_nft_migrations
  ADD COLUMN IF NOT EXISTS burn_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE profile_nft_migrations
  ADD COLUMN IF NOT EXISTS burn_refusals integer NOT NULL DEFAULT 0;

-- Moves already owed when this column arrives had one burn recorded as sent, outcome unknown here.
UPDATE profile_nft_migrations
   SET burn_attempts = 1
 WHERE status IN ('burn_submitted', 'minting')
   AND burn_attempts = 0;
