# Death March task updates

The optional Hive worker posts task activity to a single Discord destination.
It uses the application's PostgreSQL pool. It needs no wallet, seed, chain
RPC, local state file or separate proxy. The old supervised poller and
launcher are retired. Before enabling delivery, ensure any older installation
stays stopped. A separate copy of that poller cannot see the shared ledger.

## Review the last 24 hours

Set `DATABASE_URL`, `TASKNODE_DATABASE_ENABLED=true` and
`DEATHMARCH_TEAM_ACCOUNT_ID` for the manager. Leave delivery disabled.
Use the same anonymity and inference settings planned for the worker.

```sh
npm run --silent deathmarch -- --dry-run
```

The worker image includes the equivalent command
`node scripts/deathmarch-preview.mjs --dry-run`. It selects all eligible rows
by occurrence time in the 24 hours ending at the database clock, oldest first.
It prints only the deduplicated message bodies, with the same formatting
and 1,900-character limit as delivery. It ignores the live cursor and ledger,
writes neither and has no Discord request path. It never needs a destination.
Configured inference still processes the event text and can incur costs.
Separate model runs can word the same summary differently. Treat the output
as review material and keep it out of public logs.

## Enable after review

| Variable | Purpose |
| --- | --- |
| `TASKNODE_PROCESS_ROLE=worker:hive` | Existing split worker group |
| `DATABASE_URL`, `TASKNODE_DATABASE_ENABLED=true` | Shared application database with migration 189 |
| `DEATHMARCH_TEAM_ACCOUNT_ID` | Active manager account, required even in manager-only mode |
| `DEATHMARCH_ENABLED=true` | Explicit opt-in, otherwise the group skips this worker |
| `DEATHMARCH_DISCORD_WEBHOOK_URL` | Dedicated channel webhook, takes priority |
| `DEATHMARCH_DISCORD_BOT_TOKEN` and `DEATHMARCH_DISCORD_CHANNEL_ID` | Alternative to webhook. `DISCORD_BOT_TOKEN` is also accepted |
| `DEATHMARCH_TEAM_FANOUT=false` | Optional manager-only switch. Incoming shares are included by default |
| `DEATHMARCH_ANONYMITY_LEVEL` | Optional disclosure limit from 1 through 3, default 3 |
| `VERCEL_AI_GATEWAY_API_KEY` | Optional shared inference configuration for richer summaries. Ambient backup requires `INFERENCE_AMBIENT_BACKUP_ENABLED=true` and `AMBIENT_API_KEY` |
| `DEATHMARCH_POLL_INTERVAL_MS`, `DEATHMARCH_DISCORD_TIMEOUT_MS` | Optional delays, default 60000 and 10000 |

Use the same configuration on all replicas. Generic Discord webhook and
channel defaults, wallet overrides and explicit member lists are ignored.
Discord mentions are disabled. Disable the feature and restart the worker
group to stop future polls. Keep both new tables on rollback.

## Identity and consent

The source is `task_events.account_id`. Indexed legacy pointers, direct
writes and L1 events use the same query. A chain event must have reached
PostgreSQL with an account. Neither wallet fields nor network preference
can confer access. The L1 action response can report `l1_pq_direct_write`
while the shared writer stores `direct_write` in the row.

Only the active manager and active accounts with an active, unrevoked
`task_history_v1` grant to the manager qualify. Member events must have
been recorded during the current grant. Delivery checks eligibility before
rendering and again when claiming the send. The public Hive handle is added
outside inference. A task projection can supply a title only for the same
account and task.

The previous harness looked up the manager by linked legacy wallet during
fan-out unless an account override was present. The database match already
included account identity, so a network switch retaining both links could
work. Losing the manager link broke automatic discovery. Even with an
override, members without a linked legacy wallet were skipped. The old
wallet-only path lacked the account match.

## Disclosure

Requests, offers, updates, submissions, verification responses and final
`pf.reward.v1` outcomes are eligible. Airdrops and legacy reward decisions
are excluded. The classifier sees task text including both titles, evidence,
request details and feedback. It must explicitly clear the directional-only
check before any richer disclosure. The classifier prompt defines semantic
risk, including indirect mentions.

- Any mention of security defects, keys, customer data or private repositories
  requires directional-only level 1. This emits the optional public handle
  and **Task activity** only. It skips summarization, even if the classifier
  also returned a permissive level or spans.
- Other level 1 events redact exact proprietary mechanics and protected names.
  Without usable spans only directional context is available.
- Level 2 replaces named clients and investors. Level 3 allows ordinary task
  details. The lower of the configured limit and the classified level wins.

Unavailable classification falls back to level 1. Missing inference or
summary failure uses deterministic formatting of the permitted fields by
default. Review the preview before enabling any provider or destination.

## Delivery and recovery

Migration 189 creates empty tables. The first configured poll records the
database time in `deathmarch_cursors` for the manager. Both occurrence and
insertion must be on or after activation. Later polls lock the cursor and
enqueue eligible event IDs in `deathmarch_deliveries` in the same transaction
as advancing the scan time. Hourly reconciliation from activation catches
late commits. Restarts resume from durable state, including work that arrived
during downtime. No historical mark-existing command is needed.

The ledger enforces uniqueness on row ID and a digest of transaction, memo
index, CID and schema across all members and replicas. It retains delivery
state and timestamps without message bodies or credentials. Each poll reads
up to 25 pending cards. Rendering has a recoverable ten-minute lease.
The worker commits a conditional transition to `sending` before the request.
Only its winner may send.

| State | Meaning |
| --- | --- |
| `pending` | Waiting, rendering, or deferred after a render failure or explicit HTTP 429 |
| `sending` | Reserved. A crash may have interrupted delivery or receipt persistence |
| `sent` | Discord returned success |
| `unknown` | Ambiguous result, including timeout or server error |
| `rejected` | Other client error |

Delivery favors avoiding duplicates. The database and Discord cannot commit
atomically. A crash after reservation can lose an update. Never automatically
replay stale reservations, ambiguous responses or rejections. Reconcile them
against the destination before considering any manual action.
