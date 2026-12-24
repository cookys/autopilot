#!/usr/bin/env bash
# scripts/lib/hetero-child-event.sh — tell fleet when a hetero runner starts and ends, so the
# fleet console can count the runners that are running (grok, codex, agy, opencode, kimi, ...).
#
#   hce_start <runner> [detail]   one `fleet child start`; launches a detached watcher
#   hce_end   <rc>                tells the watcher the run ended with <rc>
#
# Contract (fleet task 01M9QYP4YX1N9TV05QVC7MJ7E2; supersedes 01M8YBCGKXCDNGZV5ZHHNPTC9E):
#   fleet child start --seat <member> --session "<runner>:<id>" --child "<id>" --source external
#                     --engine "<runner>" --task "<26-id>" --desc "<detail>; pid=<pid>" --pid <pid>
#   fleet child end   --seat <member> --session "<same session>" --child "<same id>" --source external
#                     --engine "<runner>" --status ok|error|killed|timeout [--task <26-id>]
# `--engine` must be in the courier's enum (claude|codex|grok|glm|kimi|agy|opencode|qwen|fleet);
# _hce_engine_of maps an off-enum runner name from the model family and keeps the raw runner
# name in --desc. The model comes from the caller (dispatch-hetero's $MODEL, hce_start arg 3).
# `fleet event child` is RETIRED on the courier (it answers `{"error":"upgrade_required"}`), so the
# old verb reached nobody: that is why patrol's serial_queue counted 0 running lanes.
# `--source external`: the runner is an OS child of the seat, not a tool call inside a Claude turn.
# `--task` is omitted when AUTOPILOT_FLEET_TASK is empty — the courier refuses `--source autopilot`
# without one, and an unattributed `external` row is still counted by `fleet child live`.
# One watcher process sends every event, so start and end are each sent once with the same id:
#   - hce_end writes the rc; the watcher maps it to a status. The caller's EXIT trap calls hce_end.
#   - If the owning pid dies without hce_end (SIGTERM, SIGINT, SIGKILL), the watcher sends
#     end --status killed. A runner that exited non-zero before dying is `error`, not `killed`.
#   - Still running after HCE_RESEND_FIRST_S (900), the watcher re-sends start with the same id
#     every HCE_RESEND_EVERY_S (600).
# Never blocks or fails the runner: the watcher is a background process with stdin/stdout redirected;
# stderr stays open so a skip or a failed fleet call can print one NOTE. Each fleet call is
# `timeout 5 ...`, and a courier that cannot be read (missing socket, unreachable, retired verb,
# exit 3) never blocks or fails the runner it is only reporting on.
# Seat member, in order: FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS, the autopilot-fleet-seat cache,
# FLEET_SEAT (full namespace/courier/member, or a bare seat name composed with whoami
# namespace/courier), then `fleet whoami`. A resolved member of fleet-cli is the CLI identity,
# not a seat: skip it and try the next source.
# Test hooks: AUTOPILOT_FLEET_BIN (stub fleet), HCE_POLL_S, HCE_RESEND_FIRST_S, HCE_RESEND_EVERY_S.

_HCE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
: "${HCE_ID:=}"   # dispatch-hetero re-sources this lib per worker: init only when unset
: "${HCE_STATE_DIR:=}"
: "${_HCE_LAST_EPOCH:=0}"   # never reset: two runs in one shell get distinct ids even within the same second

hce_start() {
  [ -z "$HCE_ID" ] || return 0   # one live run per shell
  local runner="${1:-}" detail="${2:-}" model="${3:-}"
  [ -n "$runner" ] || return 0
  local owner="$$"
  local epoch; epoch="$(date +%s)"
  [ "$epoch" -gt "$_HCE_LAST_EPOCH" ] || epoch=$((_HCE_LAST_EPOCH + 1))
  _HCE_LAST_EPOCH="$epoch"
  HCE_ID="${owner}-${epoch}"
  HCE_STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hce-XXXXXX" 2>/dev/null)" || { HCE_ID=""; _hce_note "hce_start: mktemp failed"; return 0; }
  (
    # A background process must not hold the runner's pipes or its lease locks.
    exec </dev/null >/dev/null
    [ -n "${WT_LOCK_FD:-}" ] && exec {WT_LOCK_FD}>&-
    [ -n "${WT_BUDGET_LOCK_FD:-}" ] && exec {WT_BUDGET_LOCK_FD}>&-
    trap '' INT TERM HUP
    trap 'rm -rf "$HCE_STATE_DIR"' EXIT   # every watcher exit path (error, set -e) removes the state dir
    _hce_watch "$owner" "$HCE_ID" "$runner" "$detail" "$HCE_STATE_DIR" "$model"
  ) &
  _HCE_WATCHER_PID=$!
  disown 2>/dev/null || true
  return 0
}

