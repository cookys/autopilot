#!/bin/sh
# Keep stdin untouched for the Node hook on PM and unknown seats.
CLAUDE_PLUGIN_ROOT=${CLAUDE_PLUGIN_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
if [ -r "${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pm-seat.sh" ]; then
  . "${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pm-seat.sh"
  if [ -n "$seataddr" ] && [ -n "$m" ] && [ "$is_pm" = 0 ]; then
    exit 0
  fi
fi
# Per-process {"kind":"proc"} row (單 01M9V94HT5PSXH5PH9X1P428SF); missing file = no row, never a failure.
pp="${CLAUDE_PLUGIN_ROOT}/hooks/_shared/proc-preload.js"
[ -r "$pp" ] || pp=
if [ -n "$pp" ]; then
  exec node --require="$pp" "${CLAUDE_PLUGIN_ROOT}/hooks/pm-intake-a.js" "$@"
fi
exec node "${CLAUDE_PLUGIN_ROOT}/hooks/pm-intake-a.js" "$@"
