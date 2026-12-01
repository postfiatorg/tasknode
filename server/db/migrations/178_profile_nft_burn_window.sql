-- Ledger range in which the signed old-chain burn could have been accepted.
ALTER TABLE profile_nft_migrations
  ADD COLUMN burn_from_ledger bigint,
  ADD COLUMN burn_through_ledger bigint;
