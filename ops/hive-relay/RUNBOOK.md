# Hive relay release and recovery

Use a reviewed checkout with Node 24, `npm ci`, Bash, flock, jq, curl, Python 3.11+, Fly CLI, psql and sqlite3. Rehearse in staging. Run one operator session per environment. Task Node and the relay have separate app names, images and volumes. The relay build context is the repository root.

Before deploying even the default configuration, run this from the reviewed source against the intended database with a **read-only** libpq role. It examines every room, including archived ones, and prints only affected room IDs and totals. Exit zero is the release gate. Investigate flagged rows separately. The runtime skips invalid stored URLs and logs a redacted warning. A room with no usable route waits for repair. Invalid environment overrides still fail startup.

```bash
set -eo pipefail
psql -XAt -v ON_ERROR_STOP=1 -c "SELECT json_build_object('id',id,'relays',relays) FROM hive_group_channels ORDER BY id" |
  node scripts/hive-relay-check-stored.mjs
```

Release the reviewed Task Node image on the original routes with routing and private transport overrides unset. Confirm migrations 177 and 178. Give the approver write access to `hive_relay_approvals`. The refresh job only needs SELECT. The evidence recorder and rollback importer need separate, limited write permissions.

### Default release sign-off

The release lead can ship the web service on its original routes only after the stored-URL audit exits zero and a populated migration rehearsal fits the release window. The owned relay has its own later release decision.

| Effect with the relay settings absent | Evidence to review |
| --- | --- |
| Migration 178 | The populated upgrade preserves pending and delivered posts and a prior receipt, initializes refusal counters to zero, creates an empty approval list and adds the pending-work index. In an idle Postgres 16 fixture with 100,000 rows including 5,000 pending, the upgrade completed in 0.136 seconds. Measure lock waits separately on a representative workload. |
| Current membership | Public members need no special approval. The API and import worker honor account and linked-wallet blacklists and check that the signing identity belongs to the currently linked wallet. Ineligible queued posts stop before publication. |
| Failed delivery | Temporary errors retain the original signed ID and back off from 15 seconds up to 64 minutes. After three consecutive definitive refusals on legacy, the sender can see the failed post and resubmission returns 409. The public feed omits it. |
| Malformed stored URLs | Usable entries remain. Without either required route, the API and board command refuse the submission and governance reports the room is unready. None writes an outbox row. Check every room, including archived rooms, before deploying. |
| Private transport check | If neither private setting is present the check returns null. Hive uses its existing public destinations. Approval and history repair remain disabled. |

The [database smoke](../../scripts/hive-group-smoke.mjs) covers the upgrade, sender and public feeds, writer eligibility, retry states and unusable routes. The [boundary suite](../../scripts/hive-relay-boundaries.test.mjs) checks default addresses and transport selection. Private Messages use their existing routes.

## Inventory and private seed

For staging, set `OLD` to the three controlled legacy fixtures recorded for that environment. Publish only disposable public test events there. The production default is `wss://relay.primal.net,wss://nos.lol,wss://relay.damus.io`. Compare every stored room list before using it. Fixture acceptance leaves real legacy acceptance open.

Set `TN_CONFIG` to the environment’s canonical tracked Fly config, relative to the repo root. Set `TN_IMAGE` to the approved image containing migrations 177 and 178. Configure libpq for the intended Postgres database. The operator CLI also needs `DATABASE_URL` and `TASKNODE_DATABASE_ENABLED=true` to record verified copies or import during rollback. Scope the release credentials to the necessary tables and apps. Keep the operator’s reviewed account-ID-to-key JSON object outside the repository at `VETTED_ROSTER`. An empty object admits only the pinned board. Signups and directory discovery confer no admission.