hce_end() {
  [ -n "$HCE_ID" ] || return 0
  local rc="${1:-1}"
  case "$rc" in ''|*[!0-9]*) rc=1 ;; esac
  if ! { printf "%s" "$rc" > "$HCE_STATE_DIR/rc.tmp" && mv -f "$HCE_STATE_DIR/rc.tmp" "$HCE_STATE_DIR/rc"; } 2>/dev/null; then
    _hce_note "hce_end: could not write rc"
  fi
  # The watcher normally removes the state dir. If it is already gone (SIGKILLed, never started),
  # nobody will: remove it here so an interrupted run leaves no hce-* behind.
  if [ -n "${_HCE_WATCHER_PID:-}" ] && ! kill -0 "$_HCE_WATCHER_PID" 2>/dev/null; then
    rm -rf "$HCE_STATE_DIR" 2>/dev/null || true
  fi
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
  # Keep the courier's own stderr: a refusal like `enum out of range` printed only as
  # "failed" is undiagnosable from the NOTE alone (fleet task 01MABAWFG2ZKR204MXRC3FFXPV).
  # `|| rc=$?` (not a bare assignment): a caller running set -e must never lose the watcher
  # to a failed fleet call.
  local err rc=0 first
  err="$(timeout 5 "$fleet_bin" child "$@" 2>&1 >/dev/null)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    first="$err"
    first="${first%%$'\n'*}"
    _hce_note "fleet child ${1:-} failed (rc=$rc): ${first:-<no stderr>}"
  fi
}

# rc -> the courier's status enum. A signal death is `killed`; a GNU `timeout` death is `timeout`;
# any other non-zero is `error`. Bash reports a process killed by signal N as 128+N, and N never
# exceeds 64 on Linux, so only 129..192 are `killed`; an ordinary exit such as 128 or 255 is
# `error`. 124 is what `timeout` exits with when it kills the runner.
_hce_status_of() {
  local rc="${1:-1}"
  case "$rc" in
    0) printf 'ok' ;;
    124) printf 'timeout' ;;
    *[!0-9]*) printf 'error' ;;
    *) [ "$rc" -ge 129 ] && [ "$rc" -le 192 ] && printf 'killed' || printf 'error' ;;
  esac
}

_hce_note() {
  printf 'NOTE: hetero-child-event: %s\n' "$1" >&2
}

# Map a dispatch runner name to the courier's `fleet child --engine` enum
# (claude|codex|grok|glm|kimi|agy|opencode|qwen|fleet). A runner whose name is already an enum
# value passes through; anything else (cursor, cc-shim, pi, qoderclicn, claude-native, local, ...)
# is mapped from the model family, and `fleet` is the catch-all. The raw runner name still travels
# in --desc (see _hce_watch), so mapping never hides which runner actually ran.
_hce_engine_of() {
  local runner="${1:-}" model="${2:-}" m
  case "$runner" in
    claude|codex|grok|glm|kimi|agy|opencode|qwen|fleet) printf '%s' "$runner"; return 0 ;;
  esac
  m="$(printf '%s' "$model" | tr '[:upper:]' '[:lower:]')"
  case "$m" in
    grok*)                                   printf 'grok' ;;
    claude*|sonnet*|opus*|haiku*|fable*)     printf 'claude' ;;
    qwen*)                                   printf 'qwen' ;;
    glm*)                                    printf 'glm' ;;
    kimi*)                                   printf 'kimi' ;;
    deepseek*|opencode-go*)                  printf 'opencode' ;;
    gpt*)                                    printf 'codex' ;;
    *)                                       printf 'fleet' ;;
  esac
}

