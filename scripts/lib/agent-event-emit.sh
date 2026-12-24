#!/usr/bin/env bash
# scripts/lib/agent-event-emit.sh — shared fleet agent-event emitter for dispatch rails.
# Emits `autopilot.agent-event/1` JSON lines to `fleet event emit` on stdin.
# Never fails the dispatch: any emit failure prints one stderr hint and returns 0.

# `:=` so a detached dispatch child that re-sources this lib keeps the state restored by declare -p.
: "${_AEE_SEQ:=0}"
: "${_AEE_RUN_ID:=}"
: "${_AEE_TASK_ID:=}"
: "${_AEE_FLEET_TASK_ID:=}"
: "${_AEE_STAGE:=build}"
: "${_AEE_RUNNER:=claude}"
: "${_AEE_SEAT:=}"
_AEE_LEASE_MS=1200000   # the accepted event carries lease_due_ms = now + 20 min
: "${_AEE_SEQ_FILE:=}"  # set while the progress watcher runs: seq is shared through this file
: "${_AEE_WATCH_PID:=}"

_aee_json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

_aee_ts_ms() {
  local ms
  ms="$(date +%s%3N 2>/dev/null || true)"
  case "$ms" in
    *[!0-9]*|'')
      ms="$(($(date +%s 2>/dev/null || echo 0) * 1000))"
      ;;
  esac
  printf '%s' "$ms"
}

_aee_map_runner() {
  local r="${1:-}"
  if [ -n "$r" ]; then
    printf '%s' "$r"
  else
    printf 'claude'
  fi
}

_aee_map_stage() {
  case "${1:-}" in
    implementer|build|foreman|batch) printf 'build' ;;
    reviewer|plan-review|review) printf 'review' ;;
    author|plan|consult|discuss|panel|explore) printf 'plan' ;;
    merge) printf 'merge' ;;
    *) printf 'build' ;;
  esac
}

_aee_fleet_bin() {
  if [ -n "${AUTOPILOT_FLEET_BIN:-}" ]; then
    printf '%s' "$AUTOPILOT_FLEET_BIN"
  elif command -v fleet >/dev/null 2>&1; then
    command -v fleet
  elif [ -x "${HOME:-}/.local/bin/fleet" ]; then
    printf '%s' "$HOME/.local/bin/fleet"
  else
    return 1
  fi
}

# The seat is the address of the session that emits, never the shell CLI's own identity (fleet-cli) and never a
# whole `fleet whoami` line. Order: env address, then `fleet whoami --session <id> --json`, then plain whoami.
_aee_addr_of() {
  # stdin: whoami output, JSON or text. Prints the bare address (namespace/courier/member) or nothing.
  local first
  first="$(head -n 1 | tr -d '\r')"
  case "$first" in
    \{*) printf '%s' "$first" | sed -n 's/.*"address"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' ;;
    *) first="${first#address:}"; set -- $first; printf '%s' "${1:-}" ;;
  esac
}

_aee_resolve_seat() {
  local env_addr="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}"
  if [ -n "$env_addr" ]; then
    printf '%s' "${env_addr%%@*}"
    return 0
  fi
  local sid="${CLAUDE_CODE_SESSION_ID:-${AUTOPILOT_SESSION_ID:-}}"
  local cache_file="${TMPDIR:-/tmp}/autopilot-fleet-seat-${USER:-$(id -u)}-${sid:-nosession}.txt"
  if [ -r "$cache_file" ]; then
    local cached
    cached="$(head -n 1 "$cache_file" 2>/dev/null | tr -d '\r\n')"
    case "$cached" in ''|*[[:space:]]*) cached='' ;; esac
    if [ -n "$cached" ]; then
      printf '%s' "$cached"
      return 0
    fi
  fi
  local fleet_bin who=""
  fleet_bin="$(_aee_fleet_bin)" || fleet_bin="fleet"
  if [ -n "$sid" ]; then
    who="$("$fleet_bin" whoami --session "$sid" --json 2>/dev/null | _aee_addr_of || true)"
  fi
  if [ -z "$who" ]; then
    who="$("$fleet_bin" whoami --json 2>/dev/null | _aee_addr_of || true)"
  fi
  if [ -n "$who" ]; then
    printf '%s\n' "$who" > "$cache_file" 2>/dev/null || true
    printf '%s' "$who"
    return 0
  fi
  printf 'unknown'
}

_aee_resolve_task_id() {
  local tid="${1:-}"
  if [ -z "$tid" ]; then
    tid="${AUTOPILOT_FLEET_TASK:-${AUTOPILOT_UPSTREAM_TASK_ID:-}}"
  fi
  printf '%s' "$tid"
}

