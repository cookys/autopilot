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
NONCLAUDE_HOME_DENY_TMPDIR=""
NONCLAUDE_HOME_DENY_CODEX_HOME=""
NONCLAUDE_HOME_DENY_ERR=""
CLAUDE_HOME_DENY_HITS=0
CLAUDE_HOME_DENY_SCANNED=0

# ap_fleet_tmux_mask_into <array-name>
# Cover the real tmux socket named by FLEET_TMUX (or the saved _AP_HOST_FLEET_TMUX)
# and ${FLEET_TMUX_TMPDIR}/tmux-<uid>. The whole parent directory is covered only
# when its basename is tmux-<uid>; any other parent covers just the socket file.
# /, /tmp, $HOME, and the work directory are never covered as a directory.
# A path that is not absolute, or that is not present on the host, is ignored.
# Targets already on the array are not added again. Empty fleet values add nothing.
ap_fleet_tmux_mask_into() {
  local _name="${1:-}"
  [ -n "$_name" ] || return 0
  local -n _ap_ft_dst="$_name"
  local _uid _sock _parent _base _given _real _fttd _cand _p _i _hit
  local -a _blocked=("/" "/tmp")
  _uid="$(id -u)"
  if [ -n "${HOME:-}" ]; then
    _real="$(readlink -m -- "$HOME" 2>/dev/null || printf '%s' "$HOME")"
    [ -n "$_real" ] && _blocked+=("$_real")
  fi
  for _p in "${WT:-}" "${CCSHIM_CWD:-}" "${SANDBOX_TMP:-}" "${_iso_workdir:-}"; do
    [ -n "$_p" ] || continue
    _real="$(readlink -m -- "$_p" 2>/dev/null || printf '%s' "$_p")"
    [ -n "$_real" ] && _blocked+=("$_real")
  done
  _sock="${_AP_HOST_FLEET_TMUX:-${FLEET_TMUX:-}}"
  _sock="${_sock%%,*}"
  case "$_sock" in
    /*) ;;
    *) _sock="" ;;
  esac
  if [ -n "$_sock" ]; then
    _parent="${_sock%/*}"
    [ -n "$_parent" ] || _parent="/"
    _base="${_parent##*/}"
    _given="$_parent"
    _real="$(readlink -m -- "$_parent" 2>/dev/null || printf '%s' "$_parent")"
    _hit=0
    for _p in "$_given" "$_real"; do
      for _i in "${_blocked[@]}"; do
        [ "$_p" = "$_i" ] && _hit=1 && break
      done
      [ "$_hit" -eq 1 ] && break
    done
    if [ "$_hit" -eq 0 ] && [ "$_base" = "tmux-$_uid" ] && [ -d "$_parent" ]; then
      _hit=0
      for (( _i = 0; _i < ${#_ap_ft_dst[@]}; _i++ )); do
        if [ "${_ap_ft_dst[_i]}" = "--tmpfs" ] && [ "${_ap_ft_dst[_i+1]:-}" = "$_parent" ]; then
          _hit=1
          break
        fi
      done
      [ "$_hit" -eq 0 ] && _ap_ft_dst+=(--tmpfs "$_parent")
    elif [ -e "$_sock" ] && [ ! -d "$_sock" ]; then
      _real="$(readlink -m -- "$_sock" 2>/dev/null || printf '%s' "$_sock")"
      _hit=0
      for _p in "$_sock" "$_real"; do
        for _i in "${_blocked[@]}"; do
          [ "$_p" = "$_i" ] && _hit=1 && break
        done
        [ "$_hit" -eq 1 ] && break
      done
      if [ "$_hit" -eq 0 ]; then
        for (( _i = 0; _i < ${#_ap_ft_dst[@]}; _i++ )); do
          if [ "${_ap_ft_dst[_i]}" = "--ro-bind" ] && [ "${_ap_ft_dst[_i+2]:-}" = "$_sock" ]; then
            _hit=1
            break
          fi
        done
        [ "$_hit" -eq 0 ] && _ap_ft_dst+=(--ro-bind /dev/null "$_sock")
      fi
    fi
  fi
  _fttd="${_AP_HOST_FLEET_TMUX_TMPDIR:-${FLEET_TMUX_TMPDIR:-}}"
  case "$_fttd" in
    /*) ;;
    *) _fttd="" ;;
  esac
  if [ -n "$_fttd" ]; then
    _cand="${_fttd%/}/tmux-$_uid"
    if [ -d "$_cand" ]; then
      _real="$(readlink -m -- "$_cand" 2>/dev/null || printf '%s' "$_cand")"
      _hit=0
      for _p in "$_cand" "$_real"; do
        for _i in "${_blocked[@]}"; do
          [ "$_p" = "$_i" ] && _hit=1 && break
        done
        [ "$_hit" -eq 1 ] && break
      done
      if [ "$_hit" -eq 0 ]; then
        for (( _i = 0; _i < ${#_ap_ft_dst[@]}; _i++ )); do
          if [ "${_ap_ft_dst[_i]}" = "--tmpfs" ] && [ "${_ap_ft_dst[_i+1]:-}" = "$_cand" ]; then
            _hit=1
            break
          fi
        done
        [ "$_hit" -eq 0 ] && _ap_ft_dst+=(--tmpfs "$_cand")
      fi
    fi
  fi
}

# ap_fleet_tmux_unsetenv_into <array-name>
# --unsetenv for the three fleet tmux variables. Adds nothing when every one
# is unset and the saved copies are empty, so a sandbox argv stays byte-identical.
ap_fleet_tmux_unsetenv_into() {
  local _name="${1:-}"
  [ -n "$_name" ] || return 0
  [ -n "${_AP_HOST_FLEET_TMUX:-}${_AP_HOST_FLEET_TMUX_TMPDIR:-}${_AP_HOST_FLEET_TMUX_SANDBOX:-}${FLEET_TMUX+x}${FLEET_TMUX_TMPDIR+x}${FLEET_TMUX_SANDBOX+x}" ] || return 0
  local -n _ap_ft_dst="$_name"
  _ap_ft_dst+=(--unsetenv FLEET_TMUX --unsetenv FLEET_TMUX_TMPDIR --unsetenv FLEET_TMUX_SANDBOX)
}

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

# nonclaude_home_deny_prepare_scratch_tmp
# Allocates a dispatcher-owned per-run temp dir (mode 0700) for codex workers so
# outer bwrap never binds all of /tmp or a shared temp root. Idempotent per run.
nonclaude_home_deny_prepare_scratch_tmp() {
  if [ -n "${NONCLAUDE_HOME_DENY_TMPDIR:-}" ] && [ -d "$NONCLAUDE_HOME_DENY_TMPDIR" ]; then
    return 0
  fi
  local td=""
  td="$(mktemp -d -t autopilot-nonclaude-deny-tmp-XXXXXX)" || return 1
  chmod 700 "$td" || { rm -rf -- "$td"; return 1; }
  NONCLAUDE_HOME_DENY_TMPDIR="$td"
  return 0
}

# nonclaude_home_deny_require_regular_auth <src>
# Shared fail-closed check for every auth.json copy. A symlink (including one
# aimed at a Claude home) or a non-regular file is refused: one stderr line,
# NONCLAUDE_HOME_DENY_ERR set, return 1. Callers must not copy after that.
nonclaude_home_deny_require_regular_auth() {
  local src="${1:-}"
  if [ -L "$src" ] || [ ! -f "$src" ]; then
    NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_auth_symlink"
    printf '%s\n' "$NONCLAUDE_HOME_DENY_ERR" >&2
    return 1
  fi
  return 0
}

# nonclaude_home_deny_prepare_codex_home [--hard-seconds N]
# Allocates a throwaway per-run CODEX_HOME (mode 0700) holding ONLY a login
# copy of auth.json (mode 0600) made by lib/login-copy.js: the refresh field
# is blanked and the copy is refused when the login expires before the hard
# deadline plus 10 minutes, or when no expiry can be read. auth.json itself
# must be a regular non-symlink. The controller directory may be a symlink:
# both sides of the inside-home check are fully resolved, so a regular
# auth.json behind a symlinked ~/.codex or CODEX_HOME is accepted. Never
# reads or copies any other private file. Idempotent per run. --hard-seconds
# defaults to 14400 (4 h, the rails' default hard cap) when the caller does
# not know its own cap; callers that do know it pass it so a near-expiry
# login is refused here instead of mid-run.
nonclaude_home_deny_prepare_codex_home() {
  if [ -n "${NONCLAUDE_HOME_DENY_CODEX_HOME:-}" ] && [ -d "$NONCLAUDE_HOME_DENY_CODEX_HOME" ]; then
    return 0
  fi
  local hard_seconds=14400
  if [ "${1:-}" = "--hard-seconds" ] && [ -n "${2:-}" ]; then hard_seconds="$2"; fi
  local controller_home="${CODEX_HOME:-${HOME:-}/.codex}"
  local dir=""
  dir="$(mktemp -d -t autopilot-managed-codex-home-XXXXXX)" || return 1
  chmod 700 "$dir" || { rm -rf -- "$dir"; return 1; }
  local src="${controller_home}/auth.json"
  if [ -e "$src" ] || [ -L "$src" ]; then
    local real_src="" real_home=""
    if ! nonclaude_home_deny_require_regular_auth "$src"; then
      rm -rf -- "$dir"
      return 1
    fi
    real_home="$(_nonclaude_home_deny_real_dir "$controller_home" 2>/dev/null || true)"
    # Full resolution, not realpath -s. -s keeps the literal path, so a
    # symlinked controller home never shares a prefix with its resolved dir.
    real_src="$(realpath "$src" 2>/dev/null || readlink -f "$src" 2>/dev/null || true)"
    if [ -z "$real_home" ] || [ -z "$real_src" ]; then
      NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_auth_outside_home"
      rm -rf -- "$dir"
      return 1
    fi
    case "$real_src" in
      "$real_home"/*) ;;
      *)
        NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_auth_outside_home"
        rm -rf -- "$dir"
        return 1
        ;;
    esac
    # The login copy is made by lib/login-copy.js only: read-only original,
    # refresh blanked, expiry gate against the hard deadline + 10 minutes.
    # Never a bare cp — a live refresh credential in the copy would rotate
    # against the original and strand the account when the copy is deleted.
    if ! node "$NONCLAUDE_HOME_DENY_LIB_DIR/login-copy.js" --kind codex --src "$src" --dst "$dir/auth.json" --hard-seconds "$hard_seconds" --renew-wait-seconds "${AUTOPILOT_CODEX_RENEW_WAIT_S:-4500}"; then
      NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_login_expired"
      rm -rf -- "$dir"
      return 1
    fi
  fi
  NONCLAUDE_HOME_DENY_CODEX_HOME="$dir"
  return 0
}

# nonclaude_home_deny_cleanup
# Removes only the per-dispatch TMPDIR and throwaway CODEX_HOME created by this
# library. Safe to call repeatedly from EXIT/abort traps.
nonclaude_home_deny_cleanup() {
  if [ -n "${NONCLAUDE_HOME_DENY_TMPDIR:-}" ]; then
    case "$NONCLAUDE_HOME_DENY_TMPDIR" in
      */autopilot-nonclaude-deny-tmp-*|*.autopilot-nonclaude-deny-tmp-*)
        rm -rf -- "$NONCLAUDE_HOME_DENY_TMPDIR" 2>/dev/null || true
        ;;
    esac
    NONCLAUDE_HOME_DENY_TMPDIR=""
  fi
  if [ -n "${NONCLAUDE_HOME_DENY_CODEX_HOME:-}" ]; then
    case "$NONCLAUDE_HOME_DENY_CODEX_HOME" in
      */autopilot-managed-codex-home-*)
        rm -rf -- "$NONCLAUDE_HOME_DENY_CODEX_HOME" 2>/dev/null || true
        ;;
    esac
    NONCLAUDE_HOME_DENY_CODEX_HOME=""
  fi
  return 0
}

# nonclaude_home_deny_build_prefix [--writable <dir>...] [--codex-home <dir>]
# Builds NONCLAUDE_HOME_DENY_PREFIX from the prepared deny plan.
# For codex: outer bwrap owns filesystem isolation (--ro-bind / /), isolates
# /dev/shm and /run/user with fresh empty tmpfs (blocking user D-Bus / agent
# sockets; the single FLEET_READ_ONLY_SOCKET file may be re-bound read-only
# afterwards, see below), and binds ONLY explicit writable dirs (worktree / throwaway
# CODEX_HOME / sidecar dir) plus this dispatch's dedicated TMPDIR — never /tmp
# and never real ~/.codex. Inner codex runs without nested userns
# (--sandbox danger-full-access / bypass). Deny overlays always follow writable
# binds so Claude home paths stay masked. Non-codex workers use a read-write root
# plus the same empty --tmpfs /dev/shm and --tmpfs /run/user after --proc.
nonclaude_home_deny_build_prefix() {
  local -a extra_w=()
  local codex_home_dir=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--writable" ] && [ $# -ge 2 ]; then
      [ -n "$2" ] && extra_w+=("$2")
      shift 2
    elif [ "$1" = "--codex-home" ] && [ $# -ge 2 ]; then
      codex_home_dir="$2"
      shift 2
    else
      shift
    fi
  done

  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -ne 1 ] || [ -z "${NONCLAUDE_HOME_DENY_BWRAP_BIN:-}" ]; then
    return 0
  fi

  if [ "${NONCLAUDE_HOME_DENY_RUNNER:-}" = "codex" ]; then
    if ! nonclaude_home_deny_prepare_scratch_tmp; then
      NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_tmpdir_unavailable"
      return 1
    fi
    local real_tmpdir=""
    real_tmpdir="$(_nonclaude_home_deny_real_dir "$NONCLAUDE_HOME_DENY_TMPDIR" 2>/dev/null || true)"
    if [ -z "$real_tmpdir" ] || [ "$real_tmpdir" = "/" ] || [ "$real_tmpdir" = "/tmp" ]; then
      NONCLAUDE_HOME_DENY_ERR="nonclaude_home_deny_tmpdir_invalid"
      return 1
    fi

    local -a candidates=()
    local d=""
    for d in "${NONCLAUDE_HOME_DENY_WRITABLE[@]+"${NONCLAUDE_HOME_DENY_WRITABLE[@]}"}" "${extra_w[@]+"${extra_w[@]}"}"; do
      [ -n "$d" ] && candidates+=("$d")
    done
    local real_codex_home=""
    if [ -n "$codex_home_dir" ]; then
      real_codex_home="$(_nonclaude_home_deny_real_dir "$codex_home_dir" 2>/dev/null || true)"
      [ -n "$real_codex_home" ] && candidates+=("$real_codex_home")
    elif [ -n "${NONCLAUDE_HOME_DENY_CODEX_HOME:-}" ]; then
      real_codex_home="$(_nonclaude_home_deny_real_dir "$NONCLAUDE_HOME_DENY_CODEX_HOME" 2>/dev/null || true)"
      [ -n "$real_codex_home" ] && candidates+=("$real_codex_home")
    fi
    candidates+=("$real_tmpdir")

    local -a seen=()
    local -a bind_args=()
    local real="" dup=0 s=""
    for d in "${candidates[@]+"${candidates[@]}"}"; do
      real="$(_nonclaude_home_deny_real_dir "$d" 2>/dev/null || true)"
      [ -n "$real" ] && [ "$real" != "/" ] && [ "$real" != "/tmp" ] || continue
      dup=0
      for s in "${seen[@]+"${seen[@]}"}"; do
        if [ "$s" = "$real" ]; then dup=1; break; fi
      done
      [ "$dup" -eq 1 ] && continue
      seen+=("$real")
      bind_args+=(--bind "$real" "$real")
    done

    local -a env_args=(--setenv TMPDIR "$real_tmpdir")
    if [ -n "$real_codex_home" ]; then
      env_args+=(--setenv CODEX_HOME "$real_codex_home")
    fi

    # tmux socket dirs: masked only when they exist on the host. Under a read-only root
    # bind bwrap cannot create a missing --tmpfs destination, so an unconditional mount
    # point aborts the whole dispatch. _AP_HOST_TMUX_TMPDIR is dispatch-hetero's saved
    # copy of the caller's TMUX_TMPDIR (taken before its top-level unset); when it holds
    # a tmux-<uid> dir, that dir is masked too. Mirrors sandbox_setup in dispatch-hetero.sh.
    local -a tmux_args=()
    local _ap_tmux_uid_dir="/tmp/tmux-$(id -u)"
    # Test seam, same family as dispatch-hetero's HETERO_TEST_* knobs: the override is
    # honoured ONLY with AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1. Without the switch an
    # inherited override must never displace the default socket dir — a stale path would
    # leave /tmp/tmux-<uid> unmasked in production (Fleet-Task 01M9VWEA6WY1P8HSH38FYJ5222).
    if [ "${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" = "1" ] && [ -n "${NONCLAUDE_HOME_DENY_TMUX_UID_DIR:-}" ]; then
      _ap_tmux_uid_dir="$NONCLAUDE_HOME_DENY_TMUX_UID_DIR"
    fi
    [ -d "$_ap_tmux_uid_dir" ] && tmux_args+=(--tmpfs "$_ap_tmux_uid_dir")
    if [ -n "${_AP_HOST_TMUX_TMPDIR:-}" ] && [ -d "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)" ]; then
      tmux_args+=(--tmpfs "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)")
    fi
    ap_fleet_tmux_mask_into tmux_args

    # FLEET_READ_ONLY_SOCKET: the worker's fleet CLI reaches the dispatcher's
    # read-only entry socket through exactly ONE file bind, because the
    # --tmpfs /run/user above empties the directory that normally holds it.
    # Bound only when the variable is set AND names an existing socket file —
    # never all of /run/user, never the general courier socket; any other case
    # (unset, missing, regular file, or the general courier socket itself)
    # leaves the prefix exactly as before. The ro-bind must come after the
    # tmpfs so it lands on the fresh mount.
    local -a rosock_args=()
    local _ros="${FLEET_READ_ONLY_SOCKET:-}"
    if [ -n "$_ros" ] && [ -S "$_ros" ]; then
      # Refuse when the read-only socket IS the general courier socket: the
      # worker's fleet CLI would then route its normal courier traffic through
      # a read-only bind that the courier refuses (read_only_refused). The
      # general socket resolves to exactly ONE file per the fleet CLI's
      # resolution order: $FLEET_COURIER_SOCKET when set, else the first
      # existing socket in the default order ($XDG_RUNTIME_DIR/fleet/
      # courier.sock, XDG default /run/user/<uid>, then $XDG_STATE_HOME/
      # fleet/courier.sock, default ~/.local/state). Only that single file
      # is compared — with -ef, not string equality (a symlinked or re-rooted
      # path can still name the same socket file). A DIFFERENT read-only
      # socket sitting at a lower-priority default path is not the general
      # socket and is mounted normally.
      local _ros_cand="" _ros_c="" _ros_general=0
      if [ -n "${FLEET_COURIER_SOCKET:-}" ]; then
        _ros_cand="$FLEET_COURIER_SOCKET"
      else
        for _ros_c in \
          "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/fleet/courier.sock" \
          "${XDG_STATE_HOME:-${HOME:-}/.local/state}/fleet/courier.sock"; do
          if [ -S "$_ros_c" ]; then _ros_cand="$_ros_c"; break; fi
        done
      fi
      if [ -n "$_ros_cand" ] && [ "$_ros" -ef "$_ros_cand" ]; then _ros_general=1; fi
      if [ "$_ros_general" -eq 1 ]; then
        # %q keeps this refusal on exactly one line even for hostile paths
        # (embedded newline); the one-line stderr contract is test-pinned.
        local _ros_q=""
        _ros_q="$(printf '%q' "$_ros")"
        printf 'autopilot: nonclaude_home_deny_read_only_socket_refused: FLEET_READ_ONLY_SOCKET (%s) is the general courier socket; it is not mounted read-only (worker fleet traffic would hit the read-only entry socket)\n' "$_ros_q" >&2
      else
        rosock_args+=(--ro-bind "$_ros" "$_ros")
      fi
    fi

    # --unshare-pid: private PID namespace so orphaned worker children cannot reparent
    # to the host PID 1 (same incident class as dispatch-hetero SANDBOX_ARGV, 2026-12-18).
    NONCLAUDE_HOME_DENY_PREFIX=(
      "$NONCLAUDE_HOME_DENY_BWRAP_BIN"
      --die-with-parent
      --unshare-pid
      --ro-bind / /
      --dev-bind /dev /dev
      --proc /proc
      --tmpfs /dev/shm
      --tmpfs /run/user
      "${rosock_args[@]+"${rosock_args[@]}"}"
      "${tmux_args[@]+"${tmux_args[@]}"}"
      "${bind_args[@]+"${bind_args[@]}"}"
      "${env_args[@]}"
      "${NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}"
      --
    )
  else
    local -a tmux_args=()
    local _ap_tmux_uid_dir="/tmp/tmux-$(id -u)"
    # Test seam: honoured only with AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 (codex branch above).
    if [ "${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" = "1" ] && [ -n "${NONCLAUDE_HOME_DENY_TMUX_UID_DIR:-}" ]; then
      _ap_tmux_uid_dir="$NONCLAUDE_HOME_DENY_TMUX_UID_DIR"
    fi
    [ -d "$_ap_tmux_uid_dir" ] && tmux_args+=(--tmpfs "$_ap_tmux_uid_dir")
    if [ -n "${_AP_HOST_TMUX_TMPDIR:-}" ] && [ -d "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)" ]; then
      tmux_args+=(--tmpfs "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)")
    fi
    ap_fleet_tmux_mask_into tmux_args
    # --unshare-pid: private PID namespace so orphaned worker children cannot reparent
    # to the host PID 1 (same incident class as dispatch-hetero SANDBOX_ARGV, 2026-12-18).
    NONCLAUDE_HOME_DENY_PREFIX=(
      "$NONCLAUDE_HOME_DENY_BWRAP_BIN"
      --die-with-parent
      --unshare-pid
      --bind / /
      --dev-bind /dev /dev
      --proc /proc
      --tmpfs /dev/shm
      --tmpfs /run/user
      "${tmux_args[@]+"${tmux_args[@]}"}"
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
  NONCLAUDE_HOME_DENY_TMPDIR=""
  NONCLAUDE_HOME_DENY_CODEX_HOME=""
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
  # The tmux session vars never reach a non-Claude worker: this prefix does not go through
  # the dispatch-hetero env allowlist, so the unset rides on the bwrap argv itself.
  NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)
  ap_fleet_tmux_unsetenv_into NONCLAUDE_HOME_DENY_BWRAP_ARGS

  NONCLAUDE_HOME_DENY_ACTIVE=1
  if ! nonclaude_home_deny_build_prefix; then
    NONCLAUDE_HOME_DENY_ACTIVE=0
    nonclaude_home_deny_cleanup
    return 1
  fi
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
