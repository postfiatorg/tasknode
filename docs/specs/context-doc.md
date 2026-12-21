# Context Doc

[HYBRID · Task Node v2](../../superstructure/context-doc/component.toml)

## Where this lives in the app

`#context` opens the editor. Chat offers Refine for proposed edits and Rewrite for a new draft. [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`src/features/chat/ChatSurface.jsx#selectComposerMode`](../../src/features/chat/ChatSurface.jsx)

## What users can do

The router serves `/api/context`, `/api/context/history` and `/api/context/edit/save`. Historical IPFS fetch requires a linked Legacy wallet, checks the CID against its cached history and fetches JSON. [`server/index.js#routeApi`](../../server/index.js) · [`server/product-context-contracts.js#contextHistoryIpfsFetch`](../../server/product-context-contracts.js)

For a historical pointer, Restore opens a preview using the unlocked local mnemonic. Choosing **Use as draft** replaces the editor contents and autosaves. This path does not open raw L1 `pf.context.v1` blocks with an Option D wallet. [`src/features/context/ContextView.jsx#ContextView`](../../src/features/context/ContextView.jsx) · [`src/app/App.jsx#hydrateContextPointer`](../../src/app/App.jsx) · [`server/product-context-contracts.js#contextHistoryIpfsFetch`](../../server/product-context-contracts.js) · [`src/features/context/ContextView.jsx#restoreVersion`](../../src/features/context/ContextView.jsx)

**Accept & save** applies the patch after checking the base revision and body hash. A stale proposal returns 409. **Discard** marks the proposal rejected. **Refine** prepares a revision request in the composer. [`server/context-edit-proposals.js#applyContextEditProposalToDocument`](../../server/context-edit-proposals.js) · [`server/context-edit-chat.js#applyContextEditProposal`](../../server/context-edit-chat.js) · [`server/context-edit-chat.js#rejectContextEditProposal`](../../server/context-edit-chat.js) · [`src/features/context/ContextEditProposalCard.jsx#ContextEditProposalCard`](../../src/features/context/ContextEditProposalCard.jsx) · [`src/features/chat/ChatSurface.jsx#handleContextEditRevise`](../../src/features/chat/ChatSurface.jsx)

Refine includes readable context text in the model instructions. IPFS encryption does not hide that text from the inference provider. [`server/context-edit-prompts.js#renderContextEditPrompt`](../../server/context-edit-prompts.js) · [`server/context-edit-chat.js#executeContextEditChat`](../../server/context-edit-chat.js)

Context Rewrite creates a job with research and output artifacts. When the job is complete and the result card has Markdown, it offers **Copy Markdown** and **Download .md**. [`server/context-rewrite-actions.js#handleContextRewriteRoute`](../../server/context-rewrite-actions.js) · [`server/context-rewrite-worker.js#processContextRewriteJob`](../../server/context-rewrite-worker.js) · [`server/context-rewrite-actions.js#readArtifact`](../../server/context-rewrite-actions.js) · [`src/features/chat/ChatMessages.jsx#ContextRewriteArtifactCard`](../../src/features/chat/ChatMessages.jsx)

## How it fits together (data layer, APIs & dependencies)

### Publishing

Publish to PFT uses the current network mode. Legacy sends a signed transaction blob. L1 requests configuration at `/api/context/manifest/ink` and checks the unlocked address against the linked wallet before sealing a new copy. [`src/app/App.jsx#publishContextPointer`](../../src/app/App.jsx) · [`src/features/context/context-publish-mode.js#publishContextForMode`](../../src/features/context/context-publish-mode.js) · [`src/features/context/context-publish.js#publishContextToPft`](../../src/features/context/context-publish.js) · [`src/features/context/context-publish-l1.js#publishContextToL1`](../../src/features/context/context-publish-l1.js) · [`src/features/context/ContextView.jsx#publishContext`](../../src/features/context/ContextView.jsx)

The browser seals a single `pf.context.v1` envelope for the wallet and Task Node. Prepare also sends the draft text to the server, which verifies the signed envelope and pins it. [`src/features/wallet/l1/lib/context-seal.js#sealContextDocumentBrowser`](../../src/features/wallet/l1/lib/context-seal.js) · [`src/features/context/context-publish-l1.js#publishContextToL1`](../../src/features/context/context-publish-l1.js) · [`server/context-publish.js#preparePqContextPublish`](../../server/context-publish.js)

The browser compares the returned CID and memo with its own v5 pointer. It quotes a 100-atom FastPay self-payment and refuses fees above 20,000 atoms. [`src/features/context/context-publish-l1.js#contextPointerMemoHex`](../../src/features/context/context-publish-l1.js) · [`src/features/context/context-publish-l1.js#publishContextToL1`](../../src/features/context/context-publish-l1.js)

## L1 confirmation and retry

The browser waits for transaction evidence before recording a new pointer. Submit verifies the chain transaction against the account and CID. [`src/features/context/context-publish-l1.js#paymentInBlock`](../../src/features/context/context-publish-l1.js) · [`server/context-publish.js#submitContextPublish`](../../server/context-publish.js) · [`server/context-publish.js#verifyL1ContextAnchorOnChain`](../../server/context-publish.js)

For up to 24 hours, **Publish to PFT** can retry recording a matching pending payment from local storage before paying again. The match includes wallet, revision, title and sanitized body. A final refusal allows a new payment. [`src/features/context/context-publish-l1.js#publishContextToL1`](../../src/features/context/context-publish-l1.js) · [`src/features/context/context-publish-l1.js#SUBMIT_FINAL_REFUSALS`](../../src/features/context/context-publish-l1.js) · [`src/features/context/ContextView.jsx#ContextView`](../../src/features/context/ContextView.jsx)

## Migrations & Verification tests

### Migrations

- [`003_context_cache.sql`](../../server/db/migrations/003_context_cache.sql)
- [`011_context_history_projection_source.sql`](../../server/db/migrations/011_context_history_projection_source.sql)
- [`015_context_edit_proposals.sql`](../../server/db/migrations/015_context_edit_proposals.sql)
- [`016_context_current_draft_only.sql`](../../server/db/migrations/016_context_current_draft_only.sql)
- [`017_context_prune_non_current_drafts.sql`](../../server/db/migrations/017_context_prune_non_current_drafts.sql)
- [`078_context_rewrite_jobs.sql`](../../server/db/migrations/078_context_rewrite_jobs.sql)
- [`081_context_rewrite_reliability.sql`](../../server/db/migrations/081_context_rewrite_reliability.sql)
- [`183_account_history_port_checkpoints.sql`](../../server/db/migrations/183_account_history_port_checkpoints.sql)

### Verification tests

- [`server/l1/context-pq.test.mjs`](../../server/l1/context-pq.test.mjs)
- [`server/l1/wave-b-context-gov-security.test.mjs`](../../server/l1/wave-b-context-gov-security.test.mjs)
- [`scripts/context-edit-smoke.mjs`](../../scripts/context-edit-smoke.mjs)
- [`scripts/context-history-rpc-smoke.mjs`](../../scripts/context-history-rpc-smoke.mjs)
- [`scripts/context-rewrite-sample-smoke.mjs`](../../scripts/context-rewrite-sample-smoke.mjs)
- [`src/features/wallet/l1/lib/context-publish.test.mjs`](../../src/features/wallet/l1/lib/context-publish.test.mjs)
