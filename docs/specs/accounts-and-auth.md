# Accounts, Settings & Wallet Linking

[LIVE · Task Node v2](../../superstructure/accounts-and-auth/component.toml)

## Where this lives in the app

Settings opens on General by default. Its sections include Security, Data controls, Billing, Validator and API keys. [`src/app/app-shell-shared.jsx#settingsPageFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/features/settings/AppDialogs.jsx#SettingsModal`](../../src/features/settings/AppDialogs.jsx) · [`src/app/app-shell-shared.jsx#SETTINGS_PAGES`](../../src/app/app-shell-shared.jsx)

## What users can do

The app exposes the current session, provider login, email challenges and wallet login. Password login, reset, switching retained accounts and logout use the account router. Passwords use Argon2id. [`server/index.js#routeApi`](../../server/index.js) · [`server/account-auth-routes.js#handleAccountAuthRoutes`](../../server/account-auth-routes.js) · [`server/repositories/account-passwords.js#passwordHash`](../../server/repositories/account-passwords.js) · [`server/repositories/account-passwords.js#ARGON2_OPTIONS`](../../server/repositories/account-passwords.js)

`/api/auth/logout` removes the current account from this browser and can switch to the first remaining account. `/api/auth/logout-all` revokes the browser’s retained account set and destroys the current session. [`server/account-auth-routes.js#handleAccountAuthRoutes`](../../server/account-auth-routes.js) · [`server/account-switching.js#accountLogoutCurrent`](../../server/account-switching.js) · [`server/account-switching.js#accountLogoutAll`](../../server/account-switching.js)

### Sign in with Task Node

Configured first-party clients request one-time identity sharing at `/oauth/identity/authorize`. The request uses the registered redirect URI, state, nonce and an S256 challenge. Unconfigured endpoints return 404. [`server/identity-sign-in.js#configuredIdentityClients`](../../server/identity-sign-in.js) · [`server/identity-sign-in.js#authorizationRequest`](../../server/identity-sign-in.js) · [`server/identity-sign-in.js#authorize`](../../server/identity-sign-in.js) · [`server/identity-sign-in.js#handleIdentityRoute`](../../server/identity-sign-in.js)

Each registered client has a unique ID, display name, canonical HTTPS redirect and SHA-256 secret digest. The consent screen shows the app, account ID, handle and verified GitHub name, with placeholders for missing names. [`server/identity-sign-in.js#configuredIdentityClients`](../../server/identity-sign-in.js) · [`server/identity-sign-in.js#authorize`](../../server/identity-sign-in.js)

Login resumption and consent each last ten minutes. Consent binds to the account and session. Cancel sends `access_denied`. Approval returns a single-use code valid for 60 seconds. PostgreSQL commits issuance and the approval event together. If the audit write fails, the transaction aborts. [`server/repositories/identity-challenges.js#saveIdentityRequest`](../../server/repositories/identity-challenges.js) · [`server/repositories/identity-challenges.js#createConsent`](../../server/repositories/identity-challenges.js) · [`server/identity-sign-in.js#decide`](../../server/identity-sign-in.js) · [`server/repositories/identity-challenges.js#createIdentityCode`](../../server/repositories/identity-challenges.js)

## How it fits together (data layer, APIs & dependencies)

The same-origin consent form uses a single-use CSRF value. Both approval and cancellation return state to the registered callback. [`server/identity-sign-in.js#decide`](../../server/identity-sign-in.js) · [`server/repositories/identity-challenges.js#consumeConsent`](../../server/repositories/identity-challenges.js)

The backend exchanges the code at `/oauth/identity/token` using a form with the authorization-code grant, client credentials, callback and verifier. The response contains account ID, handle, verified GitHub name or null, nonce, client ID and Unix issue and expiry times 60 seconds apart. It grants no terminal session. [`server/repositories/identity-challenges.js#consumeIdentityCode`](../../server/repositories/identity-challenges.js) · [`server/identity-sign-in.js#sharedIdentity`](../../server/identity-sign-in.js) · [`server/identity-sign-in.js#exchange`](../../server/identity-sign-in.js) · [`server/request-body-contracts.js#identityTokenBody`](../../server/request-body-contracts.js)

