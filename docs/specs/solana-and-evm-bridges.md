# Deposit & Withdraw (Solana & EVM Bridges)

[CODE · Task Node v2](../../superstructure/solana-and-evm-bridges/component.toml)

## Where this lives in the app

The L1 wallet’s Deposit & withdraw tab selects direction and network. The gateway dispatches bridge requests under `/api/l1/bridge`. [`src/features/wallet/l1/L1WalletView.jsx#VIEWS`](../../src/features/wallet/l1/L1WalletView.jsx) · [`src/features/wallet/l1/bridge/index.jsx#BridgeTab`](../../src/features/wallet/l1/bridge/index.jsx) · [`server/l1/bridge-routes.js#handleBridgeRoutes`](../../server/l1/bridge-routes.js)

## What users can do

Phantom signs Solana deposits. The browser checks intent and transaction shape before forwarding. Ethereum deposit progress tracks MetaMask confirmation, proof and PFUSDC credit separately. [`src/features/wallet/l1/bridge/SolanaDeposit.jsx#SolanaDeposit`](../../src/features/wallet/l1/bridge/SolanaDeposit.jsx) · [`src/features/wallet/l1/bridge/solana-session.js#sendDeposit`](../../src/features/wallet/l1/bridge/solana-session.js) · [`src/features/wallet/l1/bridge/solana-shape.js#checkDepositShape`](../../src/features/wallet/l1/bridge/solana-shape.js) · [`src/features/wallet/l1/bridge/index.jsx#Track`](../../src/features/wallet/l1/bridge/index.jsx)

Withdrawals have separate burn and payout steps. The Solana UI checks the recipient and tracks a payout job. The Ethereum view tracks withdrawal by burn ID. [`src/features/wallet/l1/bridge/solana-withdrawal.js#checkRecipient`](../../src/features/wallet/l1/bridge/solana-withdrawal.js) · [`src/features/wallet/l1/bridge/solana-withdrawal.js#submitBurn`](../../src/features/wallet/l1/bridge/solana-withdrawal.js) · [`src/features/wallet/l1/bridge/solana-withdrawal.js#payoutJob`](../../src/features/wallet/l1/bridge/solana-withdrawal.js) · [`src/features/wallet/l1/bridge/EthereumWithdraw.jsx#EthereumWithdraw`](../../src/features/wallet/l1/bridge/EthereumWithdraw.jsx)

## How it fits together (data layer, APIs & dependencies)

### Solana

The testnet-1 binding pins the Solana program, custody and USDC mint. The vault builds the deposit. The bridge exposes readiness, send, recovery and status operations. [`shared/solana-testnet.js#SOLANA_TESTNET`](../../shared/solana-testnet.js) · [`server/l1/solana-vault.js#buildVaultDeposit`](../../server/l1/solana-vault.js) · [`server/l1/solana-bridge.js#handleSolana`](../../server/l1/solana-bridge.js)

The proving window parser accepts a same-day UTC interval. Withdrawal readiness has its own refresh cache. [`server/l1/proving-window.js#parseProvingWindow`](../../server/l1/proving-window.js) · [`server/l1/withdrawal-routes.js#solanaReadiness`](../../server/l1/withdrawal-routes.js)

Registration checks burn ownership. Migration 188 stores burn claims and account limits. The relay also claims burns. A repeated claim switches to status lookup. [`server/l1/withdrawal-routes.js#burnOwnedBy`](../../server/l1/withdrawal-routes.js) · [`server/l1/withdrawal-routes.js#handleWithdrawal`](../../server/l1/withdrawal-routes.js) · [`server/db/migrations/188_solana_withdrawals.sql#solana_withdrawal_claims`](../../server/db/migrations/188_solana_withdrawals.sql) · [`server/db/migrations/188_solana_withdrawals.sql#solana_withdrawal_limits`](../../server/db/migrations/188_solana_withdrawals.sql)

On the hop talking directly to the service, enabling both `L1_SOLANA_WITHDRAWALS_ENABLED` and `L1_SOLANA_WALLET_PROXY` selects the wallet proxy. It uses the burn ID as its idempotency key. Wallet Activity labels matching Solana credits and withdrawal burns in PFUSDC. [`server/l1/withdrawal-routes.js#handleWithdrawal`](../../server/l1/withdrawal-routes.js) · [`server/l1/solana-proxy.js#walletWithdrawal`](../../server/l1/solana-proxy.js) · [`src/features/wallet/l1/activity-model.js#activityPage`](../../src/features/wallet/l1/activity-model.js)

## v2 Quantum-Resistant Chain Status & Known Gaps

Ethereum usage top-ups reconcile account deposits and previously credited amounts separately from the bridge’s PFUSDC credit. [`server/ethereum-deposits.js#syncEthereumTopUpAccount`](../../server/ethereum-deposits.js) · [`server/db/migrations/117_ethereum_deposit_accounts.sql#ethereum_deposit_accounts`](../../server/db/migrations/117_ethereum_deposit_accounts.sql) · [`src/features/wallet/l1/bridge/index.jsx#Track`](../../src/features/wallet/l1/bridge/index.jsx)

## Migrations & Verification tests

### Migrations

- [`117_ethereum_deposit_accounts.sql`](../../server/db/migrations/117_ethereum_deposit_accounts.sql)
- [`188_solana_withdrawals.sql`](../../server/db/migrations/188_solana_withdrawals.sql)

### Verification tests

- [`server/l1/solana-bridge.test.mjs`](../../server/l1/solana-bridge.test.mjs)
- [`server/l1/proving-window.test.mjs`](../../server/l1/proving-window.test.mjs)
- [`server/l1/withdrawal-routes.test.mjs`](../../server/l1/withdrawal-routes.test.mjs)
- [`src/features/wallet/l1/bridge/solana-withdrawal.test.mjs`](../../src/features/wallet/l1/bridge/solana-withdrawal.test.mjs)
- [`scripts/ethereum-deposit-smoke.mjs`](../../scripts/ethereum-deposit-smoke.mjs)
