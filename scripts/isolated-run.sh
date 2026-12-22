#!/usr/bin/env bash
# isolated-run.sh — run a command inside a private bubblewrap namespace.
#
# Usage: scripts/isolated-run.sh [--workdir <path>] [--rw <abs-path>]... \
#          [--ro <abs-path>]... [--hide-root <abs-path>]... [--] <command...>
#
# Why: on 2026-12-23 a test's stop helper signalled PID 1 as a process group
# and killed every process of the account. Tests and dispatch children that
# may signal PIDs must run here instead: the command gets its own user, PID
# and IPC namespaces, so a signal to any PID number inside can never reach
# the host. This round adds filesystem isolation on top: a whitelist, not a
# denylist, so a buggy command inside cannot delete, modify, or read the
# seat's files or login material.
#
# Contract:
#   - exit code is the command's; a command killed by a signal reports
#     128 + signal number (bash convention). stdin/stdout/stderr pass through.
#   - The filesystem is read-only by default (a read-only bind of /).
#     Writable, only when they exist: the workdir (default: the git work
#     tree root containing the current directory, else the current
#     directory; --workdir overrides), its git metadata directories (from
#     `git rev-parse --git-dir` and `--git-common-dir`, resolved to real
#     paths — so git commit works in a normal repo and in a linked
#     worktree), compile caches (the `registry` and `git` subdirectories of
#     $CARGO_HOME — or, when $CARGO_HOME is unset, of each home's .cargo;
#     only those two subdirectories, never the rest of .cargo, so
#     credentials-prefixed files stay hidden — plus $CARGO_TARGET_DIR, the
#     npm cache directory), /dev, the
#     private /tmp, and each --rw path. A cache whose original path is a
#     symlink to a different real directory is bound writable at both the
#     real path and the original path (the original over the empty home
#     when it lies under one), deduplicated by (source, destination) pair;
#     home and login checks apply to both the original and the real path.
#     The workdir, caches and --rw mounts
#     are writable binds; /dev is a dev-bind. A workdir, git directory, or
#     cache resolving to a home directory itself, an ancestor of one, the
#     root, or a known login directory is refused with exit 2, before
#     anything runs. Git object stores borrowed through
#     objects/info/alternates in the common dir are bound read-only
#     (recursively, up to five levels, deduplicated).
#   - /tmp is private: a fresh directory is allocated under
#     $AUTOPILOT_ISO_TMP_PARENT, else $TMPDIR, else the system temp dir, and
#     bound over /tmp. It is removed on exit, and only that exact path.
#     A $TMPDIR inside /tmp is recreated at the same path inside the private
#     /tmp (the leading /tmp is stripped before joining), so $TMPDIR itself
#     is never changed and is writable inside. A $TMPDIR outside /tmp gets
#     a fresh empty directory mounted at the same path inside the namespace,
#     covered before the workdir, git directories, caches, --ro and --rw
#     are restored on top of it, so a workdir inside (or equal to) that
#     TMPDIR stays writable; TMPDIR itself is never changed and the
#     original directory stays hidden.
#   - Home directories (both $HOME and the account-database home, even when
#     they differ) start empty: an empty tmpfs is mounted over each, then
#     only tool paths are bound back read-only (.local/bin, .local/lib,
#     .local/opt, .local/share/uv, .nvm, .cargo/bin, .rustup, .bun,
#     .npm-global, .gitconfig, and tools/bats — only that single subtree,
#     never the whole tools directory — existing entries only), plus the
#     directory of any PATH-resolved node, npm, npx, git, cargo, or
#     python3 whose real location lies under a home (never a login
#     directory). No login material, config directories, or $CARGO_HOME
#     credentials files are ever bound back. A tool path that is a symlink
#     to a target outside the home gets the real target bound back
#     read-only too. --ro adds more read-only paths.
#     --ro refuses only a home directory itself, one of its ancestors, the
#     root, or a known login directory; other existing paths under a home
#     may be bound read-only. --rw keeps refusing paths under a home unless
#     they lie inside the workdir. "Login directory" means the first path
#     component under a home (the .claude/worktrees exception is only a
#     first-level .claude, and .claude is itself a login name, so any
#     path whose first component under a home is a login name is refused).
#   - --hide-root <path> (repeatable; AUTOPILOT_ISO_HIDE_ROOTS, colon-
#     separated, also applies) mounts an empty tmpfs over each such root
#     first, then re-exposes the workdir, its git directories, caches, and
#     --ro/--rw paths under them. Cover first, restore second.
#   - The initial directory inside is the current directory when it lies
#     under the workdir, else the workdir itself.
#   - Network is shared, including LAN access.
#   - /run/user is an empty tmpfs; DBUS_SESSION_BUS_ADDRESS, TMUX and
#     TMUX_PANE are unset. Every other environment variable passes through.
#   - AUTOPILOT_ISOLATED=1 is set inside.
#   - Nested calls: when already inside, the command runs directly, without
#     a second wrap. The check is not env-only: the outer run drops a unique
#     marker file in the private /tmp and records the host PID namespace;
#     a nested call proceeds only when the marker file is present with the
#     matching token AND the current PID namespace differs from the recorded
#     one. Setting AUTOPILOT_ISOLATED=1 by hand outside therefore still wraps.
#   - No bwrap on PATH, or bwrap cannot start a namespace: one stderr line
#     and exit 97. Never falls back to running the command directly.
#   - No command: usage on stderr, exit 2.
#
# Fleet-Task: 01MAFSGAJCGYME0Y7DQTEMEW3T

