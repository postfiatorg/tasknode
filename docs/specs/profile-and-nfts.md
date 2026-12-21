# Profile, Daily Airdrop & Portrait NFTs

[HYBRID · Task Node v2](../../superstructure/profile-and-nfts/component.toml)

## Where this lives in the app

`#profile` opens the account profile. An in-app hash change to `#profile?account=<id>` selects a member. On initial load or refresh the shell rewrites that hash to `#profile`, dropping the selection. [`src/app/app-shell-shared.jsx#memberProfileAccountIdFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/app/app-shell-shared.jsx#writeViewLocation`](../../src/app/app-shell-shared.jsx) · [`src/app/App.jsx#App`](../../src/app/App.jsx)

## What users can do

Profile routes cover handle changes, visibility, public snapshot regeneration, Daily Airdrop and reward history. Alignment averages eligible completed runs’ retention scores over a default 30-day window. [`server/profile-routes.js#handleProfileRoute`](../../server/profile-routes.js) · [`server/repositories/alignment-score.js#alignmentByAccountSql`](../../server/repositories/alignment-score.js) · [`server/repositories/alignment-score.js#ALIGNMENT_WINDOW_DAYS`](../../server/repositories/alignment-score.js)

Portrait generation, selection and minting are separate actions. `/api/profile/nfts` builds its gallery from stored Legacy NFTs and available migration records. It supplies no paginated L1 inventory. [`server/profile-routes.js#handleProfileRoute`](../../server/profile-routes.js) · [`server/l1/dual-chain-nfts.js#buildDualChainProfileNftsView`](../../server/l1/dual-chain-nfts.js)

## How it fits together (data layer, APIs & dependencies)

Daily issuance tracks submission and reconciliation separately. L1 accounts and L1-only mode select FastPay. Issuing through that path requires a driver. [`server/profile-daily-airdrop-issuance.js#issueLatestDailyAirdrop`](../../server/profile-daily-airdrop-issuance.js) · [`server/profile-daily-airdrop-issuance.js#reconcileDailyAirdropIssuance`](../../server/profile-daily-airdrop-issuance.js) · [`server/l1/fastpay-daily-airdrop.js#shouldUseDailyAirdropFastPay`](../../server/l1/fastpay-daily-airdrop.js) · [`server/l1/fastpay-daily-airdrop.js#issueDailyAirdropViaFastPay`](../../server/l1/fastpay-daily-airdrop.js) · [`server/profile-daily-airdrop-issuance.js#claimDailyAirdropIssuanceForPublish`](../../server/profile-daily-airdrop-issuance.js)

The payment guard blocks held runs and requires reconciliation when submission evidence exists. For `submitting` or `submit_unknown`, reconcile before retrying. A Legacy cache miss cannot clear an unknown submission. [`server/profile-daily-airdrop-guard.js#assertDailyAirdropPaymentAllowed`](../../server/profile-daily-airdrop-guard.js) · [`server/profile-daily-airdrop-issuance.js#nextDebtAction`](../../server/profile-daily-airdrop-issuance.js) · [`server/profile-daily-airdrop-issuance.js#reconcileDailyAirdropIssuance`](../../server/profile-daily-airdrop-issuance.js)

The renderer processes queued jobs. Face preferences and manual usage have separate tables. [`server/profile-nft-render-worker.js#runProfileNftRenderWorkerOnce`](../../server/profile-nft-render-worker.js) · [`server/db/migrations/177_profile_nft_face_preferences.sql#profile_nft_face_preferences`](../../server/db/migrations/177_profile_nft_face_preferences.sql) · [`server/db/migrations/178_profile_nft_generation_limits.sql#profile_nft_manual_usage`](../../server/db/migrations/178_profile_nft_generation_limits.sql)

## NFT migration

