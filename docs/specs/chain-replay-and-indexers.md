# Chain Gateway, History Port & Replay

[HYBRID · Task Node v2](../../superstructure/chain-replay-and-indexers/component.toml)

## Where this lives in the app

The wallet uses the WebSocket gateway at `/api/l1/rpc` and can read `/api/l1/history`. The disabled L1 gateway returns 404. [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`src/features/wallet/l1/Activity.jsx#useActivity`](../../src/features/wallet/l1/Activity.jsx)

## What users can do

When an L1 wallet is linked and the network switch is idle, the L1 banner offers Port history. The dialog loads status, runs the archive job and accepts anchor evidence for a pinned checkpoint. [`src/app/NetworkModeUi.jsx#NetworkModeBanner`](../../src/app/NetworkModeUi.jsx) · [`src/app/HistoryPortModal.jsx#HistoryPortModal`](../../src/app/HistoryPortModal.jsx)

The archive builder seals and pins records. Account checkpoints retain progress. Optional legacy cleanup checks the anchor, replacement data and references before unpinning. [`server/l1/history-port-archive.js#buildAndPinHistoryArchive`](../../server/l1/history-port-archive.js) · [`server/db/migrations/183_account_history_port_checkpoints.sql#account_history_port_checkpoints`](../../server/db/migrations/183_account_history_port_checkpoints.sql) · [`server/l1/history-port.js#unpinVerifiedLegacyBlobs`](../../server/l1/history-port.js)

## How it fits together (data layer, APIs & dependencies)

### Gateway

The gateway checks RPC methods and payload bounds. `L1_GATEWAY_PARALLEL=true` enables concurrent forwarding. Otherwise it queues forwarding serially. `L1_GATEWAY_COMMITTEE_SIZE` sizes the parallel frame limit. [`server/l1/gateway.js#validateRequest`](../../server/l1/gateway.js) · [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js)

For HTTP requests, the enabled L1 gateway tries the public NAVCoin profile handler before session authentication. PQ routes accept a terminal bearer token. Cookie-authenticated requests other than GET and HEAD require a matching origin. Bearer authentication does not require a browser origin. [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`server/l1/navcoin-profile.js#createProfileHandler`](../../server/l1/navcoin-profile.js)

Parallel mode caches a session per socket for up to five seconds by default. `L1_GATEWAY_SESSION_TTL_MS` clamps to 0–5000. Zero disables reuse. The lease checks expiry and listens for local invalidations. [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`server/l1/gateway-session.js#socketSession`](../../server/l1/gateway-session.js)

### Reads and projections

History can project activity from committed blocks, archives and receipts. The standalone pointer indexer defaults to an in-memory store and has test callers only. It pages through `account_tx` and classifies decoded pointers. On-chain verification checks accepted transaction evidence separately. [`server/l1/history.js#createHistoryReader`](../../server/l1/history.js) · [`server/l1/tx-indexer.js#createL1PointerIndexer`](../../server/l1/tx-indexer.js) · [`server/l1/tx-indexer.js#verifyL1PointerTxOnChain`](../../server/l1/tx-indexer.js) · [`server/l1/tx-indexer.test.mjs#indexer`](../../server/l1/tx-indexer.test.mjs)

The `worker-pftl` process starts the cache workers, including the watcher and reducer. The checked-in settings enable cache work and leave raw transaction pruning off. [`server/background-workers.js#startPftlWorkers`](../../server/background-workers.js) · [`server/background-workers.js#startBackgroundWorkers`](../../server/background-workers.js) · [`fly.toml#worker-pftl`](../../fly.toml) · [`fly.toml#PFTL_CACHE_WORKER_ENABLED`](../../fly.toml) · [`fly.toml#PFTL_CACHE_RETENTION_RAW_TX_ENABLED`](../../fly.toml) · [`server/pftl-cache-maintenance.js#runPftlCacheRetention`](../../server/pftl-cache-maintenance.js)

With `TASKNODE_TASK_POINTER_REDUCER_ENABLED=false`, the reducer skips `TASK_UPDATE` and `TASK_SUBMISSION`. `TASK` and `REWARD` remain eligible. [`fly.toml#TASKNODE_TASK_POINTER_REDUCER_ENABLED`](../../fly.toml) · [`server/pftl-cache-reducer.js#shouldSkipTaskPointerReducerEvent`](../../server/pftl-cache-reducer.js) · [`server/pftl-cache-reducer.js#runPftlCacheReducerOnce`](../../server/pftl-cache-reducer.js)

## Legacy writes

The legacy gate returns 410 for guarded writes when legacy writes are disabled or L1-only mode is selected. [`server/l1/legacy-write-gate.js#isLegacyPftlWritesDisabled`](../../server/l1/legacy-write-gate.js) · [`server/l1/legacy-write-gate.js#legacyWriteGoneResponse`](../../server/l1/legacy-write-gate.js)

## Migrations & Verification tests

### Migrations

- [`007_pftl_transaction_cache.sql`](../../server/db/migrations/007_pftl_transaction_cache.sql)
- [`008_pftl_cache_watcher.sql`](../../server/db/migrations/008_pftl_cache_watcher.sql)
- [`009_pftl_cache_reducer_dedupe_key.sql`](../../server/db/migrations/009_pftl_cache_reducer_dedupe_key.sql)
- [`010_pftl_cache_operations.sql`](../../server/db/migrations/010_pftl_cache_operations.sql)
- [`023_pftl_pointer_observations.sql`](../../server/db/migrations/023_pftl_pointer_observations.sql)
- [`127_legacy_pftasks_history.sql`](../../server/db/migrations/127_legacy_pftasks_history.sql)
- [`183_account_history_port_checkpoints.sql`](../../server/db/migrations/183_account_history_port_checkpoints.sql)

### Verification tests

- [`server/l1/tx-indexer.test.mjs`](../../server/l1/tx-indexer.test.mjs)
- [`server/l1/history-port.test.mjs`](../../server/l1/history-port.test.mjs)
- [`server/l1/history-port-safety.test.mjs`](../../server/l1/history-port-safety.test.mjs)
- [`server/l1/gateway-recovery.test.mjs`](../../server/l1/gateway-recovery.test.mjs)
- [`server/l1/cutover-gate-pr6a.test.mjs`](../../server/l1/cutover-gate-pr6a.test.mjs)
- [`server/l1/wave-b-history-ipfs-security.test.mjs`](../../server/l1/wave-b-history-ipfs-security.test.mjs)
- [`scripts/pftl-cache-watcher-smoke.mjs`](../../scripts/pftl-cache-watcher-smoke.mjs)
- [`scripts/pftl-cache-reducer-replay-smoke.mjs`](../../scripts/pftl-cache-reducer-replay-smoke.mjs)
- [`server/l1/gateway-latency.test.mjs`](../../server/l1/gateway-latency.test.mjs)