_hce_member_of() {
  local addr="${1%%@*}"
  printf '%s' "${addr##*/}"
}

# fleet-cli is the shell CLI identity (`fleet whoami` with no session), never a dispatching seat.
_hce_member_ok() {
  case "${1:-}" in
    ''|unknown|fleet-cli|*[[:space:]]*) return 1 ;;
    *) return 0 ;;
  esac
}

_hce_fleet_bin() {
  if [ -n "${AUTOPILOT_FLEET_BIN:-}" ]; then
    printf '%s' "$AUTOPILOT_FLEET_BIN"
  else
    local fleet_bin
    fleet_bin="$(command -v fleet 2>/dev/null || true)"
    [ -n "$fleet_bin" ] || fleet_bin="${HOME:-}/.local/bin/fleet"
    printf '%s' "$fleet_bin"
  fi
}

_hce_whoami_addr() {
  # Prints the bare namespace/courier/member address from whoami, or nothing.
  local fleet_bin sid raw addr
  fleet_bin="$(_hce_fleet_bin)"
  # shellcheck source=agent-event-emit.sh
  . "$_HCE_LIB_DIR/agent-event-emit.sh"
  sid="${CLAUDE_CODE_SESSION_ID:-${AUTOPILOT_SESSION_ID:-}}"
  addr=""
  if [ -n "$sid" ]; then
    raw="$(timeout 5 "$fleet_bin" whoami --session "$sid" --json 2>/dev/null || true)"
    addr="$(printf '%s' "$raw" | _aee_addr_of || true)"
  fi
  if [ -z "$addr" ]; then
    raw="$(timeout 5 "$fleet_bin" whoami --json 2>/dev/null || true)"
    addr="$(printf '%s' "$raw" | _aee_addr_of || true)"
  fi
  printf '%s' "${addr%%@*}"
}

_hce_cache_file() {
  local sid="${CLAUDE_CODE_SESSION_ID:-${AUTOPILOT_SESSION_ID:-}}"
  printf '%s' "${TMPDIR:-/tmp}/autopilot-fleet-seat-${USER:-$(id -u)}-${sid:-nosession}.txt"
}

_hce_resolve_member() {
  local addr member seat ns cour cache cached
  addr="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}"
  addr="${addr%%@*}"
  member="$(_hce_member_of "$addr")"
  if _hce_member_ok "$member"; then
    printf '%s' "$member"
    return 0
  fi
  cache="$(_hce_cache_file)"
  if [ -r "$cache" ]; then
    cached="$(head -n 1 "$cache" 2>/dev/null | tr -d '\r\n')"
    member="$(_hce_member_of "$cached")"
    if _hce_member_ok "$member"; then
      printf '%s' "$member"
      return 0
    fi
  fi
  # FLEET_SEAT before whoami: a full address is used as-is; a bare seat name is composed with
  # whoami namespace/courier (hooks/lib/pm-resume.js reads FLEET_SEAT before whoami the same way).
  seat="${FLEET_SEAT:-}"
  seat="${seat%%@*}"
  seat="${seat#"${seat%%[![:space:]]*}"}"
  seat="${seat%"${seat##*[![:space:]]}"}"
  if [ -n "$seat" ]; then
    case "$seat" in
      */*/*)
        member="$(_hce_member_of "$seat")"
        if _hce_member_ok "$member"; then
          printf '%s' "$member"
          return 0
        fi
        ;;
      *)
        if _hce_member_ok "$seat"; then
          addr="$(_hce_whoami_addr)"
          ns="${addr%%/*}"
          cour="${addr#*/}"
          cour="${cour%%/*}"
          if [ -n "$ns" ] && [ -n "$cour" ] && [ "$ns" != "?" ] && [ "$cour" != "?" ] && [ "$ns" != "$addr" ]; then
            addr="${ns}/${cour}/${seat}"
            member="$(_hce_member_of "$addr")"
          else
            member="$seat"
          fi
          if _hce_member_ok "$member"; then
            printf '%s' "$member"
            return 0
          fi
        fi
        ;;
    esac
  fi
  addr="$(_hce_whoami_addr)"
  member="$(_hce_member_of "$addr")"
  if _hce_member_ok "$member"; then
    printf '%s\n' "$addr" > "$(_hce_cache_file)" 2>/dev/null || true
    printf '%s' "$member"
    return 0
  fi
  return 1
}

