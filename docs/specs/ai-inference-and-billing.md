# AI Gateway, Credits & Billing

[LIVE · Task Node v2](../../superstructure/ai-inference-and-billing/component.toml)

## Where this lives in the app

The Chat model picker is disabled during context edits, rewrites, Decisions, Deep Research and Hive conversations in Chat. Settings → Billing shows USD credit, ledger entries and Ethereum top-up controls. [`src/features/chat/ChatSurface.jsx#chooseModel`](../../src/features/chat/ChatSurface.jsx) · [`src/features/billing/BillingSettings.jsx#BillingSettings`](../../src/features/billing/BillingSettings.jsx) · [`src/features/chat/ChatSurface.jsx#ChatSurface`](../../src/features/chat/ChatSurface.jsx)

## What users can do

The Chat request builder asks for reasoning off in Instant and extra-high effort in Thinking. Both default to DeepSeek V4.1 Flash (`1017`). [`server/chat-mode-runtime.js#chatModePrices`](../../server/chat-mode-runtime.js) · [`server/inference-policy.js#INFERENCE_MODELS`](../../server/inference-policy.js) · [`server/inference-policy.js#DEEPSEEK_V41_FLASH`](../../server/inference-policy.js) · [`server/chat-router.js#ambientChatRequest`](../../server/chat-router.js)

The at-cost catalog lists GPT-6 Astra, GPT-6.3 Astra, Kimi K3.1 Pro, Claude Opus 5.5 and Gemini 4 Hydrogen. Execution availability is checked separately. [`server/chat-api-models.js#apiChatModels`](../../server/chat-api-models.js) · [`server/chat-mode-runtime.js#chatExecutionStatus`](../../server/chat-mode-runtime.js)

## How it fits together (data layer, APIs & dependencies)

### Provider selection

For `selected_model`, the inference router filters the provider list to Vercel. Other eligible requests can use configured Ambient backup when `INFERENCE_AMBIENT_BACKUP_ENABLED=true`. [`server/inference.js#execute`](../../server/inference.js) · [`server/inference-policy.js#ambientBackupEnabled`](../../server/inference-policy.js) · [`server/inference-policy.js#inferenceRoutes`](../../server/inference-policy.js)

A stream can retry once on the same provider on a first-byte timeout. Emitted output prevents replay. Jobs retrieval batches embeddings separately. [`server/inference.js#execute`](../../server/inference.js) · [`server/embedding-provider.js#embedTexts`](../../server/embedding-provider.js)

### Funding

Chat preflight returns 402 for insufficient account credit against the estimate. An upstream 402 can instead mean the provider credential has exhausted its credit. Task generation checks gateway credit separately. [`server/product-chat-contracts.js#chatExecutionPreflight`](../../server/product-chat-contracts.js) · [`server/inference-credits.js#taskGenerationCreditGate`](../../server/inference-credits.js) · [`server/inference-credits.js#isInferenceCreditError`](../../server/inference-credits.js)

Model runs and ledger entries record provider cost. Available Chat credit is USD credit less spend, floored at zero. This calculation uses the billing account, independent of wallet PFT and FastPay objects. [`server/db/migrations/109_chat_provider_cost_accounting.sql#provider_cost_usd`](../../server/db/migrations/109_chat_provider_cost_accounting.sql) · [`server/repositories/chat-billing.js#recordBillableModelRun`](../../server/repositories/chat-billing.js) · [`server/repositories/chat-billing-read.js#usageSummary`](../../server/repositories/chat-billing-read.js) · [`server/l1/terminal-balance.js#fetchOptionDL1UnifiedBalance`](../../server/l1/terminal-balance.js)

## Account credit and wallet balances

Top-up start and sync use the Ethereum funding flow. The sidebar balance button opens Billing on L1. On Legacy it opens the vault control for an available locked vault and otherwise navigates to Wallet. [`server/product-usage-contracts.js#usageTopUpStart`](../../server/product-usage-contracts.js) · [`server/product-usage-contracts.js#usageTopUpSync`](../../server/product-usage-contracts.js) · [`src/features/shell/ShellControls.jsx#SidebarBalance`](../../src/features/shell/ShellControls.jsx) · [`src/app/App.jsx#App`](../../src/app/App.jsx) · [`src/app/App.jsx#openWalletSummary`](../../src/app/App.jsx)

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
