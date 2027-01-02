#!/usr/bin/env bash
# isolated-run.sh — run a command inside a private bubblewrap namespace.
# Usage: scripts/isolated-run.sh [--workdir <path>] [--rw <abs-path>]... \
#          [--ro <abs-path>]... [--hide-root <abs-path>]... [--] <command...>
#
# Contract:
#   - exit code is the command's (128 + signal on signal death); stdio passes
#     through; network is shared; AUTOPILOT_ISOLATED=1 is set; DBUS/TMUX/
#     TMUX_PANE/TMUX_TMPDIR are unset. Nested calls exec directly only when
#     the private-/tmp marker token matches AND the PID namespace differs.
#   - Filesystem is a read-only bind of / except existing writable paths:
#     the workdir (default: nearest .git walking up from cwd, ignoring
#     core.worktree; else cwd), its git metadata, compile caches
#     ($CARGO_HOME or each home's .cargo registry/git, $CARGO_TARGET_DIR,
#     npm cache queried from /), bwrap minimal /dev with private /dev/shm,
#     private /tmp, and --rw. --ro adds read-only binds. --hide-root covers
#     with tmpfs first, then paths are restored.
#   - Git metadata is accepted only as a normal repo (.git is a real dir,
#     not a symlink, whose common dir is itself) or a linked worktree (.git
#     regular file naming <common>/worktrees/<single-name> whose inner
#     gitdir file points back at this workdir's .git); else exit 2. HEAD,
#     objects and refs must exist. The .git regular file, commondir and
#     worktrees/<name>/gitdir are read only when each is a regular file that
#     is not a symlink; only its first line, at most 4096 characters, is
#     read, and any other kind of file is refused exit 2 without opening it.
#   - A cache whose original path is under the workdir (compared with both
#     the user-supplied and the resolved workdir) is not mounted separately
#     and its symlinks are not followed; other symlinked caches bind both
#     real and original paths. A workdir, --rw path, --ro path, cache or git
#     dir whose normalized user path or resolved real path is at the root,
#     a home/ancestor, a login dir, or a home tool/config path (.local/bin,
#     .local/lib, .local/libexec/bats-core, .local/opt, .local/share/uv, .nvm, .cargo/bin, .rustup,
#     .bun, .npm-global, .gitconfig, config dirs, or .cargo except
#     registry/git) is refused exit 2; --ro still allows tool directories.
#   - Homes ($HOME and account-db home) start empty; only tool paths and
#     PATH-resolved node/npm/npx/git/cargo/python3 dirs are bound back RO.
#     --ro may expose other non-login paths under a home; --rw refuses home
#     paths outside the workdir. /run is emptied (resolv.conf target under
#     /run restored RO); TMUX_TMPDIR outside /tmp and
#     AUTOPILOT_ISO_TEST_HIDE_CHANNELS dirs are covered.
#   - /usr/bin/sg and /bin/sg (and the newgrp they link to) are covered: they cannot work here.
#   - Other seats' shared temp (a seat-tmp directory above TMPDIR or under /fast/*) and
#     other accounts' reachable homes under /home are covered; an explicit --ro/--rw wins.
#   - Private /tmp under $AUTOPILOT_ISO_TMP_PARENT, else $TMPDIR, else /tmp;
#     removed on exit (only that exact dir). Bad relative//../TMPDIR refuses
#     exit 2; TMPDIR inside /tmp is recreated there; outside TMPDIR gets an
#     empty tmpfs then restores over it; TMPDIR value is never changed.
#   - Initial cwd is cwd when under the workdir, else the workdir.
#   - Missing bwrap or namespace failure: one stderr line, exit 97; no
#     command: usage, exit 2.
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

