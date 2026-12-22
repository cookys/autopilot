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
#     $CARGO_HOME, $CARGO_TARGET_DIR, the npm cache directory), /dev, the
#     private /tmp, and each --rw path. The workdir, caches and --rw mounts
#     are writable binds; /dev is a dev-bind.
#   - /tmp is private: a fresh directory is allocated under
#     $AUTOPILOT_ISO_TMP_PARENT, else $TMPDIR, else the system temp dir, and
#     bound over /tmp. It is removed on exit, and only that exact path.
#     A $TMPDIR inside /tmp is recreated at the same path inside the private
#     /tmp (the leading /tmp is stripped before joining), so $TMPDIR itself
#     is never changed and is writable inside. A $TMPDIR outside /tmp gets
#     a fresh empty directory mounted at the same path, value unchanged;
#     the original directory stays hidden.
#   - Home directories (both $HOME and the account-database home, even when
#     they differ) start empty: an empty tmpfs is mounted over each, then
#     only tool paths are bound back read-only (.local/bin, .local/lib,
#     .local/share/uv, .nvm, .cargo/bin, .rustup, .bun, .npm-global, and
#     .gitconfig — existing entries only). No login material, config
#     directories, or $CARGO_HOME credentials files are ever bound back.
#     A tool path that is a symlink to a target outside the home gets the
#     real target bound back read-only too. --ro adds more read-only paths.
#     --ro/--rw naming a home directory itself, one of its ancestors, or a
#     path containing a known login directory is refused with exit 2.
#   - --hide-root <path> (repeatable; AUTOPILOT_ISO_HIDE_ROOTS, colon-
#     separated, also applies) mounts an empty tmpfs over each such root
#     first, then re-exposes the workdir, its git directories, caches, and
#     --ro/--rw paths under them. Cover first, restore second.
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
    [ -n "$_iso_workdir" ] || _iso_workdir="$PWD"
  else
    _iso_workdir="$PWD"
  fi
fi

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
      _iso_dup=0
      for _iso_have in "${_iso_git_dirs[@]}"; do [ "$_iso_have" = "$_iso_gr" ] && _iso_dup=1; done
      [ "$_iso_dup" -eq 0 ] && _iso_git_dirs+=("$_iso_gr")
    fi
  done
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
[ "${#_iso_homes[@]}" -gt 0 ] || _iso_homes=("${HOME:-$PWD}")

