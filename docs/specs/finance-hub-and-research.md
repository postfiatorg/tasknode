# Finance Hub & Validator Research

[LIVE · Task Node v2](../../superstructure/finance-hub-and-research/component.toml)

## Where this lives in the app

`#finance-hub/<model>/<tab>` opens the embedded viewer for eligible users. For a model without a tab, the viewer hash defaults to `summary`. The shell shows the entry for a nonempty validator binding list, which can include suspended bindings. [`src/features/research/finance-hub-route.js#hasFinanceHubAccess`](../../src/features/research/finance-hub-route.js) · [`src/features/research/finance-hub-route.js#financeHubViewerHash`](../../src/features/research/finance-hub-route.js) · [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`server/app-state.js#appState`](../../server/app-state.js) · [`server/repositories/validator-bindings.js#publicValidatorBindingsByAccount`](../../server/repositories/validator-bindings.js) · [`src/features/research/finance-hub-route.js#financeHubRouteFromAppHash`](../../src/features/research/finance-hub-route.js)

## What users can do

The viewer opens `/api/research/bundles/ga-models/index.html` with embed and theme parameters. The parent checks the sending window and origin, mirrors routes with replaceState and sends navigation and theme changes back. [`src/features/research/finance-hub-route.js#financeHubFrameSrc`](../../src/features/research/finance-hub-route.js) · [`src/features/research/finance-hub-route.js#FINANCE_HUB_BUNDLE_PATH`](../../src/features/research/finance-hub-route.js) · [`src/features/research/FinanceHubView.jsx#FinanceHubView`](../../src/features/research/FinanceHubView.jsx)

Before serving a viewer bundle, the server checks the index tier. The validator tier requires an unrevoked, unsuspended binding. A visible menu entry does not guarantee access. [`server/validator-bundles.js#createValidatorBundleHandler`](../../server/validator-bundles.js) · [`server/index-viewer-routes.js#accountMeetsTier`](../../server/index-viewer-routes.js) · [`server/repositories/validator-bindings.js#hasValidatorBinding`](../../server/repositories/validator-bindings.js)

For an unbound account, Validator settings request a connection and poll its status. The L1 binding route is `/api/validators/connect/complete`. It accepts the validator ID and ML-DSA public key. The separate `/api/validators/bind` route passes a Legacy proof. Research keys use `/api/research/keys`. [`src/features/research/ValidatorSettings.jsx#ValidatorSettings`](../../src/features/research/ValidatorSettings.jsx) · [`server/validator-connect-routes.js#handleValidatorConnectRoute`](../../server/validator-connect-routes.js) · [`server/repositories/validator-connect.js#finishValidatorConnect`](../../server/repositories/validator-connect.js) · [`server/validator-research-routes.js#handleValidatorResearchRoute`](../../server/validator-research-routes.js) · [`server/repositories/validator-bindings.js#bindValidator`](../../server/repositories/validator-bindings.js)

## How it fits together (data layer, APIs & dependencies)

The validator research worker checks access at five-minute intervals. On the first UTC day of the month it attempts monthly rewards when `TASKNODE_VALIDATOR_REWARDS_ENABLED=true`. [`server/validator-research-worker.js#startValidatorResearchWorker`](../../server/validator-research-worker.js)

Campaign Tracker is a terminal route at `/api/terminal/tasknode/campaign-tracker`. It records enrollment, grants, activity, tombstones and audit events. [`server/campaign-tracker-routes.js#handleCampaignTrackerRoute`](../../server/campaign-tracker-routes.js) · [`server/db/migrations/140_campaign_tracker.sql#campaign_tracker_enrollments`](../../server/db/migrations/140_campaign_tracker.sql) · [`server/db/migrations/140_campaign_tracker.sql#campaign_tracker_activity`](../../server/db/migrations/140_campaign_tracker.sql)

## Validator uptime

Feed verification uses two of three ML-DSA-65 observers. The liveness policy uses a 30-day horizon and 9,500 basis points. Outside ramp-in and recovery, fewer than 25 scored days can preserve active Hub access while withholding reward eligibility. [`server/l1-uptime-feed.js#QUORUM_POLICY`](../../server/l1-uptime-feed.js) · [`server/l1-uptime-feed.js#verifyUptimeFeed`](../../server/l1-uptime-feed.js) · [`server/l1-uptime-feed.js#deriveRow`](../../server/l1-uptime-feed.js)

The shared setting `TASKNODE_L1_UPTIME_REWARDS_ENABLED=false` selects `l1-participation-v1` in place of the probe-based `l1-uptime-v1` calculation. [`fly.toml#TASKNODE_L1_UPTIME_REWARDS_ENABLED`](../../fly.toml) · [`server/l1-validator-identity.js#l1RewardEligibility`](../../server/l1-validator-identity.js) · [`server/l1-validator-uptime.js#l1UptimeEnabled`](../../server/l1-validator-uptime.js) · [`server/l1-validator-uptime.js#l1Uptime`](../../server/l1-validator-uptime.js)

With `TASKNODE_L1_UPTIME_FEED_ENFORCED=true`, the signed feed determines credit eligibility. The grant path rechecks it in the transaction. An indeterminate decision, missing row or stale observation blocks new credit. [`server/l1-validator-access.js#l1UptimeFeedConfig`](../../server/l1-validator-access.js) · [`server/l1-validator-access.js#creditFromFeedRow`](../../server/l1-validator-access.js) · [`server/l1-validator-rewards.js#grantL1ValidatorReward`](../../server/l1-validator-rewards.js)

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
