# Memory, Team & Help

[LIVE · Task Node v2](../../superstructure/memory-and-team/component.toml)

## Where this lives in the app

`#memory` and `#team` are extensions. Team depends on `collaboration.teamEnabled`. `#help` defaults to System Status. [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx) · [`src/features/docs/DocsView.jsx#DEFAULT_DOC`](../../src/features/docs/DocsView.jsx)

## What users can do

Memory has three tabs. **Memory** shows the network diagnostic report. **Deep Memory** combines deep summaries and recent turn memory, with search and deletion controls. **Stress Zero** opens the practice journal with its own refresh action. [`src/features/memory/MemoryView.jsx#MemoryView`](../../src/features/memory/MemoryView.jsx)

The journal reads the same `/api/stress-zero/sessions` history as [Chat](assistant-chat.md). [`src/features/chat/StressZeroTracker.jsx#StressZeroHistory`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/StressZeroTracker.jsx#journal`](../../src/features/chat/StressZeroTracker.jsx)

Team resolves a recipient, signs invitations and lists shared task histories. Help searches the wiki and loads Markdown separately from `/api/system/status`. [`src/features/team/TeamView.jsx#TeamView`](../../src/features/team/TeamView.jsx) · [`src/features/docs/DocsView.jsx#DocsView`](../../src/features/docs/DocsView.jsx) · [`src/features/docs/DocsView.jsx#SystemStatusPage`](../../src/features/docs/DocsView.jsx) · [`src/features/docs/docs-content.js#loadDocMarkdown`](../../src/features/docs/docs-content.js)

## How it fits together (data layer, APIs & dependencies)

Turn summaries, deep memory and reward memory have separate jobs. The diagnostic report uses `/api/memory/network-task-profile`. [`server/chat-memory-worker.js#processMemoryQueueOnce`](../../server/chat-memory-worker.js) · [`src/features/memory/MemoryView.jsx#loadNetworkProfile`](../../src/features/memory/MemoryView.jsx)

Jobs retrieval uses a separate corpus. Chunk identity includes embedding model and dimensions. The vector column holds 1,536 dimensions. [`server/jobs-corpus.js#jobsCorpusChunkId`](../../server/jobs-corpus.js) · [`server/jobs-corpus.js#searchJobsCorpus`](../../server/jobs-corpus.js) · [`server/db/migrations/014_jobs_corpus_pgvector.sql#jobs_corpus_chunks`](../../server/db/migrations/014_jobs_corpus_pgvector.sql)

## v2 Quantum-Resistant Chain Status & Known Gaps

Task history grants are directional. Access checks the subject and viewer in order. Revocation applies to the selected grant. Document access has its own check. [`server/repositories/collaboration.js#requireTaskHistoryGrant`](../../server/repositories/collaboration.js) · [`server/repositories/collaboration.js#revokeTaskHistoryGrant`](../../server/repositories/collaboration.js) · [`server/repositories/collaboration.js#requireDocumentAccess`](../../server/repositories/collaboration.js)

## Migrations & Verification tests

### Migrations

- [`004_chat_memory.sql`](../../server/db/migrations/004_chat_memory.sql)
- [`005_deep_chat_memory.sql`](../../server/db/migrations/005_deep_chat_memory.sql)
- [`013_deep_memory_snapshots.sql`](../../server/db/migrations/013_deep_memory_snapshots.sql)
- [`014_jobs_corpus_pgvector.sql`](../../server/db/migrations/014_jobs_corpus_pgvector.sql)
- [`108_rewarded_task_memory.sql`](../../server/db/migrations/108_rewarded_task_memory.sql)
- [`110_docs_team_collaboration.sql`](../../server/db/migrations/110_docs_team_collaboration.sql)
- [`130_team_context_reports.sql`](../../server/db/migrations/130_team_context_reports.sql)

### Verification tests

- [`scripts/team-context-smoke.mjs`](../../scripts/team-context-smoke.mjs)
- [`scripts/chat-memory-postgres-smoke.mjs`](../../scripts/chat-memory-postgres-smoke.mjs)
- [`scripts/rewarded-task-memory-smoke.mjs`](../../scripts/rewarded-task-memory-smoke.mjs)
- [`scripts/public-help-boundary.mjs`](../../scripts/public-help-boundary.mjs)
- [`scripts/jobs-corpus-pgvector-smoke.mjs`](../../scripts/jobs-corpus-pgvector-smoke.mjs)
- [`scripts/team-context-state-smoke.mjs`](../../scripts/team-context-state-smoke.mjs)
