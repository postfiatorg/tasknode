# Move public Hive Chat to a Post Fiat relay

Public relay operators decide whose posts they accept and how long they keep them. Post Fiat needs a copy it can restore, and a place to enforce its own admission policy. Keep every room and signed event ID. Move the transport in three releases: dual writes, owned reads, then owned writes.

Run one pinned nostr-rs-relay Machine and a 10 GB SQLite volume in a separate Fly app. This costs one always-on shared CPU Machine, storage and backups. A separate app gives the relay its own release, disk and access boundary. The Task Node retains its Postgres outbox and `worker-hive`. Merging this change configures no new destination.

Dual writing sends each post to operators outside Post Fiat. Ending those sends gives Post Fiat control over every Task Node publication destination. It gives up independent delivery paths. A relay outage then delays new posts until recovery or rollback. The Postgres feed remains readable. Keep dual writes if single-region recovery cannot meet the agreed downtime budget.

**Done** means a fresh snapshot of every delivered public room verifies by signed ID on the owned relay, a restored copy passes the same check, and a new member post receives only the owned ACK. The release operator records those three results before retiring the public write targets.

## What runs today

At base commit `638d425`, the server copies **Primal** (`wss://relay.primal.net`), **nos.lol** (`wss://nos.lol`) and **Damus** (`wss://relay.damus.io`) into new Hive channel rows, in that order. Each plays the same read and write role. Previously created rooms, including governance rooms, use their stored list. Inspect that list before assuming the defaults apply to an installation. The checked-in Fly config enables Hive and Messages. The bot uses `TASKNODE_HIVE_NOSTR_SECRET_KEY`; its public handle uses `TASKNODE_NOSTR_NIP05_DOMAIN`. There was no Hive relay-list environment variable.

| Event | Publisher and destination | Reader and failure behavior |
| --- | --- | --- |
| Kind 1 signed room root and kind 0 bot profile | Worker publishes both when opening a room. Kind 0 is replaceable per author. | One positive ACK for each makes a room ready. They can come from different relays. Losing the only copy breaks external discovery or profile lookup. Postgres retains the signed originals. |
| Kind 1 member messages, replies, board and governance posts | Browser signs member posts and sends them to the Task Node API. Bots use their server signing path. The server stores the signed event before publishing to every channel relay. | A matching positive ACK from any relay marks delivery and assigns a sequence. If all fail, the row stays pending and the sender can see it. The worker retries. One relay outage usually leaves the other copies readable. |
| Incoming kind 1 replies tagged with the room root | Other Nostr clients can send directly to a relay. | The worker and browser subscribe with `kinds:[1]` and `#e:[rootId]`. Both check member identity, root and signature. The browser also polls the Postgres-backed API every five seconds. A direct post held only on a failed relay can disappear before import. |
| Private Messages, separate surface | The browser sends NIP-17 kind 1059 gift wraps using Messages relay preferences. Inside are a kind 13 seal and kind 14 rumor. | Private inbox subscriptions and decryption stay in the browser. This migration copies public Hive data only. |

The general worker's normal catch-up window overlaps the last delivered timestamp by ten minutes. Governance uses the session opening window. Each request is bounded to 200 results. Neither proves complete public-relay history. See [Hive room persistence](../../server/repositories/hive-group.js), [worker](../../server/hive-group-worker.js), [browser](../../src/features/hive/HiveGroupChat.jsx) and [Messages architecture](../wiki/architecture/nostr.md).

## Routing and recovery contract

* Set `TASKNODE_HIVE_PUBLISH_RELAYS` and `TASKNODE_HIVE_READ_RELAYS` independently. Each accepts one to five distinct public WSS URLs in CSV order. Unset means use that room's stored list. The first read relay supplies new signed thread hints. Existing event hints, roots, signatures and rows survive a switch. The API, Hive Board NIP-05 hint, browser subscription and browser connection policy follow the read configuration.
* Every normal publish attempts all write targets concurrently. `hive_relay_publish_results` records event ID, relay URL, attempt count, last outcome/time and first positive ACK. Outcomes are accepted, rejected, timeout or unavailable. The first durably recorded ACK releases the sender. Slower sockets finish independently. A process crash can leave a missing receipt. An ACK proves a relay accepted the event at that time. Fetch the signed ID to prove it still serves that event.
* With an explicit write list the worker also repairs up to five previously delivered messages per active room per pass on the **first** write target, including imported posts and missing receipts. A failed per-target attempt cools down for five minutes. All-target failures follow the existing pending outbox. For old roots, archived rooms, later targets, or recovery after relay data loss, use the explicit copy and verify pass below.
* The transfer set is every **delivered** Hive message across all rooms, every published room root, and the latest published kind 0 per bot key from one Postgres statement snapshot. Pending messages stay in the outbox with their original IDs. Relay-only history that never reached Postgres stays on its original relays. Superseded metadata stays in the channel rows. Old public copies remain public. Direct publishers must switch before old reads stop. There is no lossless guarantee for independent clients that keep publishing exclusively elsewhere.