# Resolve the Fleet task a dispatch rail is bound to, for the live agent-event registration
# (session_id fleet-<task>). Order (never reordered): --fleet-task ($3) -> env AS AT CALL
# TIME ($5 AUTOPILOT_FLEET_TASK, $6 AUTOPILOT_UPSTREAM_TASK_ID — a caller that exports a
# commit trailer into AUTOPILOT_UPSTREAM_TASK_ID before resolving must pass its PRE-export
# values) -> the Fleet-Task line in the brief/spec file ($2) -> the commit's FORMAL
# Fleet-Task trailer ($4, already read by the caller and reused verbatim; otherwise at most
# ONE git read of the cwd head commit, via git's own trailer parsing — a "Fleet-Task:" line
# in the commit body is not a trailer). ONE node call total: every source goes to the single
# resolve-parent below (01MAM0R0VPY0HVC4S2QRNDB1TK review r2). Parsing is delegated to
# lib/fleet-task-ref.js — no second id grammar here: a malformed id counts as absent, the
# literal value `none` counts as unbound, and every unreadable source stays empty. Best
# effort, never fatal, spawns nothing beyond that one git read and the one node call.
agent_event_resolve_task_id() {
  local self_dir="$1" prompt_file="${2:-}" fleet_task_arg="${3:-}" trailer="${4:-}" \
    env_fleet="${5-${AUTOPILOT_FLEET_TASK:-}}" env_upstream="${6-${AUTOPILOT_UPSTREAM_TASK_ID:-}}" id=""
  if [ -z "$trailer" ]; then
    trailer="$(git log -1 --format='%(trailers:key=Fleet-Task,valueonly,unfold)' 2>/dev/null || true)"
  fi
  id="$(node "$self_dir/lib/fleet-task-ref.js" resolve-parent \
    ${fleet_task_arg:+--fleet-task "$fleet_task_arg"} --prompt-file "$prompt_file" \
    ${trailer:+--trailer "$trailer"} \
    --env-fleet-task "$env_fleet" --env-upstream "$env_upstream" 2>/dev/null || true)"
  printf '%s' "$id"
}

agent_event_emit_init() {
  local role="${1:-implementer}"
  local runner="${2:-claude}"
  local run_id="${3:-}"
  local task_id="${4:-}"

  _AEE_SEQ=0
  _AEE_STAGE="$(_aee_map_stage "$role")"
  _AEE_RUNNER="fleet"
  _AEE_FLEET_TASK_ID="$task_id"
  if [ -n "$run_id" ]; then
    _AEE_RUN_ID="$run_id"
  else
    _AEE_RUN_ID="run-$(_aee_ts_ms)-$$"
  fi
  _AEE_TASK_ID="$(_aee_resolve_task_id "$task_id")"
  _AEE_SEAT="$(_aee_resolve_seat)"
}

_aee_session_id() {
  local session_id="${AUTOPILOT_SESSION_ID:-$$}"
  [ -z "$_AEE_FLEET_TASK_ID" ] || session_id="fleet-$_AEE_FLEET_TASK_ID"
  printf '%s' "$session_id"
}

# The progress watcher is a second process emitting under the same run: seq lives in a file while it runs.
_aee_next_seq() {
  local n=""
  if [ -n "$_AEE_SEQ_FILE" ] && [ -f "$_AEE_SEQ_FILE" ]; then
    n="$(cat "$_AEE_SEQ_FILE" 2>/dev/null)"
    case "$n" in ''|*[!0-9]*) n="$_AEE_SEQ" ;; esac
    _AEE_SEQ=$((n + 1))
    printf '%s' "$_AEE_SEQ" > "$_AEE_SEQ_FILE" 2>/dev/null || true
  else
    _AEE_SEQ=$((_AEE_SEQ + 1))
  fi
}

_aee_emit_line() {
  local state="$1"
  local rc="${2:-}"
  local detail="${3:-}"

  _aee_next_seq
  local ts
  ts="$(_aee_ts_ms)"
  local session_id
  session_id="$(_aee_session_id)"
  local lane="${AUTOPILOT_LANE:-autopilot}"
  local event_id="${_AEE_RUN_ID}-${_AEE_SEQ}"
  local seat="${_AEE_SEAT:-$(_aee_resolve_seat)}"

  local json
  json="$(printf '{"ts":%s,"seat":"%s","session_id":"%s","runner":"%s","agent_kind":"dispatch","lane":"%s","state":"%s","seq":%s,"event_id":"%s","run_id":"%s","stage":"%s"' \
    "$ts" \
    "$(_aee_json_escape "$seat")" \
    "$(_aee_json_escape "$session_id")" \
    "$(_aee_json_escape "$_AEE_RUNNER")" \
    "$(_aee_json_escape "$lane")" \
    "$(_aee_json_escape "$state")" \
    "$_AEE_SEQ" \
    "$(_aee_json_escape "$event_id")" \
    "$(_aee_json_escape "$_AEE_RUN_ID")" \
    "$(_aee_json_escape "$_AEE_STAGE")")"

  if [ -n "$_AEE_TASK_ID" ]; then
    json="${json},\"task_id\":\"$(_aee_json_escape "$_AEE_TASK_ID")\""
  fi
  if [ "$state" = "accepted" ]; then
    json="${json},\"lease_due_ms\":$((ts + _AEE_LEASE_MS))"
  fi
  if [ "$state" = "stage" ] && [ -n "$detail" ]; then
    json="${json},\"detail\":\"$(_aee_json_escape "$detail")\""
  fi
  if [ "$state" = "ended" ]; then
    local rc_num=0
    case "$rc" in
      ''|*[!0-9]*) rc_num=1 ;;
      *) rc_num="$rc" ;;
    esac
    json="${json},\"rc\":${rc_num}"
    if [ -n "$detail" ]; then
      json="${json},\"detail\":\"$(_aee_json_escape "$detail")\""
    fi
  fi
  json="${json}}"

  local fleet_bin
  fleet_bin="$(_aee_fleet_bin)" || fleet_bin="fleet"
  if ! printf '%s\n' "$json" | "$fleet_bin" event emit >/dev/null 2>&1; then
    echo "agent-event-emit: fleet event emit failed (state=$state, run_id=$_AEE_RUN_ID)" >&2
  fi
  return 0
}