set -uo pipefail

_iso_prog="${0##*/}"
_iso_usage() {
  printf 'Usage: %s [--workdir <path>] [--rw <abs-path>]... [--ro <abs-path>]... [--hide-root <abs-path>]... [--] <command...>\n' "$_iso_prog" >&2
}

# --- Argument parsing --------------------------------------------------------
_iso_workdir=""
declare -a _iso_rw=() _iso_ro=() _iso_hide=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    --workdir)
      [ $# -ge 2 ] || { printf '%s: --workdir needs a path\n' "$_iso_prog" >&2; _iso_usage; exit 2; }
      _iso_workdir="$2"; shift 2 ;;
    --workdir=*) _iso_workdir="${1#--workdir=}"; shift ;;
    --rw)
      [ $# -ge 2 ] || { printf '%s: --rw needs a path\n' "$_iso_prog" >&2; _iso_usage; exit 2; }
      _iso_rw+=("$2"); shift 2 ;;
    --rw=*) _iso_rw+=("${1#--rw=}"); shift ;;
    --ro)
      [ $# -ge 2 ] || { printf '%s: --ro needs a path\n' "$_iso_prog" >&2; _iso_usage; exit 2; }
      _iso_ro+=("$2"); shift 2 ;;
    --ro=*) _iso_ro+=("${1#--ro=}"); shift ;;
    --hide-root)
      [ $# -ge 2 ] || { printf '%s: --hide-root needs a path\n' "$_iso_prog" >&2; _iso_usage; exit 2; }
      _iso_hide+=("$2"); shift 2 ;;
    --hide-root=*) _iso_hide+=("${1#--hide-root=}"); shift ;;
    -*) printf '%s: unknown option: %s\n' "$_iso_prog" "$1" >&2; _iso_usage; exit 2 ;;
    *) break ;;
  esac
done
if [ "$#" -eq 0 ]; then
  _iso_usage
  exit 2
fi

