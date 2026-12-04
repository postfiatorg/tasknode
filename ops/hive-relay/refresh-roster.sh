#!/usr/bin/env bash
# Run on the release host with access scoped to the relay app. Serialize refreshes.
set -euo pipefail
: "${RELAY_APP:?}" "${TN_HTTP:?}" "${ROSTER_STATE:?}" "${HIVE_BOARD_PUBKEY:?}"
[[ "$TN_HTTP" == https://* && "$HIVE_BOARD_PUBKEY" =~ ^[a-f0-9]{64}$ ]]
src=$(cd "$(dirname "$0")" && pwd)
umask 077
mkdir -p "$ROSTER_STATE"
exec 9>"$ROSTER_STATE/refresh.lock"
flock -n 9 || exit 1
build=$(mktemp -d)
trap 'rm -rf -- "$build"' EXIT
curl -fsS --max-time 20 "${TN_HTTP%/}/.well-known/nostr.json" |
  jq -ec --arg pinned "$HIVE_BOARD_PUBKEY" '
    select(.names["hive-board"] == $pinned) | [.names[]] | unique
  ' | python3 "$src/render-config.py" > "$build/config.toml"
cp "$src/Dockerfile" "$src/fly.toml" "$build/"
marker="$ROSTER_STATE/$RELAY_APP.sha256"
digest=$(cd "$build" && sha256sum config.toml Dockerfile fly.toml)
if [[ -f "$marker" && "$(cat "$marker")" == "$digest" ]]; then exit 0; fi
(cd "$build" && fly deploy -a "$RELAY_APP" --ha=false --no-public-ips)
# A failed deploy leaves the prior marker in place so the next run retries.
printf '%s\n' "$digest" > "$marker.next"
mv "$marker.next" "$marker"
