# Following a task from offer to payment

For a support engineer tracing a missing reward, start with `GET /api/tasks/detail?taskId=TASK_ID`. Find the last completed action in the table below. A worker is a background process. The review worker scores submitted evidence and records an award in Post Fiat tokens (PFT). A separate receipt establishes whether the payment went through. All references describe revision `344abc6`.

## Who acts next?

| Task state | Meaning and next action |
| --- | --- |
| `proposed` | The member can accept or refuse the offer. |
| `accepted` | The member can submit initial evidence. |
| `submitted` | Initial and verification inputs are closed while the worker prepares a verification request. |
| `verification_requested` | The member can submit the requested follow-up evidence. |
| `verification_response_submitted` | The browser refreshes while the worker reviews the response. |
| `reward_decided` | The decision is pending publication. The browser refreshes for the published result. |
| `rewarded` | The task records earnings. Check the award and the applicable payment receipt below. |
| `refused` | The member refused the offer. Work ends without a positive award. |
| `rejected` | The review rejected the work. The award is zero. |

If the task still says `submitted`, diagnose the missing verification request below. Once it says `verification_response_submitted`, the worker can already have attempted payment. A stalled task there can have an outstanding receipt. At `reward_decided`, keep watching for publication. At `rewarded`, read the recorded amount, which can be zero. The status alone tells you neither the amount transferred nor whether an uncertain attempt is safe to retry.

The browser permissions are in `shared/task-lifecycle.js:23-117` and `shared/task-lifecycle.js:190-205`. The review worker claims verification responses and reconciles outstanding payments in `server/task-review-worker.js:73-93`.

## Payment rules

### 1. Award calculation

A rejection produces a zero award. Otherwise, the award cannot exceed the recommendation, the offer, or a positive ceiling set by the member’s badge. If the badge supplies no positive finite ceiling, the offer remains the upper bound. A missing, nonfinite, zero, or negative offer or recommendation produces zero.

For a non-rejected task with a recommendation of 9 PFT, an offer of 8 PFT, and a positive badge limit of 5 PFT, the recorded award is **5.00 PFT**.

`server/task-review-core.js:144-153`, `server/task-review-reward.js:75-88`.

### 2. Earnings accounting

The reward payload records earnings in `economic_reward_pft` and the amount transferred in `transaction_amount_drops`.

On the legacy path, one drop is one millionth of a PFT:

| Recorded award | Legacy payment | Recorded earnings |
| --- | --- | --- |
| 18 PFT | 18,000,000 drops | 18.00 PFT |
| 0 PFT | One drop to carry the decision | 0.00 PFT |

`server/task-review-core.js:11-12`, `server/task-review-core.js:302-306`, `server/task-review-reward.js:269-302`.

### Which receipt should I open?

Find the task’s payment guard, the record of its payment attempt in `task_projections.metadata_json.reward_payment_guard`. A prepared FastPay order sets `lane` to `fastpay`. Its driver can also return `consensus_pft`, a fallback that settles through a validated consensus transaction. Both use the driver receipt in Rule 3. The legacy path publishes the reward pointer in a ledger Payment and saves `transaction_receipt` in the guard. Use Rule 4 for that receipt. If neither record exists, the path and outcome are still unconfirmed.

`server/task-review-reward.js:710-752`, `server/task-review-reward.js:753-766`, `server/task-reward-reconciliation.js:99-105`.

### 3. FastPay confirmation

The worker selects FastPay when the feature is enabled, a payout driver is available and the recipient has an L1 address (`pf` plus 40 lowercase hex digits). The worker checks `l1_recipient_account` first and otherwise checks `subject_wallet`. It uses the task ID as the payout ID. See `server/l1/fastpay-payout.js:42-44` and `server/l1/fastpay-payout.js:63-65`.

A confirmed payout stores the driver receipt at `record_json.receipt`. A second table tracks the work of pinning the envelope so its content can be retrieved later. Both records use the task ID as `payout_id` (`server/l1/fastpay-payout.js:490-509`).

These read-only queries locate both records; replace `TASK_ID` with the task ID:

```sql
SELECT payout_id, status, lane, order_hash, record_json->'receipt' AS receipt
FROM l1_fastpay_payouts
WHERE payout_id = 'TASK_ID';

SELECT payout_id, status, attempts, last_error, next_attempt_at
FROM l1_fastpay_pin_outbox
WHERE payout_id = 'TASK_ID';
```

In the returned `receipt`, check that `ok` and `verified` are both boolean true. Then check the fields for its `lane`.