# --- TMPDIR validation (before any directory is created) ---------------------
# A relative path, a path containing a `..` component, or the root itself
# would let the private /tmp parent escape the intended scratch area. Refuse
# with exit 2 before traps or mktemp run.
_iso_tmpdir_is_bad() {
  [ -n "${TMPDIR:-}" ] || return 1
  case "$TMPDIR" in
    /*) ;;
    *) return 0 ;;
  esac
  [ "$TMPDIR" = "/" ] && return 0
  [ -z "${TMPDIR//\//}" ] && return 0
  local _rest="$TMPDIR" _seg
  while [ -n "$_rest" ]; do
    _seg="${_rest%%/*}"
    [ "$_seg" = ".." ] && return 0
    case "$_rest" in
      */*) _rest="${_rest#*/}" ;;
      *) _rest="" ;;
    esac
  done
  return 1
}
if _iso_tmpdir_is_bad; then
  printf '%s: refusing TMPDIR %s: must be an absolute path other than / and must not contain a .. segment\n' \
    "$_iso_prog" "${TMPDIR:-}" >&2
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
  [ -n "${1:-}" ] || return 1
  [ -n "${2:-}" ] || return 1
  if [ "$1" = "$2" ]; then return 0; fi
  case "$1" in
    "$2"/*) return 0 ;;
  esac
  return 1
}
# Lexical absolute-path normalization (no symlink resolution).
_iso_lexical_norm() {
  local _in="${1:-}" _rest _seg _out="" _i
  local -a _parts=()
  case "$_in" in /*) ;; *) return 1 ;; esac
  _rest="${_in#/}"
  while [ -n "$_rest" ]; do
    _seg="${_rest%%/*}"
    case "$_rest" in
      */*) _rest="${_rest#*/}" ;;
      *) _rest="" ;;
    esac
    case "$_seg" in
      ''|.) ;;
      ..)
        [ "${#_parts[@]}" -gt 0 ] && _parts=("${_parts[@]:0:${#_parts[@]}-1}")
        ;;
      *) _parts+=("$_seg") ;;
    esac
  done
  for (( _i = 0; _i < ${#_parts[@]}; _i++ )); do
    _out+="/${_parts[_i]}"
  done
  printf '%s\n' "${_out:-/}"
}
# --- /etc/resolv.conf restore candidate --------------------------------------
# /run is covered whole, which breaks a resolv.conf symlink into /run. Only
# when /etc/resolv.conf resolves to an existing regular file under /run does
# this script bind that single file back read-only at its real path; a missing
# target, a non-regular target, or a target outside /run is left alone.
_iso_resolv_src=""
_iso_resolv_real="$(_iso_realpath /etc/resolv.conf 2>/dev/null || true)"
if [ -n "$_iso_resolv_real" ] && [ -f "$_iso_resolv_real" ] && [ ! -L "$_iso_resolv_real" ] \
  && _iso_under "$_iso_resolv_real" /run; then
  _iso_resolv_src="$_iso_resolv_real"
fi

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
  _iso_workdir_user="$_iso_workdir"
  _iso_workdir="$_iso_workdir_real"
else
  # Nearest .git walking up; core.worktree is deliberately ignored.
  _iso_dir="$_iso_workdir_pwd"
  _iso_workdir="$_iso_workdir_pwd"
  while :; do
    if [ -e "$_iso_dir/.git" ] || [ -L "$_iso_dir/.git" ]; then
      _iso_workdir="$_iso_dir"
      break
    fi
    [ "$_iso_dir" = "/" ] && break
    _iso_dir="${_iso_dir%/*}"
    [ -n "$_iso_dir" ] || _iso_dir="/"
  done
  _iso_workdir_user="$_iso_workdir"
fi
_iso_workdir_given_norm="$(_iso_lexical_norm "$_iso_workdir_user" 2>/dev/null || true)"
[ -n "$_iso_workdir_given_norm" ] || _iso_workdir_given_norm="$_iso_workdir_user"

# --- Home directories: $HOME and the account-database home -------------------
_iso_homes=()
_iso_homes_norm=()
_iso_home_alias_norm=()
_iso_home_alias_real=()
_iso_add_home() {
  [ -n "${1:-}" ] || return 0
  _iso_hr="$(_iso_realpath "$1" 2>/dev/null || true)"
  [ -n "$_iso_hr" ] && [ -d "$_iso_hr" ] || return 0
  _iso_hn="$(_iso_lexical_norm "$1" 2>/dev/null || true)"
  [ -n "$_iso_hn" ] || _iso_hn="$1"
  _iso_home_alias_norm+=("$_iso_hn")
  _iso_home_alias_real+=("$_iso_hr")
  _iso_dup=0
  for _iso_have in "${_iso_homes[@]}"; do [ "$_iso_have" = "$_iso_hr" ] && _iso_dup=1; done
  [ "$_iso_dup" -eq 0 ] && _iso_homes+=("$_iso_hr")
  _iso_dup=0
  for _iso_have in "${_iso_homes_norm[@]}"; do [ "$_iso_have" = "$_iso_hn" ] && _iso_dup=1; done
  if [ "$_iso_dup" -eq 0 ]; then
    _iso_homes_norm+=("$_iso_hn")
  fi
  return 0
}
_iso_add_home "${HOME:-}"
if command -v getent >/dev/null 2>&1; then
  _iso_db_home="$(getent passwd "$(id -un 2>/dev/null)" 2>/dev/null | cut -d: -f6 || true)"
  _iso_add_home "$_iso_db_home"
fi
if [ "${#_iso_homes[@]}" -eq 0 ]; then
  _iso_homes=("${HOME:-$_iso_workdir_pwd}")
  _iso_hn="$(_iso_lexical_norm "${HOME:-$_iso_workdir_pwd}" 2>/dev/null || true)"
  [ -n "$_iso_hn" ] || _iso_hn="${HOME:-$_iso_workdir_pwd}"
  _iso_homes_norm=("$_iso_hn")
  _iso_home_alias_norm+=("$_iso_hn")
  _iso_home_alias_real+=("${_iso_homes[0]}")
fi
# When $HOME is reached through a symlink, mount destinations use the
# resolved home and the inner HOME is set to it; otherwise HOME is untouched.
_iso_home_inside=""
if [ -n "${HOME:-}" ]; then
  _iso_home_real="$(_iso_realpath "$HOME" 2>/dev/null || true)"
  _iso_home_norm="$(_iso_lexical_norm "$HOME" 2>/dev/null || true)"
  if [ -n "$_iso_home_real" ] && [ -d "$_iso_home_real" ] \
    && [ -n "$_iso_home_norm" ] && [ "$_iso_home_real" != "$_iso_home_norm" ]; then
    _iso_home_inside="$_iso_home_real"
  fi
fi
# Rewrite a leading unresolved home path to its resolved path. Aliases whose
# normalized and resolved paths match are skipped so non-symlinked homes
# leave mount destinations unchanged.
_iso_resolve_home_prefix() {
  local _p="$1" _i _hn _hr _rel
  for (( _i = 0; _i < ${#_iso_home_alias_norm[@]}; _i++ )); do
    _hn="${_iso_home_alias_norm[_i]}"
    _hr="${_iso_home_alias_real[_i]}"
    [ -n "$_hn" ] && [ -n "$_hr" ] || continue
    [ "$_hn" != "$_hr" ] || continue
    if [ "$_p" = "$_hn" ]; then
      printf '%s\n' "$_hr"
      return 0
    fi
    case "$_p" in
      "$_hn"/*)
        _rel="${_p#"$_hn"/}"
        printf '%s/%s\n' "$_hr" "$_rel"
        return 0 ;;
    esac
  done
  printf '%s\n' "$_p"
}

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
  for _h in "${_iso_homes[@]}" "${_iso_homes_norm[@]}"; do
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
  for _h in "${_iso_homes[@]}" "${_iso_homes_norm[@]}"; do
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
# 0 when $1 is .cargo itself or any .cargo path other than registry/git, or
# equals/contains/sits inside a home's tool directories (.local/bin,
# .local/lib, .local/libexec/bats-core, .local/opt, .local/share/uv, .cargo/bin, .npm-global, .nvm,
# .rustup, .bun, .gitconfig) or a config directory. Used to keep writable
# binds away from them. With $2="allow_tools", tool directories (including
# .cargo/bin) are allowed, for --ro as before.
_iso_is_sensitive_home_dir() {
  local _p="${1:-}" _mode="${2:-}" _h _rel _base
  [ -n "$_p" ] || return 1
  _p="${_p%/}"
  [ -n "$_p" ] || _p="/"
  for _h in "${_iso_homes[@]}" "${_iso_homes_norm[@]}"; do
    case "$_p" in
      "$_h"/*) _rel="${_p#"$_h"/}" ;;
      *) continue ;;
    esac
    case "$_rel" in
      .cargo|.cargo/*)
        case "$_rel" in
          .cargo/registry|.cargo/registry/*|.cargo/git|.cargo/git/*) ;;
          .cargo/bin|.cargo/bin/*)
            [ "$_mode" = "allow_tools" ] || return 0
            ;;
          *) return 0 ;;
        esac
        ;;
    esac
    for _base in .local/bin .local/lib .local/libexec/bats-core .local/opt .local/share/uv .cargo/bin .npm-global .nvm \
      .rustup .bun .gitconfig tools/bats; do
      if _iso_under "$_p" "$_h/$_base" || _iso_under "$_h/$_base" "$_p"; then
        [ "$_mode" = "allow_tools" ] || return 0
      fi
    done
    for _base in .claude .codex .config .ssh .aws .gnupg .kube .docker .mozilla .thunderbird .terraform.d; do
      if _iso_under "$_p" "$_h/$_base" || _iso_under "$_h/$_base" "$_p"; then
        return 0
      fi
    done
  done
  return 1
}
# Shared rejection for --workdir, --rw, --ro and caches. Checks BOTH the
# lexically normalized user-supplied path (absolute, no symlink following)
# and the resolved real path; if either is login/homeish or sensitive
# (tool/.cargo/config) refuse. $1 label, $2 user path, $3 real path, $4=ro
# keeps tool directories allowed for --ro.
_iso_refuse_path() {
  local _label="$1" _user="$2" _real="${3:-}" _mode="${4:-}" _norm _p
  _norm="$(_iso_lexical_norm "$_user" 2>/dev/null || true)"
  [ -n "$_norm" ] || _norm="$_user"
  for _p in "$_norm" "$_real"; do
    [ -n "$_p" ] || continue
    if _iso_is_homeish "$_p"; then
      printf '%s: refusing %s %s: %s is the root, the home directory, an ancestor of it, or a known login directory\n' \
        "$_iso_prog" "$_label" "$_user" "$_p" >&2
      return 0
    fi
    if [ "$_mode" = "ro" ]; then
      if _iso_is_sensitive_home_dir "$_p" allow_tools; then
        printf '%s: refusing %s %s: %s is a tool, .cargo, or config directory that must stay read-only\n' \
          "$_iso_prog" "$_label" "$_user" "$_p" >&2
        return 0
      fi
    elif _iso_is_sensitive_home_dir "$_p"; then
      printf '%s: refusing %s %s: %s is a tool, .cargo, or config directory that must stay read-only\n' \
        "$_iso_prog" "$_label" "$_user" "$_p" >&2
      return 0
    fi
  done
  return 1
}
# Workdir: a home itself, an ancestor of one, the root, login-adjacent, or a
# tool/config directory would re-expose sensitive material writable — refuse
# before anything runs.
if _iso_refuse_path workdir "$_iso_workdir_user" "$_iso_workdir"; then exit 2; fi

# --- Git metadata directories: only a normal repo or a linked worktree ------
_iso_git_dirs=()
_iso_common=""
_iso_git_gitfile="$_iso_workdir/.git"
_iso_git_refuse() {
  printf '%s: refusing git metadata in %s: %s\n' "$_iso_prog" "$_iso_workdir" "$1" >&2
  exit 2
}
# First line (at most 4096 chars) of a regular file that is not a symlink.
# Any other kind (missing, symlink, FIFO, device, directory) returns 1
# without opening it, so a FIFO cannot block and a device cannot be read.
_iso_read_first_line() {
  local _f="$1" _line=""
  [ -f "$_f" ] && [ ! -L "$_f" ] || return 1
  IFS= read -r -n 4096 _line < "$_f" 2>/dev/null || true
  _line="${_line%$'\r'}"
  printf '%s\n' "$_line"
}
_iso_read_gitdir_line() {
  local _line
  _line="$(_iso_read_first_line "$1")" || return 1
  case "$_line" in
    'gitdir: '*) _line="${_line#gitdir: }" ;;
    'gitdir:'*) _line="${_line#gitdir:}"; _line="${_line# }" ;;
    *) return 1 ;;
  esac
  [ -n "$_line" ] || return 1
  printf '%s\n' "$_line"
}
_iso_read_gitdir_path() {
  local _line
  _line="$(_iso_read_first_line "$1")" || return 1
  case "$_line" in 'gitdir: '*) _line="${_line#gitdir: }" ;; esac
  [ -n "$_line" ] || return 1
  printf '%s\n' "$_line"
}
if [ -L "$_iso_git_gitfile" ]; then
  _iso_git_refuse ".git is a symlink (not a real directory or regular file): $_iso_git_gitfile"
elif [ -d "$_iso_git_gitfile" ]; then
  _iso_gitdir_real="$(_iso_realpath "$_iso_git_gitfile" 2>/dev/null || true)"
  [ -n "$_iso_gitdir_real" ] || _iso_git_refuse ".git is not a real directory: $_iso_git_gitfile"
  _iso_commondir_real="$_iso_gitdir_real"
  if [ -e "$_iso_gitdir_real/commondir" ] || [ -L "$_iso_gitdir_real/commondir" ]; then
    _iso_cdline="$(_iso_read_first_line "$_iso_gitdir_real/commondir")" \
      || _iso_git_refuse "commondir is not a regular non-symlink file: $_iso_gitdir_real/commondir"
    case "$_iso_cdline" in
      '') _iso_git_refuse "commondir is empty: $_iso_gitdir_real/commondir" ;;
      /*) _iso_cd_cand="$_iso_cdline" ;;
      *) _iso_cd_cand="$_iso_gitdir_real/$_iso_cdline" ;;
    esac
    _iso_cd_real="$(_iso_realpath "$_iso_cd_cand" 2>/dev/null || true)"
    [ -n "$_iso_cd_real" ] && [ "$_iso_cd_real" = "$_iso_gitdir_real" ] \
      || _iso_git_refuse "git-common-dir is not itself"
  fi
elif [ -f "$_iso_git_gitfile" ] && [ ! -L "$_iso_git_gitfile" ]; then
  _iso_wt_raw="$(_iso_read_gitdir_line "$_iso_git_gitfile" 2>/dev/null || true)"
  [ -n "$_iso_wt_raw" ] || _iso_git_refuse ".git file is not a gitdir pointer: $_iso_git_gitfile"
  case "$_iso_wt_raw" in
    /*) _iso_wt_path="$_iso_wt_raw" ;;
    *) _iso_wt_path="$_iso_workdir/$_iso_wt_raw" ;;
  esac
  _iso_gitdir_real="$(_iso_realpath "$_iso_wt_path" 2>/dev/null || true)"
  [ -n "$_iso_gitdir_real" ] && [ -d "$_iso_gitdir_real" ] \
    || _iso_git_refuse ".git worktree pointer is not an existing directory: $_iso_git_gitfile"
  _iso_wt_name="${_iso_gitdir_real##*/}"
  _iso_wt_parent="${_iso_gitdir_real%/*}"
  [ "${_iso_wt_parent##*/}" = "worktrees" ] && [ -n "$_iso_wt_name" ] \
    && [ "$_iso_wt_name" != "." ] && [ "$_iso_wt_name" != ".." ] \
    || _iso_git_refuse ".git worktree pointer is not <common>/worktrees/<single-name>"
  _iso_commondir_real="${_iso_wt_parent%/*}"
  _iso_back_raw="$(_iso_read_gitdir_path "$_iso_gitdir_real/gitdir" 2>/dev/null || true)"
  [ -n "$_iso_back_raw" ] || _iso_git_refuse "worktree gitdir file is missing, unreadable, or not a regular non-symlink file: $_iso_git_gitfile"
  case "$_iso_back_raw" in
    /*) _iso_back_path="$_iso_back_raw" ;;
    *) _iso_back_path="$_iso_gitdir_real/$_iso_back_raw" ;;
  esac
  _iso_back_real="$(_iso_realpath "$_iso_back_path" 2>/dev/null || true)"
  _iso_back_expect="$(_iso_realpath "$_iso_git_gitfile" 2>/dev/null || true)"
  [ -n "$_iso_back_real" ] && [ "$_iso_back_real" = "$_iso_back_expect" ] \
    || _iso_git_refuse "worktree gitdir does not point back to this workdir's .git"
elif [ -e "$_iso_git_gitfile" ]; then
  _iso_git_refuse ".git is neither a directory nor a regular file: $_iso_git_gitfile"
fi
if [ -n "${_iso_gitdir_real:-}" ]; then
  [ -f "$_iso_gitdir_real/HEAD" ] \
    || _iso_git_refuse "git-dir is not a real git directory (missing HEAD)"
  [ -n "$_iso_commondir_real" ] && [ -d "$_iso_commondir_real/objects" ] \
    && [ -d "$_iso_commondir_real/refs" ] \
    || _iso_git_refuse "git-common-dir is not a real git directory (missing objects or refs)"
  _iso_common="$_iso_commondir_real"
  for _iso_g in "$_iso_gitdir_real" "$_iso_commondir_real"; do
    if _iso_refuse_homeish "$_iso_git_gitfile" "$_iso_g"; then exit 2; fi
    if _iso_is_sensitive_home_dir "$_iso_g"; then
      printf '%s: refusing git metadata in %s: lies in a home tool, .cargo, or config directory\n' \
        "$_iso_prog" "$_iso_git_gitfile" >&2
      exit 2
    fi
    _iso_dup=0
    for _iso_have in "${_iso_git_dirs[@]}"; do [ "$_iso_have" = "$_iso_g" ] && _iso_dup=1; done
    [ "$_iso_dup" -eq 0 ] && _iso_git_dirs+=("$_iso_g")
  done
fi

# --- Validate --ro/--rw: absolute, existing, not home/login/tool-adjacent ---
_iso_rw_real=() _iso_ro_real=()
for _p in "${_iso_rw[@]}"; do
  case "$_p" in /*) ;; *) printf '%s: --rw must be an absolute path: %s\n' "$_iso_prog" "$_p" >&2; exit 2 ;; esac
  _r="$(_iso_realpath "$_p" 2>/dev/null || true)"
  [ -n "$_r" ] && [ -e "$_r" ] || { printf '%s: --rw path does not exist: %s\n' "$_iso_prog" "$_p" >&2; exit 2; }
  if _iso_refuse_path --rw "$_p" "$_r"; then exit 2; fi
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
  if _iso_refuse_path --ro "$_p" "$_r" ro; then exit 2; fi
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

# --- Host service channels ----------------------------------------------------
# A read-only bind still allows connecting to host sockets, so service
# directories (and the directory holding the docker socket) are covered with
# an empty tmpfs inside: existing only. The test seam appends directories.
_iso_hide_channels=()
_iso_add_channel_dir() {
  local _p="$1" _r
  [ -n "$_p" ] || return 0
  _r="$(_iso_realpath "$_p" 2>/dev/null || true)"
  [ -n "$_r" ] && [ -d "$_r" ] || return 0
  _iso_is_homeish "$_r" && return 0
  for _iso_have in "${_iso_hide_channels[@]}"; do [ "$_iso_have" = "$_r" ] && return 0; done
  _iso_hide_channels+=("$_r")
}
if [ -e /run/fleet ] || [ -e /run/dbus ] || [ -e /run/docker.sock ] || [ -e /var/run/docker.sock ]; then
  if [ -d /var/run ]; then
    _iso_vr_real="$(_iso_realpath /var/run 2>/dev/null || true)"
    _iso_r_real="$(_iso_realpath /run 2>/dev/null || true)"
    [ "$_iso_vr_real" = "$_iso_r_real" ] || _iso_add_channel_dir /var/run
  fi
fi
if [ -n "${TMUX_TMPDIR:-}" ]; then
  _iso_tmux_real="$(_iso_realpath "$TMUX_TMPDIR" 2>/dev/null || true)"
  if [ -n "$_iso_tmux_real" ] && [ -d "$_iso_tmux_real" ]; then
    case "$_iso_tmux_real" in
      /tmp|/tmp/*) ;;
      *) _iso_add_channel_dir "$_iso_tmux_real" ;;
    esac
  fi
fi
# Other seats' and other accounts' files. A read-only bind of / would show the shared
# seat-tmp directory of every seat, and any readable home of another account. Both are
# covered here; the homes, workdir, TMPDIR, --rw and --ro are mounted again afterwards, so
# unlike a service directory a cover may sit above one of the homes.
_iso_add_cover_dir() {
  local _r _have
  _r="$(_iso_realpath "$1" 2>/dev/null || true)"
  case "$_r" in ""|/|/tmp|/tmp/*) return 0 ;; esac
  # Search permission alone is enough to reach a file whose name is known.
  [ -d "$_r" ] && { [ -r "$_r" ] || [ -x "$_r" ]; } || return 0
  for _have in "${_iso_homes[@]}" "${_iso_hide_channels[@]}"; do [ "$_have" = "$_r" ] && return 0; done
  _iso_hide_channels+=("$_r")
}
if [ -n "${TMPDIR:-}" ]; then
  case "$TMPDIR" in
    */seat-tmp/*) _iso_add_cover_dir "${TMPDIR%%/seat-tmp/*}/seat-tmp" ;;
  esac
fi
for _h in /fast/*/seat-tmp; do _iso_add_cover_dir "$_h"; done
for _h in "${AUTOPILOT_ISO_TEST_HOMES_DIR:-/home}"/*; do
  # A link under /home may name a system directory such as an SDK: only real directories are homes.
  [ -L "$_h" ] || _iso_add_cover_dir "$_h"
done
# Fleet socket covers. /tmp is already a private tmpfs inside this namespace, so a
# path under /tmp needs no extra mount (and must not be mounted onto the private tmp).
# Elsewhere: the parent directory only when it is named tmux-<uid>; otherwise only the
# socket file. Relative paths and missing paths are ignored. Empty fleet values add nothing.
_iso_fleet_files=()
_iso_fleet_skip_tmp() {
  case "$1" in
    /tmp|/tmp/*) return 0 ;;
  esac
  return 1
}
_iso_fleet_blocked_dir() {
  local _q="$1" _h
  [ "$_q" = "/" ] || [ "$_q" = "/tmp" ] && return 0
  [ -n "${_iso_home_real:-}" ] && [ "$_q" = "$_iso_home_real" ] && return 0
  [ -n "${_iso_workdir:-}" ] && [ "$_q" = "$_iso_workdir" ] && return 0
  return 1
}
_iso_fleet_sock="${FLEET_TMUX:-}"
_iso_fleet_sock="${_iso_fleet_sock%%,*}"
case "$_iso_fleet_sock" in
  /*) ;;
  *) _iso_fleet_sock="" ;;
esac
if [ -n "$_iso_fleet_sock" ]; then
  _iso_fleet_parent="${_iso_fleet_sock%/*}"
  [ -n "$_iso_fleet_parent" ] || _iso_fleet_parent="/"
  _iso_fleet_real="$(_iso_realpath "$_iso_fleet_parent" 2>/dev/null || true)"
  if [ "${_iso_fleet_parent##*/}" = "tmux-$(id -u)" ] && [ -d "$_iso_fleet_parent" ] \
      && ! _iso_fleet_skip_tmp "$_iso_fleet_parent" \
      && { [ -z "$_iso_fleet_real" ] || ! _iso_fleet_blocked_dir "$_iso_fleet_real"; } \
      && ! _iso_fleet_blocked_dir "$_iso_fleet_parent"; then
    _iso_add_channel_dir "$_iso_fleet_parent"
  elif [ -e "$_iso_fleet_sock" ] && [ ! -d "$_iso_fleet_sock" ] && ! _iso_fleet_skip_tmp "$_iso_fleet_sock"; then
    _iso_fleet_files+=("$_iso_fleet_sock")
  fi
fi
_iso_fleet_ttd="${FLEET_TMUX_TMPDIR:-}"
case "$_iso_fleet_ttd" in
  /*) ;;
  *) _iso_fleet_ttd="" ;;
esac
if [ -n "$_iso_fleet_ttd" ]; then
  _iso_fleet_uid="${_iso_fleet_ttd%/}/tmux-$(id -u)"
  if [ -d "$_iso_fleet_uid" ] && ! _iso_fleet_skip_tmp "$_iso_fleet_uid"; then
    _iso_fleet_real="$(_iso_realpath "$_iso_fleet_uid" 2>/dev/null || true)"
    if { [ -z "$_iso_fleet_real" ] || ! _iso_fleet_blocked_dir "$_iso_fleet_real"; } \
        && ! _iso_fleet_blocked_dir "$_iso_fleet_uid"; then
      _iso_add_channel_dir "$_iso_fleet_uid"
    fi
  fi
fi
unset _iso_fleet_sock _iso_fleet_parent _iso_fleet_real _iso_fleet_ttd _iso_fleet_uid
if [ -n "${AUTOPILOT_ISO_TEST_HIDE_CHANNELS:-}" ]; then
  IFS=: read -ra _iso_test_channels <<< "$AUTOPILOT_ISO_TEST_HIDE_CHANNELS"
  for _p in "${_iso_test_channels[@]}"; do
    [ -n "$_p" ] && _iso_add_channel_dir "$_p"
  done
  unset _iso_test_channels
fi

# --- Writable compile caches (existing only) ----------------------------------
# (source, destination) pairs; under-workdir originals are skipped without
# following symlinks. Dedup is on the pair, not the source alone.
_iso_caches=()
_iso_add_cache() {
  # $1: original path as supplied (may be a symlink).
  [ -n "${1:-}" ] || return 0
  _iso_cache_orig="${1%/}"
  [ -n "$_iso_cache_orig" ] || _iso_cache_orig="$1"
  case "$_iso_cache_orig" in
    /*) _iso_cache_norm="$(_iso_lexical_norm "$_iso_cache_orig" 2>/dev/null || true)" ;;
    *) _iso_cache_norm="$(_iso_lexical_norm "$_iso_workdir_pwd/$_iso_cache_orig" 2>/dev/null || true)" ;;
  esac
  if [ -n "$_iso_cache_norm" ] && { _iso_under "$_iso_cache_norm" "$_iso_workdir" || _iso_under "$_iso_cache_norm" "$_iso_workdir_given_norm"; }; then
    return 0
  fi
  _iso_cr="$(_iso_realpath "$1" 2>/dev/null || true)"
  [ -n "$_iso_cr" ] && [ -d "$_iso_cr" ] || return 0
  if _iso_refuse_path cache "${_iso_cache_norm:-$1}" "$_iso_cr"; then exit 2; fi
  _iso_cache_dst="$(_iso_resolve_home_prefix "$1")"
  for _iso_dst in "$_iso_cr" "$_iso_cache_dst"; do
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
  # Query from / so a .npmrc in the workdir (which an earlier command could
  # have written) cannot redirect the writable cache mount.
  _iso_npm_cache="$( ( cd / && npm config get cache 2>/dev/null ) || true )"
  [ -n "$_iso_npm_cache" ] && [ "$_iso_npm_cache" != "undefined" ] && _iso_add_cache "$_iso_npm_cache"
fi

# --- Tool paths to bind back read-only under each empty home ------------------
_iso_tool_rel=(
  .local/bin .local/lib .local/libexec/bats-core .local/opt .local/share/uv .nvm .cargo/bin .rustup .bun
  .npm-global .gitconfig tools/bats
)
# Resolves a home-relative tool entry (a real path, or the real target of a
# symlink). Appends [src dest] pairs to _iso_home_bind pairs when the entry
# exists in that home. A symlink whose real target lies outside the home
# contributes the target itself (bound at the same home-relative dest).
_iso_home_bind_pairs=()
# A path whose symlink chain resolves to something that does not exist must
# be skipped, or bwrap fails the whole namespace on a missing bind source.
_iso_exists_resolved() {
  [ -n "${1:-}" ] || return 1
  [ -e "$1" ] || return 1
  return 0
}
for _h in "${_iso_homes[@]}"; do
  for _rel in "${_iso_tool_rel[@]}"; do
    _src="$_h/$_rel"
    _iso_exists_resolved "$_src" || continue
    _dst="$_h/$_rel"
    if [ -L "$_src" ]; then
      _tgt="$(_iso_realpath "$_src" 2>/dev/null || true)"
      _iso_exists_resolved "$_tgt" || continue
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
  _iso_exists_resolved "$_tool_real" || continue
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
# Before deleting the private /tmp, restore write permission on its
# directories (never following symlinks and never leaving that tree), so a
# read-only directory created by the inner command cannot block cleanup.
_iso_chmod_tree() {
  local _dir="$1" _entry
  [ -d "$_dir" ] || return 0
  [ -L "$_dir" ] && return 0
  chmod u+rwx -- "$_dir" 2>/dev/null || true
  for _entry in "$_dir"/* "$_dir"/.[!.]* "$_dir"/..?*; do
    [ -L "$_entry" ] && continue
    [ -d "$_entry" ] || continue
    _iso_chmod_tree "$_entry"
  done
  return 0
}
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
        _iso_chmod_tree "$_iso_tmp"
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
    --die-with-parent --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm -- true >/dev/null 2>&1; then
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
  --dev /dev
  --proc /proc
  --tmpfs /dev/shm
  --bind "$_iso_tmp" /tmp
)
if [ -d /run ]; then
  _iso_args+=(--tmpfs /run)
fi

# 1. Cover first: hide roots, host service channels, the empty homes, and —
# before anything is restored — a TMPDIR outside /tmp, so a workdir, git
# directory, cache, --ro or --rw under it is put back on top of the empty
# directory.
for _h in "${_iso_hide_real[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done
for _h in "${_iso_hide_channels[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done
for _h in "${_iso_fleet_files[@]+"${_iso_fleet_files[@]}"}"; do
  _iso_args+=(--ro-bind /dev/null "$_h")
done
for _h in "${_iso_homes[@]}"; do
  _iso_args+=(--tmpfs "$_h")
done
# sg cannot change groups inside the user namespace ("setgid() failed"); covered, callers that
# look for it as a regular file take their "no sg" path. It is often a symlink to newgrp; only a file of either name is covered.
for _h in /usr/bin/sg /bin/sg; do
  [ -f "$_h" ] && _h="$(_iso_realpath "$_h")" || continue
  # A multicall binary (busybox) also serves sh: never cover that.
  case "${_h##*/}" in sg|newgrp) _iso_args+=(--ro-bind /dev/null "$_h") ;; esac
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

# 4. Read-only extras: --ro paths. A single FILE is bound at its real path;
#    its parent directories may not exist yet inside the namespace (a probe
#    script under a covered TMPDIR or an empty home), so they are created
#    first — the same mechanism as the /etc/resolv.conf restore below. Only
#    the file's own parents are created, never its siblings. A directory that
#    is already a mount target is never re-created on top of its mount: a
#    --dir there would sit on top of (or clobber) the mounted home, tmpfs or
#    private /tmp instead of leaving the mount as installed above.
#    Mount targets already in the stack by the time this loop runs:
_iso_mount_targets=("/tmp" "/dev" "/proc")
[ -e /dev/shm ] && _iso_mount_targets+=("/dev/shm")
if [ -d /run ]; then
  _iso_mount_targets+=("/run")
fi
for _iso_t in "${_iso_hide_real[@]}"; do
  _iso_mount_targets+=("$_iso_t")
done
for _iso_t in "${_iso_hide_channels[@]}"; do
  _iso_mount_targets+=("$_iso_t")
done
for _iso_t in "${_iso_homes[@]}"; do
  _iso_mount_targets+=("$_iso_t")
done
if [ -n "${_iso_outside_tmpdir:-}" ]; then
  case "$_iso_outside_tmpdir" in
    /tmp|/tmp/*) ;;
    *) _iso_mount_targets+=("$_iso_outside_tmpdir") ;;
  esac
fi
for (( _iso_mi = 0; _iso_mi < ${#_iso_home_bind_pairs[@]}; _iso_mi += 2 )); do
  _iso_mount_targets+=("${_iso_home_bind_pairs[_iso_mi+1]}")
done
_iso_mount_targets+=("$_iso_workdir")
for _iso_t in "${_iso_git_dirs[@]}"; do
  _iso_mount_targets+=("$_iso_t")
done
for (( _iso_ci = 0; _iso_ci < ${#_iso_caches[@]}; _iso_ci += 2 )); do
  _iso_mount_targets+=("${_iso_caches[_iso_ci+1]}")
done
for _iso_t in "${_iso_rw_real[@]}"; do
  _iso_mount_targets+=("$_iso_t")
done
for _r in "${_iso_ro_real[@]}"; do
  if [ -f "$_r" ] && [ ! -L "$_r" ]; then
    _iso_d="${_r%/*}"
    _iso_ro_dirs=()
    while [ -n "$_iso_d" ] && [ "$_iso_d" != "/" ]; do
      _iso_ro_dirs=("$_iso_d" "${_iso_ro_dirs[@]}")
      _iso_d="${_iso_d%/*}"
    done
    for _iso_d in "${_iso_ro_dirs[@]}"; do
      _iso_have=0
      for _iso_t in "${_iso_mount_targets[@]}"; do
        if [ "$_iso_t" = "$_iso_d" ]; then
          _iso_have=1
          break
        fi
      done
      if [ "$_iso_have" -eq 0 ]; then
        _iso_args+=(--dir "$_iso_d")
        _iso_mount_targets+=("$_iso_d")
      fi
    done
  fi
  _iso_args+=(--ro-bind "$_r" "$_r")
done
if [ -n "${_iso_resolv_src:-}" ]; then
  # Recreate only the parents of the real resolv.conf target under the empty
  # /run, then bind that single file read-only at its real path.
  _iso_resolv_dir="${_iso_resolv_src%/*}"
  _iso_resolv_dirs=()
  _iso_d="$_iso_resolv_dir"
  while [ -n "$_iso_d" ] && [ "$_iso_d" != "/run" ] && [ "$_iso_d" != "/" ]; do
    case "$_iso_d" in
      /run/*) ;;
      *) break ;;
    esac
    _iso_resolv_dirs=("$_iso_d" "${_iso_resolv_dirs[@]}")
    _iso_d="${_iso_d%/*}"
  done
  for _iso_d in "${_iso_resolv_dirs[@]}"; do
    _iso_args+=(--dir "$_iso_d")
  done
  _iso_args+=(--ro-bind "$_iso_resolv_src" "$_iso_resolv_src")
fi

_iso_args+=(
  --unsetenv DBUS_SESSION_BUS_ADDRESS
  --unsetenv TMUX
  --unsetenv TMUX_PANE
  --unsetenv TMUX_TMPDIR
)
if [ -n "${FLEET_TMUX+x}${FLEET_TMUX_TMPDIR+x}${FLEET_TMUX_SANDBOX+x}" ]; then
  _iso_args+=(
    --unsetenv FLEET_TMUX
    --unsetenv FLEET_TMUX_TMPDIR
    --unsetenv FLEET_TMUX_SANDBOX
  )
fi
_iso_args+=(
  --setenv AUTOPILOT_ISOLATED 1
  --setenv AUTOPILOT_ISO_MARKER "/tmp/${_iso_marker_file##*/}"
  --setenv AUTOPILOT_ISO_TOKEN "$_iso_token"
  --setenv AUTOPILOT_ISO_OUTER_PIDNS "$_iso_outer_pidns"
)
if [ -n "${_iso_home_inside:-}" ]; then
  _iso_args+=(--setenv HOME "$_iso_home_inside")
fi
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
  ( trap - INT; exec "${_iso_args[@]}" "$@" ) <&9 9<&- &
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
