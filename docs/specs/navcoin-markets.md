# NAVCoins, Market & Cash In

[HYBRID · Task Node v2](../../superstructure/navcoin-markets/component.toml)

## Where this lives in the app

The unlocked L1 wallet exposes NAVCoins, Market and Cash in. Profile links use `#l1-wallet/navcoins/<slug>` with an optional `/snapshots/<epoch>` for positive integer epochs. [`src/features/wallet/l1/L1WalletView.jsx#VIEWS`](../../src/features/wallet/l1/L1WalletView.jsx) · [`src/features/wallet/l1/profile/index.jsx#profileLocation`](../../src/features/wallet/l1/profile/index.jsx)

## What users can do

The gallery reads reserve proofs and book depth. B24, A666 and BMNRC are metadata candidates. B23 is marked retired. Discovery derives separate primary and order book capabilities from chain data. [`src/features/wallet/l1/gallery/model.js#readCoin`](../../src/features/wallet/l1/gallery/model.js) · [`server/l1/navcoin-metadata.json#retired`](../../server/l1/navcoin-metadata.json) · [`server/l1/navcoin-registry.js#discoverRegistry`](../../server/l1/navcoin-registry.js)

The wallet can prepare and submit market actions. Book purchases do not add tracked subscription inventory and cannot be cashed in at NAV. Cash in checks both tracked holdings and asset balance, and refuses a quote if the subscription balances are truncated. [`src/features/wallet/l1/market/transaction.js#prepareAction`](../../src/features/wallet/l1/market/transaction.js) · [`src/features/wallet/l1/market/transaction.js#submitAction`](../../src/features/wallet/l1/market/transaction.js) · [`src/features/wallet/l1/primary/model.js#subscriberQuote`](../../src/features/wallet/l1/primary/model.js) · [`src/features/wallet/l1/primary/model.js#trackedBalance`](../../src/features/wallet/l1/primary/model.js)

## How it fits together (data layer, APIs & dependencies)

The registry and config routes serve wallet discovery. The registry tries a configured relay first. Direct discovery compares start and end tip hashes and rejects a changed tip. [`server/l1/navcoin-routes.js#handleNavcoinRoutes`](../../server/l1/navcoin-routes.js) · [`server/l1/navcoin-registry.js#build`](../../server/l1/navcoin-registry.js) · [`server/l1/navcoin-registry.js#discoverRegistry`](../../server/l1/navcoin-registry.js)

A cached registry is fresh for eight seconds. Until two minutes it can be returned during refresh. Older reads wait for the build. [`server/l1/navcoin-registry.js#getNavcoinRegistry`](../../server/l1/navcoin-registry.js)

Creation rounds gross atoms up from quantity times NAV divided by 1,000,000. It rounds up again with a 10,000–10,500 basis point multiplier. Cash-in rounds the holder’s share down with 9,500–10,000 basis points and checks principal and capacity. [`src/features/wallet/l1/primary/model.js#creationQuote`](../../src/features/wallet/l1/primary/model.js) · [`src/features/wallet/l1/primary/model.js#subscriberQuote`](../../src/features/wallet/l1/primary/model.js)

## Display and transaction freshness

The gallery marks a known age stale above its limit. Primary actions reject age at or above `max_nav_age_blocks` and policies expiring within three blocks. They also check the finalized packet and route state. [`src/features/wallet/l1/gallery/model.js#freshness`](../../src/features/wallet/l1/gallery/model.js) · [`src/features/wallet/l1/primary/model.js#primaryReady`](../../src/features/wallet/l1/primary/model.js)

## Migrations & Verification tests

### Verification tests

- [`src/features/wallet/l1/market/config.test.mjs`](../../src/features/wallet/l1/market/config.test.mjs)
- [`src/features/wallet/l1/market/model.test.mjs`](../../src/features/wallet/l1/market/model.test.mjs)
- [`src/features/wallet/l1/primary/model.test.mjs`](../../src/features/wallet/l1/primary/model.test.mjs)
- [`src/features/wallet/l1/primary/signing.test.mjs`](../../src/features/wallet/l1/primary/signing.test.mjs)
- [`server/l1/profile/profile.test.mjs`](../../server/l1/profile/profile.test.mjs)
