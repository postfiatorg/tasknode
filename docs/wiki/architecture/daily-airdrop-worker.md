# Daily Airdrop Worker

The Daily Airdrop worker scores recent rewarded work and issues PFT drops through
durable issuance rows. It also writes a Hive Mind Agent audit card after each
worker run so payout activity is visible on the board.

System Status row: `daily_airdrop_worker`

## Runtime Boundary

- Worker module: `server/profile-daily-airdrop-worker.js`.
- Prompt: `prompts/profile/daily_airdrop_v1.md`.
- Source tables: `pftl_sync_wallets`, `task_projections`, `task_events`,
  `profile_daily_airdrop_runs`, `profile_daily_airdrop_issuances`, and Board
  Manager audit rows with `selected_action = 'daily_airdrop'`.
- Surface docs: Daily Airdrop and Profile.

## Status Derivation

Green means the worker is enabled, a score/issuance run or zero-candidate worker
audit run completed within the daily freshness window, and no unresolved
airdrop debt is present.

Amber means the latest successful run is lagging or recent failed run/issuance
records exist.

Red means the latest run failed recently, the worker is stale beyond the hard
threshold, or unresolved submit-unknown/stale debt requires reconciliation.

Fresh in-flight rows are not debt. A `running` production scoring row younger
than `TASKNODE_DAILY_AIRDROP_SCORE_STALE_MINUTES` (default `45`) and a
`processing_pre_submit` issuance row younger than
`TASKNODE_DAILY_AIRDROP_PRE_SUBMIT_STALE_MINUTES` (default `30`) are normal
payout-tick state and do not flip the status row. Only rows older than those
worker stale thresholds count as debt/blocked.

## Spam Check

Before scoring, the worker checks every account with 60 or more submissions in
7 days, once a day (`server/airdrop-spam.js`). Code computes the pace, title
repetition and outside links. The structured model (DeepSeek Flash) judges them
with `prompts/profile/airdrop_spam_v1.md`. An account is flagged only when two
separate runs both say spam with 80 or more confidence. A failed check flags
nobody.

A flagged account receives no airdrop and is not scored. It can still take
tasks and earn task rewards, but can request only 5 new tasks in 24 hours. The
flag ends when an appeal is accepted, a later
check says `not_spam`, the volume drops below 60 a week, or an operator clears
it. Airdrops scored before the flag are still paid.

The member sees the reason in Tasks and can appeal there. A different model
decides on the next worker tick. After a rejection they can appeal again in 7
days. After an accepted appeal the account isn't checked for 14 days.

Reviewers can reinstate a flagged account at any time from the top of the
leaderboard. One reviewer is enough, and nobody can reinstate themselves. Set
them with `node scripts/airdrop-spam.mjs reviewers add <accountId>`.

`node scripts/airdrop-spam.mjs list | check <accountId> | clear <accountId>`
is the operator command. `check` changes nothing. Set
`TASKNODE_AIRDROP_SPAM_CHECK_ENABLED=false` to stop new checks and appeals;
existing flags stay until cleared.

## Debug And Repair

Candidate selection requires a recent positive task reward, no same-day
running/completed production scoring run, no same-day issuance stop row, and an
active `pftl_sync_wallets` row with `role = 'user'`. The scoring packet then
rebuilds the account wallet cloud from `pftl_sync_wallets`, including active
user wallets and inactive historical user wallets. It must not read app-local
runtime-store wallet state, because Fly `app` and `worker` processes do not
share that file or memory.

The wallet cloud is an attribution set, not a payout fanout. The worker creates
one scoring run per `account_id` and one issuance recipient for that run.

If candidate selection reports positive rewarded work but the scoring packet has
zero eligible wallets, zero rewarded tasks, or zero rewarded PFT, the worker must
fail before writing a completed production run. The expected error is
`daily_airdrop_packet_candidate_mismatch`. A completed zero run in that scenario
is a data-boundary bug, not a legitimate ineligible score.