```bash
set -euo pipefail
: "${ORG:?}" "${RELAY_APP:?}" "${TN_APP:?}" "${TN_CONFIG:?}" "${TN_HTTP:?}" "${TN_IMAGE:?}"
: "${WORK:?absolute release evidence directory}" "${VETTED_ROSTER:?}" "${DATABASE_URL:?}"
test "$TN_APP" != "$RELAY_APP"
umask 077
mkdir -p "$WORK"
export TASKNODE_DATABASE_ENABLED=true
export RELAY_APP VETTED_ROSTER ROSTER_STATE="$WORK/roster"
source ops/hive-relay/runbook.sh
RELAY_HOST=${RELAY_HOST:-$RELAY_APP.fly.dev}
OWN="wss://$RELAY_HOST"
: "${OLD:?set the recorded legacy list for this environment}"
DUAL="$OWN,$OLD"
test "$(sql -c "SELECT to_regclass('hive_relay_publish_results') IS NOT NULL")" = t
test "$(sql -c "SELECT to_regclass('hive_relay_writers') IS NOT NULL")" = t
sql -c 'SELECT id,status,relays FROM hive_group_channels ORDER BY id'
channels | jq -e '[.channels[] | {id, root: .rootEvent.id}] | select(length>0)' > "$WORK/rooms.json"
fly releases -a "$TN_APP" --image > "$WORK/releases.txt"
HIVE_BOARD_PUBKEY=$(sql -c "SELECT bot_pubkey FROM hive_group_channels WHERE id='tasknode-hive-v1'")
test "$(curl -fsS "${TN_HTTP%/}/api/hive/group" | jq -er .channel.botPubkey)" = "$HIVE_BOARD_PUBKEY"
export HIVE_BOARD_PUBKEY
snapshot
jq -se 'all(.[]; all(.tags[]; .[0]!="expiration"))' "$WORK/history.jsonl"
# Baseline before the first copy. No writes or receipt recording on these passes.
jq -c 'select(.kind==1)' "$WORK/history.jsonl" > "$WORK/baseline.jsonl"
expected=$(wc -l < "$WORK/baseline.jsonl")
test "$expected" -gt 0
IFS=, read -ra legacy <<< "$OLD"
for pass in 1 2; do
  for i in "${!legacy[@]}"; do
    log="$WORK/baseline-$pass-$i"
    date -u > "$log.time"
    if ! HIVE_RECORD_VERIFIED=false ops verify "${legacy[i]}" < "$WORK/baseline.jsonl" > "$log.summary" 2> "$log.missing"; then
      # Only a completed verification can establish absence. A transport failure is unknown.
      test -s "$log.summary" && jq -e --argjson n "$expected" '.checked==$n and .failed>0' "$log.summary" >/dev/null || exit 1
    fi
  done
done
fly apps create "$RELAY_APP" --org "$ORG"
fly volumes create hive_events -a "$RELAY_APP" --region iad --size 10 --scheduled-snapshots --snapshot-retention 14
relay_deploy
fly ips list -a "$RELAY_APP"
```

For each pass, count distinct destinations with a missing record for each manifest ID. Three minus that count is the number of verified legacy copies. Compare both passes, including IDs seen at only one relay and IDs absent from all three. Keep uncompleted queries as unknown and repeat them before making a retention claim.

Proceed when every room has the recorded legacy route, both initial overrides are unset, and the **new** app has no public IP. If routes differ, record a transition for each room before using global overrides. Resolve outstanding unexpired historical expiration tags before promising durable history. Choose the permanent DNS name before signing new thread hints.

```bash
private_seed
# Run as the approval owner, then refresh under the read-only roster role.
ops/hive-relay/install-approvals.sh
ops/hive-relay/refresh-roster.sh
fly ips allocate-v4 --shared -a "$RELAY_APP"
fly ips allocate-v6 -a "$RELAY_APP"
if [[ "$RELAY_HOST" != "$RELAY_APP.fly.dev" ]]; then
  fly certs add "$RELAY_HOST" -a "$RELAY_APP"
  fly certs setup "$RELAY_HOST" -a "$RELAY_APP"
  fly certs check "$RELAY_HOST" -a "$RELAY_APP"
fi
curl -fsS -H 'Accept: application/nostr+json' "https://$RELAY_HOST/" |
  jq -e '.version=="0.10.0" and .limitation.restricted_writes'
ops health "$OWN"
HIVE_RECORD_VERIFIED=true ops verify "$OWN" < "$WORK/history.jsonl"
```

The private seed uses operator SSH and the storage listener on loopback. Repeating it leaves public admission intact. Public IP allocation is a first-install step. Install this cron entry on one operator host. Supply a protected environment file with libpq settings, relay app, roster-state path and board pin. Replace the example paths and mailbox with the monitored on-call address. Confirm delivery of a failed-job alert and monitor the last successful refresh independently. Page when it is ten minutes old, including if cron itself has stopped. A full lease has fifteen minutes left at that threshold.

```cron
SHELL=/bin/bash
MAILTO=relay-oncall@example.org
*/5 * * * * set -a; source /etc/hive/roster.env && cd /opt/hive-release && ops/hive-relay/refresh-roster.sh && touch "$ROSTER_STATE/last-success" || { echo 'Hive roster refresh failed'; exit 1; }
```

