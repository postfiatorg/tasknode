# Tasks & Rewards

[HYBRID · Task Node v2](../../superstructure/tasks-and-rewards/component.toml)

## Where this lives in the app

Open `#tasks` or select a task by path or `taskId` query. In L1 mode, Outstanding and Verification appear as Open and In review. [`src/app/app-shell-shared.jsx#taskIdFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/features/tasks/TasksView.jsx#TasksView`](../../src/features/tasks/TasksView.jsx)

## What users can do

Chat can request personal work. Network generation can create a task request from an allocation. The queue shows request progress and retry actions. [`src/features/chat/ChatSurface.jsx#submitMessage`](../../src/features/chat/ChatSurface.jsx) · [`server/network-task-generation-worker.js#createTaskRequestForNetworkJob`](../../server/network-task-generation-worker.js) · [`src/features/tasks/TaskRequestQueue.jsx#TaskRequestQueue`](../../src/features/tasks/TaskRequestQueue.jsx)

The task routes handle requests, details, actions and evidence submissions. Events and current projections have separate tables. Review workers coordinate publication through a lock. [`server/task-routes.js#handleTaskReadRoute`](../../server/task-routes.js) · [`server/db/migrations/006_task_projections.sql#task_projections`](../../server/db/migrations/006_task_projections.sql) · [`server/task-review-publication.js#acquireReviewPublicationLock`](../../server/task-review-publication.js)

## How it fits together (data layer, APIs & dependencies)

### Reward queue

Reward claims exclude blacklisted accounts and put answers last when the previous error was a missing recipient key. A missing key parks scoring for two hours. [`server/task-review-publication.js#claimVerificationResponses`](../../server/task-review-publication.js) · [`server/task-review-publication.js#NO_RECIPIENT_KEY_PARK_RETRY`](../../server/task-review-publication.js) · [`server/task-review-worker.js#processTaskReviewQueueOnce`](../../server/task-review-worker.js)

Stored task and wallet evidence determines the lane. L1 tasks require a FastPay driver. L1-only mode blocks settlement of Legacy tasks. `TASKNODE_FASTPAY_PAYOUTS_ENABLED` overrides the L1-only default. [`server/l1/fastpay-reward-lane.js#resolveTaskRewardPayoutLane`](../../server/l1/fastpay-reward-lane.js) · [`server/l1/fastpay-order.js#isFastPayPayoutsEnabled`](../../server/l1/fastpay-order.js)

For an Option D recipient with RPC available, the payout path checks the everyday key against the chain before leasing an object. If no object is available, it can add objects from the payout account on chain and retry the lease. [`server/l1/fastpay-config.js#resolveFastPayRecipient`](../../server/l1/fastpay-config.js) · [`server/l1/fastpay-pool-sync.js#addChainObjectsToPool`](../../server/l1/fastpay-pool-sync.js) · [`server/l1/fastpay-payout.js#createFastPayPayoutDriver`](../../server/l1/fastpay-payout.js)

Known committees use fee-schedule-v1 with certificate size, vote, state, input and net new object charges. The r12 limits allow 25 validators with a 17-vote threshold. [`server/l1/fastpay-order.js#fastpayMinimumFeeAtoms`](../../server/l1/fastpay-order.js) · [`shared/fastpay-protocol.js#fastpayMinimumFeeAtoms`](../../shared/fastpay-protocol.js) · [`shared/fastpay-protocol.js#FASTPAY_MAX_COMMITTEE_SIZE`](../../shared/fastpay-protocol.js) · [`shared/fastpay-protocol.js#fastpayQuorumThreshold`](../../shared/fastpay-protocol.js)

### Settlement and cancellation

The driver stores the order before broadcast. Migration 169 separates leased objects, payouts and pin jobs. Migration 186 permits the cancelled status. [`server/l1/fastpay-payout.js#createFastPayPayoutDriver`](../../server/l1/fastpay-payout.js) · [`server/db/migrations/169_fastpay_payouts.sql#l1_fastpay_payouts`](../../server/db/migrations/169_fastpay_payouts.sql) · [`server/db/migrations/186_fastpay_payout_cancelled.sql#l1_fastpay_payouts_status_check`](../../server/db/migrations/186_fastpay_payout_cancelled.sql)

When a transaction response lacks a top-level certificate, settlement can recover it from matching block effects. It checks acceptance and verifies the certificate. [`server/l1/fastpay-rpc-transport.js#anchoredCertificateFromTx`](../../server/l1/fastpay-rpc-transport.js) · [`server/l1/fastpay-rpc-transport.js#queryL1FastPayOrderStatus`](../../server/l1/fastpay-rpc-transport.js)