agent_event_emit_accepted() {
  _aee_emit_line "accepted"
}

# One state=stage event whose detail is "progress:<kind> <value>" (a new commit or a test result).
agent_event_emit_progress() {
  _aee_emit_line "stage" "" "${1:-}"
}

# Path of the reclaim file fleet writes when it takes the task back: <fleet state dir>/reclaim/<session_id>.json.
# Test seam: AUTOPILOT_FLEET_STATE_DIR replaces the state dir.
agent_event_reclaim_file() {
  local dir="${AUTOPILOT_FLEET_STATE_DIR:-${XDG_STATE_HOME:-${HOME:-}/.local/state}/fleet}"
  printf '%s/reclaim/%s.json' "$dir" "$(_aee_session_id)"
}

_aee_progress_loop() {
  local owner="$1" wt="$2" log="$3"
  local last head off=0 size line
  last="$(_aee_progress_head "$wt")"
  while kill -0 "$owner" 2>/dev/null; do
    sleep "${AUTOPILOT_LEASE_POLL_S:-10}"
    head="$(_aee_progress_head "$wt")"
    if [ -n "$head" ] && [ "$head" != "$last" ]; then
      last="$head"
      agent_event_emit_progress "progress:commit ${head:0:16}"
    fi
    size="$(wc -c < "$log" 2>/dev/null || echo 0)"
    if [ "$size" -gt "$off" ]; then
      while IFS= read -r line; do
        agent_event_emit_progress "${line:0:200}"
      done < <(tail -c +$((off + 1)) "$log" 2>/dev/null | head -c $((size - off)) | grep -a '^progress:test ' || true)
      off="$size"
    fi
  done
}

_aee_progress_head() {
  if declare -F wt_gitfile_check >/dev/null && declare -F _wt_git >/dev/null; then
    wt_gitfile_check keep_scratch && _wt_git rev-parse HEAD 2>/dev/null || true
  else
    git -C "$1" rev-parse HEAD 2>/dev/null || true
  fi
}

# Start one background watcher for the run: new commit in <worktree> and `progress:test <cmd> rc=<n>` lines
# in <log> become state=stage events. Output bytes and tool-call counts are not progress. Fail-open.
agent_event_progress_watch_start() {
  local wt="${1:-}" log="${2:-}"
  [ -z "$_AEE_WATCH_PID" ] && [ -d "$wt" ] && [ -n "$log" ] || return 0
  _AEE_SEQ_FILE="${log}.aeeseq"
  printf '%s' "$_AEE_SEQ" > "$_AEE_SEQ_FILE" 2>/dev/null || { _AEE_SEQ_FILE=""; return 0; }
  (
    exec </dev/null >/dev/null 2>&1
    # Drop the worktree lifetime-lock fd: this loop's `sleep` child outlives the kill in watch_stop and would keep the
    # flock held (so a managed reap sees "lifetime_lock_held" and preserves the worktree).
    [ -n "${WT_LOCK_FD:-}" ] && exec {WT_LOCK_FD}>&-
    [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
    [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
    _aee_progress_loop "$$" "$wt" "$log"
  ) &
  _AEE_WATCH_PID=$!
  disown 2>/dev/null || true
  return 0
}

agent_event_progress_watch_stop() {
  [ -n "$_AEE_WATCH_PID" ] || return 0
  kill "$_AEE_WATCH_PID" 2>/dev/null || true
  _AEE_WATCH_PID=""
  if [ -f "$_AEE_SEQ_FILE" ]; then
    local n; n="$(cat "$_AEE_SEQ_FILE" 2>/dev/null)"
    case "$n" in ''|*[!0-9]*) ;; *) _AEE_SEQ="$n" ;; esac
    rm -f "$_AEE_SEQ_FILE"
  fi
  _AEE_SEQ_FILE=""
  return 0
}

agent_event_emit_ended() {
  local rc="${1:-0}"
  local detail="${2:-}"
  _aee_emit_line "ended" "$rc" "$detail"
}

agent_event_emit_register_exit_trap() {
  local prev
  prev="$(trap -p EXIT | sed "s/^trap -- '\(.*\)' EXIT$/\1/")"
  if [ -n "$prev" ]; then
    # shellcheck disable=SC2064
    trap "agent_event_emit_ended \$?; $prev" EXIT
  else
    trap 'agent_event_emit_ended $?' EXIT
  fi
}