## Relay operations

Use the upstream 0.10.0 image pinned by digest in [the container definition](../../ops/hive-relay/Dockerfile). Fly terminates TLS. Reads are anonymous. Event signatures authenticate authors. The relay permits kinds 0 and 1 from the configured hex public keys. The checked-in allowlist denies all writes. NIP-42 connection authentication is off so signed-out readers and the server forwarding a member's already-signed event both work. Allowlisted authors can publish these kinds outside the room too. The normal Hive client and worker enforce membership and thread rules. [Upstream relay](https://github.com/scsibug/nostr-rs-relay/tree/0.10.0) and [configuration](../../ops/hive-relay/config.toml).

Start with 10 writes/second globally, 60 new subscriptions/minute per connection, the upstream cap of 32 active subscriptions per connection, 64 KiB events and 200 concurrent proxy connections. Keep kind 1 history for the life of the room. Alert at 75% volume use and expand before 85%. Public reads and the author list do not prevent a connection flood. Monitor read latency, rejected writes, pending row age and disk usage. The single volume is a failure domain. Daily snapshots retained 14 days, a separate off-host backup and a restore drill are required before sole-relay operation. [Fly snapshot behavior](https://fly.io/docs/volumes/snapshots/).

## Cutover runbook

Run from a reviewed release checkout. Use Bash, Node 24 with `npm ci`, Fly CLI, PostgreSQL and SQLite clients, Python 3, curl and jq. Set `ORG`, `RELAY_APP` (a **new**, globally unique app name), `TN_APP`, `TN_HTTP` (the Task Node HTTPS origin) and `TN_IMAGE` (the exact approved Task Node image containing this change). Point libpq at the intended database using the operator's read-only connection profile. Use the release's matching Task Node Fly config. Rehearse the entire sequence in staging first.

### 1. Inventory and seed the relay privately

```bash
set -euo pipefail
: "${ORG:?}" "${RELAY_APP:?}" "${TN_APP:?}" "${TN_HTTP:?}" "${TN_IMAGE:?}"
test "$TN_APP" != "$RELAY_APP"
RELAY_HOST=${RELAY_HOST:-$RELAY_APP.fly.dev}
OWN="wss://$RELAY_HOST"
OLD='wss://relay.primal.net,wss://nos.lol,wss://relay.damus.io'
DUAL="$OWN,$OLD"
WORK=$(mktemp -d)
BUILD="$WORK/relay"
mkdir "$BUILD"
cp ops/hive-relay/{Dockerfile,fly.toml} "$BUILD/"
sql() { psql -XAt -v ON_ERROR_STOP=1 "$@"; }
snapshot() {
  sql -f ops/hive-relay/history.sql > "$WORK/history.next"
  test -s "$WORK/history.next"
  mv "$WORK/history.next" "$WORK/history.jsonl"
}
room() { curl -fsS "$TN_HTTP/api/hive/group"; }
channels() { curl -fsS "$TN_HTTP/api/hive/group/channels?includeArchived=true"; }
active_keys() {
  room | jq -e '[.members[].pubkey] | unique | select(length > 0)' > "$WORK/active.json"
}
render() { python3 ops/hive-relay/render-config.py < "$1" > "$BUILD/config.toml"; }
relay_deploy() { (cd "$BUILD" && fly deploy -a "$RELAY_APP" --ha=false --no-public-ips); }
ops() { node scripts/hive-relay-ops.mjs "$@"; }

sql -c 'SELECT id, status, relays FROM hive_group_channels ORDER BY id'
channels | jq -e '[.channels[] | {id, root: .rootEvent.id}] | select(length > 0)' > "$WORK/rooms.json"
fly releases -a "$TN_APP" --image
snapshot
active_keys
jq -s 'map(.pubkey) | unique' "$WORK/history.jsonl" > "$WORK/historic.json"
render "$WORK/historic.json"
fly apps create "$RELAY_APP" --org "$ORG"
fly volumes create hive_events -a "$RELAY_APP" --region iad --size 10 --scheduled-snapshots --snapshot-retention 14
relay_deploy
fly ips list -a "$RELAY_APP"
fly proxy 18080:8080 -a "$RELAY_APP" > "$WORK/proxy.log" 2>&1 &
PROXY_PID=$!
```

Check that the new app has no public IP. Keep the history-author list private to this seed stage, so former members acquire no public write access. Record each channel's original relay list and the current release. The phase commands below assume all rooms share `OLD` and both overrides were unset. If inventories differ, preserve the original routes and agree on a common transition list before proceeding. Wait for the proxy to connect, then run:

```bash
LOCAL=ws://127.0.0.1:18080
for attempt in {1..20}; do ops health "$LOCAL" && break; sleep 1; done
ops health "$LOCAL"
ops copy "$LOCAL" < "$WORK/history.jsonl"
ops verify "$LOCAL" < "$WORK/history.jsonl"
active_keys
jq -e . "$WORK/active.json"  # Review public author keys before exposure.
render "$WORK/active.json"
relay_deploy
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

The reviewed public roster must include Hive Board and match the current directory. Repeat `active_keys; render "$WORK/active.json"; relay_deploy` for membership activation, expiry, revocation or key rotation. Give membership operations an owner before sole-relay use. Test activation and revocation in staging. The membership operator refreshes on every change, checks for drift every five minutes, and refreshes the relay within 15 minutes of an observed change. A missed deadline holds sole-relay rollout or triggers dual-write rollback. The public roster is global across Hive rooms. Until refreshed, a new author can be refused and a removed author can still write directly. Investigate any unexpected roster change before applying it.

### 2. Prove recovery

```bash
fly volumes list -a "$RELAY_APP"
: "${VOL_ID:?use the hive_events volume ID}"
fly volumes snapshots create "$VOL_ID" -a "$RELAY_APP"
fly volumes snapshots list "$VOL_ID" -a "$RELAY_APP"
fly ssh console -a "$RELAY_APP" -C "sqlite3 /data/db/nostr.db \".backup /tmp/hive-backup.db\""
fly ssh sftp get -a "$RELAY_APP" /tmp/hive-backup.db "$WORK/hive-backup.db"
test "$(sqlite3 "$WORK/hive-backup.db" 'PRAGMA integrity_check')" = ok
```

Schedule the SQLite online backup daily to independently controlled encrypted storage and after each migration. Keep a matching signed-history manifest and roster configuration. For a restore drill, create a fresh private app as in step 1, create its volume with `fly volumes create hive_events -a "$RESTORE_APP" --region iad --snapshot-id "$SNAPSHOT_ID"`, then deploy the active-author config with `--no-public-ips --ha=false`. Tunnel to it and run `ops verify "$LOCAL" < "$WORK/history.jsonl"` against the manifest for that backup. Recover later events from Postgres using the private seed procedure. A fresh snapshot may take time to appear. A completed backup or a healthy HTTP check alone does not prove recovery.

### 3. Dual-publish, then move reads, then stop outside writes

Use the release containing migration 177. The regular Task Node release command applies the additive receipt table before new processes start. Roll both app and worker. A shell-only environment assignment on the operator laptop does not configure either Machine.

```bash
phase() {
  fly deploy -a "$TN_APP" -c fly.toml --image "$TN_IMAGE" --strategy rolling \
    --env "TASKNODE_HIVE_PUBLISH_RELAYS=$1" --env "TASKNODE_HIVE_READ_RELAYS=$2"
  fly status -a "$TN_APP"
}
check_reads() {
  channels | jq -e --arg expected "$1" --slurpfile before "$WORK/rooms.json" '
    .channels as $rooms |
    all($rooms[]; .relays == ($expected | split(","))) and
    (($before[0] - [$rooms[] | {id, root: .rootEvent.id}]) | length == 0)'
}
catch_up() {
  snapshot
  ops copy "$OWN" < "$WORK/history.jsonl"
  ops verify "$OWN" < "$WORK/history.jsonl"
}
pending() { sql -c "SELECT count(*) FROM hive_group_messages WHERE delivery_state='pending'"; }
phase "$DUAL" "$OLD"
check_reads "$OLD"
IFS=, read -ra TARGETS <<< "$DUAL"
ops health "${TARGETS[@]}"
catch_up
```

Using a normal activated member in Hive, send one identifiable public test post. Save its signed event ID from the timestamp link. In the next block, set `POST_ID` to that hex ID. Look for an accepted row from ours and at least one legacy relay. A fast public ACK alone does not pass. Open a second, signed-out browser and confirm the same post. Notify direct Nostr publishers to include ours before ending old subscriptions. Inspect pending rows by room with `SELECT channel_id,count(*),min(created_at) FROM hive_group_messages WHERE delivery_state='pending' GROUP BY channel_id`. An inactive room with pending rows needs a delivery decision from its owner. Keep its outbox intact and hold the switch.

The release operator requires zero pending rows, zero verification failures, agreement between the active directory and rendered roster, and a successful backup restore from step 2. If a historical post arrives during catch-up after its author loses membership, keep dual writes. Seed a private replacement using the expanded history and deploy its active-only roster before exposing it. Never reopen public writes to revoked keys to fill a gap. Backfill is serial and shares the global write budget; re-run `catch_up` after a timeout until read-back passes.

```bash
: "${POST_ID:?}"
sql -v id="$POST_ID" <<'SQL'
SELECT relay_url, last_result, attempts, accepted_at FROM hive_relay_publish_results
WHERE event_id=:'id' ORDER BY relay_url;
SQL
test "$(pending)" = 0
phase "$DUAL" "$OWN"
check_reads "$OWN"
catch_up
```

Reload the second browser. Check that its Hive WebSocket connects to ours, a new post appears under the same root, and its event is fetched from ours. Existing tabs may need a reload to receive the new document security policy. Hold dual writes for at least 24 hours including a successful daily backup and restore drill. For each active governance room check its room root and a reply by ID. If any check fails, keep dual writes and use rollback.

```bash
test "$(pending)" = 0
phase "$OWN" "$OWN"
check_reads "$OWN"
catch_up
```

Send another normal post. Query its ID as above. A new owned-only post must have exactly one target row, accepted at `OWN`. Verify it again after the next snapshot. Page the relay operator on two consecutive failed one-minute health probes, a pending post older than five minutes, or a failed daily backup. Have that operator own disk and allowlist alerts. Record the two public environment variables in the approved Task Node release configuration so the next deploy preserves the routing. Keep the old release, manifests and pending rows until the rollback window closes. Never recreate a room, re-sign a message or delete a public copy during cutover.

### 4. Roll back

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

## Evidence before deployment

The [WebSocket tests](../../scripts/hive-relays.test.mjs) check independent read and write overrides, first-ACK latency, rejection, timeout and subscription-specific EOSE. The [Postgres smoke](../../scripts/hive-group-smoke.mjs) runs the API and worker against local relay fixtures, including a partial failure with both receipts recorded. The [operator CLI](../../scripts/hive-relay-ops.mjs) reads the [snapshot query](../../ops/hive-relay/history.sql) output one event at a time. Its verify command exits nonzero on empty input, bad signatures, missing IDs or failed reads.

A disposable seven-event Hive snapshot exercised the pinned relay image: seven missing on first read, seven copied, zero copied on repeat, seven verified after restart and seven verified on a separate volume restored from an SQLite online backup. Fly networking, real membership churn and operator backup scheduling still require the staging rehearsal.

## Quantum resistance is a later protocol decision

Ownership gives Post Fiat control of admission, persistence and client rollout. Today's event authors still use BIP-340 Schnorr signatures on secp256k1. A sufficiently capable quantum computer could forge those signatures. Public Hive content is readable by design. Owning the relay changes neither signature security nor privacy. [Nostr event format and signatures](https://github.com/nostr-protocol/nips/blob/master/01.md).

A later design could bind an independently enrolled post-quantum verification key to a member and sign the same canonical message and room context with both keys. Clients, relays, archives and governance verifiers would need an activation rule, downgrade rejection, key recovery and interoperability tests. Historical Schnorr-only events do not gain post-quantum provenance retroactively. Transport key exchange and end-to-end encryption for private Messages are separate protocol decisions.
