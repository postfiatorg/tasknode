# Accounts, Settings & Auth–Wallet Boundary

## Where this lives in the app

Use the footer to sign in or switch accounts. The L1 sidebar and signed-in
Profile menu open Settings. `#settings` opens General. The controls in
`src/features/settings/AppDialogs.jsx` can also open the modal in place.

| Entry | Route or destination | React surface |
| --- | --- | --- |
| Footer → Log in or sign up / switch, add or remove an account / Log out this account | Session dialogs | `LoginDialog` and `ProfileAccountSwitcher.jsx` |
| Settings → General | `#settings/general` | `SettingsModal` and `GeneralSettings` |
| Security | `#settings/security`, [Report issue](https://github.com/postfiatorg/tasknode/issues/new) | `SecuritySettings` |
| Data controls | `#settings/data`, `/privacy` | `DataSettings` |
| Billing | `#settings/billing` | [BillingSettings](ai-inference-and-billing.md) |
| Validator | `#settings/validator` | [ValidatorSettings](finance-hub-and-research.md) |
| API keys | `#settings/api-keys` | `ResearchKeySettings` |

[LIVE · Task Node v2 · `582d97cd`](../../superstructure/accounts-and-auth/component.toml)

## What users can do

Sign in through a configured OAuth provider, email challenge or password.
Manage connected accounts and security, choose System, Light or Dark
appearance, export or delete account data and switch retained accounts. General
also links to [Connect an agent](connector-mcp-and-telegram.md).

A session selects the app account. Linking a wallet proves control of an
address. Unlocking a local vault permits signing on that device. Each has its
own checks. The footer asks for confirmation before logging out and locking
the vault. The account network preference persists independently of unlock.

## How it fits together (data layer, APIs & dependencies)

### Session and connected identity

`server/index.js` serves `/api/session`, `/api/auth/providers`,
`/api/auth/email/start` and `/api/auth/email/verify`. An email challenge must
be consumed for its intended flow. OAuth uses provider callbacks and state
checks.

`server/auth-oauth-http.js` handles provider communication.
`server/auth-connected-accounts.js` handles connected identities. Telegram
widget authorization at `/api/auth/telegram/authorize` is separate from the
bot webhook.

Migration 119 creates `app_accounts`, `account_email_identities` and
`account_provider_identities`. Migrations 113 and 114 persist `auth_sessions`
and `auth_challenges`. A provider handle displayed in a profile is
insufficient to authenticate the current request.

`server/account-auth-routes.js` handles `/api/auth/password`, reset, password
changes, switching and logout. `server/repositories/account-passwords.js`
hashes with Argon2id. Password credentials are independent of an encrypted
wallet backup.

Migration 128 also defines `device_account_sets` and members.
`/api/auth/accounts/switch` changes the active selection. Recheck the account
before accepting a delayed wallet response. `/api/auth/logout-all` serves a
wider revocation purpose than ordinary logout.

### Sign in with Task Node

Configured first-party apps can ask a member to share identity once.
This flow grants no scopes and creates no device, terminal session, access
token or refresh token. The app manages its own session.

The server reads `TASKNODE_IDENTITY_CLIENTS_JSON` as an array of objects.
Each has a unique `client_id`, a display `name`, one canonical HTTPS
`redirect_uri` and `client_secret_sha256` (64 hex digits, SHA-256 of the
UTF-8 secret). The app backend holds the high-entropy secret. Keep it out
of browser code and URLs. Callback URLs cannot contain user information,
fragments, or preset `code`, `state` or `error` parameters. Missing, empty
or invalid configuration disables both endpoints with HTTP 404.

1. Open `GET /oauth/identity/authorize` with `response_type=code`, `client_id`,
   the exact `redirect_uri`, fresh `state` and `nonce` (1–512 visible ASCII
   characters each), `code_challenge_method=S256` and `code_challenge`.
   Use unpadded base64url of the SHA-256 digest of a fresh
   [PKCE verifier](https://www.rfc-editor.org/rfc/rfc7636#section-4.1).
   Invalid requests fail locally. Signed-out browsers resume the request
   after normal login using a single-use reference bound to a ten-minute
   HttpOnly cookie on the authorize path. Resuming clears the cookie.
   Dismissing login clears the pending link in that tab.
2. Every request shows the app name, current handle, verified GitHub name
   and account ID. Missing names are labeled. The same-origin
   form posts to the authorize path with a single-use CSRF value bound to
   that session, account and request. Cancel returns `error=access_denied`
   and `state`. Approve returns `code` and `state`. Check the returned state
   against the initiating browser session before exchange.
3. Within 60 seconds the app backend sends an
   `application/x-www-form-urlencoded` POST to `/oauth/identity/token` with
   `grant_type=authorization_code`, `client_id`, `client_secret`, the same
   `redirect_uri`, `code` and `code_verifier`. A successful response contains
   exactly `account_id`, `handle` (empty if unset), `github` (linked GitHub
   OAuth username with a matching provider identity, otherwise null),
   `issued_at`, `expires_at`, `nonce` and `client_id`. Check nonce, client
   and validity on the backend. Times are Unix seconds with a 60-second
   validity window from exchange. Use `account_id` as the stable key.

`server/repositories/identity-challenges.js` uses separate kinds in migration
114's `auth_challenges`. Login references and consent expire in ten minutes.
Codes are stored as SHA-256 hashes and bound to the client, callback and PKCE
challenge. A single conditional delete consumes each matching row. The existing
retention job prunes expired rows. PostgreSQL commits each code and its
`user.identity_sign_in.approved` security event together. If auditing fails
or is disabled, approval fails. Local development without PostgreSQL uses
a bounded process-local map and the `identity_sign_in_approved` auth log.

The token endpoint allows 60 malformed requests or failed client checks per
IP address and 1,200 authenticated attempts per client in ten minutes.
Configured endpoints return HTTP 503 while the database is starting.
Responses use `Cache-Control: no-store`. Unsetting the
configuration disables exchange immediately on processes using that config.

### Proof of wallet control

`/api/auth/wallet/start` and `/api/auth/wallet/verify` concern login. Legacy
linking uses `/api/wallet/link/start` and `/api/wallet/link/verify`.
`server/wallet-proof.js` uses ripple-keypairs for the legacy signature and
address check.

The Option D route in `server/l1/wallet-link-routes.js` requires a signed-in
account. POST `/api/account/l1-wallet/challenge` starts the exchange. POST
`/api/account/l1-wallet/link` submits the challenge response and signed
message key binding.

The address is pf followed by 64 lowercase hexadecimal characters. The server
reads the chain account and compares the appointed everyday key and epoch.
Missing configuration, unavailable RPC and an unappointed key are different
failures.

`shared/l1-everyday-key.js` checks current epoch entries against the top-level
public key when epoch history is supplied. It also supports the earlier
named-key representation. A superseded epoch cannot authorize a new link.

`verifyOptionDWalletBootstrap` verifies the ML-DSA-87 challenge and X-Wing
MessageKeyBinding against the same account and signing key. Supplying a fresh
arbitrary signing key is insufficient for a root-derived address.

The multi-account tests exercise the same service with different network
preferences. A proof or balance resolved for one account cannot substitute for
the selected account after a switch.

### Network preference

`server/repositories/account-wallets.js` maintains legacy
`account_linked_wallets` separately from `account_l1_wallets`. Migration 181
limits each active chain/address pair to one owner. A delinked row is
historical evidence.

`server/l1/account-network-mode.js` serves account resolution behind GET and
PUT `/api/account/network-mode`. Migration 182 stores
`account_network_preferences`. The SQL default is legacy. L1-only
configuration can override the effective selection.

## v2 Quantum-Resistant Chain Status & Known Gaps

LIVE covers account access and the Option D linking path for
`postfiat-testnet-1`. Linking requires RPC confirmation and a valid local
proof. Fly enabling L1 does not convert all existing wallet links.

Browser custody survives independently of account login. Resetting a password
cannot recreate an absent seed. The fixtures below check proof and account
separation without asserting an active production session.

## Migrations & Verification tests

### Migrations

- [`server/db/migrations/103_account_linked_wallets.sql`](../../server/db/migrations/103_account_linked_wallets.sql)
- [`server/db/migrations/113_auth_sessions.sql`](../../server/db/migrations/113_auth_sessions.sql)
- [`server/db/migrations/114_auth_challenges.sql`](../../server/db/migrations/114_auth_challenges.sql)
- [`server/db/migrations/119_app_accounts.sql`](../../server/db/migrations/119_app_accounts.sql)
- [`server/db/migrations/128_multi_account_password_wallet_isolation.sql`](../../server/db/migrations/128_multi_account_password_wallet_isolation.sql)
- [`server/db/migrations/181_account_l1_wallets.sql`](../../server/db/migrations/181_account_l1_wallets.sql)
- [`server/db/migrations/182_account_network_preferences.sql`](../../server/db/migrations/182_account_network_preferences.sql)

### Verification tests

- [`scripts/auth-session-repository-smoke.mjs`](../../scripts/auth-session-repository-smoke.mjs)
- [`scripts/auth-challenge-repository-smoke.mjs`](../../scripts/auth-challenge-repository-smoke.mjs)
- [`scripts/identity-sign-in-smoke.mjs`](../../scripts/identity-sign-in-smoke.mjs)
- [`scripts/identity-challenges-smoke.mjs`](../../scripts/identity-challenges-smoke.mjs)
- [`scripts/multi-account-password-wallet-smoke.mjs`](../../scripts/multi-account-password-wallet-smoke.mjs)
- [`server/wallet-proof-option-d.test.mjs`](../../server/wallet-proof-option-d.test.mjs)
- [`server/l1/account-network-mode.test.mjs`](../../server/l1/account-network-mode.test.mjs)
- [`server/l1/wallet-balance-link.test.mjs`](../../server/l1/wallet-balance-link.test.mjs)
