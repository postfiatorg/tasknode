# Historical airdrop recovery and L1 uptime rollout

Historical airdrop settlement must use the exact completed production run ID.
Never promote scoring failures or clear uncertain submission states to make a
retry succeed. The locked claim checks active account/wallet blacklists,
submission timestamps and hashes, and indexed run/CID pointers before clearing
retry metadata. The final submission transition repeats those checks and fences
stale workers with the claim's attempt count. The signed hash, CID and payload
digest are durable before the ledger submission. An ambiguous outcome stays held.

The default read-only recovery preview should enumerate each run, recipient
handle, masked destination, amount and blocking reason. The operator must retain
that exact set for sequential settlement and independently verify each validated
ledger receipt. A cache miss never proves non-payment after an attempted submit.

## New L1 policy

`TASKNODE_L1_UPTIME_REWARDS_ENABLED` defaults to false and is explicitly false in
the current production `fly.toml`. `config/new-l1-rewards.env.example` enables it
for the separate new-L1 rollout. The flag affects only L1 bindings; legacy VHS
rewards retain their existing policy. No live validator is switched by this release.

The new policy uses per-validator uptime, including idle days, while retaining
the existing 30 complete UTC day window, 25 observed day minimum, 95% unweighted
daily mean, and $20 monthly credit. Its 900-second observation cadence derives
from PR #180's maximum observer gap, yielding 96 scheduled probes per day.
Missing/incomplete days never imply uptime. A complete day must account for all
96 probes; failed probes count offline. Policy and exact evidence are saved in
the existing atomic monthly grant receipt.

The existing PR #180 registry currently publishes **block participation only**.
It does not prove per-validator uptime during idle periods. The flag deliberately
holds rewards until the trusted registry exports this explicit additional record
on each validator, bound to its current ID and public key:

```json
{
  "schema": "postfiat-validator-uptime-v1",
  "validator_id": "validator-1",
  "ml_dsa_public_key": "current registry public key",
  "time_basis": "validator_probes",
  "cadence_seconds": 900,
  "window_start": "2026-11-01T00:00:00Z",
  "window_end": "2026-12-01T00:00:00Z",
  "daily": [{"date":"2026-11-01","complete":true,"expected_samples":96,"observed_samples":96,"online_samples":96}]
}
```

The exporter must independently observe each validator; two healthy source RPCs
or an unchanged chain head cannot be copied as uptime for the entire committee.
Exporter deployment is separate from this Task Node consumer. This release does
not modify any validator, exporter service or chain configuration.

## Signed three-observer feed (Pillar 3)

The contract is `postfiatl1v2` `docs/specs/validator-uptime-feed-v1.md`. Three
independent observers sign what they saw; Task Node acts only on what two of
them agree on. It is a different thing from the probe record above, although
both carry the schema name `postfiat-validator-uptime-v1`: the probe record
sits inside the registry row of one validator, the feed is its own document.
When the feed is enforced it decides access and the monthly credit, and the
probe record is not consulted.

| Variable | Meaning |
| --- | --- |
| `TASKNODE_L1_UPTIME_FEED_URL` | HTTPS URL of the bundled feed. |
| `TASKNODE_L1_UPTIME_FEED_KEYSET_JSON` | The pinned `postfiat.observer_keyset.v1`: chain and the three observer keys. Installed by the operator, never taken from the feed. |
| `TASKNODE_L1_UPTIME_FEED_ENFORCED` | `true` to act on the feed. Unset or anything else: the feed is read and stored, and nothing is enforced. `true` without the URL or the keyset is an error: the worker does not start, and binds and credits fail. |

With the URL and the keyset set, the `validator_research` worker reads the feed
every five minutes (`server/l1-validator-access.js`), verifies the three
ML-DSA-65 signatures against the pinned keyset, rebuilds every row from the
signed claims (`server/l1-uptime-feed.js`), and stores the rows in
`l1_validator_access`. `GET /api/validators` shows the stored state, the reason
and the end of grace for each L1 binding.

Only attestations at most an hour old count, and two fresh observers that
agree are enough. A stale third does not stop the feed. Before reading any
attestation, the reader runs the full structural schema check across the whole
feed (`validators`, `observer_attestations`, claims, and days). The feed's own
top-level `validators` array is checked and never stored, shown or acted on:
it may still name a third observer that has since gone stale. Only the rows
rebuilt from the counted attestations reach `l1_validator_access`. When a
row rests on exactly two observers, they must also agree on
`first_active_date` (any two dates on or before `window_start` count as equal)
and `recovery_floor_date`; otherwise that validator has no
row in this read. The pinned keyset file must have exactly the declared fields
and types, be 2 of 3, and have distinct ids, regions, operator groups and
lowercase-hex keys. Timestamps are `YYYY-MM-DDTHH:MM:SSZ` and dates
`YYYY-MM-DD`, years 1970 to 9999. Numbers in both the keyset file and the feed
must be canonical whole numbers: odd JSON forms such as `2.0`, `5.0`, `5e0`, or
`-0` are refused, matching the reference readers.

