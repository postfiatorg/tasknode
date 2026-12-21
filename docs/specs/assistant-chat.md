# Chat (Personalities, Modes & Tools)

[LIVE · Task Node v2](../../superstructure/assistant-chat/component.toml)

## Where this lives in the app

Chat is the default view. Returning to it clears the hash. Recents and Search chats reopen conversations. [`src/features/chat/ChatSearchModal.jsx#ChatSearchModal`](../../src/features/chat/ChatSearchModal.jsx) · [`src/app/app-shell-shared.jsx#viewFromLocation`](../../src/app/app-shell-shared.jsx) · [`src/app/app-shell-shared.jsx#writeViewLocation`](../../src/app/app-shell-shared.jsx) · [`src/app/App.jsx#App`](../../src/app/App.jsx)

## What users can do

The five personalities are ODV, Trading Coach, Jobs (default), Kravis and BasedGPT. [`shared/chat-personas.js#CHAT_PERSONAS`](../../shared/chat-personas.js) · [`shared/chat-personas.js#DEFAULT_CHAT_PERSONA`](../../shared/chat-personas.js)

The nine modalities are Brainstorm, Motivation, Five Mirrors, I Ching, ODV (`odv-lindy`), Sprint Planner, Validator, Post Fiat Q&A and Stress Zero. [`shared/chat-personas.js#CHAT_MODALITIES`](../../shared/chat-personas.js)

The signed-in Add menu includes Upload photos & files, Context Refine, Context Rewrite, Decisions, Deep Research and Request a task. The upload policy allows four files of up to 4 MiB each. [`src/features/chat/ChatSurface.jsx#ChatSurface`](../../src/features/chat/ChatSurface.jsx) · [`shared/chat-attachment-policy.js#CHAT_ATTACHMENT_MAX_COUNT`](../../shared/chat-attachment-policy.js) · [`shared/chat-attachment-policy.js#CHAT_ATTACHMENT_MAX_FILE_BYTES`](../../shared/chat-attachment-policy.js)

Decisions and Deep Research have separate availability checks and job endpoints. Decisions takes a tier and optional context. Deep Research takes a question and shows Maximum USD for at-cost research. [`src/features/chat/decisions-client.js#createDecisionJob`](../../src/features/chat/decisions-client.js) · [`src/features/chat/deep-research-client.js#createDeepResearchJob`](../../src/features/chat/deep-research-client.js) · [`src/features/chat/ChatSurface.jsx#ChatSurface`](../../src/features/chat/ChatSurface.jsx)

## How it fits together (data layer, APIs & dependencies)

### Conversations

`/api/chat/search` requires an account and returns no hits for fewer than two trimmed characters. History, send and stream are separate handlers in the router. [`server/index.js#routeApi`](../../server/index.js)

The model selection is separate from personality. Preflight can reject a billable request with 402 before execution. Stored conversations, messages and model runs have separate tables. [`server/product-chat-contracts.js#chatExecutionPreflight`](../../server/product-chat-contracts.js) · [`server/db/migrations/001_chat_billing.sql#chat_model_runs`](../../server/db/migrations/001_chat_billing.sql)

The model provider receives readable messages. The request can include previous turns, attachments and instructions built from the user’s context, memory and tasks. [`server/chat-router.js#ambientChatRequest`](../../server/chat-router.js) · [`server/chat-provider-message-builders.js#openRouterMessages`](../../server/chat-provider-message-builders.js)

### Stress Zero