The model's proposed amount is clamped before money moves. The always-on rail is
`TASKNODE_DAILY_AIRDROP_MAX_PFT` (default `10000`). Operators may opt into an
additional proportionality cap by setting
`TASKNODE_DAILY_AIRDROP_MAX_REWARD_FRACTION`; when unset, the proportional cap
is disabled so the hardening path does not slash normal airdrops. The run's
`output_json.normalized.deterministic_cap` records the cap inputs and a
`cap_bound` flag so operators can see when a configured cap clamped the model
output.

Failed production scoring rows are retryable. The debt command and the
system-status airdrop row report them as kind `scoring` with the raw run status
`failed` and `nextAction=retry_scoring`; issuance-status normalization (which
maps a money-path `failed` row with no `tx_hash` to `failed_before_submit` /
`retry_issuance`) never applies to scoring rows. The next worker tick reclaims
the same `profile_daily_airdrop_runs` row, clears the error, and resets it to
`running` with the new packet and prompt metadata. Stale `running` rows older
than `TASKNODE_DAILY_AIRDROP_SCORE_STALE_MINUTES`, default `45`, are marked
failed with `daily_airdrop_stale_running_reclaimed` so the same account/day can
retry. Completed or fresh running production scoring rows still block duplicate
same-day scoring.

The recipient payout refresh must not demote that same wallet to
`daily_airdrop_recipient`; `registerPftlSyncWallet` preserves `user` as the
canonical role when a wallet also appears in payout sync.

The worker checks today plus the previous
`TASKNODE_DAILY_AIRDROP_CATCHUP_DAYS`, default `2`, so a failure just before UTC
midnight can still be completed on the next tick. It retries
`failed_before_submit` issuance rows up to
`TASKNODE_DAILY_AIRDROP_MAX_ISSUANCE_ATTEMPTS`, default `5`.

The worker also recovers missing-issuance debt inside the same checked dates: a
completed production run with positive `daily_airdrop_pft` and no issuance row
at all (for example, a worker crash between scoring completion and the issuance
claim) is re-issued through the normal fail-closed claim path. The debt command
reports these rows as kind `issuance_missing` with status `missing_issuance` and
`nextAction=retry_issuance`; runs whose snapshot has no recipient wallet are
reported as `inspect` instead and are skipped by automatic recovery.

Run the worker and issue script only after checking failed issuance state:

```bash
npm run profile-daily-airdrop-worker -- --json
npm run profile-daily-airdrop-debt -- --json
npm run profile-daily-airdrop-issue -- --account-id=<account_id> --run-id=<run_id>
node scripts/profile-daily-airdrop-packet-smoke.mjs
```

The issue script requires both `--account-id` and `--run-id`: issuing pays the
exact scoring run, never an implicit "latest completed" run. Claiming an
issuance also refuses to promote a non-production scoring run; a `dry_run` run
throws `daily_airdrop_dry_run_promotion_blocked` unless the operator explicitly
passes `--allow-dry-run-promotion` after confirming the run should be paid.

Failed issuance rows are money-path state. If `tx_hash` is empty and
`submitted_at` is null, the row is normalized as `failed_before_submit` and can
be retried after the root cause is fixed. If submission may have happened, the
row is `submit_unknown`; reconcile chain/cache state before retrying so duplicate
payouts are not signed:

```bash
npm run profile-daily-airdrop-reconcile -- --run-id=<run_id> --json
```

Reconciliation never trusts a stale cache. Before searching `pftl_transactions`
it hot-syncs both the source and recipient wallets and runs the cache reducer,
then records both `pftl_sync_wallets.last_hot_sync_at` watermarks in
`reconciliation_json` and the script output. A negative cache search does not prove nonpayment: the refresh reads only one
page, and a signed transaction might still validate. `--allow-demote` therefore
keeps an uncertain issuance blocked, including with `--force-demote-stale-sync`.
Reconcile the saved hash against validated ledger history and establish finality
before any separately reviewed recovery. This command does not authorize a
replacement payment from absence in the cache. Reconciliation itself writes
cache and audit state, even without demotion; it is not a read-only audit command.
