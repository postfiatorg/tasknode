# Adding password sign-in to an existing account

Enabling a password changes how a member signs in. Their account ID stays the same. The old session stops working when enablement succeeds. This contract follows one member through enrollment and a later sign-in at `344abc6`. Test references below are to `scripts/multi-account-password-wallet-smoke.mjs`.

| Rule | Expected result | Implementation | Fixture coverage |
| --- | --- | --- | --- |
| 1. Start enrollment from a signed-in account | A missing session returns 401. An already-enabled password or a missing linked wallet address returns 409. An eligible account gets a challenge bound to that account and to password enablement. | `server/account-password-auth.js:77-101` | Lines 100–111 check the missing wallet, selected account and challenge purpose. |
| 2. Complete enrollment | The handler consumes the challenge for this account and purpose. It checks the submitted address against the linked wallet and verifies the signature. An invalid or expired challenge, mismatched wallet, or invalid signature returns 400. Success sets the password, revokes prior sessions and returns a replacement session. | `server/account-password-auth.js:109-146` | Lines 117–120 check continuity and revocation. No test cited for every rejected proof. |
| 3. Sign in again | The handler trims and lowercases the identifier. An identifier with an @ after its first character is looked up as an email. Other nonempty identifiers are looked up as handles. An unknown account or a wrong password returns 401. A valid password opens a session for the resolved account. | `server/account-password-auth.js:23-29` and `:149-163` | Lines 165–174 exercise a handle, an unrelated email and a display name. |
| 4. Change the password | A signed-in member must supply their current password and a valid replacement. Success revokes the account's sessions and issues a new one. | `server/account-password-auth.js:166-177` | No test cited for the full change sequence. |

## Service level

An enrollment is usable when its replacement session resumes the enrolled account, the old session no longer resolves, and a later password sign-in returns the same account ID. The fixture checks those observations at lines 118–119 and 132. If enrollment returns 409, inspect the linked-wallet status and whether a password is already enabled. If a later sign-in returns 401, check whether the member supplied their handle or email. The fixture's display name fails where its handle succeeds. Ordinary sign-in creates a session. Enrollment and password changes are the operations above that revoke existing sessions.
