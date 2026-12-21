# Wallet (L1 FastPay & Legacy)

[LIVE · Task Node v2](../../superstructure/l1-wallet-and-fastpay/component.toml)

## Where this lives in the app

`#wallet` selects the primary wallet by network. The app also has a gated `#l1-wallet` view. The network switch saves the account preference at `/api/account/network-mode`. Forced L1 mode hides the switch. [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`src/features/wallet/PrimaryWalletView.jsx#PrimaryWalletView`](../../src/features/wallet/PrimaryWalletView.jsx) · [`src/app/network-mode-store.js#saveAccountNetworkMode`](../../src/app/network-mode-store.js) · [`src/app/NetworkModeUi.jsx#NetworkModeSwitch`](../../src/app/NetworkModeUi.jsx) · [`src/app/NetworkMode.jsx#setMode`](../../src/app/NetworkMode.jsx)

## What users can do

The unlocked L1 wallet shows Home, Deposit & withdraw, NAVCoins, Market, Cash in, Send and Activity. Wallet tools offer Download encrypted backup and Lock L1 wallet. The primary wallet also offers Legacy wallet unless L1 mode is forced. [`src/features/wallet/l1/L1WalletView.jsx#VIEWS`](../../src/features/wallet/l1/L1WalletView.jsx) · [`src/features/wallet/l1/L1WalletView.jsx#WalletMenu`](../../src/features/wallet/l1/L1WalletView.jsx) · [`src/features/wallet/PrimaryWalletView.jsx#PrimaryWalletView`](../../src/features/wallet/PrimaryWalletView.jsx)

Activity labels Solana bridge credits and withdrawal burns in PFUSDC for the matching testnet genesis. It sorts those history pages newest first and flags limited coverage when the index is unavailable. [`src/features/wallet/l1/activity-model.js#activityPage`](../../src/features/wallet/l1/activity-model.js) · [`shared/solana-testnet.js#SOLANA_TESTNET`](../../shared/solana-testnet.js)

## How it fits together (data layer, APIs & dependencies)

### Local wallet

The chain defaults to `postfiat-testnet-1`. Genesis selection checks `TASKNODE_L1_GENESIS_HASH`, `POSTFIAT_GENESIS_HASH` and the build value `VITE_POSTFIAT_GENESIS_HASH` in order before using the bundled pin. [`shared/l1-domain.js#configuredL1ChainId`](../../shared/l1-domain.js) · [`shared/l1-domain.js#GENESIS_HASH`](../../shared/l1-domain.js)

The wallet uses WASM for root key generation and everyday key appointment. Local vault encryption uses PBKDF2 and AES-256-GCM. [`src/features/wallet/l1/core.js#L1WalletCore`](../../src/features/wallet/l1/core.js) · [`src/features/wallet/l1/lib/vault.js#encryptVault`](../../src/features/wallet/l1/lib/vault.js)

### FastPay

Wrap moves consensus funds into FastPay. Transfer and merge use `owned_sign_v3` and `owned_apply_v3`. Unwrap uses `owned_unwrap_sign_v3` and `owned_unwrap_apply_v3`. [`src/features/wallet/l1/lib/fastpay.js#executeWrapToFastPay`](../../src/features/wallet/l1/lib/fastpay.js) · [`src/features/wallet/l1/lib/fastpay.js#executeFastPayTransfer`](../../src/features/wallet/l1/lib/fastpay.js) · [`src/features/wallet/l1/lib/fastpay.js#executeFastPayMerge`](../../src/features/wallet/l1/lib/fastpay.js) · [`src/features/wallet/l1/lib/fastpay.js#executeUnwrapFromFastPay`](../../src/features/wallet/l1/lib/fastpay.js)

The r12 bounds allow 64 inputs and 512 KiB of certificate JSON. For 25 validators the threshold is 17. Input selection accounts for fees. [`shared/fastpay-protocol.js#FASTPAY_MAX_INPUTS`](../../shared/fastpay-protocol.js) · [`shared/fastpay-protocol.js#MAX_CERT_JSON_BYTES`](../../shared/fastpay-protocol.js) · [`shared/fastpay-protocol.js#fastpayQuorumThreshold`](../../shared/fastpay-protocol.js) · [`src/features/wallet/l1/lib/fastpay.js#planFastPayTransfer`](../../src/features/wallet/l1/lib/fastpay.js) · [`shared/fastpay-protocol.js#FASTPAY_MAX_COMMITTEE_SIZE`](../../shared/fastpay-protocol.js)

## Payment recovery

[Certificate recovery](l1-gateway-wallet-latency-v1.md) replays a saved certificate. On a proxy connection error, a configured gateway can look for the exact signed transfer, asset or offer in a committed single-transaction batch without resubmitting. This excludes FastPay wrap. The relay disables this recovery hook. [`src/features/wallet/l1/lib/fastpay-finality.js#replayTransfer`](../../src/features/wallet/l1/lib/fastpay-finality.js) · [`server/l1/submit-recovery.js#createSubmitRecovery`](../../server/l1/submit-recovery.js) · [`server/l1/gateway.js#registerL1Gateway`](../../server/l1/gateway.js) · [`server/l1/relay.js#createRelayServer`](../../server/l1/relay.js) · [`src/features/wallet/l1/lib/fastpay.js#executeWrapToFastPay`](../../src/features/wallet/l1/lib/fastpay.js)

Self-unwrap can report `unwrap_sync_pending` while the consumed inputs and consensus balance catch up. The wallet resubscribes after socket reconnects. [`src/features/wallet/l1/core.js#L1WalletCore`](../../src/features/wallet/l1/core.js)

## Migrations & Verification tests

### Migrations

- [`046_wallet_initiation_grants.sql`](../../server/db/migrations/046_wallet_initiation_grants.sql)
- [`103_account_linked_wallets.sql`](../../server/db/migrations/103_account_linked_wallets.sql)
- [`181_account_l1_wallets.sql`](../../server/db/migrations/181_account_l1_wallets.sql)
- [`182_account_network_preferences.sql`](../../server/db/migrations/182_account_network_preferences.sql)

### Verification tests

- [`src/features/wallet/l1/lib/fastpay.test.mjs`](../../src/features/wallet/l1/lib/fastpay.test.mjs)
- [`src/features/wallet/l1/lib/wallet-subscribe.test.mjs`](../../src/features/wallet/l1/lib/wallet-subscribe.test.mjs)
- [`src/features/wallet/l1/lib/tx-builder.test.js`](../../src/features/wallet/l1/lib/tx-builder.test.js)
- [`src/features/wallet/l1/custody-browser.test.mjs`](../../src/features/wallet/l1/custody-browser.test.mjs)
- [`server/l1/submit-recovery.test.mjs`](../../server/l1/submit-recovery.test.mjs)
- [`src/app/network-mode-store.test.mjs`](../../src/app/network-mode-store.test.mjs)
- [`src/features/wallet/l1/lib/fastpay-finality.test.mjs`](../../src/features/wallet/l1/lib/fastpay-finality.test.mjs)
- [`src/features/wallet/l1/lib/fastpay-send.test.mjs`](../../src/features/wallet/l1/lib/fastpay-send.test.mjs)
