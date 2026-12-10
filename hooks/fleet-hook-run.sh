#!/bin/sh
# sh hooks/fleet-hook-run.sh <hook-name> [args...]   (stdin = the hook's stdin)
# Preferred path: when fleet-hookq (FLEET_HOOKQ_BIN, default next to fleet-hook) is an executable file and AUTOPILOT_HOOKQ is
# not exactly 0, runs it once (it asks the guard daemon, else falls back to `fleet-hook run`, else node itself). Its stdout and
# exit code pass through; its stderr passes through minus a final `fleet-hook-ok v1 <name> ` marker line. Never re-runs node
# afterwards (hookq already did its own fallback; a second run would duplicate side effects).
# Otherwise runs a blocking guard through `fleet-hook run` when it returns 0 or 2 and its last stderr line is
# `fleet-hook-ok v1 <hook-name> <allow|warn|block>`. The marker is stripped before forwarding output.
# Otherwise, discards binary output and replays the same stdin into `node hooks/<name>.js <args>`.
# About one call in ten sweeps stale $TMPDIR/autopilot-fleet-hook.* (>10 min, left by SIGKILL); FLEET_HOOK_RUN_SWEEP=0 forces it (tests).
# FLEET_HOOK_OFF=1 (exactly) skips the binary. FLEET_HOOK_NODE=<name>[,..]|all is read inside the binary.
name=$1
bin=${FLEET_HOOK_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hook}
hookq=${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}

# Opt-in skip: if $name is listed in opt-in-manifest.json's `opt_in` array (not `opt_in_sub_stems`),
# consult hooks/_shared/opt-in.js before spawning hookq, fleet-hook, or the member script.
# Default-on hooks finish this scan in pure sh with zero forks.
opt_in_manifest="${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-manifest.json"
if [ -n "$name" ] && [ -r "$opt_in_manifest" ]; then
  in_opt_in=0
  is_opt_in=0
  while IFS= read -r _line; do
    case $_line in
      *'"opt_in"'*'['*) in_opt_in=1 ;;
      *']'*) [ "$in_opt_in" = 1 ] && break ;;
      *)
        if [ "$in_opt_in" = 1 ]; then
          case $_line in
            *"\"$name\""*) is_opt_in=1; break ;;
          esac
        fi
        ;;
    esac
  done <"$opt_in_manifest"
  if [ "$is_opt_in" = 1 ]; then
    opt_in_gate="${CLAUDE_PLUGIN_ROOT}/hooks/_shared/opt-in.js"
    if [ -r "$opt_in_gate" ] && ! node "$opt_in_gate" "$name" </dev/null >/dev/null 2>&1; then
      exit 0
    fi
  fi
fi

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
tmp_root=${TMPDIR:-/tmp}
tmp=$(mktemp -d "$tmp_root/autopilot-fleet-hook.XXXXXX" 2>/dev/null) || {
  tmp=
  trap - EXIT HUP INT TERM
  node_fallback "$@"
}
# A run killed with SIGKILL (hook timeout) never reaches cleanup. About one call in ten sweeps such leftovers older than
# 10 minutes, in the background so the hook budget is not spent on it.
# Test hooks: FLEET_HOOK_RUN_SWEEP=0 forces the sweep (in the foreground); FLEET_HOOK_RUN_TEST_FAIL_SAVE=1 makes the input save fail.
case "${FLEET_HOOK_RUN_SWEEP:-$$}" in
  *0)
    if [ -n "${FLEET_HOOK_RUN_SWEEP:-}" ]; then
      find "$tmp_root" -maxdepth 1 -type d -name 'autopilot-fleet-hook.*' -mmin +10 -exec rm -rf {} + >/dev/null 2>&1 </dev/null
    else
      find "$tmp_root" -maxdepth 1 -type d -name 'autopilot-fleet-hook.*' -mmin +10 -exec rm -rf {} + >/dev/null 2>&1 </dev/null &
    fi
    ;;
esac

# Probe with real bytes before stdin is consumed (full disk).
if ! printf '%4096s' '' >"$tmp/probe"; then
  cleanup
  trap - EXIT HUP INT TERM
  node_fallback "$@"
fi

save_to=$tmp/in
[ -z "${FLEET_HOOK_RUN_TEST_FAIL_SAVE:-}" ] || save_to=/dev/full
if ! cat >"$save_to"; then
  # stdin is partly consumed and cannot be replayed: allow the call and leave one line, never block on a full disk.
  printf '%s\n' "fleet-hook-run: $name: could not save hook input (disk full?); allowed without checking" >&2
  exit 0
fi

# One shared wall budget for every stage (hook limit 5 s): each stage's timeout is cut to what is left after the stages before it,
# less the 1 s kill grace; a stage that cannot get 0.5 s is skipped. Without a ms clock
# (date has no %N) nothing is deducted and the fixed caps below apply.
budget_ms=${FLEET_HOOK_RUN_BUDGET_MS:-4500}
now_ms() { _t=$(date +%s%N 2>/dev/null | cut -b1-13); case $_t in ''|*[!0-9]*) echo 0 ;; *) echo "$_t" ;; esac; }
start_ms=$(now_ms)
# stage_cap <max_ms>: prints the stage timeout in seconds (e.g. 2.500), or nothing when too little budget is left.
stage_cap() {
  _max=$1
  if [ "$start_ms" -gt 0 ]; then
    _left=$((budget_ms - ($(now_ms) - start_ms) - 1000))
    [ "$_left" -ge 500 ] || return 0
    [ "$_left" -lt "$_max" ] && _max=$_left
  fi
  printf '%d.%03d' $((_max / 1000)) $((_max % 1000))
}

# hookq gets 1s per daemon read and 2.5s in all, so a hung daemon or a crash (status other than 0 or 2: signal, panic,
# timeout 124) still leaves time for the fleet-hook / node path below inside the 5s hook limit, instead of failing open.
hookq_cap=$(stage_cap 2500)
if [ "${AUTOPILOT_HOOKQ:-}" != 0 ] && [ -f "$hookq" ] && [ -x "$hookq" ] && [ -n "$hookq_cap" ]; then
  {
    FLEET_HOOKQ_TIMEOUT_MS=${FLEET_HOOKQ_TIMEOUT_MS:-1000} timeout -k 1 "$hookq_cap" "$hookq" "$@" <"$tmp/in" >"$tmp/qout" 2>"$tmp/qerr"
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
bin_cap=$(stage_cap 2000)
status=1
if [ -n "$bin_cap" ]; then
  {
    timeout -k 1 "$bin_cap" "$bin" run "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err"
    status=$?
  } 2>/dev/null
fi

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
