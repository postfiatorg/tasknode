# Messages & pf.msg.v1 Protocol

[HYBRID · Task Node v2](../../superstructure/messages-and-pq-protocol/component.toml)

## Where this lives in the app

The `#messages` extension depends on `collaboration.messagesEnabled`. Its inbox loads bootstrap data, registers an identity and resolves handles. [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx) · [`src/features/messages/MessagesView.jsx#MessagesView`](../../src/features/messages/MessagesView.jsx)

## What users can do

The browser derives a Nostr messaging identity from the account and wallet, then publishes NIP-17 copies for sender and recipient. The account directory stores the public binding. [`src/features/messages/nostr-messages.js#deriveNostrMessagingIdentity`](../../src/features/messages/nostr-messages.js) · [`src/features/messages/nostr-messages.js#createDirectMessageEvents`](../../src/features/messages/nostr-messages.js) · [`server/db/migrations/110_docs_team_collaboration.sql#account_nostr_identities`](../../server/db/migrations/110_docs_team_collaboration.sql)

The reader checks the kind 1059 gift wrap, recipient and seal, then the kind 14 rumor’s author and hash. Catch-up includes a lookback for randomized timestamps. [`src/features/messages/nostr-messages.js#unwrapDirectMessage`](../../src/features/messages/nostr-messages.js) · [`src/features/messages/nostr-messages.js#directMessageCatchUpSince`](../../src/features/messages/nostr-messages.js)

## How it fits together (data layer, APIs & dependencies)

### L1 content

The separate `pf.msg.v1` protocol signs envelopes and encodes v5 pointers. `PUBLIC` signs plaintext without confidentiality. Private envelopes wrap content keys for X-Wing recipients. [`server/l1/message-protocol.js#sealEnvelope`](../../server/l1/message-protocol.js) · [`server/l1/message-codec.js#encodePointerV5`](../../server/l1/message-codec.js) · [`server/l1/message-protocol.js#encryptPrivateEnvelope`](../../server/l1/message-protocol.js)

The reader verifies a supplied key commitment. Omission is allowed by default. Callers such as the PQ document grant reader set `requireCekCommitment` to reject missing commitments. [`server/l1/message-protocol.js#decryptVerifiedEnvelope`](../../server/l1/message-protocol.js) · [`server/l1/pq-doc-grants.js#openPqDocGrant`](../../server/l1/pq-doc-grants.js)

Manifest assembly checks chunks and limits plaintext to 16 MiB. [`shared/l1-message-protocol.js#MAX_MANIFEST_PLAINTEXT_BYTES`](../../shared/l1-message-protocol.js) · [`server/l1/message-protocol.js#assembleManifestChunks`](../../server/l1/message-protocol.js)

## Private payments and inbox delivery

The private-payment proxy handles snapshot, page, authorize, submit and receipt under `/api/l1/pq/`. It checks login, request size and custody material. The inbox’s Send message action uses classical Nostr NIP-17 delivery. It does not submit a `pf.msg.v1` envelope or a FastPay payment. [`server/l1/pq-routes.js#ROUTES`](../../server/l1/pq-routes.js) · [`server/l1/pq-routes.js#handlePqRoutes`](../../server/l1/pq-routes.js) · [`src/features/messages/MessagesView.jsx#sendMessage`](../../src/features/messages/MessagesView.jsx) · [`src/features/messages/nostr-messages.js#publishDirectMessage`](../../src/features/messages/nostr-messages.js)

## Migrations & Verification tests

### Migrations

- [`110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)

### Verification tests

- [`scripts/nostr-messages-smoke.mjs`](../../scripts/nostr-messages-smoke.mjs)
- [`scripts/nostr-signing-guard.test.mjs`](../../scripts/nostr-signing-guard.test.mjs)
- [`server/l1/message-protocol-v5.test.mjs`](../../server/l1/message-protocol-v5.test.mjs)
- [`server/l1/pq-routes.test.mjs`](../../server/l1/pq-routes.test.mjs)
