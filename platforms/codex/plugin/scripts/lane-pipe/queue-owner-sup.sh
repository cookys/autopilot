#!/bin/bash
# Restart queue-owner when its inotifywait watch dies (a watched file replaced by sed -i / cp / rotate ends the watch).
# Stops if a run lasts under 10 s (a real failure, not a dropped watch), so it never spins.
BIN=$(cd "$(dirname "$0")" && pwd) || exit 1
while :; do
  SECONDS=0; bash "$BIN/queue-owner.sh" "$@"; rc=$?
  echo "$(date -u +%FT%TZ) queue-owner exit rc=$rc after ${SECONDS}s"
  [[ " $* " == *" --once "* || " $* " == *" --dry-run "* ]] && exit "$rc"
  [ $rc = 75 ] && { echo "lock held by another owner; supervisor stops"; exit 75; }
  [ $SECONDS -lt 10 ] && { echo "run under 10s; supervisor stops"; exit 1; }
done
