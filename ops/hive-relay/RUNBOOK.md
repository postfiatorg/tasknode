# Hive relay operator runbook

Run from a reviewed release checkout. The [Bash helpers](runbook.sh) define the phase, snapshot and verification commands. Sourcing them makes no network calls. Use Bash with flock and sha256sum, Node 24 with `npm ci`, Fly CLI, PostgreSQL and SQLite clients, Python 3, curl and jq. Set `ORG`, `RELAY_APP` (a **new**, globally unique app name), `TN_APP`, `TN_HTTP` (the Task Node HTTPS origin) and `TN_IMAGE` (the exact approved Task Node image containing this change). Point libpq at the intended database using the operator's read-only connection profile. Use the release's matching Task Node Fly config. Rehearse the entire sequence in staging first.

## 1. Inventory and seed the relay privately

```bash
set -euo pipefail
: "${ORG:?}" "${RELAY_APP:?}" "${TN_APP:?}" "${TN_HTTP:?}" "${TN_IMAGE:?}"
test "$TN_APP" != "$RELAY_APP"
RELAY_HOST=${RELAY_HOST:-$RELAY_APP.fly.dev}
OWN="wss://$RELAY_HOST"
OLD='wss://relay.primal.net,wss://nos.lol,wss://relay.damus.io'
DUAL="$OWN,$OLD"
# Choose a new persistent work directory. Keep it for the 24-hour hold and rollback.
: "${WORK:?absolute path to the release evidence directory}"
umask 077
mkdir -p "$WORK"
BUILD="$WORK/relay"
mkdir -p "$BUILD"
cp ops/hive-relay/{Dockerfile,fly.toml} "$BUILD/"
source ops/hive-relay/runbook.sh

sql -c 'SELECT id, status, relays FROM hive_group_channels ORDER BY id'
channels | jq -e '[.channels[] | {id, root: .rootEvent.id}] | select(length > 0)' > "$WORK/rooms.json"
fly releases -a "$TN_APP" --image | tee "$WORK/releases.txt"
snapshot
jq -s 'map(.pubkey) | unique' "$WORK/history.jsonl" > "$WORK/historic.json"
render "$WORK/historic.json"
fly apps create "$RELAY_APP" --org "$ORG"
fly volumes create hive_events -a "$RELAY_APP" --region iad --size 10 --scheduled-snapshots --snapshot-retention 14
relay_deploy
fly ips list -a "$RELAY_APP"
fly proxy 18080:8080 -a "$RELAY_APP" > "$WORK/proxy.log" 2>&1 &
PROXY_PID=$!
```

Check that the new app has no public IP. Keep the history-author list private to this seed stage, so former members acquire no public write access. Record each channel's original relay list and the current release. The phase commands below assume all rooms share `OLD` and both overrides were unset. If inventories differ, preserve the original routes and agree on a common transition list before proceeding. The private seed can now start.

```bash
LOCAL=ws://127.0.0.1:18080
for attempt in {1..20}; do ops health "$LOCAL" && break; sleep 1; done
ops health "$LOCAL"
ops copy "$LOCAL" < "$WORK/history.jsonl"
ops verify "$LOCAL" < "$WORK/history.jsonl"
export TN_HTTP RELAY_APP
export ROSTER_STATE="$WORK/roster-state"
HIVE_BOARD_PUBKEY=$(curl -fsS "$TN_HTTP/api/hive/group" | jq -er '.channel.botPubkey')
export HIVE_BOARD_PUBKEY
ops/hive-relay/refresh-roster.sh
kill "$PROXY_PID" || true
fly ips allocate-v4 --shared -a "$RELAY_APP"
fly ips allocate-v6 -a "$RELAY_APP"
curl -fsS -H 'Accept: application/nostr+json' "https://$RELAY_APP.fly.dev/" |
  jq -e '.version == "0.10.0" and .limitation.restricted_writes == true'
# For an organization-owned name, complete Fly's DNS instructions before proceeding.
if [[ "$RELAY_HOST" != "$RELAY_APP.fly.dev" ]]; then
  fly certs add "$RELAY_HOST" -a "$RELAY_APP"
  fly certs setup "$RELAY_HOST" -a "$RELAY_APP"
  fly certs check "$RELAY_HOST" -a "$RELAY_APP"
fi
ops health "$OWN"
ops verify "$OWN" < "$WORK/history.jsonl"
```

Choose the public hostname before changing Task Node routing. Signed thread hints are permanent. Set `RELAY_HOST` to an organization-owned name to preserve those hints across hosting moves. The `fly.dev` default ties new hints to the app name.

**Ongoing membership.** Run `ops/hive-relay/refresh-roster.sh` every five minutes from the approved release host, with the four exported variables above and deploy access scoped to the relay app. The operator reviews and pins the bot public key when setting up this job. The script checks the directory against the pinned Hive Board identity. It rebuilds only when the effective roster, relay config or image definition changes. The lock serializes updates. A failed directory read or deploy exits nonzero and leaves the last successful marker in place.

One Machine restarts on each roster change. During a restart, signed posts queue in Postgres. Before sole-relay use, the membership operator must demonstrate a new author's acceptance and a removed author's rejection within 15 minutes. Page on missed refreshes. If that window is unacceptable, keep dual writing until the relay supports live roster changes.

## 2. Prove recovery

