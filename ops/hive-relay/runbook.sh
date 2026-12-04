# Source at the release checkout root with Bash and set -euo pipefail.
sql() { psql -XAt -v ON_ERROR_STOP=1 "$@"; }
snapshot() {
  sql -f ops/hive-relay/history.sql > "$WORK/history.next" &&
    test -s "$WORK/history.next" && mv "$WORK/history.next" "$WORK/history.jsonl"
}
channels() { curl -fsS "${TN_HTTP%/}/api/hive/group/channels?includeArchived=true"; }
relay_deploy() { fly deploy . -c ops/hive-relay/fly.toml -a "$RELAY_APP" --ha=false --no-public-ips; }
ops() { node scripts/hive-relay-ops.mjs "$@"; }

phase() {
  # Refuse to roll an ephemeral phase or the wrong environment's configuration.
  : "${TN_CONFIG:?set the tracked release config path relative to the repository root}"
  git show "HEAD:$TN_CONFIG" | cmp -s - "$TN_CONFIG" || return 1
  python3 - "$TN_CONFIG" "$TN_APP" "$1" "$2" <<'PY' || return 1
import sys, tomllib
with open(sys.argv[1], "rb") as f:
    config = tomllib.load(f)
env = config["env"]
if (config["app"], env.get("TASKNODE_HIVE_PUBLISH_RELAYS"), env.get("TASKNODE_HIVE_READ_RELAYS")) != tuple(sys.argv[2:]):
    sys.exit("release config must contain this app, write list and read list")
PY
  fly deploy -a "$TN_APP" -c "$TN_CONFIG" --image "$TN_IMAGE" --strategy rolling &&
    fly status -a "$TN_APP"
}
check_reads() {
  channels | jq -e --arg expected "$1" --slurpfile before "$WORK/rooms.json" '
    .channels as $rooms |
    ($rooms|length)>0 and all($rooms[]; .relays == ($expected | split(","))) and
    (($before[0] - [$rooms[] | {id, root: .rootEvent.id}]) | length == 0)'
}
private_seed() {
  fly ssh sftp put "$WORK/history.jsonl" /data/backup/seed.jsonl -a "$RELAY_APP" --mode 0644 &&
    fly ssh console -a "$RELAY_APP" -u appuser -C "node /opt/hive/ops/hive-relay/private-seed.mjs" &&
    fly ssh console -a "$RELAY_APP" -C "rm -f /data/backup/seed.jsonl"
}
catch_up() {
  snapshot && private_seed && HIVE_RECORD_VERIFIED=true ops verify "$OWN" < "$WORK/history.jsonl"
}
drain_owned() {
  # The persistent fence also applies to already-open sockets. Restart flushes in-flight
  # upstream writes before the SQLite snapshot. The active routing still reads both sets.
  fly ssh console -a "$RELAY_APP" -C "touch /data/policy/frozen" &&
    fly machine restart "${RELAY_MACHINE:?}" -a "$RELAY_APP" &&
    fly ssh console -a "$RELAY_APP" -C "sh -ec '/opt/hive/database.sh drain > /data/backup/owned.jsonl'" &&
    fly ssh sftp get -a "$RELAY_APP" /data/backup/owned.jsonl "$WORK/owned.next" &&
    fly ssh console -a "$RELAY_APP" -C "rm -f /data/backup/owned.jsonl" &&
    test -s "$WORK/owned.next" && mv "$WORK/owned.next" "$WORK/owned.jsonl"
}
backfill_legacy() {
  local target failed=0
  local -a legacy
  IFS=, read -ra legacy <<< "$OLD"
  snapshot || return 1
  for target in "${legacy[@]}"; do
    if ! (set -e
      ops health "$target" && ops copy "$target" < "$WORK/owned.jsonl" &&
        ops copy "$target" < "$WORK/history.jsonl" && ops verify "$target" < "$WORK/owned.jsonl" &&
        ops verify "$target" < "$WORK/history.jsonl"
    ); then failed=1; fi
  done
  return "$failed"
}
pending() { sql -c "SELECT count(*) FROM hive_group_messages WHERE delivery_state='pending'"; }
check_post() {
  local accepted
  accepted=$(sql -v id="$1" -v mode="$2" -v own="$OWN" -v old="$OLD" <<'SQL'
SELECT CASE :'mode'
  WHEN 'dual' THEN count(*) FILTER (WHERE relay_url=:'own' AND accepted_at IS NOT NULL)=1
    AND count(*) FILTER (WHERE relay_url=ANY(string_to_array(:'old',',')) AND accepted_at IS NOT NULL)>0
  WHEN 'owned' THEN count(*)=1 AND count(*) FILTER (WHERE relay_url=:'own' AND accepted_at IS NOT NULL)=1
  ELSE false END
FROM hive_relay_publish_results WHERE event_id=:'id';
SQL
  ) && [[ "$accepted" == t ]]
}
