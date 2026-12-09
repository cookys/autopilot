#!/usr/bin/env bash
# nonclaude-home-deny.sh — shared Claude-home bwrap deny wrapper + post-run log
# scanner for non-Claude engine workers across dispatch-hetero.sh,
# dispatch-author.sh, and dispatch-review.sh.
#
# Denies read access inside non-Claude workers (codex, agy, grok, cursor,
# opencode, kimi, qoder, pi, etc.) to:
#   - $HOME/.claude and resolved symlink targets (e.g. projects -> another disk)
#   - $HOME/.claude-pools, $HOME/.claude-profiles, $HOME/.claude.json (--ro-bind /dev/null)
#   - Matching paths under passwd homedir (os.userInfo().homedir) when different
#   - $CLAUDE_CONFIG_DIR (if set) and its resolved realpath
# Also removes CLAUDE_CONFIG_DIR from the worker environment (--unsetenv).
#
# Switch:
#   AUTOPILOT_NONCLAUDE_HOME_DENY=0  disables the bwrap deny sandbox, emits one
#                                    warning line to stderr, and logs a `disabled`
#                                    row to <state_dir>/claude-home-deny.jsonl.
#   Default (unset or != 0):         enabled; fails closed if `bwrap` is not on PATH.

NONCLAUDE_HOME_DENY_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NONCLAUDE_HOME_DENY_JS="${NONCLAUDE_HOME_DENY_LIB_DIR}/nonclaude-home-deny.js"

NONCLAUDE_HOME_DENY_ACTIVE=0
NONCLAUDE_HOME_DENY_DISABLED=0
NONCLAUDE_HOME_DENY_PREPARED=0
NONCLAUDE_HOME_DENY_RUNNER=""
NONCLAUDE_HOME_DENY_BWRAP_BIN=""
NONCLAUDE_HOME_DENY_BWRAP_ARGS=()
NONCLAUDE_HOME_DENY_WRITABLE=()
NONCLAUDE_HOME_DENY_PREFIX=()
NONCLAUDE_HOME_DENY_TARGETS=()
NONCLAUDE_HOME_DENY_ORIG_CLAUDE_CONFIG_DIR=""
NONCLAUDE_HOME_DENY_ERR=""
CLAUDE_HOME_DENY_HITS=0
CLAUDE_HOME_DENY_SCANNED=0

# _nonclaude_home_deny_real_dir <path>
# Resolves an existing directory to its canonical realpath; returns 1 otherwise.
_nonclaude_home_deny_real_dir() {
  local p="${1:-}" real=""
  [ -n "$p" ] && [ -d "$p" ] || return 1
  if command -v realpath >/dev/null 2>&1; then
    real="$(realpath "$p" 2>/dev/null || true)"
  fi
  [ -n "$real" ] || real="$(cd "$p" 2>/dev/null && pwd -P || true)"
  [ -n "$real" ] && [ -d "$real" ] || return 1
  printf '%s' "$real"
  return 0
}

# nonclaude_home_deny_build_prefix [--writable <dir>...]
# Builds NONCLAUDE_HOME_DENY_PREFIX from the prepared deny plan.
# For codex: outer bwrap owns filesystem isolation (--ro-bind / /), binding only
# worktree(s), codex config dirs, and the temp dir writable; inner codex runs
# without nested userns (--sandbox danger-full-access / bypass). Deny overlays
# always follow writable binds so Claude home paths stay masked even under /tmp.
nonclaude_home_deny_build_prefix() {
  local -a extra_w=()
  while [ $# -gt 0 ]; do
    if [ "$1" = "--writable" ] && [ $# -ge 2 ]; then
      [ -n "$2" ] && extra_w+=("$2")
      shift 2
    else
      shift
    fi
  done

  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -ne 1 ] || [ -z "${NONCLAUDE_HOME_DENY_BWRAP_BIN:-}" ]; then
    return 0
  fi

  if [ "${NONCLAUDE_HOME_DENY_RUNNER:-}" = "codex" ]; then
    local -a candidates=()
    local d=""
    for d in "${NONCLAUDE_HOME_DENY_WRITABLE[@]+"${NONCLAUDE_HOME_DENY_WRITABLE[@]}"}" "${extra_w[@]+"${extra_w[@]}"}"; do
      [ -n "$d" ] && candidates+=("$d")
    done
    [ -n "${CODEX_HOME:-}" ] && candidates+=("$CODEX_HOME")
    [ -n "${HOME:-}" ] && candidates+=("${HOME}/.codex")
    [ -n "${TMPDIR:-}" ] && candidates+=("$TMPDIR")
    candidates+=("/tmp")

    local -a seen=()
    local -a bind_args=()
    local real="" dup=0 s=""
    for d in "${candidates[@]+"${candidates[@]}"}"; do
      real="$(_nonclaude_home_deny_real_dir "$d" 2>/dev/null || true)"
      [ -n "$real" ] && [ "$real" != "/" ] || continue
      dup=0
      for s in "${seen[@]+"${seen[@]}"}"; do
        if [ "$s" = "$real" ]; then dup=1; break; fi
      done
      [ "$dup" -eq 1 ] && continue
      seen+=("$real")
      bind_args+=(--bind "$real" "$real")
    done

    NONCLAUDE_HOME_DENY_PREFIX=(
      "$NONCLAUDE_HOME_DENY_BWRAP_BIN"
      --die-with-parent
      --ro-bind / /
      --dev-bind /dev /dev
      --proc /proc
      "${bind_args[@]+"${bind_args[@]}"}"
      "${NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}"
      --
    )
  else
    NONCLAUDE_HOME_DENY_PREFIX=(
      "$NONCLAUDE_HOME_DENY_BWRAP_BIN"
      --die-with-parent
      --bind / /
      --dev-bind /dev /dev
      --proc /proc
      "${NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}"
      --
    )
  fi
  return 0
}

# nonclaude_home_deny_is_claude_runner <runner>
# Returns 0 for Claude / in-process HTTP runners (exempt), 1 for non-Claude workers.
nonclaude_home_deny_is_claude_runner() {
  case "${1:-}" in
    claude|claude-native|cc-shim|local|anthropic-compatible) return 0 ;;
    *) return 1 ;;
  esac
}

