# Password sign-in for an existing account

A member with a linked wallet can add a password without changing their account ID. The wallet authorizes enrollment. Later sign-ins use the password.

This contract describes behavior at commit `344abc6`. Account recovery, duplicate-account handling and profile generation belong to separate workflows.

## Shared rules

### Password length

The enrollment `password` and replacement `newPassword` must contain:

- At least **12 UTF-16 code units**, measured as JavaScript string length.
- At most **1,024 UTF-8 bytes**.

“Invalid password length” below means a failure of either bound.

### Sessions and transport

Send the `tasknode_session` cookie on requests that require a signed-in member. The browser receives the new session ID through `Set-Cookie` (`server/auth-oauth-http.js:8-11`, `server/auth-oauth-http.js:27-45`, `server/runtime-store.js:53`).

All four handlers return HTTP 200 on success. Start returns a challenge. Verify, sign-in and change set the session cookie and return a JSON `session`. To identify the account, read `session.accountId`. Password sessions have `primaryProvider: "password"` and `assurance: "medium"`. The cookie is HttpOnly, uses SameSite=Lax and applies to the whole site. Secure requests get the Secure flag. Handler errors carry a machine-readable `error` and a human-readable `message`.

- **Enrollment and password change** revoke the account’s existing sessions, including the caller’s session, and issue a replacement.
- **Ordinary password sign-in** creates a session and preserves other sessions.
- These operations retain the same account ID.

## Endpoint contract

All four endpoints take JSON by `POST`. The statuses below describe requests that reach the password handler.

### Start enrollment — `/api/account/password/enable/start`

**Request:** `{}`, with the signed-in member’s session cookie.

The account must have a linked wallet and no password.

**HTTP 200** returns `ok`, `message` and a `challenge` object. Save its `id`, `accountId`, `purpose`, `message` and ISO timestamp `expiresAt`. Check that the account is the one being enrolled and that the purpose is `password_enable`.

**Error statuses:**

- **401** `password_login_required` when the member has no session.
- **409** `password_already_enabled` when a credential exists. Use change instead.
- **409** `password_wallet_required` when the account has no linked wallet with an address.

### Verify enrollment — `/api/account/password/enable/verify`

**Request fields:** `challengeId`, `address`, `publicKey`, `signature`, `password`, with the signed-in member’s session cookie.

Set `challengeId` to `challenge.id` and sign the exact `challenge.message` returned by start. The wallet encodes its UTF-8 bytes as hex for Ripple keypair signing. Send the wallet’s classic `address`, hex `publicKey` and hex `signature` with the challenge ID and chosen password. The verifier derives the address from the public key and verifies the signature over the same message bytes (`src/wallet-core.js:77-98`, `server/wallet-proof.js:5-21`).

The handler validates password length before consuming the challenge. It consumes a valid challenge before checking the linked address and signature. After an address mismatch or bad signature, start again for a fresh challenge.

**HTTP 200** returns `ok`, `message`, `password` (credential status) and `session`, and sets the replacement cookie.

**Error statuses:**

- **401** `password_login_required` or **409** `password_already_enabled`. The handler stops before it reads the challenge.
- **400** `password_too_short` or `password_too_long`. Correct the password. The handler has not consumed the challenge.
- **400** `wallet_challenge_invalid`, `wallet_challenge_mismatch` or `wallet_challenge_expired`. The ID is absent or spent, belongs to another account or purpose, or has expired. Use a current challenge for this account.
- **400** `password_wallet_mismatch` or `password_wallet_signature_invalid`. This challenge has been consumed. Check the wallet or signature, then start again.

### Sign in — `/api/auth/password`

**Request fields:** `identifier` (or `email`) and `password`.

The handler chooses `identifier || email` first, then trims and lowercases that value. A whitespace-only identifier therefore does not fall back to email. An `@` after the first character selects email lookup; other nonempty identifiers select handle lookup. A display name alone does not identify the member.

**HTTP 200** returns `ok`, `message` and `session` and sets the new cookie.

**Error statuses:**

- **401** `password_login_invalid` covers an empty identifier, unknown account and wrong password. These return the same message.

### Change password — `/api/account/password/change`

**Request fields:** `currentPassword` and `newPassword`, with the signed-in member’s session cookie.

**HTTP 200** returns `ok`, `message` and `session` and sets the new cookie.

**Error statuses:**

- **401** `password_login_required` for a missing session.
- **401** `password_reauth_required` if no password is set or the current password fails.
- **400** `password_too_short` or `password_too_long` for the replacement.

For example, a wrong current password produces this HTTP 401 body. Use the code to decide which input the member needs to correct.

```json
{"ok":false,"error":"password_reauth_required","message":"The current account password is incorrect."}
```

## Two browsers on the same account

Suppose a member is signed in as account A on two browsers and enrolls a password on the first. Both old cookies stop resolving to A. The enrollment response gives the first browser a replacement cookie. A password sign-in on the second browser now gives it another valid session for A. Changing the password on either browser revokes both of those sessions and returns a fresh cookie for A to the caller.

## How to verify session continuity

Keep old and replacement cookies separately so that accepting a replacement cookie does not erase the session being checked.

After enrollment or password change, call `GET /api/session` once with the replacement session and once with each superseded session. The replacement should return the enrolled `accountId`. A revoked cookie should no longer resolve to that account. A later password sign-in should resolve to that same account ID without invalidating the replacement session.

For local fixture checks, run from the repository root at `344abc6`:

```sh
node scripts/multi-account-password-wallet-smoke.mjs
node scripts/wallet-challenge-account-binding-smoke.mjs
```

The multi-account fixture uses a temporary account store and exercises the handlers directly. The worked example above includes password-change expectations beyond its asserted coverage.

### Fixture coverage

- `scripts/multi-account-password-wallet-smoke.mjs` asserts missing-wallet and account-binding behavior (99–104), session replacement and revocation (117–120), email and wrong-password outcomes (122–132), wallet mismatch (155–159), and handle versus display-name lookup (165–174).
- `scripts/wallet-challenge-account-binding-smoke.mjs:48-51` asserts the returned enrollment purpose and account ID.

### Fixture gaps

There are no tests for a missing start session, an expired enrollment challenge, a bad enrollment signature or the full password-change sequence.

## Implementation references

All references below are pinned to `344abc6`.

| Contract area | Repository location |
| --- | --- |
| Route bindings | `server/account-auth-routes.js:83-87`, `server/account-auth-routes.js:103-117` |
| Public session payload | `server/repositories/auth-sessions.js:17-40`, `server/repositories/auth-sessions.js:80-91` |
| Challenge consumption | `server/repositories/auth-challenges.js:304-325`, `server/runtime-store-wallet.js:116-131` |
| Password bounds | `server/repositories/account-passwords.js:18-24` |
| Start enrollment | `server/account-password-auth.js:77-107` |
| Verify enrollment and replace sessions | `server/account-password-auth.js:109-147` |
| Identifier lookup and password sign-in | `server/account-password-auth.js:23-29`, `server/account-password-auth.js:149-164` |
| Password change and replace sessions | `server/account-password-auth.js:166-178` |