# --- Known login material: never exposed, even via --ro/--rw -----------------
# (Pathnames only — checked host-side; contents are never read.)
_iso_login_names=(
  .claude .codex .config .ssh .aws .gnupg .kube .docker .netrc
  .npmrc .pypirc .git-credentials .terraform.d .mozilla .thunderbird
)
_iso_is_login_path() {
  # $1: real path. True when it is, or contains, a known login directory.
  local _p="$1" _rest _base
  while [ -n "$_p" ]; do
    _base="${_p##*/}"
    for _n in "${_iso_login_names[@]}"; do
      [ "$_base" = "$_n" ] && return 0
    done
    case "$_p" in
      */*) _p="${_p%/*}" ;;
      *) break ;;
    esac
  done
  return 1
}
_iso_refuse_homeish() {
  # $1: original user-supplied path, $2: real path (may be empty).
  local _orig="$1" _real="${2:-}"
  [ -n "$_real" ] || return 1
  for _h in "${_iso_homes[@]}"; do
    if _iso_under "$_real" "$_h" || _iso_under "$_h" "$_real"; then
      printf '%s: refusing %s: %s is the home directory, an ancestor of it, or inside it\n' \
        "$_iso_prog" "$_orig" "$_orig" >&2
      return 0
    fi
  done
  if _iso_is_login_path "$_real"; then
    printf '%s: refusing %s: %s contains or is a known login directory\n' \
      "$_iso_prog" "$_orig" "$_orig" >&2
    return 0
  fi
  return 1
}
# Validate --ro/--rw: absolute, existing, and not home/login-adjacent.
_iso_rw_real=() _iso_ro_real=()
for _p in "${_iso_rw[@]}"; do
  case "$_p" in /*) ;; *) printf '%s: --rw must be an absolute path: %s\n' "$_iso_prog" "$_p" >&2; exit 2 ;; esac
  _r="$(_iso_realpath "$_p" 2>/dev/null || true)"
  [ -n "$_r" ] && [ -e "$_r" ] || { printf '%s: --rw path does not exist: %s\n' "$_iso_prog" "$_p" >&2; exit 2; }
  if _iso_refuse_homeish "$_p" "$_r"; then exit 2; fi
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
_iso_caches=()
_iso_add_cache() {
  [ -n "${1:-}" ] || return 0
  _iso_cr="$(_iso_realpath "$1" 2>/dev/null || true)"
  [ -n "$_iso_cr" ] && [ -d "$_iso_cr" ] || return 0
  for _iso_have in "${_iso_caches[@]}"; do [ "$_iso_have" = "$_iso_cr" ] && return 0; done
  _iso_caches+=("$_iso_cr")
}
if [ -n "${CARGO_HOME:-}" ]; then
  _iso_add_cache "$CARGO_HOME/registry"
  _iso_add_cache "$CARGO_HOME/git"
fi
_iso_add_cache "${CARGO_TARGET_DIR:-}"
_iso_add_cache "${NPM_CONFIG_CACHE:-}"
if [ -z "${NPM_CONFIG_CACHE:-}" ] && command -v npm >/dev/null 2>&1; then
  _iso_npm_cache="$(npm config get cache 2>/dev/null || true)"
  [ -n "$_iso_npm_cache" ] && [ "$_iso_npm_cache" != "undefined" ] && _iso_add_cache "$_iso_npm_cache"
fi

# --- Tool paths to bind back read-only under each empty home ------------------
_iso_tool_rel=(
  .local/bin .local/lib .local/share/uv .nvm .cargo/bin .rustup .bun
  .npm-global .gitconfig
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
# Trap is registered BEFORE the mktemp so a leftover private dir is always
# cleaned (check-tmp-residue-registry requires trap-before-mktemp).
_iso_tmp=""
_iso_cleanup() {
  if [ -n "${_iso_tmp:-}" ] && [ -d "$_iso_tmp" ]; then
    case "$_iso_tmp" in
      */autopilot-iso-tmp-*) rm -rf -- "$_iso_tmp" 2>/dev/null || true ;;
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

# 1. Hide roots first (empty tmpfs over each).
for _h in "${_iso_hide_real[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done

# 2. Homes start empty: an empty tmpfs over each home directory.
for _h in "${_iso_homes[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done

# 3. Tool paths bound back read-only under the empty homes.
for (( _i = 0; _i < ${#_iso_home_bind_pairs[@]}; _i += 2 )); do
  _iso_args+=(--ro-bind "${_iso_home_bind_pairs[_i]}" "${_iso_home_bind_pairs[_i+1]}")
done

# 4. Writable: workdir, its git directories, compile caches, --rw.
_iso_args+=(--bind "$_iso_workdir" "$_iso_workdir")
for _g in "${_iso_git_dirs[@]}"; do
  _iso_args+=(--bind "$_g" "$_g")
done
for _c in "${_iso_caches[@]}"; do
  _iso_args+=(--bind "$_c" "$_c")
done
for _r in "${_iso_rw_real[@]}"; do
  _iso_args+=(--bind "$_r" "$_r")
done

# 5. Read-only extras.
for _r in "${_iso_ro_real[@]}"; do
  _iso_args+=(--ro-bind "$_r" "$_r")
done

# 6. TMPDIR outside /tmp: fresh empty directory at the same path.
if [ -n "${_iso_outside_tmpdir:-}" ]; then
  case "$_iso_outside_tmpdir" in
    /tmp|/tmp/*) ;;
    *) _iso_args+=(--tmpfs "$_iso_outside_tmpdir") ;;
  esac
fi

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
_iso_args+=(--chdir "$_iso_workdir")
_iso_args+=(--)

# --die-with-parent makes bwrap kill the command when this script dies, so
# children started inside do not outlive the outer run.
"${_iso_args[@]}" "$@"
exit $?
