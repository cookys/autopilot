#!/bin/sh
# sh hooks/fleet-hook-run.sh <hook-name> [args...]   (stdin = the hook's stdin)
# Preferred path: when fleet-hookq (FLEET_HOOKQ_BIN, default next to fleet-hook) is an executable file and AUTOPILOT_HOOKQ is
# not exactly 0, runs it once (it asks the guard daemon, else falls back to `fleet-hook run`, else node itself). Its stdout and
# exit code pass through; its stderr passes through minus a final `fleet-hook-ok v1 <name> ` marker line. Never re-runs node
# afterwards (hookq already did its own fallback; a second run would duplicate side effects).
# Otherwise runs a blocking guard through `fleet-hook run` when it returns 0 or 2 and its last stderr line is
# `fleet-hook-ok v1 <hook-name> <allow|warn|block>`. The marker is stripped before forwarding output.
# Otherwise, discards binary output and replays the same stdin into `node hooks/<name>.js <args>`.
# FLEET_HOOK_OFF=1 (exactly) skips the binary. FLEET_HOOK_NODE=<name>[,..]|all is read inside the binary.
name=$1
bin=${FLEET_HOOK_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hook}
hookq=${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}

node_fallback() {
  shift
  exec node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"
}

if [ "${FLEET_HOOK_OFF:-}" = 1 ] || [ ! -f "$bin" ] || [ ! -x "$bin" ]; then
  node_fallback "$@"
fi

tmp=
cleanup() {
  [ -z "$tmp" ] || rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 2' HUP INT TERM
tmp=$(mktemp -d "${TMPDIR:-/tmp}/autopilot-fleet-hook.XXXXXX" 2>/dev/null) || {
  tmp=
  trap - EXIT HUP INT TERM
  node_fallback "$@"
}

# Probe with real bytes before stdin is consumed (full disk).
if ! printf '%4096s' '' >"$tmp/probe"; then
  cleanup
  trap - EXIT HUP INT TERM
  node_fallback "$@"
fi

if ! cat >"$tmp/in"; then
  printf '%s\n' 'fleet-hook-run: failed to save hook input' >&2
  exit 2
fi

# hookq gets 1s per daemon read and 2.5s in all, so a hung daemon or a crash (status other than 0 or 2: signal, panic,
# timeout 124) still leaves time for the fleet-hook / node path below inside the 5s hook limit, instead of failing open.
if [ "${AUTOPILOT_HOOKQ:-}" != 0 ] && [ -f "$hookq" ] && [ -x "$hookq" ]; then
  {
    FLEET_HOOKQ_TIMEOUT_MS=${FLEET_HOOKQ_TIMEOUT_MS:-1000} timeout -k 1 2.5 "$hookq" "$@" <"$tmp/in" >"$tmp/qout" 2>"$tmp/qerr"
    qstatus=$?
  } 2>/dev/null
  case $qstatus in
    0|2)
      cat "$tmp/qout"
      case $(tail -n 1 "$tmp/qerr") in
        "fleet-hook-ok v1 $name "*) sed '$d' "$tmp/qerr" >&2 ;;
        *) cat "$tmp/qerr" >&2 ;;
      esac
      exit "$qstatus"
      ;;
  esac
fi

# The group redirect swallows the shell's own "Segmentation fault"/"Killed" report; binary stderr goes to $tmp/err.
{
  timeout -k 1 2 "$bin" run "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err"
  status=$?
} 2>/dev/null

case $status in
  0|2)
    marker=$(tail -n 1 "$tmp/err")
    case $marker in
      "fleet-hook-ok v1 $name allow"|"fleet-hook-ok v1 $name warn"|"fleet-hook-ok v1 $name block")
        cat "$tmp/out"
        sed '$d' "$tmp/err" >&2
        exit "$status"
        ;;
    esac
    ;;
esac

exec 0<"$tmp/in"
cleanup
trap - EXIT HUP INT TERM
node_fallback "$@"
