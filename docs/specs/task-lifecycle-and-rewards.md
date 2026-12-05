# Following a task from offer to payment

To investigate a missing reward, find the last action the member or worker completed. The task can stop before review, during scoring or after a payment was sent. The review worker scores the answer. The award is the amount earned in Post Fiat tokens (PFT). The ledger transaction that publishes the decision can carry a small payment even when earnings are zero. These rules describe revision `344abc6`.

## Who acts next?

| Task state | Next action |
| --- | --- |
| Proposed | The member accepts or refuses the offer. |
| Accepted | The member can submit initial evidence. |
| Submitted | Initial and verification inputs are closed while the worker prepares a verification request. |
| Verification requested | The member can submit the requested follow-up evidence. |
| Verification response submitted | The browser refreshes while the worker reviews the response. |
| Reward decided | The browser refreshes for the published result. A rewarded task records earnings. A refusal or rejection ends the work without a positive award. |

The browser reads these permissions from `shared/task-lifecycle.js:23-117` and `:190-205`. Offer actions, verification input and refresh behavior are tested at `scripts/task-lifecycle-smoke.mjs:19-28`. The submitted-state fixture checks both closed inputs at `scripts/direct-write-submission-review-postgres-smoke.mjs:135-146`.

## How much was paid?

1. **Cap the award.** A rejection pays zero. Otherwise the award cannot exceed the recommendation, the offer or the positive limit attached to the member's badge. An offer or recommendation that is missing, nonfinite or zero or less yields zero. With a recommendation of 9 PFT, an offer of 8 and a badge limit of 5, the recorded award is 5.00 PFT. See `server/task-review-core.js:144-153` and `server/task-review-reward.js:75-88`. The fixtures cover capping and invalid offers at `scripts/task-review-idempotency-smoke.mjs:175-189` and `scripts/task-review-integrity-smoke.mjs:12-16`. Neither asserts rejection with a positive recommendation.
2. **Read earnings from the award.** One drop is one millionth of a PFT. In the legacy payment, an 18 PFT award sends 18,000,000 drops. A zero award sends one drop to carry the decision and records earnings of 0.00. See `server/task-review-core.js:11-12` and `:302-306`, `server/task-review-reward.js:269-302` and `scripts/task-review-idempotency-smoke.mjs:338-382`.
3. **FastPay receipt.** FastPay is the payout path for eligible Post Fiat L1 addresses. When enabled and supplied with a payout driver, the worker calls it and verifies the returned receipt (`server/task-review-reward.js:710-751`).
4. **Legacy ledger receipt.** On the older payment path, the reader matches a validated transaction to the stored payment attempt. Success requires the expected delivered amount. A matching validated result beginning with `tec` establishes nonpayment. Only a stored validated failure with the same transaction hash qualifies for explicit retry. See `server/task-reward-reconciliation.js:9-29` and `:99-113`. Legacy mismatch and retry fixtures are at `scripts/task-reward-reconciliation-smoke.mjs:15-19` and `:30-38`.

## Service level checks for a missing reward

**No offer.** Follow the request in `GET /api/tasks/requests`. When the model provider returns HTTP 402 for exhausted credit, the generation worker leaves the request queued. PostgreSQL retains `inference_http_402` in `task_requests.last_error` or `network_task_generation_jobs.last_error`. The member sees “task generation is temporarily unavailable.” After backoff, confirmed exhaustion keeps the gate closed, confirmed recovery opens it and an unreadable balance allows a trial generation call. See `server/inference-credits.js:255-293`. Initial parking and redaction, a held queue, and resumed generation are separate assertions in `scripts/taskgen-credit-outage-retry-smoke.mjs:115-128`, `:154-163` and `:175-185`.

**No verification request.** Read `GET /api/tasks/detail?taskId=TASK_ID` and inspect `verificationRequestStatus`. Review failures, including model-credit errors, back off exponentially. Repeated failures or an overdue request can set `stalled: true`. Both inputs stay closed in the submitted state. Read its failure count, last error code and retry phase before asking the member for more evidence. Issue #347 documents a stall and #390 documents evidence URLs that failed to resolve. See `server/task-review-worker.js:56-69`, `server/task-review-publication.js:395-412` and `server/task-verification-view.js:80-101`.

**Uncertain payment.** For a legacy attempt, `node scripts/task-reward-reconcile.mjs --task TASK_ID` reads without applying changes. It selects eligible rows older than 15 minutes whose last reconciliation is also older than 15 minutes. An unavailable ledger read leaves the outcome held (`scripts/task-reward-reconcile.mjs:5-12`, `server/task-reward-reconciliation.js:54-63`, `scripts/task-reward-reconciliation-smoke.mjs:50-52`). For FastPay, follow the order receipt and the queued job that stores a retrievable copy of its supporting content. Issue #498 reports a failed first storage attempt that was never retried. For a validator payout specifically, issue #363 documents a first attempt using the previous day's registry snapshot.
