# AI Gateway, Credits & Billing

[LIVE · Task Node v2](../../superstructure/ai-inference-and-billing/component.toml)

## Where this lives in the app

Chat has a model picker. Settings → Billing shows USD credit, ledger entries and Ethereum top-up controls. [`src/features/chat/ChatSurface.jsx#chooseModel`](../../src/features/chat/ChatSurface.jsx) · [`src/features/billing/BillingSettings.jsx#BillingSettings`](../../src/features/billing/BillingSettings.jsx)

## What users can do

Instant disables reasoning and Thinking requests extra-high reasoning. Both default to DeepSeek V4.1 Flash (`1017`). [`server/chat-mode-runtime.js#chatModePrices`](../../server/chat-mode-runtime.js) · [`server/inference-policy.js#INFERENCE_MODELS`](../../server/inference-policy.js) · [`server/inference-policy.js#DEEPSEEK_V41_FLASH`](../../server/inference-policy.js)

The at-cost catalog lists GPT-6 Astra, GPT-6.3 Astra, Kimi K3.1 Pro, Claude Opus 5.5 and Gemini 4 Hydrogen. Execution availability is checked separately. [`server/chat-api-models.js#apiChatModels`](../../server/chat-api-models.js) · [`server/chat-mode-runtime.js#chatExecutionStatus`](../../server/chat-mode-runtime.js)

## How it fits together (data layer, APIs & dependencies)

### Provider selection

Selected-model requests use Vercel only. Other eligible routes can use Ambient backup when `INFERENCE_AMBIENT_BACKUP_ENABLED` is explicitly true. [`server/inference.js#execute`](../../server/inference.js) · [`server/inference-policy.js#ambientBackupEnabled`](../../server/inference-policy.js) · [`server/inference-policy.js#inferenceRoutes`](../../server/inference-policy.js)

A stream can retry once on the same provider on a first-byte timeout. Emitted output prevents replay. Jobs retrieval batches embeddings separately. [`server/inference.js#execute`](../../server/inference.js) · [`server/embedding-provider.js#embedTexts`](../../server/embedding-provider.js)

### Funding

Chat preflight can return 402 when the account cannot cover an estimate. Task generation has a separate gate for gateway credit outages. [`server/product-chat-contracts.js#chatExecutionPreflight`](../../server/product-chat-contracts.js) · [`server/inference-credits.js#taskGenerationCreditGate`](../../server/inference-credits.js)

Model runs and ledger entries record provider cost. Available credit floors credit less spend at zero. [`server/db/migrations/109_chat_provider_cost_accounting.sql#provider_cost_usd`](../../server/db/migrations/109_chat_provider_cost_accounting.sql) · [`server/repositories/chat-billing.js#recordBillableModelRun`](../../server/repositories/chat-billing.js) · [`server/repositories/chat-billing-read.js#usageSummary`](../../server/repositories/chat-billing-read.js)

## Account credit and wallet balances

Top-up start and sync operations use the Ethereum funding flow. The balance button opens Billing on L1 and the wallet flow on Legacy. [`server/product-usage-contracts.js#usageTopUpStart`](../../server/product-usage-contracts.js) · [`server/product-usage-contracts.js#usageTopUpSync`](../../server/product-usage-contracts.js) · [`src/features/shell/ShellControls.jsx#SidebarBalance`](../../src/features/shell/ShellControls.jsx) · [`src/app/App.jsx#App`](../../src/app/App.jsx)

## Migrations & Verification tests

### Migrations

- [`001_chat_billing.sql`](../../server/db/migrations/001_chat_billing.sql)
- [`107_chat_prompt_cache_accounting.sql`](../../server/db/migrations/107_chat_prompt_cache_accounting.sql)
- [`109_chat_provider_cost_accounting.sql`](../../server/db/migrations/109_chat_provider_cost_accounting.sql)
- [`132_vercel_inference_defaults.sql`](../../server/db/migrations/132_vercel_inference_defaults.sql)

### Verification tests

- [`scripts/chat-api-models-smoke.mjs`](../../scripts/chat-api-models-smoke.mjs)
- [`scripts/chat-billing-postgres-smoke.mjs`](../../scripts/chat-billing-postgres-smoke.mjs)
- [`scripts/chat-cache-accounting-smoke.mjs`](../../scripts/chat-cache-accounting-smoke.mjs)
- [`scripts/gateway-credit-readiness-smoke.mjs`](../../scripts/gateway-credit-readiness-smoke.mjs)
- [`scripts/inference-feature-smoke.mjs`](../../scripts/inference-feature-smoke.mjs)
