# Portrait rendering and legacy NFT migration

For support engineers investigating a new portrait, rendering creates the artwork that can be minted once it passes review. Migration moves an already minted legacy portrait to Post Fiat L1 v2 by burning the original and minting a replacement from the existing NFT.

The migration relay is the service that submits and tracks the replacement mint. This specification is pinned to code revision `344abc6`.

## Render acceptance rules

### Readable review

The reviewer must return a decision, a title and two lists: privacy findings and art findings. A malformed review gets one more attempt with the same image. Two invalid reviews end image review with `profile_nft_image_review_invalid`.

`server/profile-nft-image-review.js:17-24,40-59`.

### Privacy findings

Any privacy finding rejects the image. Visible text is one example. The privacy list takes precedence over the approval flag, including when that flag approves the image.

`server/profile-nft-image-review.js:7-12,48-51`.

### Art findings

A hard defect, such as an unreadable central figure, rejects the image. An unapproved image with no art findings also fails.

With an empty privacy list, soft art findings alone, such as a generic style, pass even when approval is false. The worker keeps each distinct note once.

`server/profile-nft-image-review.js:8-10,49-57`.

## Render call budgets

A **provider** is a service called for model work during rendering. The **per-portrait provider call cap** is the call budget across attempts for one portrait, not a fresh allowance for each retry. A portrait that exhausts that budget stops.

The worker reserves one slot before each dispatch. A render job can reserve at most **3 image renders and 8 model calls** across all attempts. A crash after reservation can consume a slot even if the provider never received the call.

`server/repositories/profile-nft-render-jobs.js:67-77`, `server/profile-nft-failures.js:11-31`, `server/profile-nft-render-worker.js:93-122`.

## Migration states and completion

A **claim** binds the legacy NFT and its new owner. The migration follows this state sequence:

| State | Meaning or completion requirement |
| --- | --- |
| `not_started` | The initial status response reports that migration has not started. |
| `claim_pending` | The claim has been prepared and awaits signing. |
| `claim_signed` | The signed claim is pinned before the burn. |
| `burn_submitted` | The burn of the original NFT has been submitted. |
| `minting` | The relay is working on the replacement mint. |
| `minted` | The relay reports `minted` with a positive block height, allowing the server to save the mint as complete. |

`server/profile-nft-migrate.js:123-143,219-245,275-297`.

### Closed migration window

When new migrations are closed, status requests remain available. Starting, signing or burning a pre-burn migration returns HTTP 403.

For an existing `burn_submitted` or `minting` migration, a start request checks the relay’s current result. It restarts minting only if the replacement is unfinished and no mint is currently running.

`server/profile-nft-migrate.js:33-36,199-215`.

## Troubleshooting renders and migrations

### Render diagnostics

1. **Check the saved result.** Inspect `profile_nft_render_jobs` for completion. Check the portrait for its saved image **content ID** (CID), the address derived from the saved image content, and its title.
2. **Read the failure record.** In `profile_nft_render_failed`, inspect the failure code, HTTP status and attempt number.
3. **Match the failure to the relevant rule.** Use the acceptance rules, call budget and failure classification below to distinguish a rejected image from a provider or retry failure.
4. **Confirm stored state before promising another attempt.** Issue #339 reports that members were told to expect another attempt after retries were exhausted. Do not infer a pending retry from a temporary-looking error alone.

### Migration diagnostics

1. **Request current status.** Send `POST /api/profile/nft/migrate` with `phase: status` and the original `nftId`.
2. **Locate the current state.** Compare the response with the migration state table. After a burn, the response can include `migration.error` from the relay. Check it alongside `phase` before promising a replacement.
3. **Check post-burn completion evidence.** Look for the replacement ID and apply the completion requirement in the `minted` row. A submitted burn alone does not establish completion.

A status request can poll the relay and restart an unfinished, idle mint.

`server/profile-nft-migrate.js:123-143,199-204`.

### Failure classification

Use the job’s attempt count to distinguish a retryable error from a scheduled retry.

A review can retry at three different points. A malformed answer gets a second review of the *same image*. A hard rejection can trigger one fresh render in the same job. If the error reaches the job boundary, use the table below (`server/profile-nft-render-worker.js:27-45`).

| At the job boundary | Retry scheduled? | Support action |
| --- | --- | --- |
| Provider HTTP 402 | No. An otherwise unclassified 402 becomes `profile_nft_provider_permanent`. | Check provider credit. Once service is available, the member can request another generation. Restoring credit leaves the failed job in place. |
| `profile_nft_call_budget_exhausted` | No. | Explain that this job spent its call allowance. A new request starts a new job. |
| `profile_nft_image_review_invalid` | No. | The second review still could not be read. Tell the member the artwork did not pass review. |
| Privacy or hard art rejection persists after the fresh render | No. | Tell the member the artwork did not pass review and they can try generating again. |
| Transient provider failure, including an otherwise unclassified HTTP 408 or 429 | Yes on worker attempts 1 and 2, with a two-minute delay. Attempt 3 ends in `failed`. | Check `status` and `available_at` before saying when another attempt will run. |

The classifier chooses a public message and retry policy. The job repository applies the attempt limit. See `server/profile-nft-failures.js:11-31`, `server/profile-nft-render-worker.js:108-122` and `server/repositories/profile-nft-render-jobs.js:95-100`.

## Pinned worked example

At revision `344abc6`, the end-to-end migration fixture in `server/profile-nft-migrate.test.mjs:71-128` records a replacement mint at block height **2051**.

Applying the completion rule:

1. The relay result is `minted`.
2. The recorded height is 2051, which is positive.
3. Both conditions hold, so the server can save the mint as complete.

The API exposes the result in `migration.targetNftId` and `migration.mintedHeight` (`server/profile-nft-migrate.js:38-61`).

## Local fixture command

From the repository root at revision `344abc6`, run:

```sh
node --test server/profile-nft-safeguards.test.mjs server/profile-nft-migrate.test.mjs &&
node scripts/profile-nft-art-smoke.mjs
```

## Fixture coverage and gaps

**Coverage:** The safeguards fixture exercises malformed reviews, hard defects, empty rejection and a soft finding (`server/profile-nft-safeguards.test.mjs:28-50`). The art smoke fixture exercises privacy rejection using `approved: false` with `privacy_violations: ["text"]` (`scripts/profile-nft-art-smoke.mjs:96`). Migration fixtures cover completion at height 2051 and a mint in progress while new migrations are closed (`server/profile-nft-migrate.test.mjs:71-128,136-188`).

**Gaps:** The privacy fixture does not establish that privacy findings override approval; that behavior is established by source only. There is no test for duplicate-note removal or a mint height of zero.
