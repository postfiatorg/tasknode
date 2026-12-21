# App Shell & Router

[LIVE · Task Node v2](../../superstructure/app-shell-and-router/component.toml)

## Where this lives in the app

The browser mounts App at `root`. The shell reads the first hash segment, includes registered extension IDs and falls back to Chat for unknown views. [`src/main.jsx#createRoot`](../../src/main.jsx) · [`src/app/app-shell-shared.jsx#APP_VIEWS`](../../src/app/app-shell-shared.jsx) · [`src/app/app-shell-shared.jsx#viewFromLocation`](../../src/app/app-shell-shared.jsx)

## What users can do

The sidebar changes views, closes open menus and collapses on mobile. Settings resolves its own page and defaults to General. Returning to Chat clears the hash. [`src/app/App.jsx#navigateToView`](../../src/app/App.jsx) · [`src/app/app-shell-shared.jsx#settingsPageFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/app/app-shell-shared.jsx#writeViewLocation`](../../src/app/app-shell-shared.jsx)

Task links use `#tasks/<id>` or `#tasks?taskId=<id>`. A nonempty `taskId` inside the hash takes precedence over the path. The parser ignores the page query. For `#docs/<slug>`, Help handles slugs that fail the 36-character hex-and-hyphen test. [`src/app/app-shell-shared.jsx#taskIdFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/app/app-shell-shared.jsx#viewFromLocation`](../../src/app/app-shell-shared.jsx)

## How it fits together (data layer, APIs & dependencies)

A signed-out first state with a stored session hint triggers one retry after 350 ms. A second signed-out result clears the hint. [`src/app/app-shell-shared.jsx#fetchAppStateWithSessionRetry`](../../src/app/app-shell-shared.jsx)

The JSON client defaults to no-store. The event-stream helper retries marked failures after 750 ms, 2 seconds and 5 seconds by default. Aborting stops retries. [`src/api.js#requestJson`](../../src/api.js) · [`src/api.js#requestEventStream`](../../src/api.js)

### Wallet refresh

The shell polls a linked Legacy balance every second when signed in and both network selections agree on Legacy. It also listens for wallet activity when EventSource is available. [`src/app/App.jsx#legacyBalanceEnabled`](../../src/app/App.jsx) · [`src/app/App.jsx#scheduleWalletRefresh`](../../src/app/App.jsx) · [`src/app/app-shell-shared.jsx#WALLET_BALANCE_REFRESH_MS`](../../src/app/app-shell-shared.jsx)

## Migrations & Verification tests

### Verification tests

- [`src/app/legacy-wallet-polling.test.mjs`](../../src/app/legacy-wallet-polling.test.mjs)
- [`scripts/route-smoke.mjs`](../../scripts/route-smoke.mjs)
