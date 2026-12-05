# From a task offer to a recorded reward

A task can finish with zero PFT even though its publication transaction moved one drop. That drop carries the decision. It is not earnings. To reconcile a task, first identify what the member was allowed to do, then what the reviewer awarded, then what the ledger actually delivered. The rules below describe Task Node at `344abc6`.

## Which evidence can the member submit?

| Rule | Browser action | Code | Test |
| --- | --- | --- | --- |
| 1 | A proposed task offers accept and refuse. | `shared/task-lifecycle.js:23-35` | `scripts/task-lifecycle-smoke.mjs:24-28` |
| 2 | An accepted task opens initial evidence. After submission that gate closes while the worker reviews it. | `shared/task-lifecycle.js:36-60`, `shared/task-lifecycle.js:190-205` | `scripts/task-lifecycle-smoke.mjs:20` checks refresh after submission. No test cited for this pair of evidence gates. |
| 3 | A verification request opens the verification evidence gate. Once the member sends the response, the task needs a fresh read while it awaits the worker. | `shared/task-lifecycle.js:61-87` | `scripts/task-lifecycle-smoke.mjs:19-23` |

## How much did the member earn?

4. **Cap the model's recommendation.** An explicit reject pays zero. Otherwise, with a positive finite recommendation and offer, the award is the smallest of the recommendation, the offer and any positive finite badge cap. Return the award with two decimal places. For example, a recommendation of 9 PFT, an offer of 8 and a badge cap of 5 yield 5.00 PFT. The cap still leaves room for a smaller recommendation: 4 PFT under the same limits yields 4.00. The implementation is in `server/task-review-core.js:144-153` and `server/task-review-reward.js:75-88`. The cap fixture is `scripts/task-review-idempotency-smoke.mjs:175-189`. The smaller recommendation and invalid offer fixtures are `scripts/task-review-integrity-smoke.mjs:12-16`.

5. **Separate earnings from the carrier.** One PFT equals one million drops. An 18 PFT award puts 18,000,000 drops on the transaction, with zero carrier drops. A zero award puts one drop on the transaction and records 0.00 PFT as earnings. Code: `server/task-review-reward.js:269-302`. Both cases: `scripts/task-review-idempotency-smoke.mjs:338-382`.

6. **Reconcile an uncertain legacy payment before retry.** The payment guard is the stored record of the original attempt. The legacy ledger reader checks the transaction against that record and the task. A validated success must also report the expected delivered amount. A matching validated fee-claiming failure (a result beginning with `tec`) is unpaid. Only a stored, validated failure with the matching transaction hash qualifies for explicit retry. Code: `server/task-reward-reconciliation.js:9-29` and `:99-111`. Wrong amount, wrong hash and duplicate retry: `scripts/task-reward-reconciliation-smoke.mjs:15-19` and `:30-38`. This rule covers the legacy payment reader.

## Service level

For a task requiring verification, count the path as up when generation offers work, submitted evidence advances to a verification request, and the final decision can be reconciled. Diagnose the first missing transition.

| Symptom | Observation that distinguishes it |
| --- | --- |
| A new request stays queued | Running out of model credit can stop offers while HTTP still answers. Look for `inference_http_402` on the request. Rule 7: the credit gate holds work until its next balance check and remains closed on confirmed exhaustion. Code: `server/inference-credits.js:255-285`. The outage fixture checks the queue at `scripts/taskgen-credit-outage-retry-smoke.mjs:115-125` and resumed generation at lines 175–185. |
| A member submitted evidence but cannot answer verification | Read the task's stored status and the two evidence gates together. In issue [#347](https://github.com/postfiatorg/tasknode/issues/347), the verification worker stalled between the two inputs. Asking the member to resubmit would not explain that transition. |
| A reward publication has an uncertain outcome | Run `node scripts/task-reward-reconcile.mjs --task TASK_ID` in the appropriate test environment. Its default reads evidence without applying a change (`scripts/task-reward-reconcile.mjs:5-12`). An unavailable ledger read leaves the outcome held (`scripts/task-reward-reconciliation-smoke.mjs:49-52`). |
