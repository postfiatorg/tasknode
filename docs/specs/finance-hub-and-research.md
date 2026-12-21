# Finance Hub & Validator Research

[LIVE · Task Node v2](../../superstructure/finance-hub-and-research/component.toml)

## Where this lives in the app

`#finance-hub/<model>/<tab>` opens the embedded research viewer. A model without a tab defaults to `summary`. Access in the shell depends on validator bindings. [`src/features/research/finance-hub-route.js#hasFinanceHubAccess`](../../src/features/research/finance-hub-route.js) · [`src/features/research/finance-hub-route.js#financeHubViewerHash`](../../src/features/research/finance-hub-route.js) · [`src/app/App.jsx#App`](../../src/app/App.jsx)

## What users can do

The viewer opens `/api/research/bundles/ga-models/index.html` with embed and theme parameters. The parent checks the sending window and origin, mirrors routes with replaceState and sends navigation and theme changes back. [`src/features/research/finance-hub-route.js#financeHubFrameSrc`](../../src/features/research/finance-hub-route.js) · [`src/features/research/finance-hub-route.js#FINANCE_HUB_BUNDLE_PATH`](../../src/features/research/finance-hub-route.js) · [`src/features/research/FinanceHubView.jsx#FinanceHubView`](../../src/features/research/FinanceHubView.jsx)

Validator settings use challenge and binding operations. Research keys have a separate endpoint. The index viewer has catalog, unlock and exchange routes. [`server/validator-research-routes.js#handleValidatorResearchRoute`](../../server/validator-research-routes.js) · [`server/index-viewer-routes.js#handleIndexViewerRoute`](../../server/index-viewer-routes.js)

## How it fits together (data layer, APIs & dependencies)

The validator research worker checks access on a five-minute interval. Monthly rewards have their own switch and run on the first UTC day of the month. [`server/validator-research-worker.js#startValidatorResearchWorker`](../../server/validator-research-worker.js)

Campaign Tracker is a terminal route at `/api/terminal/tasknode/campaign-tracker`. It records enrollment, grants, activity, tombstones and audit events. [`server/campaign-tracker-routes.js#handleCampaignTrackerRoute`](../../server/campaign-tracker-routes.js) · [`server/db/migrations/140_campaign_tracker.sql#campaign_tracker_enrollments`](../../server/db/migrations/140_campaign_tracker.sql) · [`server/db/migrations/140_campaign_tracker.sql#campaign_tracker_activity`](../../server/db/migrations/140_campaign_tracker.sql)

## v2 Quantum-Resistant Chain Status & Known Gaps

Feed verification uses two of three ML-DSA-65 observers. The liveness policy uses a 30-day horizon and 9,500 basis points. Outside ramp-in and recovery, fewer than 25 scored days can preserve active Hub access while withholding reward eligibility. [`server/l1-uptime-feed.js#QUORUM_POLICY`](../../server/l1-uptime-feed.js) · [`server/l1-uptime-feed.js#verifyUptimeFeed`](../../server/l1-uptime-feed.js) · [`server/l1-uptime-feed.js#deriveRow`](../../server/l1-uptime-feed.js)

The checked-in web configuration disables L1 uptime rewards. [`fly.toml#TASKNODE_L1_UPTIME_REWARDS_ENABLED`](../../fly.toml)

## Migrations & Verification tests

### Migrations

- [`140_campaign_tracker.sql`](../../server/db/migrations/140_campaign_tracker.sql)
- [`149_index_viewer.sql`](../../server/db/migrations/149_index_viewer.sql)
- [`152_validator_research.sql`](../../server/db/migrations/152_validator_research.sql)
- [`153_validator_bundles.sql`](../../server/db/migrations/153_validator_bundles.sql)
- [`156_l1_validator_bindings.sql`](../../server/db/migrations/156_l1_validator_bindings.sql)
- [`157_l1_validator_reward_grants.sql`](../../server/db/migrations/157_l1_validator_reward_grants.sql)
- [`159_validator_bundle_files.sql`](../../server/db/migrations/159_validator_bundle_files.sql)
- [`171_l1_validator_access.sql`](../../server/db/migrations/171_l1_validator_access.sql)
- [`172_l1_uptime_feed_state.sql`](../../server/db/migrations/172_l1_uptime_feed_state.sql)

### Verification tests

- [`scripts/validator-research-smoke.mjs`](../../scripts/validator-research-smoke.mjs)
- [`scripts/l1-uptime-feed.test.mjs`](../../scripts/l1-uptime-feed.test.mjs)
- [`scripts/l1-uptime-rewards.test.mjs`](../../scripts/l1-uptime-rewards.test.mjs)
- [`scripts/l1-validator-access.test.mjs`](../../scripts/l1-validator-access.test.mjs)
- [`scripts/validator-encrypted-bundle.test.mjs`](../../scripts/validator-encrypted-bundle.test.mjs)
- [`scripts/campaign-tracker-contract-smoke.mjs`](../../scripts/campaign-tracker-contract-smoke.mjs)
- [`scripts/finance-hub-route-smoke.mjs`](../../scripts/finance-hub-route-smoke.mjs)
- [`scripts/index-viewer-smoke.mjs`](../../scripts/index-viewer-smoke.mjs)
