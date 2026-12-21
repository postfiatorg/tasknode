# Memory, Team & Help

[LIVE · Task Node v2](../../superstructure/memory-and-team/component.toml)

## Where this lives in the app

`#memory` and `#team` are extensions. Team depends on `collaboration.teamEnabled`. `#help` defaults to System Status. [`src/extensions/builtins.jsx#builtInTaskNodeExtensions`](../../src/extensions/builtins.jsx) · [`src/features/docs/DocsView.jsx#DEFAULT_DOC`](../../src/features/docs/DocsView.jsx)

## What users can do

**Memory** shows the network diagnostic report. **Deep Memory** lists deep summaries and recent turn memory in separate sections with search and deletion controls. **Stress Zero** opens the journal and uses the shared Refresh button to reload it. [`src/features/memory/MemoryView.jsx#MemoryView`](../../src/features/memory/MemoryView.jsx)

The journal reads the same `/api/stress-zero/sessions` history as [Chat](assistant-chat.md). [`src/features/chat/StressZeroTracker.jsx#StressZeroHistory`](../../src/features/chat/StressZeroTracker.jsx) · [`src/features/chat/StressZeroTracker.jsx#journal`](../../src/features/chat/StressZeroTracker.jsx)

Sending a Team invitation requires an unlocked Legacy mnemonic. The browser resolves the recipient and signs the invitation. The shared task list checks a grant and looks up the subject’s linked Legacy wallet. Without that wallet the list returns 404. [`src/features/team/TeamView.jsx#TeamView`](../../src/features/team/TeamView.jsx) · [`server/collaboration-routes.js#handleCollaborationRoute`](../../server/collaboration-routes.js) · [`server/repositories/collaboration.js#teammateWalletAddress`](../../server/repositories/collaboration.js)

Help searches the wiki and loads Markdown separately from `/api/system/status`. [`src/features/docs/DocsView.jsx#DocsView`](../../src/features/docs/DocsView.jsx) · [`src/features/docs/DocsView.jsx#SystemStatusPage`](../../src/features/docs/DocsView.jsx) · [`src/features/docs/docs-content.js#loadDocMarkdown`](../../src/features/docs/docs-content.js)

The public Help check compares the browser’s Markdown imports with `docs/public-help-manifest.json` and rejects unlisted sources. [`scripts/public-help-boundary.mjs#allowlist`](../../scripts/public-help-boundary.mjs) · [`scripts/public-help-boundary.mjs#markdownImports`](../../scripts/public-help-boundary.mjs)

## How it fits together (data layer, APIs & dependencies)

Turn summaries, deep memory and reward memory have separate jobs. The diagnostic report uses `/api/memory/network-task-profile`. [`server/chat-memory-worker.js#processMemoryQueueOnce`](../../server/chat-memory-worker.js) · [`src/features/memory/MemoryView.jsx#loadNetworkProfile`](../../src/features/memory/MemoryView.jsx)

Jobs retrieval uses a separate corpus. Chunk identity includes embedding model and dimensions. The vector column holds 1,536 dimensions. [`server/jobs-corpus.js#jobsCorpusChunkId`](../../server/jobs-corpus.js) · [`server/jobs-corpus.js#searchJobsCorpus`](../../server/jobs-corpus.js) · [`server/db/migrations/014_jobs_corpus_pgvector.sql#jobs_corpus_chunks`](../../server/db/migrations/014_jobs_corpus_pgvector.sql)

## Team permissions

Task history grants authorize a specific subject and viewer. Revoking one direction leaves the reverse grant independent. A task grant confers no document access, wallet control or account session. [`server/repositories/collaboration.js#requireTaskHistoryGrant`](../../server/repositories/collaboration.js) · [`server/repositories/collaboration.js#revokeTaskHistoryGrant`](../../server/repositories/collaboration.js) · [`server/repositories/collaboration.js#requireDocumentAccess`](../../server/repositories/collaboration.js) · [`server/repositories/collaboration.js#requestedGrantDirections`](../../server/repositories/collaboration.js)

Team reads `/api/team/context` and updates inclusion in personal context at `/api/team/context/preference`. The report source selects rewards for members whose history the viewer can read. [`src/features/team/TeamView.jsx#TeamView`](../../src/features/team/TeamView.jsx) · [`server/collaboration-routes.js#handleCollaborationRoute`](../../server/collaboration-routes.js) · [`server/repositories/team-context.js#buildTeamContextSourcePacket`](../../server/repositories/team-context.js)

The memory-profile group starts the Team Context queue worker when inference is configured and `TASKNODE_TEAM_CONTEXT_ENABLED` is not `false`. [`server/background-workers.js#startMemoryProfileWorkers`](../../server/background-workers.js) · [`server/team-context-worker.js#startTeamContextWorker`](../../server/team-context-worker.js) · [`server/team-context-worker.js#processTeamContextQueueOnce`](../../server/team-context-worker.js)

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
