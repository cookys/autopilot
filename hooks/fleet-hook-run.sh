#!/bin/sh
# sh hooks/fleet-hook-run.sh <hook-name> [args...]   (stdin = the hook's stdin)
# Runs a blocking guard through `fleet-hook run` when that binary works, else `node hooks/<name>.js <args>`.
# A broken binary must never let a call through: only its exit 0 or 2 is honoured; any other status (crash,
# signal, timeout, 126/127) discards its output and replays the same stdin into the node hook.
# FLEET_HOOK_OFF=1 (exactly) skips the binary. FLEET_HOOK_NODE=<name>[,..]|all is read inside the binary.
name=$1
bin=${FLEET_HOOK_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hook}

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

# The group redirect swallows the shell's own "Segmentation fault"/"Killed" report; binary stderr goes to $tmp/err.
{
  timeout -k 1 2 "$bin" run "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err"
  status=$?
} 2>/dev/null

case $status in
  0|2)
    cat "$tmp/out"
    cat "$tmp/err" >&2
    exit "$status"
    ;;
  *)
    exec 0<"$tmp/in"
    cleanup
    trap - EXIT HUP INT TERM
    node_fallback "$@"
    ;;
esac