With enforcement on:

- a validator the feed calls `revoked` has its binding suspended
  (`validator_bindings.access_suspended_at`). A suspended binding opens neither
  the Finance Hub nor the research API, and the account's research API keys are
  revoked unless it holds another binding with access. That is decided once
  per read, after every binding of the account has been settled;
- a suspended binding is restored when the feed gives access again; the
  operator creates new research API keys;
- `lapsed` (the 14 days of grace) keeps access and pauses the credit;
- the monthly credit is granted only when the stored row is from a feed read
  within the last hour and says `reward_eligible`, the latest read of the
  feed verified and gave that validator a row (see below), and the binding is
  not suspended. All of these are checked again
  inside the transaction that writes the ledger entry, under a lock shared
  with the refresh. If a monthly credit cannot be paid on the 1st (for example,
  the feed is indeterminate after UTC midnight, observers disagree on that
  validator, the row is not current, the feed is stale, or the validator is
  waiting for observed days), the credit is delayed rather than lost: the
  worker retries through the month until every binding is settled, and
  Postgres grant idempotency guarantees no validator is paid twice.

No existing access changes when the feed cannot be fetched, is refused, has
fewer than two attestations that count, or has no agreed row for a validator.
What that read decided is recorded in `l1_uptime_feed_state`, and from then
until a read verifies again there are no new bindings and no new credit: the
last good data does not authorize new actions. Turning
enforcement off again stops further changes; it does not restore a suspended
binding. To restore one by hand:
`UPDATE validator_bindings SET access_suspended_at=NULL WHERE id=...`.

With enforcement on, a new L1 validator is bound only while the feed is
determinate: the latest read verified within the last hour, and two pinned
observers have an attestation accepted in the last hour. Access opens at bind
time only when the latest applied read gave that validator and key a current
row with `finance_hub_access`; a validator the feed has revoked — or a
validator the feed has never named yet (no current row) — binds suspended and
is restored automatically once a feed read gives it access. Otherwise the bind
answers 503 `l1_uptime_feed_indeterminate` and the operator tries again later.
A validator with a stored row that the latest read gave no row is not bound at
all (below).

### A validator the observers do not currently agree on

A read that is accepted but gives a validator no row (no agreement, or no
longer in the feed) keeps that validator's stored row and its bindings exactly
as they are. Nobody is revoked, suspended or restored by it. The row is marked
instead (`l1_validator_access.has_current_row = false`, with the read's time in
`current_read_at`; migration 181). Until a later read gives the validator a row
again:

- there is no monthly credit for it (`observers_disagree`);
- a new binding for it answers 503 `l1_validator_observers_disagree`. This also
  holds for a validator the feed had revoked whose binding was removed, so it
  is never bound again with access this way;
- `GET /api/validators` shows `access.agreement: false`, `current: false` and
  says in plain words that the observers do not currently agree. It does not
  show the old row as current.

A row counts as current only when it was marked by the latest applied read
(`current_read_at` equals `decided_at` in `l1_uptime_feed_state`). A read that
is indeterminate, refused or unreachable changes no mark and no row. It stops
new credit and new bindings for everyone, as before. When a later read gives
the validator a row again, everything resumes on that read.

Deploy order:
1. **Pre-deploy keyset check:** before deploying, validate the live
   `TASKNODE_L1_UPTIME_FEED_KEYSET_JSON` value against the stricter
   `postfiat.observer_keyset.v1` rules (`validateKeyset(parseKeysetJson(...))`):
   exact top-level, `chain`, and observer fields (no extra keys), whole-number
   literals for `threshold` (2) and `total_observers` (3), and 3,904 lowercase
   hex digits for each key. A live setting with an extra field or non-integer
   number literal will stop the `validator_research` worker on startup.
2. **Migration first:** migration 181 must run before the new code serves. On Fly the
   `release_command` (`node scripts/migrate-db.mjs`) does this before the new
   machines start. Code from before this change keeps working after the migration.
   A row it writes is not current for the new code until the new code's next read,
   at most five minutes later. In that window there is no new credit or binding
   for it, a refusal and never a wrong grant. New code without the migration fails
   the same safe way: the refresh errors and is rolled back, the credit is
   refused, and a new L1 binding fails.

Not in this release: one credit per operator across both chains, and the
directory of validators.