On a separate monitoring host, expose the last-success timestamp read-only at the path below, or configure the equivalent freshness check in the existing monitor. A missing or unreadable heartbeat must alert. Test both an expired timestamp and a stopped scheduler during staging.

```cron
MAILTO=relay-oncall@example.org
* * * * * test -n "$(find -L /monitor/hive/last-success -type f -mmin -10 -print -quit 2>/dev/null)" || { echo 'Hive roster heartbeat missing or over ten minutes old'; exit 1; }
```

For every approval addition or removal, run `ops/hive-relay/install-approvals.sh && ops/hive-relay/refresh-roster.sh` with the respective approval and refresh roles. Confirm that both succeed. A newly approved send on an owned route has six scheduled attempts before a definitive refusal parks it. With backoff, the sixth attempt is at least 7 minutes 45 seconds after the first. A still-ineligible pending writer stops at the next eligibility check. Verify a removed account is denied by the API immediately and by the gateway on an existing connection after refresh. Refresh on room open and close. Until the next refresh, a newly active room can wait up to five minutes and a just-closed room can still accept direct posts. Only the private writer can repair recently closed rooms through the gateway. If refresh stops, existing grants expire within 25 minutes, earlier for expiring identities. Install the previous reviewed map and refresh to undo an erroneous approval change.

## Online backup and independent restore

Reserve enough free space under /data for another copy of the database and WAL growth. Serialize backups, seeds and recovery operations on this Machine. Download to protected storage. The helper opens SQLite as appuser with a 15-second busy timeout. A failed transfer must be retried from a fresh backup.

```bash
snapshot
cp "$WORK/history.jsonl" "$WORK/backup-manifest.jsonl"
ops verify "$OWN" < "$WORK/backup-manifest.jsonl"
fly volumes list -a "$RELAY_APP"
: "${VOL_ID:?attached hive_events ID}"
fly volumes snapshots create "$VOL_ID" -a "$RELAY_APP"
fly volumes snapshots list "$VOL_ID" -a "$RELAY_APP"
(
  trap 'fly ssh console -a "$RELAY_APP" -C "/opt/hive/database.sh cleanup"' EXIT
  fly ssh console -a "$RELAY_APP" -C "/opt/hive/database.sh backup"
  fly ssh sftp get -a "$RELAY_APP" /data/backup/hive.db "$WORK/hive-backup.db"
  test "$(sqlite3 -readonly "$WORK/hive-backup.db" 'PRAGMA integrity_check')" = ok
)
```

Keep the backup and manifest in independently controlled encrypted storage. Choose a completed snapshot taken after the manifest verified. A restore must pass both database integrity and signed-event checks. The restore-only env setting takes precedence over any lease in the snapshot.

```bash
: "${RESTORE_APP:?new private drill app}" "${SNAPSHOT_ID:?completed snapshot}"
test "$RESTORE_APP" != "$RELAY_APP" && test "$RESTORE_APP" != "$TN_APP"
SECONDS=0
fly apps create "$RESTORE_APP" --org "$ORG"
fly volumes create hive_events -a "$RESTORE_APP" --region iad --snapshot-id "$SNAPSHOT_ID"
fly deploy . -c ops/hive-relay/fly.toml -a "$RESTORE_APP" --ha=false --no-public-ips --env HIVE_RELAY_READ_ONLY=true
fly ssh console -a "$RESTORE_APP" -C "/opt/hive/database.sh integrity"
fly proxy 18081:8080 -a "$RESTORE_APP" > "$WORK/restore-proxy.log" 2>&1 &
proxy_pid=$!
RESTORED=ws://127.0.0.1:18081
for attempt in {1..20}; do ops health "$RESTORED" && break; sleep 1; done
ops verify "$RESTORED" < "$WORK/backup-manifest.jsonl"
echo "Restore verified in $SECONDS seconds"
kill "$proxy_pid"
```

Kind 1 requires an exact ID. For a superseded kind 0 the CLI also accepts a valid newer profile for the same public key under NIP-01 ordering. Measure restore time with the actual room size. Keep dual writes if the run exceeds 30 minutes. Record volume size, daily growth, uptime, peak subscriptions and outbox age. Retire the disposable drill app through the normal resource process.

## Switch routing

