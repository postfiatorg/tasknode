# NAVCoin trades and Solana-backed withdrawals

A visible coin can be available to buy from another holder while creation and redemption are closed. The order book matches buyers with sellers. Creation issues new units against a reserve under the chain's pricing policy. The wallet calls redemption of a subscription “cash-in.” Cash-in returns the route’s settlement asset. Sending Solana-backed funds to Solana is a separate withdrawal, with its own recipient and payout checks. Code revision: `344abc6`.

| Member's action | What makes it available |
| --- | --- |
| Trade on the book | For a nonretired six-decimal asset, the registry needs a quote market and either an open offer or a ready primary market. Book availability alone promises no fill. See rule 3. |
| Create new units | The route must pass the pricing, reserve and capacity checks. The buyer must cover the quote in the settlement asset. See rules 2–4 and `src/features/wallet/l1/primary/model.js:38-48`. Funding fixture in `src/features/wallet/l1/primary/model.test.mjs:42`. |
| Cash in units | The amount must fit both the member's tracked subscriptions and their wallet balance. Units bought on the book cannot by themselves fund a cash-in. The matching reserve must cover the principal and the receiving line must accommodate the proceeds. See `src/features/wallet/l1/primary/model.js:89-99` and the cash-in fixture in `src/features/wallet/l1/primary/model.test.mjs:30-36`. |

## Can the wallet offer this action?

| Rule | Decision | Evidence and test |
| --- | --- | --- |
| 1. Identify the coin | During direct discovery, asset info and reserve proof must name the requested asset. The route's supply record and both sides of the order book must match their requested identities. Reject a mismatched reply before building the list. | `server/l1/navcoin-registry.js:13-32`. The fixture substitutes a different ID in each of four reads: `src/features/wallet/l1/market/config.test.mjs:45-49`. |
| 2. Select a route | The route connects the coin to its settlement asset. Select it only when exactly one route matches. Zero or multiple matches leave the route unset. | `server/l1/navcoin-registry.js:19-23` and `:38-48`. Missing route: `src/features/wallet/l1/market/config.test.mjs:29-36`. No test cited for two matching routes. |
| 3. Compare pricing | If the newest finalized reserve reading has a different epoch or hash from the route's pricing record, creation and cash-in close. An eligible six-decimal coin with an open, unexpired offer can still trade on the book. | `src/features/wallet/l1/primary/model.js:7-15`, `server/l1/navcoin-registry.js:6` and `:45-52`. A newer reading and a live offer in the same fixture: `src/features/wallet/l1/market/config.test.mjs:68-80`. |
| 4. Quote creation | Round the NAV principal upward in millionths of the settlement unit, then apply the issue multiplier and round upward again. With a principal of 1,000,000 and a multiplier of 10,050 basis points, the buyer owes 1,005,000. | `src/features/wallet/l1/primary/model.js:17-24`. The fixture also exercises a fractional principal: `src/features/wallet/l1/primary/model.test.mjs:7-11`. |

## Can a Solana withdrawal proceed?

5. **Confirm the recipient.** Before accepting a destination, the client checks for a canonical 32-byte on-curve address. The relay must return that same address, classify it as a wallet and explicitly allow it. Failure to read the recipient leaves it unconfirmed. Code: `src/features/wallet/l1/bridge/solana-withdrawal.js:32-59`. Test: `src/features/wallet/l1/bridge/solana-withdrawal.test.mjs:48-73`.

6. **Use the wallet's spendable units.** The payout service identifies the series it can pay. Match exactly one balance row in a complete result, checking the issuer, asset family and source bucket. A frozen row supplies zero. Otherwise cap the available units at the smaller of total and spendable balance, if the latter is present. Code: `src/features/wallet/l1/bridge/solana-withdrawal.js:72-89`. Test: `src/features/wallet/l1/bridge/solana-withdrawal.test.mjs:87-100`.

## Service level

**Discovery is up** when the wallet returns the requested coin with its read time and an availability decision for each action. Rule 7: a cached list under 8 seconds old returns immediately. At 8 seconds it can still return while one shared refresh runs. At 120 seconds callers must wait for that refresh. Direct discovery rejects a changed tip hash across the read. Thus a 60-second-old list can coexist with a failing chain read. Code: `server/l1/navcoin-registry.js:54-80`. No test cited for the two cache boundaries.

**Payout tracking is up** when the wallet can read the payout stage for a submitted burn. Rule 8: after 30 minutes an open payout is late and the suggested polling delay rises from 8 seconds to 60 seconds. The terminal stages are paid and failed. Only paid reports that USDC was paid on Solana. Code: `src/features/wallet/l1/bridge/solana-withdrawal.js:12-19`. Boundary test: `src/features/wallet/l1/bridge/solana-withdrawal.test.mjs:190-193`. These fixtures exercise wallet decisions using simulated responses. A real payout requires its own settlement evidence.
