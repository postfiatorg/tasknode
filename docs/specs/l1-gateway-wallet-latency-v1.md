# Wallet payment timing and recovery

[CODE · Task Node v2](../../superstructure/l1-wallet-and-fastpay/component.toml)

## Where this lives in the app

[Wallet](l1-wallet-and-fastpay.md) → Send shows payment status and offers apply recovery for stalled payments. [`src/features/wallet/l1/Send.jsx#Send`](../../src/features/wallet/l1/Send.jsx)

Certificate finality, parallel forwarding (`L1_GATEWAY_PARALLEL`) and timing logs (`L1_LATENCY_DEBUG`) default off. The checked-in Docker build arguments and process configuration do not opt in. [`src/features/wallet/l1/core.js#L1WalletCore`](../../src/features/wallet/l1/core.js) · [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`Dockerfile#build`](../../Dockerfile) · [`fly.toml#env`](../../fly.toml)

## What users can do

The wallet can show Final (certified) before Spendable when the build sets `VITE_FASTPAY_CERTIFICATE_FINALITY=true` and the proxy advertises `durable_enqueue`. Otherwise the transfer waits for ordinary apply. [`src/features/wallet/l1/core.js#L1WalletCore`](../../src/features/wallet/l1/core.js) · [`src/features/wallet/l1/lib/fastpay.js#fetchFastPayContext`](../../src/features/wallet/l1/lib/fastpay.js) · [`src/features/wallet/l1/lib/fastpay.js#executeFastPayTransfer`](../../src/features/wallet/l1/lib/fastpay.js) · [`src/features/wallet/l1/Send.jsx#Send`](../../src/features/wallet/l1/Send.jsx)

Final (certified) means the proxy acknowledged durable enqueue. Recipient funds and sender change cannot be spent until validator apply. For a stalled payment, keep the recovery data and do not send again. [`src/features/wallet/l1/Send.jsx#Send`](../../src/features/wallet/l1/Send.jsx) · [`src/features/wallet/l1/lib/fastpay-finality.js#enqueueTransfer`](../../src/features/wallet/l1/lib/fastpay-finality.js)

## How it fits together (data layer, APIs & dependencies)

### What the timers cover

`L1_LATENCY_DEBUG=true` logs authorization time and elapsed time from receipt to upstream send. The forwarding measurement includes queueing and authorization. The relay maps its forwarding measurement to `relay_hop_ms`. [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`server/l1/relay.js#createRelayServer`](../../server/l1/relay.js)

Parallel forwarding bounds queued plus pending frames at `max(32, 2 × committee size + 16)`. At the default maximum of 25 that gives 66 frames. Serial mode allows 32. [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`shared/fastpay-protocol.js#FASTPAY_MAX_COMMITTEE_SIZE`](../../shared/fastpay-protocol.js)

Parallel requests on one socket can share a session refresh. A matching local invalidation revokes the lease immediately. Revocation on another instance can take the remaining lease time to take effect, up to five seconds by default. Session expiry can end it sooner. [`server/l1/gateway-session.js#socketSession`](../../server/l1/gateway-session.js) · [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`server/session-invalidation.js#invalidateSessions`](../../server/session-invalidation.js)

### Certificate path

The wallet verifies votes, saves the certificate locally and reads it back before requesting durable enqueue. A matching proxy acknowledgment returns `certified` and starts an apply wait. [`src/features/wallet/l1/lib/fastpay.js#executeFastPayTransfer`](../../src/features/wallet/l1/lib/fastpay.js) · [`src/features/wallet/l1/lib/fastpay-finality.js#enqueueTransfer`](../../src/features/wallet/l1/lib/fastpay-finality.js)

On the durable path, each apply RPC races a 15-second timeout. Missing enqueue confirmation or a failed apply wait yields `stalled`. A verified apply quorum returns `applied` and attempts to remove the saved entry. [`src/features/wallet/l1/lib/fastpay-finality.js#applyRpc`](../../src/features/wallet/l1/lib/fastpay-finality.js) · [`src/features/wallet/l1/lib/fastpay-finality.js#enqueueTransfer`](../../src/features/wallet/l1/lib/fastpay-finality.js) · [`src/features/wallet/l1/lib/fastpay-finality.js#waitForApply`](../../src/features/wallet/l1/lib/fastpay-finality.js)

## Retry after a stalled apply

Retry apply checks the saved certificate against the wallet, digest, committee and votes. It reuses the certificate without creating a new order or a second payment charge. [`src/features/wallet/l1/lib/fastpay-finality.js#replayTransfer`](../../src/features/wallet/l1/lib/fastpay-finality.js) · [`src/features/wallet/l1/Send.jsx#Send`](../../src/features/wallet/l1/Send.jsx) · [`src/features/wallet/l1/Send.jsx#retryApply`](../../src/features/wallet/l1/Send.jsx)

## Migrations & Verification tests

### Verification tests

- [`server/l1/gateway-latency.test.mjs`](../../server/l1/gateway-latency.test.mjs)
- [`src/features/wallet/l1/lib/fastpay-finality.test.mjs`](../../src/features/wallet/l1/lib/fastpay-finality.test.mjs)
- [`src/features/wallet/l1/lib/fastpay-send.test.mjs`](../../src/features/wallet/l1/lib/fastpay-send.test.mjs)