The worker also sweeps unsettled orders whose input disappeared or changed version, even without a waiting task. Proven cancellation lets the driver release the lease and record cancellation. [`server/task-review-worker.js#processTaskReviewQueueOnce`](../../server/task-review-worker.js) · [`server/l1/fastpay-payout-sweep.js#sweepUnsettledFastPayPayouts`](../../server/l1/fastpay-payout-sweep.js) · [`server/l1/fastpay-payout.js#createFastPayPayoutDriver`](../../server/l1/fastpay-payout.js)

The stored-order reader distinguishes expiry from cancellation. After the recovery window, it checks for an absent order and the same unspent input at a higher version with unchanged value. An unchanged version remains expired and unanchored. [`server/l1/fastpay-stuck-orders.js#readStoredOrderFate`](../../server/l1/fastpay-stuck-orders.js) · [`server/l1/fastpay-stuck-orders.js#cancellationFromOrderFate`](../../server/l1/fastpay-stuck-orders.js)

The cancellation tool previews by default. Submission requires one payout and a filing binary. The cancellation path collects validator attestations. [`scripts/l1-fastpay-cancel-order.mjs#submit`](../../scripts/l1-fastpay-cancel-order.mjs) · [`server/l1/fastpay-order-cancel.js#cancelStoredOrderOnChain`](../../server/l1/fastpay-order-cancel.js) · [`server/l1/fastpay-stuck-orders.js#collectCancelAttestations`](../../server/l1/fastpay-stuck-orders.js)

## Offchain events and L1 pointers

The web configuration selects offchain lifecycle events and disables dual writes. The PQ helper builds a sealed payload and pointer memo. Its return value alone gives no transaction receipt. [`fly.toml#TASKNODE_OFFCHAIN_TASK_LIFECYCLE`](../../fly.toml) · [`fly.toml#TASKNODE_OFFCHAIN_TASK_LIFECYCLE_DUAL_WRITE`](../../fly.toml) · [`server/l1/task-lifecycle-pq.js#sealAndAnchorTaskPayloadPq`](../../server/l1/task-lifecycle-pq.js)

## Migrations & Verification tests

### Migrations

- [`006_task_projections.sql`](../../server/db/migrations/006_task_projections.sql)
- [`012_task_requests.sql`](../../server/db/migrations/012_task_requests.sql)
- [`039_network_task_allocations.sql`](../../server/db/migrations/039_network_task_allocations.sql)
- [`051_task_review_publication_locks.sql`](../../server/db/migrations/051_task_review_publication_locks.sql)
- [`071_sybil_review_flags.sql`](../../server/db/migrations/071_sybil_review_flags.sql)
- [`072_network_badges_identity_approvals.sql`](../../server/db/migrations/072_network_badges_identity_approvals.sql)
- [`169_fastpay_payouts.sql`](../../server/db/migrations/169_fastpay_payouts.sql)
- [`186_fastpay_payout_cancelled.sql`](../../server/db/migrations/186_fastpay_payout_cancelled.sql)

### Verification tests

- [`scripts/offchain-task-event-integrity.test.mjs`](../../scripts/offchain-task-event-integrity.test.mjs)
- [`server/l1/wave-c-task-lifecycle-and-gate.test.mjs`](../../server/l1/wave-c-task-lifecycle-and-gate.test.mjs)
- [`server/l1/fastpay-payout.test.mjs`](../../server/l1/fastpay-payout.test.mjs)
- [`server/l1/fastpay-wave-a-hardening.test.mjs`](../../server/l1/fastpay-wave-a-hardening.test.mjs)
- [`scripts/network-badge-verifier-jobs-smoke.mjs`](../../scripts/network-badge-verifier-jobs-smoke.mjs)
- [`server/l1/fastpay-payout-postgres.test.mjs`](../../server/l1/fastpay-payout-postgres.test.mjs)
- [`server/task-review-fastpay-option-d.test.mjs`](../../server/task-review-fastpay-option-d.test.mjs)
- [`scripts/task-review-idempotency-smoke.mjs`](../../scripts/task-review-idempotency-smoke.mjs)
- [`scripts/sybil-review-detector-smoke.mjs`](../../scripts/sybil-review-detector-smoke.mjs)
- [`server/l1/fastpay-pool-sync.test.mjs`](../../server/l1/fastpay-pool-sync.test.mjs)
- [`server/l1/fastpay-stuck-orders.test.mjs`](../../server/l1/fastpay-stuck-orders.test.mjs)
- [`scripts/task-review-no-key-park-smoke.mjs`](../../scripts/task-review-no-key-park-smoke.mjs)