Before **each** phase, put its exact publish and read lists in the `[env]` section of the canonical release config as `TASKNODE_HIVE_PUBLISH_RELAYS` and `TASKNODE_HIVE_READ_RELAYS`. For every nondefault phase, including rollback to custom legacy fixtures, also set `TASKNODE_HIVE_OWN_RELAY` to the exact public OWN URL and `TASKNODE_HIVE_RELAY_APP` to the dedicated relay app name. Both apps must share a Fly private network. Task Node connects to the app’s private IPv6 port 8082 for EVENT only. Verify an API post there while the public test lane is at its connection ceiling. Readers and receipt keys use the public URL. Approve and land that config in the source used for routine releases. Check all four settings for conflicting Fly secrets. The helper verifies the local file against HEAD, its app name and both values before deploying the approved image. All ten process groups roll. Check release completion and per-Machine configuration; the single API response in `check_reads` only checks the served room list and original root IDs. `catch_up` separately verifies the relay contents.

```bash
phase "$DUAL" "$OLD"
check_reads "$OLD"
catch_up
check_post "${POST_ID:?new dual-write member post}" dual
check_outbox
catch_up
phase "$DUAL" "$OWN"
check_reads "$OWN"
catch_up
```

Before moving reads, notify independent publishers and confirm both sides acknowledged the same new member post. Ask a second browser to open a previously loaded tab and read it. Keep both writers for at least 24 hours. Record the daily backup and restore and fetch the root and a reply from each governance room on the owned endpoint. A rejected historical author can be seeded privately by exact signed event. Pending rows retain their IDs. Inspect failed rows with `SELECT id, publish_attempts, next_publish_at FROM hive_group_messages WHERE delivery_state='failed'`. For a confirmed policy denial, record the reason in the release evidence and its exact ID on a separate line in `$WORK/reviewed-failed.ids`. For an eligible post, correct the cause and requeue that exact ID with an authorized database role, resetting `permanent_rejections` and `publish_attempts` to zero, `next_publish_at` to now and `delivery_state` to pending. The worker rechecks eligibility. The gate blocks on any pending or unreviewed failed ID. Investigate any pending row older than five minutes or two consecutive failed one-minute relay probes.

```bash
check_outbox
catch_up
phase "$OWN" "$OWN"
check_reads "$OWN"
check_post "${OWNED_POST_ID:?new owned-only post}" owned
catch_up
```

## Roll back

Keep the owned volume, its hostname and the original room IDs. A rollback from the initial dual/legacy-read phase already has a legacy read path. From either phase reading **OWN**, first broaden reads and keep OWN mandatory for new writes using the first command below. From the initial phase reading **OLD**, start at the second phase command, which keeps legacy acknowledgement mandatory. The bridge lets every Machine finish serving a read set containing OWN and OLD before changing publishers. Keep both private transport settings, including `TASKNODE_HIVE_OWN_RELAY`, through the final explicit legacy phase. Removing the owned URL early can make a custom staging legacy relay look like an owned destination. Remove both settings together with both route overrides in `phase "" ""`. Freeze only after the last publisher has moved.

```bash
phase "$OWN" "$DUAL"     # owned-only starting phase
check_reads "$DUAL"
phase "$OLD" "$DUAL"
check_reads "$DUAL"
: "${RELAY_MACHINE:?single owned Machine ID}"
drain_owned
TASKNODE_HIVE_READ_RELAYS="$DUAL" node scripts/hive-relay-import.mjs "$OWN" < "$WORK/owned.jsonl"
backfill_legacy
check_outbox
phase "$OLD" "$OLD"
check_reads "$OLD"
backfill_legacy
# Commit removal of both routing overrides and both private transport settings.
phase "" ""
check_reads "$OLD"
```

The persistent write fence applies to existing connections. Restarting the single fenced Machine finishes the storage handoff before the database export. Keep reads on the union during this step. The export includes direct posts the polling worker missed. The importer verifies signatures, matches canonical roots, and idempotently records the posts in Postgres. Every recorded legacy target must return the signed IDs from the owned drain and a fresh Postgres snapshot. A refusing relay leaves rollback open. If OWN is unreachable, preserve the volume, restore and reconcile the missing interval before declaring the drain complete. Preserve the fenced relay until the rollback owner signs off. A future cutover must refresh the live lease and explicitly remove /data/policy/frozen after the inventory and recovery checks.


## Staging sign-off record

Use one release record for the rehearsal. Enter the release lead, relay operator, membership approver, dates and staff hours. Attach the pre-deploy report, room inventory, counts missing per legacy relay, approved config revision, image digest and both transfer manifests. Record detection time separately from provisioning, restore and signed read-back. Include the revocation latency, public and private connection checks, two-sided and owned-only receipts, queue dispositions, peak readers, growth, complete monthly cost and rollback result. The service owner records the production decision after reviewing these measurements.
