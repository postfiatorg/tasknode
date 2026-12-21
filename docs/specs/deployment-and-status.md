# Deployment & System Status

[LIVE · Task Node v2](../../superstructure/deployment-and-status/component.toml)

## Where this lives in the app

Help defaults to System Status at `#help/system-status-home`. Refresh reads `/api/system/status`. [`src/features/docs/DocsView.jsx#DEFAULT_DOC`](../../src/features/docs/DocsView.jsx) · [`src/features/docs/DocsView.jsx#SystemStatusPage`](../../src/features/docs/DocsView.jsx)

## What users can do

Public responses contain overall health, generation time, database flags and aggregate counts. Operators can receive detailed worker and cost data. Snapshots reuse a promise for up to 15 seconds. [`server/system-status.js#publicHealth`](../../server/system-status.js) · [`server/system-status.js#handleSystemStatusRoute`](../../server/system-status.js) · [`server/system-status.js#systemStatusSnapshot`](../../server/system-status.js)

## How it fits together (data layer, APIs & dependencies)

### Web and workers

The container build creates separate web and worker targets. The release command runs database migrations. The web service uses port 8080 with a minimum running count of two. [`Dockerfile#web-runtime`](../../Dockerfile) · [`Dockerfile#worker-runtime`](../../Dockerfile) · [`fly.toml#release_command`](../../fly.toml) · [`fly.toml#internal_port`](../../fly.toml) · [`fly.toml#min_machines_running`](../../fly.toml)

The nine split worker roles are pftl, taskgen, task-review, context-rewrite, hive, memory-profile, airdrop, nft-renderer and validator-research. [`fly.toml#processes`](../../fly.toml) · [`server/background-workers.js#startBackgroundWorkers`](../../server/background-workers.js)

`/health` and `/api/health` can return 200 while the database is waiting. API startup gating runs separately. `/api/readiness` invokes the readiness check. [`server/index.js#server`](../../server/index.js) · [`server/index.js#routeApi`](../../server/index.js)

### Catalog checks

The component-manifests CI job runs the checker and ownership suites with full history. Ownership checks enumerate tracked paths. [`.github/workflows/ci.yml#component-manifests`](../../.github/workflows/ci.yml) · [`scripts/component_ownership.py#ownership_errors`](../../scripts/component_ownership.py)

## v2 Quantum-Resistant Chain Status & Known Gaps

The checked-in configuration keeps the PFTL cache worker enabled and disables L1 uptime rewards. [`fly.toml#PFTL_CACHE_WORKER_ENABLED`](../../fly.toml) · [`fly.toml#TASKNODE_L1_UPTIME_REWARDS_ENABLED`](../../fly.toml)

## Migrations & Verification tests

### Migrations

- [`055_user_observability_events.sql`](../../server/db/migrations/055_user_observability_events.sql)
- [`112_api_rate_limit_buckets.sql`](../../server/db/migrations/112_api_rate_limit_buckets.sql)
- [`116_runtime_state_migrations.sql`](../../server/db/migrations/116_runtime_state_migrations.sql)

### Verification tests

- [`scripts/runtime-role-boundary-smoke.mjs`](../../scripts/runtime-role-boundary-smoke.mjs)
- [`scripts/system-status-smoke.mjs`](../../scripts/system-status-smoke.mjs)
- [`scripts/user-observability-smoke.mjs`](../../scripts/user-observability-smoke.mjs)
- [`scripts/test-check-superstructure.py`](../../scripts/test-check-superstructure.py)
- [`scripts/test-component-ownership.py`](../../scripts/test-component-ownership.py)