# nonclaude_home_deny_prepare <runner> <model> <run_id> [--protect <path>...]
# Sets NONCLAUDE_HOME_DENY_ACTIVE, NONCLAUDE_HOME_DENY_BWRAP_ARGS,
# NONCLAUDE_HOME_DENY_PREFIX, NONCLAUDE_HOME_DENY_TARGETS.
# Returns 1 (with NONCLAUDE_HOME_DENY_ERR set) when enabled and bwrap is missing
# or the deny plan cannot be resolved (fail-closed).
nonclaude_home_deny_prepare() {
  local runner="${1:-}" model="${2:-}" run_id="${3:-}"
  shift 3 2>/dev/null || shift $#

  NONCLAUDE_HOME_DENY_ACTIVE=0
  NONCLAUDE_HOME_DENY_DISABLED=0
  NONCLAUDE_HOME_DENY_PREPARED=1
  NONCLAUDE_HOME_DENY_RUNNER="$runner"
  NONCLAUDE_HOME_DENY_BWRAP_BIN=""
  NONCLAUDE_HOME_DENY_BWRAP_ARGS=()
  NONCLAUDE_HOME_DENY_WRITABLE=()
  NONCLAUDE_HOME_DENY_PREFIX=()
  NONCLAUDE_HOME_DENY_TARGETS=()
  NONCLAUDE_HOME_DENY_ORIG_CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-}"
  NONCLAUDE_HOME_DENY_ERR=""
  CLAUDE_HOME_DENY_HITS=0
  CLAUDE_HOME_DENY_SCANNED=0

  if nonclaude_home_deny_is_claude_runner "$runner"; then
    return 0
  fi

  local js_path="${NONCLAUDE_HOME_DENY_JS:-}"
  if [ -z "$js_path" ] || [ ! -r "$js_path" ]; then
    js_path="${SELF_DIR:-${_AUTHOR_SELF_DIR:-${_REVIEW_SELF_DIR:-}}}/lib/nonclaude-home-deny.js"
  fi

  if [ "${AUTOPILOT_NONCLAUDE_HOME_DENY:-1}" = "0" ]; then
    NONCLAUDE_HOME_DENY_DISABLED=1
    printf 'autopilot: WARNING — AUTOPILOT_NONCLAUDE_HOME_DENY=0: non-Claude worker (%s/%s) running without Claude home deny sandbox\n' \
      "${runner:-unknown}" "${model:-unknown}" >&2
    if [ -r "$js_path" ] && command -v node >/dev/null 2>&1; then
      node "$js_path" log-disabled --run-id "$run_id" --runner "$runner" --model "$model" >/dev/null 2>&1 || true
    fi
    return 0
  fi

  local bwrap_bin=""
  bwrap_bin="$(command -v bwrap 2>/dev/null || true)"
  if [ -z "$bwrap_bin" ]; then
    printf 'autopilot: ERROR — nonclaude_home_deny_bwrap_unavailable: non-Claude worker (%s) requires bwrap on PATH to isolate Claude home directories (~/.claude, ~/.claude-pools, ~/.claude-profiles, ~/.claude.json, CLAUDE_CONFIG_DIR); install bubblewrap or set AUTOPILOT_NONCLAUDE_HOME_DENY=0 to override\n' \
      "${runner:-unknown}" >&2
    NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_bwrap_unavailable"
    return 1
  fi
  local _bwrap_probe_err="" _bwrap_probe_rc=0
  _bwrap_probe_err="$("$bwrap_bin" --bind / / --dev-bind /dev /dev --proc /proc true 2>&1)" || _bwrap_probe_rc=$?
  if [ "$_bwrap_probe_rc" -ne 0 ]; then
    printf 'autopilot: ERROR — nonclaude_home_deny_bwrap_unavailable: non-Claude worker (%s) bwrap probe failed (rc=%s): %s; refusing to run without Claude home deny sandbox (set AUTOPILOT_NONCLAUDE_HOME_DENY=0 to override)\n' \
      "${runner:-unknown}" "$_bwrap_probe_rc" "${_bwrap_probe_err:-<no stderr>}" >&2
    NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_bwrap_unavailable"
    return 1
  fi
  NONCLAUDE_HOME_DENY_BWRAP_BIN="$bwrap_bin"

  if [ ! -r "$js_path" ] || ! command -v node >/dev/null 2>&1; then
    NONCLAUDE_HOME_DENY_ERR="non-Claude worker (${runner}) requires node and ${js_path} to build Claude home deny bwrap arguments"
    return 1
  fi

  local -a node_args=(resolve-args --format nul-both --home "${HOME:-}" --claude-config-dir "${NONCLAUDE_HOME_DENY_ORIG_CLAUDE_CONFIG_DIR}")
  while [ $# -gt 0 ]; do
    if [ "$1" = "--protect" ] && [ $# -ge 2 ]; then
      [ -n "$2" ] && node_args+=(--protect "$2")
      shift 2
    elif [ "$1" = "--writable" ] && [ $# -ge 2 ]; then
      [ -n "$2" ] && NONCLAUDE_HOME_DENY_WRITABLE+=("$2")
      shift 2
    else
      shift
    fi
  done

  local item="" _nhd_fd="" _nhd_pid="" _nhd_rc=0
  exec {_nhd_fd}< <(node "$js_path" "${node_args[@]}")
  _nhd_pid=$!
  while IFS= read -r -d '' item <&"$_nhd_fd"; do
    case "$item" in
      B:*) NONCLAUDE_HOME_DENY_BWRAP_ARGS+=("${item#B:}") ;;
      T:*) NONCLAUDE_HOME_DENY_TARGETS+=("${item#T:}") ;;
    esac
  done
  exec {_nhd_fd}<&-
  wait "$_nhd_pid" || _nhd_rc=$?
  if [ "$_nhd_rc" -ne 0 ]; then
    NONCLAUDE_HOME_DENY_ERR="non-Claude worker (${runner}) failed to resolve Claude home deny bwrap arguments (rc=${_nhd_rc})"
    return 1
  fi

  if [ "${#NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}" -eq 0 ]; then
    NONCLAUDE_HOME_DENY_BWRAP_ARGS=(--unsetenv CLAUDE_CONFIG_DIR)
  fi

  NONCLAUDE_HOME_DENY_ACTIVE=1
  nonclaude_home_deny_build_prefix
  return 0
}

