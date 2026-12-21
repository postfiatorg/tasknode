# PostgreSQL, Runtime Store & IPFS

[LIVE · Task Node v2](../../superstructure/postgres-and-runtime-store/component.toml)

## Where this lives in the app

Settings → Data controls exposes account data actions. Help → System Status displays database flags. [`src/features/settings/AppDialogs.jsx#SettingsModal`](../../src/features/settings/AppDialogs.jsx) · [`src/features/settings/DataSettings.jsx#DataSettings`](../../src/features/settings/DataSettings.jsx) · [`src/features/docs/DocsView.jsx#SystemStatusPage`](../../src/features/docs/DocsView.jsx)

## What users can do

On a changed draft, the PostgreSQL writer increments the revision and updates the current row in place, inserting one if absent. The row stores title and body as text. It is not a history of past drafts. [`server/repositories/context.js#saveContextDocument`](../../server/repositories/context.js)

Raw CIDv1 pin and fetch default to 1 MiB and cap numeric size limits at 16 MiB. Fetch compares the block with its expected CID. A matching CID establishes content integrity without providing confidentiality. [`server/context-ipfs-raw.js#pinRawCidv1BlockImpl`](../../server/context-ipfs-raw.js) · [`server/context-ipfs-raw.js#fetchRawCidv1BlockImpl`](../../server/context-ipfs-raw.js) · [`server/context-ipfs-raw.js#verifyRawCidv1Block`](../../server/context-ipfs-raw.js) · [`server/context-ipfs-raw.js#MAX_HARD_BLOCK_BYTES`](../../server/context-ipfs-raw.js)

## How it fits together (data layer, APIs & dependencies)

### Schema and authority

Migrations track filenames in `tasknode_schema_migrations`. Normal migrations run in transactions. Files starting with `-- migrate:autocommit` run as steps split at `-- migrate:next`. [`server/db/migrate.js#migrateDatabase`](../../server/db/migrate.js) · [`server/db/migrate.js#applyOnlineMigration`](../../server/db/migrate.js)

The release command runs migrations. In release mode database startup checks the applied names against discovered files. [`fly.toml#release_command`](../../fly.toml) · [`fly.toml#TASKNODE_MIGRATIONS`](../../fly.toml) · [`server/db/migrate.js#prepareDatabase`](../../server/db/migrate.js)

The runtime authority module checks durable adapters and coordinates legacy imports. The compatibility store writes a temporary file, syncs and renames it. [`server/repositories/runtime-authority.js#assertDurableRuntimeAuthority`](../../server/repositories/runtime-authority.js) · [`server/repositories/runtime-authority.js#migrateLegacyRuntimeAuthority`](../../server/repositories/runtime-authority.js) · [`server/runtime-store-state.js#saveState`](../../server/runtime-store-state.js)

### Retention

Deleted chat and transient job retention default to 30 days. Observability defaults to 90. The memory-profile group starts the retention worker. [`server/data-retention.js#retentionSchedule`](../../server/data-retention.js) · [`server/background-workers.js#startMemoryProfileWorkers`](../../server/background-workers.js)

The financial cutoff defaults to 2,555 days (about seven years). It covers deleted-account ledger entries and wallet initiation grants, archived billing accounts and account deletion audits. [`server/data-retention.js#retentionSchedule`](../../server/data-retention.js) · [`server/data-retention.js#retentionRules`](../../server/data-retention.js)

## IPFS replication

Replication jobs distinguish CID, payload class, source and source reference. The worker can pin and verify retrieval through a clean gateway. [`server/db/migrations/054_ipfs_replication_jobs.sql#ipfs_replication_jobs`](../../server/db/migrations/054_ipfs_replication_jobs.sql) · [`server/ipfs-replication-worker.js#processIpfsReplicationJob`](../../server/ipfs-replication-worker.js) · [`server/ipfs-replication-worker.js#verifyCidOnCleanGateway`](../../server/ipfs-replication-worker.js)

## Migrations & Verification tests

### Migrations

- [`054_ipfs_replication_jobs.sql`](../../server/db/migrations/054_ipfs_replication_jobs.sql)
- [`113_auth_sessions.sql`](../../server/db/migrations/113_auth_sessions.sql)
- [`114_auth_challenges.sql`](../../server/db/migrations/114_auth_challenges.sql)
- [`116_runtime_state_migrations.sql`](../../server/db/migrations/116_runtime_state_migrations.sql)
- [`119_app_accounts.sql`](../../server/db/migrations/119_app_accounts.sql)

### Verification tests

- [`scripts/runtime-store-smoke.mjs`](../../scripts/runtime-store-smoke.mjs)
- [`scripts/data-retention-smoke.mjs`](../../scripts/data-retention-smoke.mjs)
- [`scripts/db-connection-loss-smoke.mjs`](../../scripts/db-connection-loss-smoke.mjs)
- [`server/context-ipfs-raw.test.mjs`](../../server/context-ipfs-raw.test.mjs)
- [`scripts/ipfs-replication-postgres-smoke.mjs`](../../scripts/ipfs-replication-postgres-smoke.mjs)
- [`scripts/ipfs-replication-smoke.mjs`](../../scripts/ipfs-replication-smoke.mjs)