The migration dialog posts to `/api/profile/nft/migrate`. Migration records include Legacy burn evidence. The migrator checks the old token and owner against the burn proof, then checks L1 ownership, issuer and metadata for delivery. [`src/features/profile/NftMigrationDialog.jsx#postMigrate`](../../src/features/profile/NftMigrationDialog.jsx) · [`server/db/migrations/176_profile_nft_migrations.sql#profile_nft_migrations`](../../server/db/migrations/176_profile_nft_migrations.sql) · [`server/l1/nft-burn-migrator.js#validateOldBurnProof`](../../server/l1/nft-burn-migrator.js) · [`server/l1/nft-burn-migrator.js#l1NftInfoMismatch`](../../server/l1/nft-burn-migrator.js) · [`src/features/profile/NftMigrationDialog.jsx#NftMigrationDialog`](../../src/features/profile/NftMigrationDialog.jsx)

New moves require `NFT_MIGRATION_OPEN=true`. The relay has a separate `NFT_MIGRATION_ENABLED=true` gate. The profile flow pins the signed claim to IPFS and checks its CID before offering the irreversible Legacy burn. [`server/profile-nft-migrate.js#profileNftMigrate`](../../server/profile-nft-migrate.js) · [`server/profile-nft-migrate.js#pinClaim`](../../server/profile-nft-migrate.js) · [`server/l1/nft-migration-relay.js#nftMigrationRelaySettings`](../../server/l1/nft-migration-relay.js)

The migrator looks up a submitted burn on resume. The file ledger retains permanent `used_nft_serials` entries to prevent reminting a used serial, even after an L1 burn. [`server/l1/nft-burn-migrator.js#createBurnFirstNftMigrator`](../../server/l1/nft-burn-migrator.js) · [`server/l1/nft-burn-migrator.js#FileMigrationLedgerStore`](../../server/l1/nft-burn-migrator.js)

The official policy permits transfer, disables issuer burn and sets the transfer fee to zero. Carryover manifests use a separate owner-map validation path. [`server/l1/nft-burn-migrator.js#assertOfficialCollectionPolicy`](../../server/l1/nft-burn-migrator.js) · [`server/l1/nft-carryover.js#validateOwnerMap`](../../server/l1/nft-carryover.js) · [`server/l1/nft-carryover.js#buildCarryoverManifest`](../../server/l1/nft-carryover.js)

## Migrations & Verification tests

### Migrations

- [`018_profile_nfts.sql`](../../server/db/migrations/018_profile_nfts.sql)
- [`019_profile_daily_airdrop.sql`](../../server/db/migrations/019_profile_daily_airdrop.sql)
- [`020_profile_daily_airdrop_issuance.sql`](../../server/db/migrations/020_profile_daily_airdrop_issuance.sql)
- [`021_profile_public_snapshots.sql`](../../server/db/migrations/021_profile_public_snapshots.sql)
- [`053_recommended_connections.sql`](../../server/db/migrations/053_recommended_connections.sql)
- [`095_profile_nft_daily_awards.sql`](../../server/db/migrations/095_profile_nft_daily_awards.sql)
- [`106_profile_nft_render_jobs.sql`](../../server/db/migrations/106_profile_nft_render_jobs.sql)
- [`176_profile_nft_migrations.sql`](../../server/db/migrations/176_profile_nft_migrations.sql)
- [`177_profile_nft_face_preferences.sql`](../../server/db/migrations/177_profile_nft_face_preferences.sql)
- [`178_profile_nft_generation_limits.sql`](../../server/db/migrations/178_profile_nft_generation_limits.sql)

### Verification tests

- [`scripts/profile-nft-flow-smoke.mjs`](../../scripts/profile-nft-flow-smoke.mjs)
- [`server/profile-nft-migrate.test.mjs`](../../server/profile-nft-migrate.test.mjs)
- [`server/l1/nft-migration-option-d.test.mjs`](../../server/l1/nft-migration-option-d.test.mjs)
- [`server/l1/wave-c-zoz-nft-migration.test.mjs`](../../server/l1/wave-c-zoz-nft-migration.test.mjs)
- [`scripts/airdrop-payment-guard.test.mjs`](../../scripts/airdrop-payment-guard.test.mjs)
- [`scripts/profile-daily-airdrop-worker-smoke.mjs`](../../scripts/profile-daily-airdrop-worker-smoke.mjs)
- [`scripts/profile-daily-airdrop-issuance-smoke.mjs`](../../scripts/profile-daily-airdrop-issuance-smoke.mjs)