_hce_watch() {
  local owner="$1" id="$2" runner="$3" detail="$4" dir="$5" model="${6:-}"
  local member now next engine desc
  # The seat is the dispatching seat's own member: the last segment of its fleet address.
  member="$(_hce_resolve_member || true)"
  if ! _hce_member_ok "$member"; then
    _hce_note "no resolvable seat (member=${member:-empty})"
    rm -rf "$dir"
    return 0
  fi
  # --engine must be in the courier's enum; an off-enum runner name is rejected with
  # `enum out of range` and the registration is lost (fleet task 01MABAWFG2ZKR204MXRC3FFXPV).
  engine="$(_hce_engine_of "$runner" "$model")"
  # The raw runner name rides in --desc whenever the enum mapping changed it, so the console
  # still shows which runner (cursor, cc-shim, claude-native, local, ...) actually ran.
  desc="${detail:+$detail; }pid=$owner"
  if [ "$engine" != "$runner" ]; then
    desc="$desc; runner=$runner"
  fi
  # --session is "<runner>:<id>", per the courier's own upgrade note for the retired verb.
  local session="${runner}:${id}"
  local start_args=(start --seat "$member" --session "$session" --child "$id" --source external
    --engine "$engine" --desc "$desc" --pid "$owner")
  # --task is required to be a 26-char id; an empty or short one is dropped, never sent malformed.
  case "${AUTOPILOT_FLEET_TASK:-}" in
    ?????????????????????????? ) start_args+=(--task "$AUTOPILOT_FLEET_TASK") ;;
  esac
  _hce_send "${start_args[@]}"
  local _hce_epoch="" hce_poll="${HCE_POLL_S:-1}" hce_fd=""
  printf -v _hce_epoch '%(%s)T' -1
  next=$(( _hce_epoch + ${HCE_RESEND_FIRST_S:-900} ))
  # A pure number (optional one decimal) waits on the idle fd. Anything else keeps sleep,
  # including a non-numeric HCE_POLL_S, so a bad value cannot become a tight read loop.
  case "$hce_poll" in
    *[!0-9.]*|*.*.*|*.|.*) ;;
    *) exec {hce_fd}<> <(:) || hce_fd="" ;;
  esac
  local rc=""
  while :; do
    if [ -f "$dir/rc" ]; then rc="$(cat "$dir/rc" 2>/dev/null)"; break; fi
    if ! kill -0 "$owner" 2>/dev/null; then
      sleep 0.3   # the owner's EXIT trap may have written rc just before it died
      if [ -f "$dir/rc" ]; then rc="$(cat "$dir/rc" 2>/dev/null)"; else rc=143; fi
      break
    fi
    printf -v now '%(%s)T' -1
    if [ "$now" -ge "$next" ]; then
      _hce_send "${start_args[@]}"
      next=$(( now + ${HCE_RESEND_EVERY_S:-600} ))
    fi
    if [ -n "$hce_fd" ]; then
      # read's timeout status is non-zero; the watcher is a set -e background shell.
      read -t "$hce_poll" -u "$hce_fd" _ || true
    else
      sleep "$hce_poll"
    fi
  done
  [ -n "$hce_fd" ] && exec {hce_fd}>&- || true
  local end_args=(end --seat "$member" --session "$session" --child "$id" --source external
    --engine "$engine" --status "$(_hce_status_of "${rc:-1}")")
  case "${AUTOPILOT_FLEET_TASK:-}" in
    ?????????????????????????? ) end_args+=(--task "$AUTOPILOT_FLEET_TASK") ;;
  esac
  _hce_send "${end_args[@]}"
  rm -rf "$dir"
}