```bash
cp "$WORK/history.jsonl" "$WORK/backup-manifest.jsonl"
ops verify "$OWN" < "$WORK/backup-manifest.jsonl"
fly volumes list -a "$RELAY_APP"   # Select the single attached hive_events volume.
: "${VOL_ID:?set to the attached hive_events ID}"
fly volumes snapshots create "$VOL_ID" -a "$RELAY_APP"
fly volumes snapshots list "$VOL_ID" -a "$RELAY_APP"
fly ssh console -a "$RELAY_APP" -C "sqlite3 /data/db/nostr.db \".backup /tmp/hive-backup.db\""
fly ssh sftp get -a "$RELAY_APP" /tmp/hive-backup.db "$WORK/hive-backup.db"
test "$(sqlite3 "$WORK/hive-backup.db" 'PRAGMA integrity_check')" = ok
```

Store the online backup and verified manifest in independently controlled encrypted storage daily. Before sole-relay operation, restore the Fly snapshot in a second private app. Select the completed snapshot taken **after** the manifest verified above. Use a new app name. A timestamped operator record of the following drill gives the recovery time for this room history.

```bash
: "${RESTORE_APP:?new restore-drill app}" "${SNAPSHOT_ID:?completed snapshot ID from the list above}"
test "$RESTORE_APP" != "$TN_APP" && test "$RESTORE_APP" != "$RELAY_APP"
SECONDS=0
fly apps create "$RESTORE_APP" --org "$ORG"
fly volumes create hive_events -a "$RESTORE_APP" --region iad --snapshot-id "$SNAPSHOT_ID"
# A restore drill is read-only. Boot with the checked-in deny-all writer policy.
(cd ops/hive-relay && fly deploy -a "$RESTORE_APP" --no-public-ips --ha=false)
fly proxy 18081:8080 -a "$RESTORE_APP" > "$WORK/restore-proxy.log" 2>&1 &
RESTORE_PROXY_PID=$!
RESTORED=ws://127.0.0.1:18081
for attempt in {1..20}; do ops health "$RESTORED" && break; sleep 1; done
ops verify "$RESTORED" < "$WORK/backup-manifest.jsonl"
printf 'Restored and verified in %s seconds\n' "$SECONDS"
kill "$RESTORE_PROXY_PID"
```

Use the latest Postgres snapshot to fill the interval after a backup. Proposed staging gate: recover every event in the manifest and resume reads within 30 minutes. The release owner may choose to stay in dual write if the measured recovery time exceeds the service budget. Retire the disposable drill app under the operator's normal resource-cleanup procedure.

## 3. Dual-publish, then move reads, then stop outside writes

Use the release containing migration 177. The regular Task Node release command applies the additive receipt table before new processes start. Roll both app and worker. A shell-only environment assignment on the operator laptop does not configure either Machine.

```bash
phase "$DUAL" "$OLD"
check_reads "$OLD"
IFS=, read -ra TARGETS <<< "$DUAL"
ops health "${TARGETS[@]}"
catch_up
```

Before moving reads:

1. Post once from an activated member. Set `POST_ID` to the hex ID in the signed event. `check_post` below requires an ACK from ours **and** a legacy destination. Confirm that post appears for a second, signed-out reader.
2. Confirm the directory refresh and the restore drill from step 2 passed. Ask direct Nostr publishers to include the owned relay. Independent writers can otherwise continue sending events that the room will stop importing.
3. Drain the outbox. If it stalls, list the affected rooms with `SELECT channel_id,count(*),min(created_at) FROM hive_group_messages WHERE delivery_state='pending' GROUP BY channel_id`. A closed room with pending posts needs a delivery decision from its owner.
4. Verify the current snapshot. If a late historical post belongs to a revoked author, stay in dual write. Privately seed a replacement with the expanded history and install the active roster before exposure. Granting the former member public write access would defeat revocation.

```bash
check_post "${POST_ID:?dual-write test event ID}" dual
test "$(pending)" = 0
catch_up
phase "$DUAL" "$OWN"
check_reads "$OWN"
catch_up
```

Reload the second browser. Check that its Hive WebSocket connects to ours, a new post appears under the same root, and its event is fetched from ours. Reload existing tabs so their Content Security Policy permits the owned WebSocket origin. Hold dual writes for at least 24 hours including a successful daily backup and restore drill. For each active governance room check its room root and a reply by ID. If any check fails, keep dual writes and use rollback.

```bash
test "$(pending)" = 0
phase "$OWN" "$OWN"
check_reads "$OWN"
catch_up
```

Send a new public post, then verify the destination and the signed event.

```bash
check_post "${OWNED_POST_ID:?new owned-only test event ID}" owned
catch_up
```

Page the relay operator on two consecutive failed one-minute health probes, a pending post older than five minutes, or a failed daily backup. Have that operator own disk and allowlist alerts. Record the two public environment variables in the approved Task Node release configuration so the next deploy preserves the routing. Keep the old release, manifests and pending rows until the rollback window closes. Never recreate a room, re-sign a message or delete a public copy during cutover.

## 4. Roll back

To roll back during dual write, restore reads first. If sole-relay writes have begun, resume dual writes, copy all delivered events from a fresh snapshot to a healthy legacy relay, and verify by ID. Keep Hive's Postgres feed available throughout. Keep the owned volume intact.

```bash
phase "$DUAL" "$OLD"
check_reads "$OLD"
snapshot
LEGACY="${OLD%%,*}"
ops health "$LEGACY"
ops copy "$LEGACY" < "$WORK/history.jsonl"
ops verify "$LEGACY" < "$WORK/history.jsonl"
test "$(pending)" = 0
phase "$OLD" "$OLD"
check_reads "$OLD"
snapshot
ops copy "$LEGACY" < "$WORK/history.jsonl"
ops verify "$LEGACY" < "$WORK/history.jsonl"
```

If the selected public relay refuses historical writes, try another recorded legacy destination. Stay in dual-write recovery until a legacy read path has the signed history and a fresh post. Return to the saved per-room settings on the next approved release by removing the overrides. Post-cutover posts already accepted by ours stay published there.