# nonclaude_home_deny_scan_logs <runner> <model> <run_id> [log_file...]
# Scans worker log file(s) for references to denied Claude home paths, appends
# one metadata-only JSONL row when count > 0, and sets CLAUDE_HOME_DENY_HITS.
# Idempotent per run.
nonclaude_home_deny_scan_logs() {
  local runner="${1:-}" model="${2:-}" run_id="${3:-}"
  shift 3 2>/dev/null || shift $#

  if [ "${CLAUDE_HOME_DENY_SCANNED:-0}" -eq 1 ]; then
    return 0
  fi
  CLAUDE_HOME_DENY_SCANNED=1

  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -ne 1 ]; then
    CLAUDE_HOME_DENY_HITS=0
    return 0
  fi

  local js_path="${NONCLAUDE_HOME_DENY_JS:-}"
  if [ -z "$js_path" ] || [ ! -r "$js_path" ]; then
    js_path="${SELF_DIR:-${_AUTHOR_SELF_DIR:-${_REVIEW_SELF_DIR:-}}}/lib/nonclaude-home-deny.js"
  fi
  if [ ! -r "$js_path" ] || ! command -v node >/dev/null 2>&1; then
    CLAUDE_HOME_DENY_HITS=0
    return 0
  fi

  local -a args=(scan-log --run-id "$run_id" --runner "$runner" --model "$model" --home "${HOME:-}")
  if [ -n "${NONCLAUDE_HOME_DENY_ORIG_CLAUDE_CONFIG_DIR:-}" ]; then
    args+=(--claude-config-dir "$NONCLAUDE_HOME_DENY_ORIG_CLAUDE_CONFIG_DIR")
  fi
  local t=""
  for t in "${NONCLAUDE_HOME_DENY_TARGETS[@]+"${NONCLAUDE_HOME_DENY_TARGETS[@]}"}"; do
    [ -n "$t" ] && args+=(--extra-denied "$t")
  done
  local lf="" has_log=0
  for lf in "$@"; do
    if [ -n "$lf" ] && [ -r "$lf" ]; then
      args+=(--log "$lf")
      has_log=1
    fi
  done
  if [ "$has_log" -eq 0 ]; then
    CLAUDE_HOME_DENY_HITS=0
    return 0
  fi

  local hits=""
  hits="$(node "$js_path" "${args[@]}" 2>/dev/null || true)"
  case "$hits" in
    ''|*[!0-9]*) CLAUDE_HOME_DENY_HITS=0 ;;
    *) CLAUDE_HOME_DENY_HITS="$hits" ;;
  esac
  return 0
}