Start with intention and gratitude or use Quick check-in. Record a thought, current and target pain and the reason for the target. The practice saves the step before asking for analysis and can retry from that saved step. [`src/features/chat/StressZeroTracker.jsx#StressZeroPractice`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/StressZeroTracker.jsx#save`](../../src/features/chat/StressZeroTracker.jsx)

During reflection, the pain bar can send a new score or confirm an unchanged score with Still. Text alone can leave the score unchanged. Review offers Finish session. Another round and Next thought depend on the dialogue, score and thought limits. [`src/features/chat/StressZeroTracker.jsx#PainBar`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/StressZeroTracker.jsx#sendReply`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/StressZeroTracker.jsx#reviewThought`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/StressZeroTracker.jsx#StressZeroPractice`](../../src/features/chat/StressZeroTracker.jsx)

The guide sends practice data to `/api/stress-zero/guide`. Non-billed modes skip the balance check. Paid calls check estimated credit and record usage before validating the answer. The charge key uses a response ID or a generated UUID. [`src/features/chat/StressZeroCoach.jsx#guideThought`](../../src/features/chat/StressZeroCoach.jsx) · [`server/stress-zero-routes.js#stressZeroModelRequest`](../../server/stress-zero-routes.js) · [`server/stress-zero-routes.js#stressZeroGuide`](../../server/stress-zero-routes.js)

A process-local set rejects overlapping paid guide calls for the same account with 429. Open full chat switches to the regular composer. Sending there follows normal Chat billing. [`server/stress-zero-routes.js#stressZeroGuide`](../../server/stress-zero-routes.js) · [`src/features/chat/StressZeroTracker.jsx#coach`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/ChatSurface.jsx#ChatSurface`](../../src/features/chat/ChatSurface.jsx) · [`server/product-chat-contracts.js#chatExecutionPreflight`](../../server/product-chat-contracts.js)

## Practice history

A stale revision conflicts with a concurrent update. History separates completed sessions in the last seven days from the thoughts rated within them. [`server/repositories/stress-zero-journal.js#savePractice`](../../server/repositories/stress-zero-journal.js) · [`server/repositories/stress-zero-journal.js#practiceHistory`](../../server/repositories/stress-zero-journal.js)

Sessions use account and session IDs, a revision and a completion time. The profile and briefing routes are separate. [Memory](memory-and-team.md) displays the same journal. [`server/db/migrations/185_stress_zero_sessions.sql#stress_zero_sessions`](../../server/db/migrations/185_stress_zero_sessions.sql) · [`server/stress-zero-routes.js#handleStressZeroRoute`](../../server/stress-zero-routes.js) · [`src/features/memory/MemoryView.jsx#MemoryView`](../../src/features/memory/MemoryView.jsx)

## Migrations & Verification tests

### Migrations

- [`001_chat_billing.sql`](../../server/db/migrations/001_chat_billing.sql)
- [`002_chat_attachments.sql`](../../server/db/migrations/002_chat_attachments.sql)
- [`111_i_ching_profiles.sql`](../../server/db/migrations/111_i_ching_profiles.sql)
- [`131_deep_research_jobs.sql`](../../server/db/migrations/131_deep_research_jobs.sql)
- [`141_decision_jobs.sql`](../../server/db/migrations/141_decision_jobs.sql)
- [`142_decision_context_snapshot.sql`](../../server/db/migrations/142_decision_context_snapshot.sql)
- [`147_decision_mode.sql`](../../server/db/migrations/147_decision_mode.sql)
- [`184_stress_zero_and_context_briefings.sql`](../../server/db/migrations/184_stress_zero_and_context_briefings.sql)
- [`185_stress_zero_sessions.sql`](../../server/db/migrations/185_stress_zero_sessions.sql)

### Verification tests

- [`server/stress-zero.test.mjs`](../../server/stress-zero.test.mjs)
- [`scripts/chat-search-smoke.mjs`](../../scripts/chat-search-smoke.mjs)
- [`scripts/chat-stream-reliability-smoke.mjs`](../../scripts/chat-stream-reliability-smoke.mjs)
- [`scripts/i-ching-profile-smoke.mjs`](../../scripts/i-ching-profile-smoke.mjs)
- [`scripts/chat-attachment-smoke.mjs`](../../scripts/chat-attachment-smoke.mjs)
- [`scripts/deep-research-boundary-smoke.mjs`](../../scripts/deep-research-boundary-smoke.mjs)
- [`scripts/decisions-repository-smoke.mjs`](../../scripts/decisions-repository-smoke.mjs)
- [`scripts/chat-modality-model-selection-smoke.mjs`](../../scripts/chat-modality-model-selection-smoke.mjs)
- [`scripts/chat-persona-routing-smoke.mjs`](../../scripts/chat-persona-routing-smoke.mjs)
- [`scripts/deep-research-chat-smoke.mjs`](../../scripts/deep-research-chat-smoke.mjs)
- [`scripts/decisions-boundary-smoke.mjs`](../../scripts/decisions-boundary-smoke.mjs)
- [`scripts/corbanu-x-callback-smoke.mjs`](../../scripts/corbanu-x-callback-smoke.mjs)