### Wallet links

A signed-in account requests `/api/account/l1-wallet/challenge` and posts the response to `/api/account/l1-wallet/link`. The server checks the appointed everyday key and epoch, the signed challenge and the message key binding. [`server/l1/wallet-link-routes.js#handleAccountL1WalletRoute`](../../server/l1/wallet-link-routes.js) · [`server/l1/wallet-link-routes.js#verifyOnChainEverydayKey`](../../server/l1/wallet-link-routes.js) · [`server/wallet-proof.js#verifyOptionDWalletBootstrap`](../../server/wallet-proof.js)

Account sign-in, wallet ownership and local vault access are separate. Resetting the account password replaces the credential and revokes account sessions. It cannot recreate the seed in the browser’s encrypted mnemonic vault. [`server/account-password-auth.js#passwordResetVerify`](../../server/account-password-auth.js) · [`src/wallet-core.js#saveEncryptedMnemonicVault`](../../src/wallet-core.js) · [`src/wallet-core.js#unlockEncryptedMnemonicVault`](../../src/wallet-core.js)

Migration 181 permits one wallet record per account and chain. A linked address can have one active owner per chain. [`server/db/migrations/181_account_l1_wallets.sql#account_l1_wallets_active_addr_unique_idx`](../../server/db/migrations/181_account_l1_wallets.sql)

## Network preference

Legacy and L1 links use separate records. The network preference defaults to `legacy` in SQL. L1-only configuration can override the effective mode. [`server/db/migrations/103_account_linked_wallets.sql#account_linked_wallets`](../../server/db/migrations/103_account_linked_wallets.sql) · [`server/db/migrations/181_account_l1_wallets.sql#account_l1_wallets`](../../server/db/migrations/181_account_l1_wallets.sql) · [`server/db/migrations/182_account_network_preferences.sql#account_network_preferences`](../../server/db/migrations/182_account_network_preferences.sql) · [`server/l1/account-network-mode.js#getAccountNetworkModeRecord`](../../server/l1/account-network-mode.js)

## Migrations & Verification tests

### Migrations

- [`103_account_linked_wallets.sql`](../../server/db/migrations/103_account_linked_wallets.sql)
- [`113_auth_sessions.sql`](../../server/db/migrations/113_auth_sessions.sql)
- [`114_auth_challenges.sql`](../../server/db/migrations/114_auth_challenges.sql)
- [`119_app_accounts.sql`](../../server/db/migrations/119_app_accounts.sql)
- [`128_multi_account_password_wallet_isolation.sql`](../../server/db/migrations/128_multi_account_password_wallet_isolation.sql)
- [`181_account_l1_wallets.sql`](../../server/db/migrations/181_account_l1_wallets.sql)
- [`182_account_network_preferences.sql`](../../server/db/migrations/182_account_network_preferences.sql)

### Verification tests

- [`scripts/auth-session-repository-smoke.mjs`](../../scripts/auth-session-repository-smoke.mjs)
- [`scripts/auth-challenge-repository-smoke.mjs`](../../scripts/auth-challenge-repository-smoke.mjs)
- [`scripts/multi-account-password-wallet-smoke.mjs`](../../scripts/multi-account-password-wallet-smoke.mjs)
- [`server/wallet-proof-option-d.test.mjs`](../../server/wallet-proof-option-d.test.mjs)
- [`server/l1/account-network-mode.test.mjs`](../../server/l1/account-network-mode.test.mjs)
- [`server/l1/wallet-balance-link.test.mjs`](../../server/l1/wallet-balance-link.test.mjs)
- [`scripts/identity-sign-in-smoke.mjs`](../../scripts/identity-sign-in-smoke.mjs)
- [`scripts/identity-challenges-smoke.mjs`](../../scripts/identity-challenges-smoke.mjs)