# --- Path helpers (all host-side; the namespace has not started yet) ---------
# Real path of an existing path, resolving every symlink component;
# empty when it does not exist.
_iso_realpath() {
  [ -e "$1" ] || [ -L "$1" ] || return 1
  if command -v readlink >/dev/null 2>&1; then
    readlink -f -- "$1" 2>/dev/null || return 1
  else
    (cd -P -- "$(dirname -- "$1")" 2>/dev/null && printf '%s/%s\n' "$PWD" "$(basename -- "$1")")
  fi
}
# 0 when $1 is $2 itself or lives under $2 (both already real paths).
_iso_under() {
  # 0 when $1 is $2 itself or lives under $2 (both already real paths).
  [ -n "${1:-}" ] || return 1
  [ -n "${2:-}" ] || return 1
  if [ "$1" = "$2" ]; then return 0; fi
  case "$1" in
    "$2"/*) return 0 ;;
  esac
  return 1
}

# --- Workdir: --workdir, else git work tree root, else current directory -----
_iso_workdir_pwd="$(pwd -P 2>/dev/null || pwd)"
if [ -n "$_iso_workdir" ]; then
  case "$_iso_workdir" in
    /*) ;;
    *) printf '%s: --workdir must be an absolute path: %s\n' "$_iso_prog" "$_iso_workdir" >&2; exit 2 ;;
  esac
  _iso_workdir_real="$(_iso_realpath "$_iso_workdir" 2>/dev/null || true)"
  [ -n "$_iso_workdir_real" ] && [ -d "$_iso_workdir_real" ] || {
    printf '%s: --workdir is not an existing directory: %s\n' "$_iso_prog" "$_iso_workdir" >&2; exit 2
  }
  _iso_workdir="$_iso_workdir_real"
else
  _iso_top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$_iso_top" ]; then
    _iso_workdir="$(_iso_realpath "$_iso_top" 2>/dev/null || true)"
    [ -n "$_iso_workdir" ] || _iso_workdir="$_iso_workdir_pwd"
  else
    _iso_workdir="$_iso_workdir_pwd"
  fi
fi

# --- Home directories: $HOME and the account-database home -------------------
_iso_homes=()
_iso_add_home() {
  [ -n "${1:-}" ] || return 0
  _iso_hr="$(_iso_realpath "$1" 2>/dev/null || true)"
  [ -n "$_iso_hr" ] && [ -d "$_iso_hr" ] || return 0
  for _iso_have in "${_iso_homes[@]}"; do [ "$_iso_have" = "$_iso_hr" ] && return 0; done
  _iso_homes+=("$_iso_hr")
}
_iso_add_home "${HOME:-}"
if command -v getent >/dev/null 2>&1; then
  _iso_db_home="$(getent passwd "$(id -un 2>/dev/null)" 2>/dev/null | cut -d: -f6 || true)"
  _iso_add_home "$_iso_db_home"
fi
[ "${#_iso_homes[@]}" -gt 0 ] || _iso_homes=("${HOME:-$_iso_workdir_pwd}")

# --- Known login material: never exposed, even via --ro/--rw -----------------
# (Pathnames only — checked host-side; contents are never read.) A path is
# login-adjacent when the first component under some home directory is a
# login name — the .claude/worktrees exception is only a first-level
# .claude, and .claude is itself a login name, so a path inside a home
# whose first component is a login name is refused; deeper components
# (e.g. a project directory named .ssh inside a workdir) do not count.
_iso_login_names=(
  .claude .codex .config .ssh .aws .gnupg .kube .docker .netrc
  .npmrc .pypirc .git-credentials .terraform.d .mozilla .thunderbird
)
_iso_is_login_first() {
  # $1: real path. True when, relative to some home, its first component
  # is a known login name.
  local _p="$1" _h _rel _first _n
  [ -n "$_p" ] || return 1
  for _h in "${_iso_homes[@]}"; do
    case "$_p" in
      "$_h"/*) _rel="${_p#"$_h"/}" ;;
      *) continue ;;
    esac
    _first="${_rel%%/*}"
    for _n in "${_iso_login_names[@]}"; do
      [ "$_first" = "$_n" ] && return 0
    done
  done
  return 1
}
# 0 when $1 (a real path) is the root, or a home itself, an ancestor of a
# home, or login-adjacent by the first-component rule.
_iso_is_homeish() {
  [ -n "${1:-}" ] || return 1
  [ "$1" = "/" ] && return 0
  local _h
  for _h in "${_iso_homes[@]}"; do
    if [ "$1" = "$_h" ] || _iso_under "$_h" "$1"; then return 0; fi
  done
  _iso_is_login_first "$1"
}
_iso_refuse_homeish() {
  # $1: original user-supplied path, $2: real path (may be empty).
  local _orig="$1" _real="${2:-}"
  [ -n "$_real" ] || return 1
  if _iso_is_homeish "$_real"; then
    printf '%s: refusing %s: %s is the root, the home directory, an ancestor of it, or a known login directory\n' \
      "$_iso_prog" "$_orig" "$_orig" >&2
    return 0
  fi
  return 1
}
# Workdir: a home itself, an ancestor of one, the root, or login-adjacent
# would re-expose the whole home writable — refuse before anything runs.
if _iso_refuse_homeish "$_iso_workdir" "$_iso_workdir"; then exit 2; fi

# --- Git metadata directories (resolved to real paths) -----------------------
# The git dir of the workdir and the shared common dir, so `git commit`
# writes to the right place in both a normal repo and a linked worktree.
_iso_git_dirs=()
if git -C "$_iso_workdir" rev-parse --git-dir >/dev/null 2>&1; then
  for _iso_kind in --git-dir --git-common-dir; do
    _iso_g="$(git -C "$_iso_workdir" rev-parse "$_iso_kind" 2>/dev/null || true)"
    case "$_iso_g" in /*) ;; *) _iso_g="$_iso_workdir/$_iso_g" ;; esac
    _iso_gr="$(_iso_realpath "$_iso_g" 2>/dev/null || true)"
    if [ -n "$_iso_gr" ] && [ -d "$_iso_gr" ]; then
      if _iso_refuse_homeish "$_iso_g" "$_iso_gr"; then exit 2; fi
      _iso_dup=0
      for _iso_have in "${_iso_git_dirs[@]}"; do [ "$_iso_have" = "$_iso_gr" ] && _iso_dup=1; done
      [ "$_iso_dup" -eq 0 ] && _iso_git_dirs+=("$_iso_gr")
    fi
  done
fi

# --- Alternates: object stores borrowed through objects/info/alternates -----
# Each existing object directory listed in the common dir's alternates file
# is bound read-only, recursively (an alternate may itself borrow from
# another), up to five levels deep, deduplicated.
_iso_alternates=() _iso_alt_expanded=()
_iso_add_alternate() {
  # $1: candidate object directory (absolute or relative to $2), $2: base dir
  # for relative entries, $3: recursion depth.
  local _cand="$1" _base="$2" _depth="$3" _r _entry _seen
  case "$_cand" in /*) ;; *) _cand="$_base/$_cand" ;; esac
  _r="$(_iso_realpath "$_cand" 2>/dev/null || true)"
  [ -n "$_r" ] && [ -d "$_r" ] || return 0
  _seen=0
  for _iso_have in "${_iso_alternates[@]}"; do [ "$_iso_have" = "$_r" ] && _seen=1; done
  [ "$_seen" -eq 0 ] && _iso_alternates+=("$_r")
  for _iso_have in "${_iso_alt_expanded[@]}"; do [ "$_iso_have" = "$_r" ] && return 0; done
  [ "$_depth" -lt 5 ] || return 0
  _iso_alt_expanded+=("$_r")
  [ -f "$_r/info/alternates" ] || return 0
  while IFS= read -r _entry || [ -n "$_entry" ]; do
    case "$_entry" in ''|'#'*) continue ;; esac
    _iso_add_alternate "$_entry" "$_r" "$((_depth + 1))"
  done < "$_r/info/alternates"
}
if [ -n "${_iso_git_dirs[*]:-}" ]; then
  _iso_common="${_iso_git_dirs[0]}"
  for _iso_gd in "${_iso_git_dirs[@]}"; do
    [ -f "$_iso_gd/commondir" ] && continue
    _iso_common="$_iso_gd"; break
  done
  if [ -f "$_iso_common/objects/info/alternates" ]; then
    while IFS= read -r _iso_alt || [ -n "$_iso_alt" ]; do
      case "$_iso_alt" in ''|'#'*) continue ;; esac
      _iso_add_alternate "$_iso_alt" "$_iso_common/objects" 1
    done < "$_iso_common/objects/info/alternates"
  fi
fi

# --- Validate --ro/--rw: absolute, existing, and not home/login-adjacent. ---
# --ro refuses only the home itself, its ancestors, the root, or a
# first-component login directory; other existing paths under a home may
# be bound read-only. --rw still refuses any path under a home unless it
# lies inside the workdir (the workdir itself is already checked above).
_iso_rw_real=() _iso_ro_real=()
for _p in "${_iso_rw[@]}"; do
  case "$_p" in /*) ;; *) printf '%s: --rw must be an absolute path: %s\n' "$_iso_prog" "$_p" >&2; exit 2 ;; esac
  _r="$(_iso_realpath "$_p" 2>/dev/null || true)"
  [ -n "$_r" ] && [ -e "$_r" ] || { printf '%s: --rw path does not exist: %s\n' "$_iso_prog" "$_p" >&2; exit 2; }
  if _iso_refuse_homeish "$_p" "$_r"; then exit 2; fi
  if ! _iso_under "$_r" "$_iso_workdir"; then
    for _h in "${_iso_homes[@]}"; do
      if _iso_under "$_r" "$_h"; then
        printf '%s: refusing --rw: %s is inside the home directory and outside the workdir\n' \
          "$_iso_prog" "$_p" >&2
        exit 2
      fi
    done
  fi
  _iso_rw_real+=("$_r")
done
for _p in "${_iso_ro[@]}"; do
  case "$_p" in /*) ;; *) printf '%s: --ro must be an absolute path: %s\n' "$_iso_prog" "$_p" >&2; _iso_usage; exit 2 ;; esac
  _r="$(_iso_realpath "$_p" 2>/dev/null || true)"
  [ -n "$_r" ] && [ -e "$_r" ] || { printf '%s: --ro path does not exist: %s\n' "$_iso_prog" "$_p" >&2; exit 2; }
  if _iso_refuse_homeish "$_p" "$_r"; then exit 2; fi
  _iso_ro_real+=("$_r")
done

# --- Hide roots: --hide-root plus AUTOPILOT_ISO_HIDE_ROOTS (colon-separated) -
if [ -n "${AUTOPILOT_ISO_HIDE_ROOTS:-}" ]; then
  IFS=: read -ra _iso_env_hide <<< "$AUTOPILOT_ISO_HIDE_ROOTS"
  for _p in "${_iso_env_hide[@]}"; do [ -n "$_p" ] && _iso_hide+=("$_p"); done
  unset _iso_env_hide
fi
_iso_hide_real=()
for _p in "${_iso_hide[@]}"; do
  case "$_p" in /*) ;; *) printf '%s: --hide-root must be an absolute path: %s\n' "$_iso_prog" "$_p" >&2; exit 2 ;; esac
  _r="$(_iso_realpath "$_p" 2>/dev/null || true)"
  if [ -n "$_r" ] && [ -d "$_r" ]; then
    _iso_dup=0
    for _iso_have in "${_iso_hide_real[@]}"; do [ "$_iso_have" = "$_r" ] && _iso_dup=1; done
    [ "$_iso_dup" -eq 0 ] && _iso_hide_real+=("$_r")
  fi
done

# --- Writable compile caches (existing only) ----------------------------------
# _iso_caches holds (source, destination) pairs: normally a cache's real
# path bound at itself. When the original path is a symlink to a different
# real directory, the real directory is bound writable at BOTH paths, so
# tools that use the original (home-relative) path still find the cache
# after the empty-home mask. Dedup is on the pair, not the source alone,
# so one source can serve two destinations.
_iso_caches=()
_iso_add_cache() {
  # $1: original path as supplied (may be a symlink).
  [ -n "${1:-}" ] || return 0
  _iso_cr="$(_iso_realpath "$1" 2>/dev/null || true)"
  [ -n "$_iso_cr" ] && [ -d "$_iso_cr" ] || return 0
  # Home/login refusal applies to both the original and the real path:
  # the original may name a login directory whose target lives elsewhere,
  # and a real target under a home is refused the same way.
  if _iso_refuse_homeish "$1" "$_iso_cr"; then exit 2; fi
  if _iso_refuse_homeish "$1" "$1"; then exit 2; fi
  for _iso_dst in "$_iso_cr" "$1"; do
    case "$_iso_dst" in /*) ;; *) continue ;; esac
    _iso_dup=0
    for (( _ci = 0; _ci < ${#_iso_caches[@]}; _ci += 2 )); do
      if [ "${_iso_caches[_ci]}" = "$_iso_cr" ] && [ "${_iso_caches[_ci+1]}" = "$_iso_dst" ]; then
        _iso_dup=1
      fi
    done
    [ "$_iso_dup" -eq 0 ] && _iso_caches+=("$_iso_cr" "$_iso_dst")
  done
}
if [ -n "${CARGO_HOME:-}" ]; then
  _iso_add_cache "$CARGO_HOME/registry"
  _iso_add_cache "$CARGO_HOME/git"
else
  # Default .cargo per home: only the registry and git subdirectories,
  # never credentials-prefixed or other files under .cargo.
  for _h in "${_iso_homes[@]}"; do
    _iso_add_cache "$_h/.cargo/registry"
    _iso_add_cache "$_h/.cargo/git"
  done
fi
_iso_add_cache "${CARGO_TARGET_DIR:-}"
_iso_add_cache "${NPM_CONFIG_CACHE:-}"
if [ -z "${NPM_CONFIG_CACHE:-}" ] && command -v npm >/dev/null 2>&1; then
  _iso_npm_cache="$(npm config get cache 2>/dev/null || true)"
  [ -n "$_iso_npm_cache" ] && [ "$_iso_npm_cache" != "undefined" ] && _iso_add_cache "$_iso_npm_cache"
fi

# --- Tool paths to bind back read-only under each empty home ------------------
_iso_tool_rel=(
  .local/bin .local/lib .local/opt .local/share/uv .nvm .cargo/bin .rustup .bun
  .npm-global .gitconfig tools/bats
)
# Resolves a home-relative tool entry (a real path, or the real target of a
# symlink). Appends [src dest] pairs to _iso_home_bind pairs when the entry
# exists in that home. A symlink whose real target lies outside the home
# contributes the target itself (bound at the same home-relative dest).
_iso_home_bind_pairs=()
for _h in "${_iso_homes[@]}"; do
  for _rel in "${_iso_tool_rel[@]}"; do
    _src="$_h/$_rel"
    [ -e "$_src" ] || [ -L "$_src" ] || continue
    _dst="$_h/$_rel"
    if [ -L "$_src" ]; then
      _tgt="$(_iso_realpath "$_src" 2>/dev/null || true)"
      [ -n "$_tgt" ] || continue
      _iso_home_bind_pairs+=("$_tgt" "$_dst")
      _iso_under "$_tgt" "$_h" || _iso_home_bind_pairs+=("$_tgt" "$_tgt")
    else
      _iso_home_bind_pairs+=("$_src" "$_dst")
    fi
  done
done

# PATH-resolved tools whose real location is under a home: bind the
# directory containing the tool read-only at its real path (never a login
# directory, and never the home itself or a home ancestor). This covers
# runtimes installed outside the fixed tool list, e.g. ~/.local/opt.
_iso_path_tools=(node npm npx git cargo python3)
for _tool in "${_iso_path_tools[@]}"; do
  _tool_path="$(command -v "$_tool" 2>/dev/null || true)"
  [ -n "$_tool_path" ] || continue
  _tool_real="$(_iso_realpath "$_tool_path" 2>/dev/null || true)"
  [ -n "$_tool_real" ] || continue
  for _h in "${_iso_homes[@]}"; do
    if _iso_under "$_tool_real" "$_h"; then
      _tool_dir="${_tool_real%/*}"
      [ -n "$_tool_dir" ] && [ "$_tool_dir" != "$_h" ] || continue
      _iso_is_login_first "$_tool_dir" && continue
      _dup=0
      for (( _i = 0; _i < ${#_iso_home_bind_pairs[@]}; _i += 2 )); do
        [ "${_iso_home_bind_pairs[_i]}" = "$_tool_dir" ] && _dup=1
      done
      [ "$_dup" -eq 0 ] && _iso_home_bind_pairs+=("$_tool_dir" "$_tool_dir")
      break
    fi
  done
done
# --- Already isolated? Verify the outer marker file (in the private /tmp) and
# that we are in a different PID namespace from the one recorded at outer
# start. A hand-set AUTOPILOT_ISOLATED=1 alone does not satisfy either check.
if [ "${AUTOPILOT_ISOLATED:-}" = "1" ] \
  && [ -n "${AUTOPILOT_ISO_MARKER:-}" ] \
  && [ -n "${AUTOPILOT_ISO_TOKEN:-}" ] \
  && [ -n "${AUTOPILOT_ISO_OUTER_PIDNS:-}" ] \
  && [ -f "$AUTOPILOT_ISO_MARKER" ] \
  && [ "$(cat "$AUTOPILOT_ISO_MARKER" 2>/dev/null || true)" = "$AUTOPILOT_ISO_TOKEN" ]; then
  _iso_cur_pidns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
  if [ -n "$_iso_cur_pidns" ] && [ "$_iso_cur_pidns" != "$AUTOPILOT_ISO_OUTER_PIDNS" ]; then
    exec "$@"
  fi
fi

_bwrap="$(command -v bwrap 2>/dev/null || true)"
if [ -z "$_bwrap" ]; then
  printf '%s: bwrap not found on PATH; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi

# Private /tmp parent: AUTOPILOT_ISO_TMP_PARENT, else TMPDIR, else /tmp.
if [ -n "${AUTOPILOT_ISO_TMP_PARENT:-}" ]; then
  _iso_parent="$AUTOPILOT_ISO_TMP_PARENT"
elif [ -n "${TMPDIR:-}" ]; then
  _iso_parent="$TMPDIR"
else
  _iso_parent="/tmp"
fi
# Traps are registered BEFORE the mktemp so a signal arriving while the
# private /tmp is being set up (or before bwrap is spawned) still cleans
# up instead of killing the script on the default disposition (check-
# tmp-residue-registry requires trap-before-mktemp). The forwarding
# handler exits at once when bwrap has not started yet; once the bwrap
# PID is known it only forwards to that PID, and the poll/KILL logic
# after `wait` finishes the job.
_iso_tmp=""
_iso_bwrap_pid=""
_iso_signal=""
# --- PID safety (round 11) ---------------------------------------------------
# A `wait` that returned does not prove the number is gone forever: the
# kernel can recycle it, and an EXIT-time kill on a recycled number would
# signal an unrelated process of the same account. Every signal therefore
# goes through _iso_signal_pid, which only fires for a plain integer > 1
# whose /proc/<pid>/stat parent is this script and which is not a zombie;
# _iso_reap_child clears _iso_bwrap_pid after a `wait` unless the child is
# still a live child of this script (a wait interrupted by a signal leaves
# it running, and that one must stay addressable).
_iso_pid_is_own_live() {
  local _iso_rest _iso_state _iso_ppid
  case "${1:-}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "${#1}" -le 10 ] || return 1
  (( 10#$1 > 1 )) || return 1
  [ -r "/proc/$1/stat" ] || return 1
  _iso_rest="$(cat "/proc/$1/stat" 2>/dev/null)" || return 1
  # Comm may contain spaces or ')': take the fields after the LAST ')'.
  _iso_rest="${_iso_rest##*) }"
  _iso_state="${_iso_rest%% *}"
  case "$_iso_state" in
    ''|*[!A-Za-z]*) return 1 ;;
  esac
  [ "$_iso_state" != "Z" ] || return 1
  _iso_rest="${_iso_rest#* }"
  _iso_ppid="${_iso_rest%% *}"
  case "$_iso_ppid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$_iso_ppid" = "$$" ]
}
_iso_signal_pid() {
  _iso_pid_is_own_live "${2:-}" || return 1
  kill -s "$1" "$2" 2>/dev/null
}
_iso_reap_child() {
  if ! _iso_pid_is_own_live "${_iso_bwrap_pid:-}"; then
    _iso_bwrap_pid=""
  fi
}
# Forwarding handler: before bwrap exists, exit at once with the signal's
# conventional status so the EXIT cleanup trap still runs; once the bwrap
# PID is known, only forward to that numeric PID (>1) and let the
# poll/KILL logic after `wait` finish the job. The forward itself goes
# through _iso_signal_pid, so a stale or recycled number never gets a
# signal, even if the handler runs after `wait` reaped the child.
_iso_forward_signal() {
  _iso_signal="$1"
  case "${_iso_bwrap_pid:-}" in
    ''|*[!0-9]*)
      case "$1" in
        TERM) exit 143 ;;
        INT)  exit 130 ;;
        HUP)  exit 129 ;;
        *)    exit 1 ;;
      esac
      ;;
  esac
  [ "$_iso_bwrap_pid" -gt 1 ] || return 0
  _iso_signal_pid "$1" "$_iso_bwrap_pid" || true
}
trap '_iso_forward_signal TERM' TERM
trap '_iso_forward_signal INT' INT
trap '_iso_forward_signal HUP' HUP
_iso_cleanup() {
  # Ignore TERM/INT/HUP for the whole cleanup so a signal arriving while
  # deleting cannot re-enter the forwarding handler and recurse into
  # cleanup again. bwrap has its own PID namespace and is waited on, so
  # once it is gone (or KILLed and waited on below) no process inside can
  # still be running; there is no need to scan the host's /proc for
  # processes with a cwd in the private /tmp.
  trap '' TERM INT HUP
  # Only a live child of this script may be signalled; _iso_signal_pid
  # re-checks ownership and liveness, so a stale/recycled number is never
  # used. The wait reaps the child; clear the variable only once it is no
  # longer a live child (a wait interrupted by a signal keeps it).
  if _iso_pid_is_own_live "${_iso_bwrap_pid:-}"; then
    _iso_signal_pid KILL "$_iso_bwrap_pid" || true
    wait "$_iso_bwrap_pid" 2>/dev/null || true
  fi
  _iso_reap_child
  if [ -n "${_iso_tmp:-}" ] && [ -d "$_iso_tmp" ]; then
    case "$_iso_tmp" in
      */autopilot-iso-tmp-*)
        # Retry deletion a few times on transient failure, then say so on
        # stderr instead of silently leaving a private dir behind. Total
        # cleanup stays bounded to about two seconds: at most five
        # attempts, 0.2s apart.
        _iso_try=0
        _iso_cleanup_start=$SECONDS
        while [ "$_iso_try" -lt 5 ] && [ -d "$_iso_tmp" ] \
          && [ $((SECONDS - _iso_cleanup_start)) -lt 2 ]; do
          rm -rf -- "$_iso_tmp" 2>/dev/null || true
          if [ -d "$_iso_tmp" ] && [ "$_iso_try" -lt 4 ]; then sleep 0.2; fi
          _iso_try=$((_iso_try + 1))
        done
        if [ -d "$_iso_tmp" ]; then
          printf '%s: warning: could not remove private /tmp %s\n' "$_iso_prog" "$_iso_tmp" >&2
        fi
        ;;
    esac
  fi
}
trap _iso_cleanup EXIT
_iso_tmp="$(mktemp -d "$_iso_parent/autopilot-iso-tmp-XXXXXX" 2>/dev/null || true)"
if [ -z "$_iso_tmp" ] || [ ! -d "$_iso_tmp" ]; then
  printf '%s: cannot allocate a private /tmp under %s; refusing to run without isolation\n' "$_iso_prog" "$_iso_parent" >&2
  exit 97
