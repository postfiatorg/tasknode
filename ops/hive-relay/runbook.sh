# Source from the repository root in Bash. Loading this file only defines functions.
sql() { psql -XAt -v ON_ERROR_STOP=1 "$@"; }
snapshot() {
  sql -f ops/hive-relay/history.sql > "$WORK/history.next"
  test -s "$WORK/history.next"
  mv "$WORK/history.next" "$WORK/history.jsonl"
}
channels() { curl -fsS "$TN_HTTP/api/hive/group/channels?includeArchived=true"; }
render() {
  python3 ops/hive-relay/render-config.py < "$1" > "$BUILD/config.next" &&
    mv "$BUILD/config.next" "$BUILD/config.toml"
}
relay_deploy() { (cd "$BUILD" && fly deploy -a "$RELAY_APP" --ha=false --no-public-ips); }
ops() { node scripts/hive-relay-ops.mjs "$@"; }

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
