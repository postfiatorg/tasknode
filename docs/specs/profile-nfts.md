# From portrait review to a moved NFT

A portrait can pass review with a style criticism. A privacy violation rejects it even if the reviewer says it approved the picture. A move burns the old NFT and mints a replacement through the migration relay. Once the burn is submitted, closing new moves still lets that replacement finish. These are separate decisions in Task Node at `344abc6`.

| Rule | Decision | Implementation | Fixture |
| --- | --- | --- | --- |
| 1. Read the review | On a malformed review, send the same image request for a second review. Two invalid replies produce `profile_nft_image_review_invalid`. | `server/profile-nft-image-review.js:18-26` and `:39-59` | `server/profile-nft-safeguards.test.mjs:28-43` |
| 2. Judge the image | A privacy finding or hard art finding rejects the image. Hard findings include an unreadable central figure. Soft findings alone can pass and are saved as distinct art-direction notes. | `server/profile-nft-image-review.js:8-10` and `:48-57` | `server/profile-nft-safeguards.test.mjs:44-51` |
| 3. Close new moves | With new moves closed, a status query can still return `not_started`. A start request for a pre-burn move returns 403. A start for an existing `burn_submitted` or `minting` row refreshes that move. | `server/profile-nft-migrate.js:33-36` and `:199-215` | `server/profile-nft-migrate.test.mjs:136` |
| 4. Recognize completion | When the relay reports minted **and** a positive mint height, save the new result, height and target ID. Until then an ongoing mint stays in progress. | `server/profile-nft-migrate.js:123-142` | `server/profile-nft-migrate.test.mjs:71-129` follows claim, burn and mint. |

## Service level

**Generating a portrait.** Follow the render job through image review. Success saves the image content ID and title, then completes the job (`server/profile-nft-render-worker.js:93-106`). On failure, inspect the classified code, HTTP status and attempt count in the worker's `profile_nft_render_failed` record. The classifier and finalization rules are in `server/profile-nft-failures.js:11-31` and `server/profile-nft-render-worker.js:107-122`.

| Failure | What the worker does | What to check |
| --- | --- | --- |
| Model provider out of credit (otherwise unclassified HTTP 402) | Records a permanent provider failure and marks the portrait failed. | Check provider funding before starting another job. |
| `profile_nft_call_budget_exhausted` | Stops this portrait's attempts. | Inspect the job's attempt history. This limit is per portrait. |
| Unclassified provider timeout with HTTP 408 | Classifies the error as retryable. On attempt three the worker also marks the portrait failed. | Check the recorded attempt count before expecting another try. |

**Finishing an existing move.** Read status for the same NFT after burn submission. The passing result is a saved minted state with a positive height. If the row still says minting, inspect the relay result through the status handler in `server/profile-nft-migrate.js:123-142` and `:201-203`. A closed new-move switch alone does not explain a stalled replacement.
