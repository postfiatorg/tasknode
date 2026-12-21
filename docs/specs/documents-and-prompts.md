# Docs & Prompts

[HYBRID · Task Node v2](../../superstructure/documents-and-prompts/component.toml)

## Where this lives in the app

The sidebar shows Docs when `collaboration.docsEnabled` is set. `#docs` opens the library. A 36-character hex-and-hyphen segment stays in Docs, while other nonempty segments route to Help. [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`src/app/app-shell-shared.jsx#viewFromLocation`](../../src/app/app-shell-shared.jsx)

## What users can do

The library requires a signed-in account and an unlocked mnemonic. It supports documents, spreadsheets and prompts. In an owned prompt, Save version records a snapshot and Prompt timeline opens its history. Sharing and task links use different records. [`src/features/docs-library/DocsLibraryView.jsx#DocsLibraryView`](../../src/features/docs-library/DocsLibraryView.jsx) · [`server/db/migrations/110_docs_team_collaboration.sql#docs_access_grants`](../../server/db/migrations/110_docs_team_collaboration.sql) · [`server/db/migrations/110_docs_team_collaboration.sql#docs_task_links`](../../server/db/migrations/110_docs_team_collaboration.sql) · [`src/features/docs-library/DocsLibraryView.jsx#savePromptVersion`](../../src/features/docs-library/DocsLibraryView.jsx)

The embedded editor uses the configured PFDocs origin and a bridge path defaulting to `/tasknode/`. The listener checks frame and origin before processing messages. [`src/features/docs-library/DocsLibraryView.jsx#pfdocsBridgeUrl`](../../src/features/docs-library/DocsLibraryView.jsx) · [`src/features/docs-library/DocsLibraryView.jsx#DocsLibraryView`](../../src/features/docs-library/DocsLibraryView.jsx)

A document assistant request sends the prompt, document content and recent messages to the server. The inference provider can read the text included in the model request. [`src/features/docs-library/DocsLibraryView.jsx#DocsLibraryView`](../../src/features/docs-library/DocsLibraryView.jsx) · [`server/docs-odv.js#buildDocsAssistantRequest`](../../server/docs-odv.js) · [`server/docs-odv.js#generateDocsAssistantResponse`](../../server/docs-odv.js)

## How it fits together (data layer, APIs & dependencies)

The browser generates a random root key and encrypts document metadata. Prompt history uses an encrypted library key and append-only events. Parent erasure allows history deletion. [`src/features/docs-library/docs-crypto.js#createDocsRootKey`](../../src/features/docs-library/docs-crypto.js) · [`src/features/docs-library/docs-crypto.js#encryptDocsMetadata`](../../src/features/docs-library/docs-crypto.js) · [`server/db/migrations/160_prompt_documents.sql#encrypted_prompt_library_key`](../../server/db/migrations/160_prompt_documents.sql) · [`server/db/migrations/162_prompt_history_erasure.sql#prompt_history_append_only`](../../server/db/migrations/162_prompt_history_erasure.sql)

The browser can approve or revoke prompt devices. The terminal checks the account, session, approval and revocation before returning a key envelope. Revocation clears that stored envelope. It cannot recall plaintext already opened on a device. [`server/prompt-routes.js#handleBrowserDeviceRequest`](../../server/prompt-routes.js) · [`server/prompt-routes.js#handlePromptRoute`](../../server/prompt-routes.js) · [`server/repositories/prompt-devices.js#authorizePromptDevice`](../../server/repositories/prompt-devices.js) · [`src/features/docs-library/PromptDevices.jsx#PromptDevices`](../../src/features/docs-library/PromptDevices.jsx) · [`server/repositories/prompt-devices.js#revokePromptDevice`](../../server/repositories/prompt-devices.js)

## Grant formats

The server distinguishes root key, document share and device grant schemas. PQ verification checks the expected schema and optional recipient key ID. Storage validation also recognizes legacy v1 envelopes. [`server/l1/pq-doc-grants.js#PQ_DOC_GRANT_SCHEMA`](../../server/l1/pq-doc-grants.js) · [`server/l1/pq-doc-grants.js#verifyPqDocGrantEnvelope`](../../server/l1/pq-doc-grants.js) · [`server/l1/pq-doc-grants.js#validateDocsEnvelopeForStorage`](../../server/l1/pq-doc-grants.js)

Root setup and sharing call the storage validator. The Docs browser flow uses mnemonic-based v1 envelopes for root keys and shares. The PQ grant helpers are separate from this UI. [`server/repositories/collaboration.js#setupDocsAccount`](../../server/repositories/collaboration.js) · [`server/repositories/collaboration.js#shareDocument`](../../server/repositories/collaboration.js) · [`src/features/docs-library/DocsLibraryView.jsx#setupLibrary`](../../src/features/docs-library/DocsLibraryView.jsx) · [`src/features/docs-library/DocsLibraryView.jsx#sendShare`](../../src/features/docs-library/DocsLibraryView.jsx) · [`src/features/collaboration/collaboration-client.js#encryptForTaskNodeWallet`](../../src/features/collaboration/collaboration-client.js) · [`src/wallet-core.js#encryptTaskNodePayload`](../../src/wallet-core.js) · [`src/features/collaboration/collaboration-client.js#sealPqDocumentGrant`](../../src/features/collaboration/collaboration-client.js)

## Migrations & Verification tests

### Migrations

- [`110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)
- [`133_docs_library_folders.sql`](../../server/db/migrations/133_docs_library_folders.sql)
- [`160_prompt_documents.sql`](../../server/db/migrations/160_prompt_documents.sql)
- [`161_prompt_devices.sql`](../../server/db/migrations/161_prompt_devices.sql)
- [`162_prompt_history_erasure.sql`](../../server/db/migrations/162_prompt_history_erasure.sql)

### Verification tests

- [`server/l1/pq-doc-grants.test.mjs`](../../server/l1/pq-doc-grants.test.mjs)
- [`scripts/docs-folders-smoke.mjs`](../../scripts/docs-folders-smoke.mjs)
- [`scripts/prompt-device-smoke.mjs`](../../scripts/prompt-device-smoke.mjs)
- [`scripts/prompt-history-smoke.mjs`](../../scripts/prompt-history-smoke.mjs)
- [`scripts/prompt-deletion-smoke.mjs`](../../scripts/prompt-deletion-smoke.mjs)
