# Hive, Hive Chat & Governance

[LIVE · Task Node v2](../../superstructure/hive-and-governance/component.toml)

## Where this lives in the app

`#hive` shows Wanted and Shipped project work. The registry adds `#hive-chat`, `#hive-brain` and `#hive-governance`. [`src/features/hive/HiveView.jsx#HiveIndex`](../../src/features/hive/HiveView.jsx) · [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx)

## What users can do

Group chat supports public reading, channel selection, messages and read markers. Posting uses a signed-in member’s messaging identity. The relay fetches kind 1 Nostr events tagged with the root. [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx) · [`server/hive-group-routes.js#handleHiveGroupRoute`](../../server/hive-group-routes.js) · [`server/hive-group-relay.js#fetchHiveRelayEvents`](../../server/hive-group-relay.js)

Hive Brain loads the Board Manager transcript at `/api/hive/bm-feed`. Run and harvest data use separate Brain routes. [`src/features/hive/HiveBrainView.jsx#HiveBrainView`](../../src/features/hive/HiveBrainView.jsx) · [`server/bm-transcript-routes.js#handleBmFeedRoute`](../../server/bm-transcript-routes.js) · [`server/hive-brain-routes.js#handleHiveBrainRoute`](../../server/hive-brain-routes.js)

## How it fits together (data layer, APIs & dependencies)

Board Manager acquires leases, starts runs and records action results. Board secretary packets and periodic Hive reports have separate workers. [`server/repositories/board-manager.js#claimBoardManagerLease`](../../server/repositories/board-manager.js) · [`server/repositories/board-manager.js#recordBoardManagerActionResult`](../../server/repositories/board-manager.js) · [`server/hive-board-secretary-worker.js#runHiveBoardSecretaryOnce`](../../server/hive-board-secretary-worker.js) · [`server/hive-reports-worker.js#generateHiveReport`](../../server/hive-reports-worker.js)

Governance separates quotes, run creation, stop and reverification. The automatic mention trigger checks founder access. The dual-host path compares eight GPU ranks across two four-B200 hosts. [`server/hive-governance-runs-routes.js#handleHiveGovernanceRunsRoute`](../../server/hive-governance-runs-routes.js) · [`server/hive-governance-mention-trigger.js#maybeStartGovernanceRunFromHiveMention`](../../server/hive-governance-mention-trigger.js)

## v2 Quantum-Resistant Chain Status & Known Gaps

The worker reconciles run resources. Governance anchor verification checks L1 transaction evidence separately from replay results. [`server/hive-governance-vast-worker.js#reconcileGovernanceVastRun`](../../server/hive-governance-vast-worker.js) · [`server/hive-governance-runtime.js#createGovernanceAnchorVerifier`](../../server/hive-governance-runtime.js)

## Migrations & Verification tests

### Migrations

- [`029_hive_network_projects.sql`](../../server/db/migrations/029_hive_network_projects.sql)
- [`033_board_manager_v0.sql`](../../server/db/migrations/033_board_manager_v0.sql)
- [`043_board_manager_secretary_packets.sql`](../../server/db/migrations/043_board_manager_secretary_packets.sql)
- [`079_hive_reports.sql`](../../server/db/migrations/079_hive_reports.sql)
- [`139_hive_group_chat.sql`](../../server/db/migrations/139_hive_group_chat.sql)
- [`168_hive_governance_sessions.sql`](../../server/db/migrations/168_hive_governance_sessions.sql)
- [`173_hive_governance_vast_runs.sql`](../../server/db/migrations/173_hive_governance_vast_runs.sql)
- [`174_hive_governance_run_turns.sql`](../../server/db/migrations/174_hive_governance_run_turns.sql)
- [`179_hive_writer_policy.sql`](../../server/db/migrations/179_hive_writer_policy.sql)

### Verification tests

- [`scripts/hive-governance.test.mjs`](../../scripts/hive-governance.test.mjs)
- [`scripts/hive-governance-vast.test.mjs`](../../scripts/hive-governance-vast.test.mjs)
- [`scripts/hive-relay-boundaries.test.mjs`](../../scripts/hive-relay-boundaries.test.mjs)
- [`scripts/hive-board-secretary-smoke.mjs`](../../scripts/hive-board-secretary-smoke.mjs)
- [`scripts/hive-reports-smoke.mjs`](../../scripts/hive-reports-smoke.mjs)
- [`scripts/board-manager-secretary-packet-smoke.mjs`](../../scripts/board-manager-secretary-packet-smoke.mjs)
- [`server/l1/wave-b-context-gov-security.test.mjs`](../../server/l1/wave-b-context-gov-security.test.mjs)
