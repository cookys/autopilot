#!/bin/sh
# PreToolUse prefilter for knowledge-start.js (Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9):
# this runs before every tool call, so node starts only for a dispatch (Agent/Task)
# or inside a sub-agent while some task text is still waiting to be delivered.
s=$AUTOPILOT_STATE_DIR
case $s in /*) ;; *)
  s=$XDG_STATE_HOME
  case $s in /*) s=$s/autopilot ;; *) s=$HOME/.local/state/autopilot ;; esac ;;
esac
payload=$(cat)
waiting=0
case $payload in
  *'"Agent"'* | *'"Task"'*) waiting=1 ;; # a dispatch: its task text has to be kept
  *'"agent_id"'*) for d in "$s"/knowledge-pending/*/; do [ -d "$d" ] && waiting=1; break; done ;;
esac
[ "$waiting" = 1 ] || exit 0
printf '%s' "$payload" | node "${0%/*}/knowledge-start.js" pre
exit 0
