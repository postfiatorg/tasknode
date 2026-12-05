# Wallet availability and settlement

A support engineer can verify here whether a NAVCoin is available to trade, create or redeem, and whether a Solana withdrawal reports that USDC was paid.

All line citations and the worked example are pinned to revision `344abc6`.

A **trade** changes holders. **Creation** issues new units against a reserve. **Redemption**, called **cash-in**, returns the settlement asset for units the member acquired by subscription.

## How to check live status

1. **Check NAVCoin availability.** Use a signed-in account session (`session.accountId`) for the registry, configuration and withdrawal reads.
   - Read `GET /api/l1/navcoin/registry` for the registry.
   - Read `GET /api/l1/navcoin/config?asset_id=ASSET_ID` for one coin.

   Check the asset ID, read time and availability of trading, creation and cash-in. Use Rules 1–5 to interpret the result.
   Source: `server/l1/navcoin-routes.js:39-49`.

2. **Before a new Solana withdrawal, check service readiness.** Read `GET /api/l1/bridge/solana/withdrawals/readiness`. Check readiness and the advertised hours when the service can build payout proofs.

3. **For an existing burn, check its payout status.** Read `GET /api/l1/bridge/solana/withdrawals/BURN_ID`. Only `paid` reports that USDC was paid. Service readiness and the burn’s payout stage are separate observations; readiness is not confirmation of payment. Use Rule 8 to interpret timing.
   Evidence for the readiness and status distinction: `server/l1/proving-window.test.mjs:58-81`.

4. **For a withdrawal stopped before submission, check the operation first.** Inspect whether it became obsolete while waiting—the pre-submission case associated with change `f0e5f23`.

## NAVCoin markets

### 1. Asset identity

**Direct discovery** builds the registry from chain RPC reads. A **settlement route** links a NAVCoin to the asset used to issue or redeem it.

Direct discovery makes four comparisons.

- **Asset:** Reject an asset ID that differs from the requested coin.
- **Reserve proof:** Reject a proof for a different coin.
- **Supply route:** For a selected route, check the returned supply record’s `route_id`, `native_nav_asset_id` and `settlement_asset_id` against the route, coin and settlement asset.
- **Order book:** Reject mismatched asset pairs; asks and bids must use the requested pair in opposite directions.

Select a settlement route only when exactly one names this coin as its native NAV asset. With zero or multiple matches the registry leaves the route unset.

`server/l1/navcoin-registry.js:13-32`, `server/l1/navcoin-registry.js:38-48`.

### 2. Market availability

A **quote market** names the asset buyers pay. For a nonretired, six-decimal coin, the wallet opens trading in that market when either side has a live offer or creation is ready.

Creation and cash-in require the route’s price to match the latest finalized reserve reading by both epoch and hash. If those differ, an open offer can still trade.

`server/l1/navcoin-registry.js:6`, `server/l1/navcoin-registry.js:45-52`, `src/features/wallet/l1/primary/model.js:7-15`.

### 3. Cost to create

Amounts use millionths of a unit. The wallet first rounds the principal up to a whole millionth when needed. It then applies the issue multiplier and rounds the result up to the same precision.

The multiplier ranges from 10,000 to 10,500 basis points: 100% to 105%. The buyer needs sufficient settlement funds and route capacity.

**Creation example**

- Principal: 1,000,000 millionths.
- Issue multiplier: 10,050 basis points, or 100.5%.
- Cost: `1,000,000 × 10,050 ÷ 10,000 = 1,005,000` millionths.

The result is already a whole number of millionths, so no rounding increment is needed in this example.

`src/features/wallet/l1/primary/model.js:5-24`, `src/features/wallet/l1/primary/model.js:38-48`.

### 4. Cash-in limit

The member needs both a recorded subscription and the coin balance. Order-book purchases alone do not qualify.

The reserve must cover the principal, and the wallet’s settlement-asset balance limit must allow the proceeds.

`src/features/wallet/l1/primary/model.js:89-99`.

### 5. Registry freshness

The **registry cache** stores the discovered list. Eight seconds and 120 seconds are thresholds for the saved list’s age, not polling intervals:

| Cache age | Behaviour |
| --- | --- |
| Less than 8 seconds | Return the saved list immediately. |
| At least 8 seconds but less than 120 seconds | Serve the saved list during a shared refresh. |
| At least 120 seconds | Callers wait for the refresh. |

Direct discovery rejects a change in the chain-tip hash between its first and last reads.

`server/l1/navcoin-registry.js:54-81`.

## Solana withdrawals

### 6. Recipient

The address must decode to a canonical 32-byte public key on the Ed25519 curve. A program-derived address fails this check.

The **relay**, which checks the destination on Solana, must explicitly allow that exact address as a wallet.

`src/features/wallet/l1/bridge/solana-withdrawal.js:32-59`.

### 7. Available funds

The payout service names the **series**: a specific issuance of Solana-backed funds it can pay.

The wallet must find exactly one matching row in a complete balance list. That row must have a source-series ID and match the issuer, asset family and **source bucket**, the reserve backing those units.

A frozen row contributes zero. Otherwise, use the total balance, capped by the spendable amount when supplied.

`src/features/wallet/l1/bridge/solana-withdrawal.js:72-90`.

### 8. Payout timing

At or after 30 minutes, an open payout is late and its polling interval rises from eight seconds to 60 seconds.

`paid` and `failed` are terminal states.

`src/features/wallet/l1/bridge/solana-withdrawal.js:12-20`.

## Run the local fixtures

From the repository root at revision `344abc6`, run:

```sh
node --test \
  src/features/wallet/l1/market/config.test.mjs \
  src/features/wallet/l1/primary/model.test.mjs \
  src/features/wallet/l1/bridge/solana-withdrawal.test.mjs \
  server/l1/proving-window.test.mjs
```

## Fixture coverage and gaps

**Coverage:**

- **Market identity and availability:** substituted wrong IDs, a missing route and the open-offer/stale-price example. See `src/features/wallet/l1/market/config.test.mjs:29-36`, `src/features/wallet/l1/market/config.test.mjs:45-50`, `src/features/wallet/l1/market/config.test.mjs:68-81`.
- **Creation and cash-in:** creation-cost fixtures and subscription-based cash-in limits. See `src/features/wallet/l1/primary/model.test.mjs:7-12`, `src/features/wallet/l1/primary/model.test.mjs:30-36`, `src/features/wallet/l1/primary/model.test.mjs:42-46`.
- **Solana withdrawals:** recipient checks, available-funds checks and the exact 30-minute boundary. See `src/features/wallet/l1/bridge/solana-withdrawal.test.mjs:40-74`, `src/features/wallet/l1/bridge/solana-withdrawal.test.mjs:87-102`, `src/features/wallet/l1/bridge/solana-withdrawal.test.mjs:188-194`.
- **Live-status interpretation:** service readiness and payout stage as separate observations. See `server/l1/proving-window.test.mjs:58-81`.

**Known gaps:** No test covers two matching routes or the eight- and 120-second cache-age boundaries. Fixture results do not establish current live status; use the checks above for that.