fi
# Cleanup removes ONLY the exact directory this run created, never a sibling.

_iso_outer_pidns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
if [ -z "$_iso_outer_pidns" ]; then
  printf '%s: cannot read the current PID namespace; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi

# Marker file inside the private /tmp: unique per run, content is the token
# the inner environment must present back. Lives at /tmp/<name> once bound.
_iso_marker_file="$(mktemp "$_iso_tmp/.autopilot-iso-marker-XXXXXX" 2>/dev/null || true)"
if [ -z "$_iso_marker_file" ] || [ ! -f "$_iso_marker_file" ]; then
  printf '%s: cannot allocate the isolation marker; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi
_iso_token="${_iso_marker_file##*-}"
printf '%s\n' "$_iso_token" > "$_iso_marker_file" || {
  printf '%s: cannot write the isolation marker; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
}

# If TMPDIR points under /tmp, recreate the same path inside the private
# /tmp so the bound /tmp still contains it. TMPDIR itself is left unchanged.
# The leading /tmp is stripped before joining: the private dir IS the new
# /tmp, so "$_iso_tmp$TMPDIR" would mount one level too deep.
if [ -n "${TMPDIR:-}" ]; then
  case "$TMPDIR" in
    /tmp) ;;
    /tmp/*)
      mkdir -p "$_iso_tmp${TMPDIR#/tmp}" 2>/dev/null || {
        printf '%s: cannot recreate TMPDIR %s inside the private /tmp; refusing to run without isolation\n' "$_iso_prog" "$TMPDIR" >&2
        exit 97
      }
      ;;
    *)
      # TMPDIR outside /tmp: the original directory is hidden; an empty
      # directory is mounted at the same path inside the namespace (see
      # _iso_outside_tmpdir below). TMPDIR itself is left unchanged.
      _iso_outside_tmpdir="$TMPDIR"
      ;;
  esac
fi

# Probe: if bwrap cannot start a namespace at all (kernel/AppArmor policy),
# fail closed with 97 instead of running unwrapped or surfacing a raw error.
if ! "$_bwrap" --unshare-user --unshare-pid --unshare-ipc --share-net \
    --die-with-parent --ro-bind / / --dev-bind /dev /dev --proc /proc -- true >/dev/null 2>&1; then
  printf '%s: bwrap cannot create a namespace on this host; refusing to run without isolation\n' "$_iso_prog" >&2
  exit 97
fi

# --- Assemble the mount stack. Order matters: cover first, restore second.
_iso_args=(
  "$_bwrap"
  --unshare-user
  --unshare-pid
  --unshare-ipc
  --share-net
  --die-with-parent
  --ro-bind / /
  --dev-bind /dev /dev
  --proc /proc
  --bind "$_iso_tmp" /tmp
)

# 1. Cover first: hide roots, the empty homes, and — before anything is
# restored — a TMPDIR outside /tmp, so a workdir, git directory, cache,
# --ro or --rw under it is put back on top of the empty directory.
for _h in "${_iso_hide_real[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done
for _h in "${_iso_homes[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done
if [ -n "${_iso_outside_tmpdir:-}" ]; then
  case "$_iso_outside_tmpdir" in
    /tmp|/tmp/*) ;;
    *) _iso_args+=(--tmpfs "$_iso_outside_tmpdir") ;;
  esac
fi

# 2. Tool paths bound back read-only under the empty homes.
for (( _i = 0; _i < ${#_iso_home_bind_pairs[@]}; _i += 2 )); do
  _iso_args+=(--ro-bind "${_iso_home_bind_pairs[_i]}" "${_iso_home_bind_pairs[_i+1]}")
done

# 3. Writable: workdir, its git directories, compile caches, --rw.
_iso_args+=(--bind "$_iso_workdir" "$_iso_workdir")
for _g in "${_iso_git_dirs[@]}"; do
  _iso_args+=(--bind "$_g" "$_g")
done
for (( _ci = 0; _ci < ${#_iso_caches[@]}; _ci += 2 )); do
  _iso_args+=(--bind "${_iso_caches[_ci]}" "${_iso_caches[_ci+1]}")
done
for _r in "${_iso_rw_real[@]}"; do
  _iso_args+=(--bind "$_r" "$_r")
done

# 4. Read-only extras: --ro paths and borrowed alternates object stores.
for _r in "${_iso_ro_real[@]}"; do
  _iso_args+=(--ro-bind "$_r" "$_r")
done
for _a in "${_iso_alternates[@]}"; do
  _iso_args+=(--ro-bind "$_a" "$_a")
done

if [ -d /run/user ]; then
  _iso_args+=(--tmpfs /run/user)
fi
_iso_args+=(
  --unsetenv DBUS_SESSION_BUS_ADDRESS
  --unsetenv TMUX
  --unsetenv TMUX_PANE
  --setenv AUTOPILOT_ISOLATED 1
  --setenv AUTOPILOT_ISO_MARKER "/tmp/${_iso_marker_file##*/}"
  --setenv AUTOPILOT_ISO_TOKEN "$_iso_token"
  --setenv AUTOPILOT_ISO_OUTER_PIDNS "$_iso_outer_pidns"
)
if [ -n "${TMPDIR:-}" ]; then
  _iso_args+=(--setenv TMPDIR "$TMPDIR")
