# Realtime & App State Cache

[LIVE · Task Node v2](../../superstructure/realtime-and-app-state/component.toml)

## Where this lives in the app

The shell reads `/api/app-state`. The session route extracts the session from the same state loader. `taskProjectionRefresh=1` requests a projection refresh. [`src/api.js#fetchAppState`](../../src/api.js) · [`server/index.js#routeApi`](../../server/index.js)

## What users can do

When both network selections are Legacy, the signed-in browser with a linked wallet and EventSource support listens on `/api/events`. Wallet activity prompts a balance read unless the event names another address. [`src/app/App.jsx#scheduleWalletRefresh`](../../src/app/App.jsx) · [`server/index.js#routeApi`](../../server/index.js) · [`src/app/App.jsx#legacyBalanceEnabled`](../../src/app/App.jsx)

Streams require an account. The default limit is four per account per process, with a heartbeat every 25 seconds. Events can reach local subscribers and propagate through PostgreSQL notifications. [`server/app-realtime.js#subscribeRealtimeEvents`](../../server/app-realtime.js) · [`server/app-realtime.js#publishRealtimeEvent`](../../server/app-realtime.js) · [`server/app-realtime.js#startRealtimeNotificationListener`](../../server/app-realtime.js)

## How it fits together (data layer, APIs & dependencies)

### Cache and concurrency

The process caches by account ID or an anonymous key. Defaults are three seconds and 1,000 entries. Anonymous responses pass a separate safety check before storage. [`server/app-state.js#appStateCacheKey`](../../server/app-state.js) · [`server/app-state.js#DEFAULT_APP_STATE_CACHE_TTL_MS`](../../server/app-state.js) · [`server/app-state.js#DEFAULT_APP_STATE_CACHE_MAX_ENTRIES`](../../server/app-state.js) · [`server/app-state.js#shouldCacheAppState`](../../server/app-state.js)

Ordinary reads reuse fresh values. An expired value returns with a refresh flag while the server attempts background work. Cold reads can join an existing promise. [`server/app-state.js#getCachedAppState`](../../server/app-state.js)

The gate defaults to six concurrent computations. Cold misses allow overflow. Signed-in projection refreshes can return a flagged value when busy or compute directly if no value exists. [`server/app-state-gate.js#tryAcquireAppStateCompute`](../../server/app-state-gate.js) · [`server/app-state.js#getCachedAppState`](../../server/app-state.js)

Invalidation advances a generation so an older computation cannot refill that key. Prewarming invalidates first and starts a new read. [`server/app-state.js#invalidateCachedAppState`](../../server/app-state.js) · [`server/app-state.js#computeAndStoreAppState`](../../server/app-state.js) · [`server/app-state.js#prewarmAppState`](../../server/app-state.js)

## Migrations & Verification tests

### Verification tests

- [`scripts/app-state-cache-gate-smoke.mjs`](../../scripts/app-state-cache-gate-smoke.mjs)
- [`scripts/app-state-switch-perf-smoke.mjs`](../../scripts/app-state-switch-perf-smoke.mjs)
- [`scripts/realtime-wallet-events-smoke.mjs`](../../scripts/realtime-wallet-events-smoke.mjs)
