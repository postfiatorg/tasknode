# From portrait review to a replacement NFT

To check a missing portrait, first identify whether the member requested new artwork or moved an existing NFT. A rejected render supplies no new portrait to mint. A move takes an already minted portrait from the legacy chain to Post Fiat L1 v2. The migration relay, the service that submits and tracks its replacement, works from the existing NFT. That move burns the original and mints a replacement. Code revision `344abc6`.

## Which portraits pass?

1. **Require a readable review.** The reviewer returns a decision, a title and two lists of findings. A malformed review gets one more attempt with the same image. Two invalid reviews end image review with `profile_nft_image_review_invalid`. See `server/profile-nft-image-review.js:17-24` and `:40-59`. Tests exercise malformed replies at `server/profile-nft-safeguards.test.mjs:28-43`.
2. **Reject any privacy finding.** Text visible in the image is one example. The privacy list takes precedence over the approval flag. See `server/profile-nft-image-review.js:7-12` and `:48-51`. The privacy rejection test is `scripts/profile-nft-art-smoke.mjs:96`.
3. **Distinguish a blocking art defect from a style note.** A hard defect, such as an unreadable central figure, rejects the image. An unapproved image with no art findings also fails. Soft findings alone, such as a generic style, pass even with approval set to false. The worker keeps each distinct note once. See `server/profile-nft-image-review.js:8-10` and `:49-57`. Hard defects, empty rejection and a soft note are tested at `server/profile-nft-safeguards.test.mjs:44-50`. No test for duplicate notes.

## When does a move finish?

A status request initially reports `not_started`. The member prepares a claim (`claim_pending`), signs it (`claim_signed`) and submits the burn (`burn_submitted`). The relay then works on the replacement (`minting`). Only a relay result of `minted` with a positive block height lets the server save the mint as complete. See `server/profile-nft-migrate.js:123-143`, `:238`, `:279` and `:297`. The end-to-end fixture records height 2051 at `server/profile-nft-migrate.test.mjs:71-128`. No test for height zero.

With new moves closed, status still works. Starting, signing or burning a pre-burn move returns 403. Starting an existing `burn_submitted` or `minting` move asks the relay for its current result and restarts the mint if it is unfinished and idle. See `server/profile-nft-migrate.js:33-36` and `:199-215`. The closed-window fixture exercises a mint in progress at `server/profile-nft-migrate.test.mjs:136-188`.

## Service level checks for rendering and migration

For a new portrait, check `profile_nft_render_jobs` for completion and the portrait for its saved image content ID and title. On failure, read the code, HTTP status and attempt in `profile_nft_render_failed`. A provider that runs out of credit can return HTTP 402. Without a more specific code the worker marks this permanent. A portrait that has used all its allowed provider calls also stops. A timeout (408) can retry until attempt three. Issue #339 reports that members were told to expect another attempt after retries were exhausted. Check the stored state before promising a retry. Restoring credit does not requeue a failed job. See `server/profile-nft-failures.js:11-31`, `server/profile-nft-render-worker.js:93-122` and `server/repositories/profile-nft-render-jobs.js:89-100`.

For a move, send `POST /api/profile/nft/migrate` with `phase: status` and the original `nftId`. After the burn, the completion evidence is the replacement ID and a positive mint height. This status request can advance an outstanding mint (`server/profile-nft-migrate.js:123-143` and `:199-204`).