fi
if _iso_under "$_iso_workdir_pwd" "$_iso_workdir"; then
  _iso_args+=(--chdir "$_iso_workdir_pwd")
else
  _iso_args+=(--chdir "$_iso_workdir")
fi
_iso_args+=(--)

# --die-with-parent makes bwrap kill the command when this script dies, so
# children started inside do not outlive the outer run.
#
# Run bwrap in the background and wait on it: a foreground bwrap makes bash
# die on TERM/INT/HUP before the EXIT cleanup trap can run, leaking the
# private /tmp while children are still writing. Background jobs default
# stdin to /dev/null, so stdin is tied back explicitly. A trapped signal
# interrupts wait; the handler (installed above, before the private /tmp
# was created) forwards the same signal to the bwrap PID only (never the
# process group, and only a numeric PID greater than 1), then this polls
# up to 3 seconds for it to die; if it is still alive and not a zombie,
# KILL is sent first and only then does this wait (a wait before KILL
# would block forever on a bwrap that ignores the forwarded signal), and
# the EXIT trap cleans the private /tmp. A normal exit keeps bwrap's
# status; a child killed by a signal already reports 128 + signal number
# from wait.
# Save stdin on a private fd first: reopening /dev/stdin fails when fd 0 is
# closed, and a background job's stdin defaults to /dev/null. The subshell
# resets INT before exec: bash starts background jobs with SIGINT ignored,
# and a forwarded INT must reach bwrap with its default disposition.
if [ -e /proc/self/fd/0 ]; then
  exec 9<&0
  ( trap - INT; exec "${_iso_args[@]}" "$@" ) <&9 &
  exec 9<&-
else
  ( trap - INT; exec "${_iso_args[@]}" "$@" ) &
fi
_iso_bwrap_pid=$!
wait "$_iso_bwrap_pid"; _iso_rc=$?
_iso_reap_child
if [ -n "${_iso_signal:-}" ]; then
  _iso_poll=0
  while [ "$_iso_poll" -lt 30 ]; do
    _iso_pid_is_own_live "$_iso_bwrap_pid" || break
    sleep 0.1
    _iso_poll=$((_iso_poll + 1))
  done
  # Still alive (and not a zombie) after the 3-second poll: KILL first,
  # then wait. Waiting before KILL would block forever on a bwrap that
  # ignores the forwarded signal, and the KILL would never be reached.
  if _iso_pid_is_own_live "$_iso_bwrap_pid"; then
    _iso_signal_pid KILL "$_iso_bwrap_pid" || true
  fi
  wait "$_iso_bwrap_pid" 2>/dev/null || true
  _iso_reap_child
  case "$_iso_signal" in
    TERM) _iso_num=15 ;;
    INT) _iso_num=2 ;;
    HUP) _iso_num=1 ;;
    *) _iso_num=0 ;;
  esac
  exit $((128 + _iso_num))
fi
exit "$_iso_rc"
