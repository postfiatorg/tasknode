#!/bin/sh
set -eu
db=/data/db/nostr.db
backup=/data/backup
sqlite() { setpriv --reuid=appuser --regid=appuser --init-groups --no-new-privs sqlite3 -bail -cmd '.timeout 15000' "$db" "$@"; }
case "${1:-}" in
  backup) sqlite ".backup $backup/hive.db" ;;
  integrity) test "$(sqlite 'PRAGMA integrity_check')" = ok ;;
  cleanup) rm -f "$backup/hive.db" ;;
  # SQLite supplies a consistent view of every visible owned event, including direct posts.
  drain) sqlite "SELECT content FROM event WHERE kind IN (0,1) AND hidden=0 AND (expires_at IS NULL OR expires_at>unixepoch()) ORDER BY id" ;;
  *) exit 2 ;;
esac
