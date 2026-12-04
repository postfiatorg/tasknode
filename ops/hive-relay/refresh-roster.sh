#!/usr/bin/env bash
set -euo pipefail
: "${RELAY_APP:?}" "${ROSTER_STATE:?}" "${HIVE_BOARD_PUBKEY:?}" "${VETTED_ROSTER:?}"
[[ "$HIVE_BOARD_PUBKEY" =~ ^[a-f0-9]{64}$ ]]
src=$(cd "$(dirname "$0")" && pwd)
umask 077
mkdir -p "$ROSTER_STATE"
exec 9>"$ROSTER_STATE/refresh.lock"
flock -n 9
tmp=$(mktemp "$ROSTER_STATE/lease.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
approved=$(jq -ec 'select(type=="object" and all(.[]; type=="string" and test("^[0-9a-f]{64}$")))' "$VETTED_ROSTER")
psql -XAt -v ON_ERROR_STOP=1 -v board="$HIVE_BOARD_PUBKEY" -v vetted="$approved" -f "$src/roster.sql" |
  jq -esc --arg board "$HIVE_BOARD_PUBKEY" 'select(length==1) | .[0] |
    select(.board==$board and .authors[$board]>now and .until>now and (.roots|length)>0)' > "$tmp"
remote="/data/policy/$(basename "$tmp")"
fly ssh sftp put "$tmp" "$remote" -a "$RELAY_APP" --mode 0644
fly ssh console -a "$RELAY_APP" -C "mv $remote /data/policy/roster.json"
