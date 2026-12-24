#!/bin/sh
# Keep stdin untouched for the Node hook on PM and unknown seats.
CLAUDE_PLUGIN_ROOT=${CLAUDE_PLUGIN_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
if [ -r "${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pm-seat.sh" ]; then
  . "${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pm-seat.sh"
  if [ -n "$seataddr" ] && [ -n "$m" ] && [ "$is_pm" = 0 ]; then
    exit 0
  fi
fi
exec node "${CLAUDE_PLUGIN_ROOT}/hooks/pm-intake-a.js" "$@"