| Receipt path | Required proof |
| --- | --- |
| FastPay | Both `certificateDigest` and `orderHash`, each exactly 96 lowercase hexadecimal digits |
| `consensus_pft` fallback | `txHash`, exactly 96 hexadecimal digits; either letter case is accepted |

A submission with an unverified receipt stays uncertain. A failed pin concerns storage of the supporting content. It gives no basis for a second payment.

`server/task-review-reward.js:710-752`, `server/l1/fastpay-payout.js:848-857`, `server/l1/fastpay-payout-postgres.js:285-325`, `server/l1/fastpay-payout-postgres.js:444-455`.

### 4. Legacy confirmation

Match a validated ledger transaction to the stored payment attempt.

- The matching validated transaction counts as paid when it returns `tesSUCCESS` and delivers the expected amount.
- A matching validated result beginning with `tec` confirms nonpayment.
- If the ledger cannot be read, the outcome stays held.
- For explicit retry on a task still in `verification_response_submitted`, the stored guard must say `failed_validated`, with a validated, unpaid result whose hash matches the retry request. Submission or uncertainty alone does not satisfy this condition.

`server/task-reward-reconciliation.js:9-29`, `server/task-reward-reconciliation.js:54-63`, `server/task-reward-reconciliation.js:99-113`.

## Troubleshooting a missing offer, verification request, or payment

### No offer

Follow the request in `GET /api/tasks/requests`.

When the model provider returns HTTP 402 for exhausted credit, the generation worker leaves the request queued. PostgreSQL retains `inference_http_402` in `task_requests.last_error` or `network_task_generation_jobs.last_error`. The member sees “task generation is temporarily unavailable.”

Inspect the request or job error before treating the missing offer as a submission problem. After backoff:

- Confirmed exhaustion keeps the generation gate closed.
- Confirmed recovery opens it.
- An unreadable balance allows a trial generation call.

`server/inference-credits.js:255-293`.

### No verification request

In the task detail response, inspect `verificationRequestStatus`: read `failureCount`, `lastErrorCode`, `phase` and `stalled`.

On verification-request failures, including model-credit errors, the worker retries with exponential backoff. An unpublished request shows `stalled: true` after three failures or when the submission exceeds the time limit (one hour by default). Record `lastErrorCode` and `retryAfter` with the task ID. The member’s submitted evidence is already recorded. See `server/task-verification-view.js:42-56`.

Issue #347 documents a stall. If the error concerns evidence retrieval, inspect the submitted evidence URLs; issue #390 documents URLs that failed to resolve.

`server/task-review-worker.js:56-69`, `server/task-review-publication.js:395-412`, `server/task-verification-view.js:75-107`.

### Legacy payment is uncertain

Run the read-only reconciliation command:

```sh
node scripts/task-reward-reconcile.mjs --task TASK_ID
```

It selects a verification response with a guard in `submitting`, `submitted` or `submit_unknown` once its row is older than 15 minutes. Any previous reconciliation must also be older than 15 minutes. A held result calls for another receipt check.

`scripts/task-reward-reconcile.mjs:5-12`.

### FastPay receipt or pinning is unclear

Issue #498 describes a first pin that failed without a retry. Use the second query in Rule 3 to compare `attempts`, `last_error` and `next_attempt_at` for this payout. If the receipt confirms payment while the pin is still queued, investigate the pin worker. The member has already been paid.

## Verify the contract locally

Run these from the repository root with Node 24 and the project dependencies installed.

```sh
node scripts/task-lifecycle-smoke.mjs
node scripts/task-review-integrity-smoke.mjs
node scripts/task-review-idempotency-smoke.mjs
node --test server/l1/fastpay-payout.test.mjs
```

The lifecycle smoke checks offer actions, follow-up input and refresh (lines 19–28). The integrity smoke checks invalid offers (12–16). The idempotency smoke checks the badge cap (175–189) and the 18-PFT and one-drop payments (338–382). Neither award fixture combines an explicit rejection with a positive recommendation. The FastPay test rejects incomplete receipts and accepts a verified result (670–672).

With a disposable PostgreSQL fixture, the following scripts cover three additional outcomes.

| Command | Assertion |
| --- | --- |
| `node scripts/direct-write-submission-review-postgres-smoke.mjs` | A stalled submission keeps both inputs closed (135–146). |
| `node scripts/task-reward-reconciliation-smoke.mjs` | Mismatches fail validation, an exact failed hash permits retry, and an unavailable read leaves payment held (15–19, 30–38, 50–52). |
| `node scripts/taskgen-credit-outage-retry-smoke.mjs` | A 402 parks the request and hides the raw error (115–128). Exhaustion holds the queue (154–163). Recovery produces the offer (175–185). |
