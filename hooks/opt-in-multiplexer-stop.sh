#!/bin/sh
# opt-in-multiplexer-stop.sh — pure-sh gate in front of `hooks/opt-in-multiplexer.js Stop`
# (單 01MA6CR59EE13MR5XBR6A7CWF4, the per-turn-gate-subagent.sh precedent). The Stop table has
# four members: session-summary, check-console, batch-format (default-off) and askpm-log
# (default-on; its Stop half, hooks/askpm-log.js handle(), returns before onStop unless the
# payload cwd has a matching console.json above it). exit 0, no node, only when ALL of:
#   - none of the five AUTOPILOT_HOOK_* switches (session-summary, check-console, batch-format,
#     askpm-log, askpm-remind) is set to a non-empty value;
#   - the config file is absent, or readable and free of the four stem names AND of any \u
#     escape one could hide behind (read with builtins; exists but unreadable: node);
#   - the seat env is DEFINED, the seat is not pm--claude, and no program-mode console.json
#     sits above the cwd — the shared isPmConsole-member judgment (pm-seat.sh +
#     pm-console-walk.sh, the stop-aggregator-prefilter.sh copy). Any doubt starts node on the
#     original stdin; stdout, stderr and the exit code pass through.
set -u
ROOT=${CLAUDE_PLUGIN_ROOT:-$(cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd)}

# Byte-exact stdin via the stop-aggregator-prefilter.sh builtin read loop: the payload's cwd
# is needed below, so stdin is consumed and node gets the bytes back verbatim via printf.
payload=
line=
while IFS= read -r line; do payload="$payload$line
"; done
[ -n "$line" ] && payload="$payload$line"

node_run() {
  printf '%s' "$payload" | node --require="$ROOT/hooks/_shared/proc-preload.js" \
    "$ROOT/hooks/opt-in-multiplexer.js" Stop
  exit $?
}
idle=1
for k in AUTOPILOT_HOOK_SESSION_SUMMARY AUTOPILOT_HOOK_CHECK_CONSOLE \
  AUTOPILOT_HOOK_BATCH_FORMAT AUTOPILOT_HOOK_ASKPM_LOG AUTOPILOT_HOOK_ASKPM_REMIND; do
  eval "v=\${$k:-}"; [ -n "$v" ] && idle=0
done

# Config: absent is fine; unreadable is doubt; readable must be free of the four stem names
# and of any \u escape (a stem name could hide behind one).
cfg=
[ -n "${AUTOPILOT_CONFIG_FILE:-}" ] && cfg=$AUTOPILOT_CONFIG_FILE
[ -z "$cfg" ] && [ -n "${HOME:-}" ] && cfg=$HOME/.autopilot/config.json
case $cfg in '') idle=0 ;; esac
if [ -e "$cfg" ]; then
  if [ -r "$cfg" ]; then
    cfg_text=
    while IFS= read -r cfg_line || [ -n "$cfg_line" ]; do cfg_text="$cfg_text$cfg_line
"; done <"$cfg"
    case $cfg_text in *session-summary*|*check-console*|*batch-format*|*askpm*|*'\u'*) idle=0 ;; esac
  else
    idle=0
  fi
fi
# cwd: the first "cwd" value; missing, non-absolute, or carrying a backslash (a JSON escape
# sh cannot decode) is doubt — node. Then the shared isPmConsole-member judgment.
cwd=
tab='	'
r=${payload#*\"cwd\"}
while :; do case $r in :*|' '*|"$tab"*) r=${r#?} ;; *) break ;; esac; done
case $r in \"*) cwd=${r#\"}; cwd=${cwd%%\"*} ;; esac
case $cwd in ''|*[\\]*) idle=0 ;; esac
case $cwd in /*) ;; *) idle=0 ;; esac
# Either shared helper unreadable: the seat/console judgment cannot run — doubt, node.
[ -r "$ROOT/hooks/_shared/pm-seat.sh" ] && [ -r "$ROOT/hooks/_shared/pm-console-walk.sh" ] || idle=0
if [ "$idle" = 1 ]; then
  . "$ROOT/hooks/_shared/pm-seat.sh"
  . "$ROOT/hooks/_shared/pm-console-walk.sh"
  pm_console_walk "$cwd"
  { [ "$env_defined" = 1 ] && [ "$is_pm" = 0 ] && [ "$console_program" = 0 ]; } || idle=0
fi
[ "$idle" = 1 ] && exit 0
node_run
