# Deep Memory Worker

The Deep Memory worker consolidates repeated turn memory and account activity
into longer-lived account memory. It is the durable background context used by
chat and routing systems when a signed-in user has enough history.

System Status row: `deep_memory`

## Runtime Boundary

- Source tables: `chat_deep_memory_jobs` and deep memory entry tables.
- Prompt: `prompts/memory/deep_memory_v1.md`.
- Backfill script: `scripts/memory-backfill.mjs`.
- Runtime smoke: `scripts/chat-memory-postgres-smoke.mjs`.
- Request-contract smoke: `scripts/chat-memory-worker-request-smoke.mjs`.

## Provider Contract

Deep memory uses the shared `fast_text` memory request contract, which
defaults to `deepseek/deepseek-v4.1-flash-1214`: reasoning is disabled,
structured JSON output is required, and usage is reported. The default output
cap is `TASKNODE_DEEP_MEMORY_MAX_TOKENS` or `12000`, with a floor of `3500`.
The contract is intentionally JSON-first compression, not reasoning chat.

## Status Derivation

Green means deep memory jobs complete and no due pending or processing job is
stale.

Amber means recently failed deep memory jobs exist.

Red means the deep memory queue is stale.

## Debug And Repair

Run memory smoke and bounded backfill:

```bash
node scripts/run-smokes.mjs db scripts/chat-memory-postgres-smoke.mjs
npm run memory:backfill
```

If a row is `processing` with `locked_at IS NULL`, the claim path should recover
it automatically. If it does not, inspect the deep-memory claim function before
manual SQL.

If a failed row reports invalid JSON, run the request-contract smoke before
requeueing. Deep-memory retries should not proceed through a provider route that
can ignore JSON mode or hidden-reasoning controls.

If the Memory page shows Recent Memory capped at 36, do not assume memory is
stuck. The page displays the latest 36 turn-memory rows, while the API also
returns stored totals. Check `counts.turnMemoryTotal` from `GET /api/memory` or
query `chat_memory_entries` by account and `kind = 'turn_memory'`.

If `chat_deep_memory_jobs` rows are `completed` but the Memory page has no Deep
Memory, the visible output rows are missing. This happened on June 4, 2026 when
Deep Memory could be cleared from `chat_memory_entries` while the completed job
rows remained in `chat_deep_memory_jobs`. Backfill then skipped the blocks
because the jobs still looked complete. The repair path now treats a completed or
failed deep-memory job without a matching `deep_memory` entry as incomplete and
requeues it.

If a repaired deep-memory job fails with `deep_memory_job_source_incomplete`,
inspect its `source_entry_ids`. Old snapshots can reference turn-memory rows that
were deleted after the snapshot was created. When no deep-memory output row
exists, repair refreshes that stale snapshot from the current 36-row block before
requeueing. Do not refresh a snapshot for a block that already has a
`deep_memory` entry; existing output rows preserve the original source contract.

## Personal brief worker

Migration 189 adds an opt-in row per account in `personal_briefs`. The
memory-profile worker checks for due work on each memory tick. To enroll an
authorized account, insert its account ID into this table with other fields
at defaults. No existing account is enrolled by migration. Removing a row
also removes its corrections and cached brief. Keep it if a temporary worker
pause is all that is needed.

The initial build is immediately due. A new memory schedules a refresh at
six hours from the previous successful build or immediately after ten new
chat memories, whichever comes first. Rewards never count toward ten.
There is no idle inference. Every run rebuilds from source, so there is no
separate weekly re-summarization. An expiring five-minute lease and SKIP LOCKED
coordinate workers. Failure keeps the last valid brief and retries with
backoff from ten minutes to six hours. A generation check rejects a stale
result after an edit or deletion. After a memory deletion, the brief excludes
Deep Memory to avoid reintroducing deleted material through older snapshots.

Inputs are the first 60,000 characters of Context and up to 3,000 characters
of explicit corrections, plus newest-first summary excerpts of up to 650
characters each. Independent limits are 1,200 chat records or 200,000 characters,
150 deep records or 32,000 characters, and 40 reward records or 16,000 characters.
The worker uses the Stress Zero DeepSeek Flash model through Vercel AI Gateway
with zeroDataRetention enabled, no provider fallback, JSON mode and reasoning
disabled. It validates required sections and source indices before publishing.
Source references establish traceability, not factual accuracy.

Chat allows 450 ms for the cache and keyword lookup across up to 3,000 chat
records, then falls back to the ordinary memory loader. No summary generation
is awaited. The digest allows 15,300 fact characters before JSON formatting.
The workstream pass shares the same background request. It reads up to 300
owner task projections, prioritizing open work and then events from the last
30 days. New task events also qualify a six-hour-old summary for refresh.
Team content stays outside the cached brief. Live work retrieval searches
titles and description excerpts from up to 1,200 owner tasks and deduplicates
recent, related and other open items by task ID. The work block is capped at
6,000 characters for Stress Zero, 8,000 for I Ching, 24,000 for Sprint Planner
and 14,000 otherwise. These are character limits, not exact token counts.

Inspect pending work, failures, source_count, cost_usd and made_at without
logging private text. To verify locally run `node --test server/personal-brief.test.mjs`
and `node scripts/personal-brief-postgres-smoke.mjs` against a fresh migrated
loopback PostgreSQL test database. Check the rendered prompt for the personal
brief marker, not just the loader status.
