#!/usr/bin/env bash
# scripts/lib/hetero-child-event.sh — tell fleet when a hetero runner starts and ends, so the
# fleet console can count the runners that are running (grok, codex, agy, opencode, kimi, ...).
#
#   hce_start <runner> [detail]   one `fleet event child start`; launches a detached watcher
#   hce_end   <rc>                tells the watcher the run ended with <rc>
#
# Contract (fleet task 01M8YBCGKXCDNGZV5ZHHNPTC9E):
#   fleet event child start --seat <member> --runner <engine> --id "<pid>-<epoch_s>" --task "$AUTOPILOT_FLEET_TASK" --detail "<detail>; pid=<pid>"
#   fleet event child end   --seat <member> --runner <engine> --id "<same id>" --rc <rc>
# One watcher process sends every event, so start and end are each sent once with the same id:
#   - hce_end writes the rc; the watcher sends end. The caller's EXIT trap calls hce_end.
#   - If the owning pid dies without hce_end (SIGTERM, SIGINT, SIGKILL), the watcher sends end rc=143.
#   - Still running after HCE_RESEND_FIRST_S (900), the watcher re-sends start with the same id
#     every HCE_RESEND_EVERY_S (600).
# Never blocks or fails the runner: the watcher is a background process with all fds redirected;
# each fleet call is `timeout 5 ... || true`.
# Test hooks: AUTOPILOT_FLEET_BIN (stub fleet), HCE_POLL_S, HCE_RESEND_FIRST_S, HCE_RESEND_EVERY_S.

_HCE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
: "${HCE_ID:=}"   # dispatch-hetero re-sources this lib per worker: init only when unset
: "${HCE_STATE_DIR:=}"
: "${_HCE_LAST_EPOCH:=0}"   # never reset: two runs in one shell get distinct ids even within the same second

hce_start() {
  [ -z "$HCE_ID" ] || return 0   # one live run per shell
  local runner="${1:-}" detail="${2:-}"
  [ -n "$runner" ] || return 0
  local owner="$$"
  local epoch; epoch="$(date +%s)"
  [ "$epoch" -gt "$_HCE_LAST_EPOCH" ] || epoch=$((_HCE_LAST_EPOCH + 1))
  _HCE_LAST_EPOCH="$epoch"
  HCE_ID="${owner}-${epoch}"
  HCE_STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hce-XXXXXX" 2>/dev/null)" || { HCE_ID=""; return 0; }
  (
    # A background process must not hold the runner's pipes or its lease locks.
    exec </dev/null >/dev/null 2>&1
    [ -n "${WT_LOCK_FD:-}" ] && exec {WT_LOCK_FD}>&-
    [ -n "${WT_BUDGET_LOCK_FD:-}" ] && exec {WT_BUDGET_LOCK_FD}>&-
    trap '' INT TERM HUP
    _hce_watch "$owner" "$HCE_ID" "$runner" "$detail" "$HCE_STATE_DIR"
  ) &
  disown 2>/dev/null || true
  return 0
}

hce_end() {
  [ -n "$HCE_ID" ] || return 0
  local rc="${1:-1}"
  case "$rc" in ''|*[!0-9]*) rc=1 ;; esac
  { printf "%s" "$rc" > "$HCE_STATE_DIR/rc.tmp" && mv -f "$HCE_STATE_DIR/rc.tmp" "$HCE_STATE_DIR/rc"; } 2>/dev/null || true
  HCE_ID=""
  return 0
}

# Chain onto an existing EXIT trap, same pattern as agent_event_emit_register_exit_trap.
hce_register_exit_trap() {
  local prev
  prev="$(trap -p EXIT | sed "s/^trap -- '\(.*\)' EXIT$/\1/")"
  if [ -n "$prev" ]; then
    # shellcheck disable=SC2064
    trap "hce_end \$?; $prev" EXIT
  else
    trap 'hce_end $?' EXIT
  fi
}

_hce_send() {
  local fleet_bin
  if [ -n "${AUTOPILOT_FLEET_BIN:-}" ]; then
    fleet_bin="$AUTOPILOT_FLEET_BIN"
  else
    fleet_bin="$(command -v fleet 2>/dev/null || true)"
    [ -n "$fleet_bin" ] || fleet_bin="${HOME:-}/.local/bin/fleet"
  fi
  timeout 5 "$fleet_bin" event child "$@" >/dev/null 2>&1 || true
}

_hce_watch() {
  local owner="$1" id="$2" runner="$3" detail="$4" dir="$5"
  local seat member now next
  # The seat is the dispatching seat's own member: the last segment of its fleet address.
  seat="$(timeout 5 bash -c '. "$1"; _aee_resolve_seat' _ "$_HCE_LIB_DIR/agent-event-emit.sh" 2>/dev/null || true)"
  member="${seat##*/}"
  case "$member" in ''|unknown|*[[:space:]]*) rm -rf "$dir"; return 0 ;; esac   # no real seat: never invent one
  local start_args=(start --seat "$member" --runner "$runner" --id "$id" --task "${AUTOPILOT_FLEET_TASK:-}" --detail "${detail:+$detail; }pid=$owner")
  _hce_send "${start_args[@]}"
  next=$(( $(date +%s) + ${HCE_RESEND_FIRST_S:-900} ))
  local rc=""
  while :; do
    if [ -f "$dir/rc" ]; then rc="$(cat "$dir/rc" 2>/dev/null)"; break; fi
    if ! kill -0 "$owner" 2>/dev/null; then
      sleep 0.3   # the owner's EXIT trap may have written rc just before it died
      if [ -f "$dir/rc" ]; then rc="$(cat "$dir/rc" 2>/dev/null)"; else rc=143; fi
      break
    fi
    now="$(date +%s)"
    if [ "$now" -ge "$next" ]; then
      _hce_send "${start_args[@]}"
      next=$(( now + ${HCE_RESEND_EVERY_S:-600} ))
    fi
    sleep "${HCE_POLL_S:-1}"
  done
  _hce_send end --seat "$member" --runner "$runner" --id "$id" --rc "${rc:-1}"
  rm -rf "$dir"
}
