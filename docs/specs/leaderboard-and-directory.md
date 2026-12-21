# Leaderboard & Directory

[HYBRID · Task Node v2](../../superstructure/leaderboard-and-directory/component.toml)

## Where this lives in the app

`#directory` shows ranked operators. `#blacklist` opens restrictions. The shell can also display an account reinstatement card. [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`src/features/directory/DirectoryView.jsx#DirectoryView`](../../src/features/directory/DirectoryView.jsx) · [`src/features/directory/BlacklistView.jsx#BlacklistView`](../../src/features/directory/BlacklistView.jsx)

## What users can do

Both views offer validator filtering and sortable column headers. L1 adds Find operator (handle or display name), a sort menu and Link validator. Sorting keeps the composite rank. Rows link to profiles when `hasPublicProfile` is true. [`src/features/directory/DirectoryView.jsx#DirectoryView`](../../src/features/directory/DirectoryView.jsx) · [`src/features/directory/DirectoryView.jsx#sortOperators`](../../src/features/directory/DirectoryView.jsx) · [`src/features/directory/DirectoryView.jsx#OperatorRow`](../../src/features/directory/DirectoryView.jsx)

The default score is **3 × network tasks + personal tasks + earned PFT / 25,000 + alignment**. The server can override the weights. Missing alignment contributes zero. The alignment window defaults to 30 days. [`server/repositories/directory-leaderboard.js#directoryLeaderboardScore`](../../server/repositories/directory-leaderboard.js) · [`server/repositories/directory-leaderboard.js#DIRECTORY_LEADERBOARD_RANK_FORMULA`](../../server/repositories/directory-leaderboard.js) · [`server/repositories/alignment-score.js#ALIGNMENT_WINDOW_DAYS`](../../server/repositories/alignment-score.js)

## How it fits together (data layer, APIs & dependencies)

Ranking groups rewarded projections by account and joins alignment. Qualifying projections exclude fixtures and require a positive reward, events, a transaction hash and a CID. The browser displays the default weights. [`server/repositories/directory-leaderboard.js#queryDirectoryLeaderboardRows`](../../server/repositories/directory-leaderboard.js) · [`server/repositories/task-projection-integrity.js#canonicalRewardedTaskProjectionSql`](../../server/repositories/task-projection-integrity.js) · [`src/features/directory/DirectoryView.jsx#DirectoryView`](../../src/features/directory/DirectoryView.jsx)

A new blacklist entry sets reinstatement eligibility 24 hours after creation. The worker offers an unpaid task to eligible waiting cases. Members can submit evidence. [`server/db/migrations/164_blacklist_reinstatement.sql#reinstatement_cases`](../../server/db/migrations/164_blacklist_reinstatement.sql) · [`server/reinstatement.js#issue`](../../server/reinstatement.js) · [`server/reinstatement.js#contributorAction`](../../server/reinstatement.js)

Account cases use `/api/me/reinstatement`. Operator overrides require three approvals and exclude self-override. [`server/reinstatement-routes.js#handleReinstatementRoute`](../../server/reinstatement-routes.js) · [`server/reinstatement-routes.js#overrideAction`](../../server/reinstatement-routes.js)

## Network scope

The browser fetches `/api/directory/leaderboard` without a chain parameter. The query aggregates qualifying work across networks. [`src/features/directory/DirectoryView.jsx#DirectoryView`](../../src/features/directory/DirectoryView.jsx) · [`server/directory-routes.js#handleDirectoryRoute`](../../server/directory-routes.js) · [`server/repositories/directory-leaderboard.js#queryDirectoryLeaderboardRows`](../../server/repositories/directory-leaderboard.js)

## Migrations & Verification tests

### Migrations

- [`006_task_projections.sql`](../../server/db/migrations/006_task_projections.sql)
- [`019_profile_daily_airdrop.sql`](../../server/db/migrations/019_profile_daily_airdrop.sql)
- [`021_profile_public_snapshots.sql`](../../server/db/migrations/021_profile_public_snapshots.sql)
- [`053_recommended_connections.sql`](../../server/db/migrations/053_recommended_connections.sql)
- [`164_blacklist_reinstatement.sql`](../../server/db/migrations/164_blacklist_reinstatement.sql)

### Verification tests

- [`scripts/directory-leaderboard-smoke.mjs`](../../scripts/directory-leaderboard-smoke.mjs)
- [`scripts/directory-rewarded-tasks-smoke.mjs`](../../scripts/directory-rewarded-tasks-smoke.mjs)
- [`scripts/reinstatement-smoke.mjs`](../../scripts/reinstatement-smoke.mjs)
