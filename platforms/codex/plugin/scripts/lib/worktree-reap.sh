#!/usr/bin/env bash
# worktree-reap.sh — sourced lib for dispatch-hetero worktree teardown seam.
#
# Provides: reap_worktree, reap_worktree_minimal,
#           _wt_is_live, _wt_validate_path
#           _wt_read_schema2_marker (marker grammar), _wt_record_retention (R1 keep record)
#
# The canonical automatic reaper is `repo-residue-sweep.js reap --auto --yes`; its marker
# grammar mirrors _wt_read_schema2_marker (parity pinned by hooks/tests/repo-residue-auto.test.sh).
# The former rail-local `dispatch-hetero.sh --gc` / stale_reaper_age_days path was removed at 3.0.0.
#
# Contract (locked by project/plans/_archive/2026/07/2026-07-09-worktree-teardown-seam.md):
#   - reap_worktree NEVER runs git branch -D (abort trap is sole site)
#   - liveness = flock -n on $WT/.autopilot-worktree.lock (no pid checks)
#   - fail-open on teardown_hook error/timeout
#
# Test seam: WT_RM — if set, invoked as `"$WT_RM" worktree remove --force "$wt"`
# instead of `git worktree remove --force "$wt"`.
#
# shellcheck shell=bash

# --- internals ----------------------------------------------------------------

# _wt_git_worktree_remove <path>
# Capture stderr+status of worktree remove. Uses WT_RM test seam when set.
_wt_git_worktree_remove() {
  local wt="$1"
  local out rc
  if [ -n "${WT_RM:-}" ]; then
    out=$("$WT_RM" worktree remove --force "$wt" 2>&1); rc=$?
  else
    out=$(git worktree remove --force "$wt" 2>&1); rc=$?
  fi
  printf '%s' "$out"
  return "$rc"
}

# Drop a temp-registry outer dir: only when it is empty, or holds just
# .tmp-owner.json (rm -f + rmdir, never -rf). Anything else is kept.
_wt_tmp_registry_cleanup_dir() {
  local _outer="${1:-}"
  [ -n "$_outer" ] || return 0
  [ -d "$_outer" ] || return 0
  if [ -n "$(find "$_outer" -mindepth 1 -maxdepth 1 ! -name '.tmp-owner.json' -print -quit 2>/dev/null)" ]; then
    return 0
  fi
  [ -f "$_outer/.tmp-owner.json" ] && rm -f -- "$_outer/.tmp-owner.json"
  rmdir "$_outer" 2>/dev/null || true
}

# _wt_tmp_owner_marker_matches <marker> <outer-name> <inner-name> [pid] [task]
# 0 only when the marker is JSON written by a registration for this outer: a
# marker carrying name/child must say <outer-name>/<inner-name>; one without
# them (tmp-owner.py as shipped) needs [pid]. When [pid] is given the marker's
# pid must also equal it (registration passes the dispatcher's $$), which
# proves this invocation — not a racing process — created the outer. When
# [task] is given the marker's task must also equal it. Unparsable,
# missing-field, or mismatched markers never match.
_wt_tmp_owner_marker_matches() {
  local marker="${1:-}" outer_name="${2:-}" inner_name="${3:-}" pid="${4:-}" task="${5:-}"
  [ -n "$marker" ] && [ -n "$outer_name" ] && [ -n "$inner_name" ] || return 1
  [ -f "$marker" ] && [ ! -L "$marker" ] || return 1
  node -e '
    const fs = require("fs");
    let m;
    try { m = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch { process.exit(1); }
    if (!m || typeof m !== "object" || Array.isArray(m)) process.exit(1);
    // The shipped tmp-owner.py records no name/child: such a marker is proved by the pid alone,
    // so the pid is then required. A marker that does carry them must match.
    if (m.name === undefined && m.child === undefined) {
      if (!process.argv[4]) process.exit(1);
    } else if (m.name !== process.argv[2] || m.child !== process.argv[3]) process.exit(1);
    if (process.argv.length > 4 && process.argv[4] !== "") {
      if (String(m.pid) !== process.argv[4]) process.exit(1);
    }
    if (process.argv.length > 5 && process.argv[5] !== "") {
      if (String(m.task ?? "") !== process.argv[5]) process.exit(1);
    }
    process.exit(0);
  ' "$marker" "$outer_name" "$inner_name" "$pid" "$task" >/dev/null 2>&1
}

# Drop a temp-registry outer dir after its inner worktree is gone. Only an
# outer this registry actually created may go: it must hold .tmp-owner.json
# whose recorded name/child match this outer/inner pair, and its directory
# name must equal the inner worktree's name (the registry tool builds
# root/<name>/<name>). A parent holding an unrelated .tmp-owner.json — even
# one under a same-shaped name — is never touched; the keep is logged.
# _wt_tmp_registry_cleanup_outer <inner> [expected-pid] [expected-task]
# When the caller knows the registration that created the outer (the
# dispatching process, via its $$ / fleet task, or the WT_TMP_OWNER_PID /
# WT_TMP_OWNER_TASK globals carried across the detached-child boundary),
# that identity is verified too: a marker with the right name/child but a
# different pid/task belongs to another registration and is kept. Callers
# with no registration identity (an external reaper of an old worktree)
# keep the outer because ownership cannot be proved.
_wt_tmp_registry_cleanup_outer() {
  [ -n "${1:-}" ] || return 0
  local _outer="$(dirname "$1")"
  local _expected_pid="${2:-${WT_TMP_OWNER_PID:-}}"
  local _expected_task="${3:-${WT_TMP_OWNER_TASK:-}}"
  [ -d "$_outer" ] || return 0
  [ -n "$_expected_pid" ] || return 0
  [ -f "$_outer/.tmp-owner.json" ] || return 0
  [ "$(basename "$_outer")" = "$(basename "$1")" ] || return 0
  if ! _wt_tmp_owner_marker_matches "$_outer/.tmp-owner.json" "$(basename "$_outer")" "$(basename "$1")" "$_expected_pid" "$_expected_task"; then
    printf '留著：%s 原因：tmp-owner marker does not prove this registration (name/child/pid/task mismatch)\n' "$_outer" >&2
    return 0
  fi
  _wt_tmp_registry_cleanup_dir "$_outer"
}

# _wt_read_marker_created_at <marker-file>
# Prints created_at epoch or empty on failure.
_wt_read_marker_created_at() {
  local marker="$1" val=""
  [ -f "$marker" ] || return 1
  val="$(grep -E '^created_at=' "$marker" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '[:space:]')"
  [[ "$val" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$val"
  return 0
}

# _wt_has_control_chars <string> → 0 if has control chars
_wt_has_control_chars() {
  case "$1" in
    *[[:cntrl:]]*) return 0 ;;
    *) return 1 ;;
  esac
}

# shellcheck source=json-emit.sh
. "$(dirname "${BASH_SOURCE[0]}")/json-emit.sh"

# _wt_json_escape <string> — Class A flatten then shared RFC escape (flatten stays VISIBLE).
_wt_json_escape() {
  json_escape "$(printf '%s' "$1" | tr '\n' ' ')"
}

# _wt_resolve_repo_root
# Prefer git top-level of $PWD; fall back to $PWD.
_wt_resolve_repo_root() {
  local root
  root="$(git rev-parse --show-toplevel 2>/dev/null)" || root=""
  if [ -z "$root" ]; then
    root="$(pwd -P 2>/dev/null || pwd)"
  fi
  printf '%s' "$root"
}

# --- _wt_validate_path --------------------------------------------------------
# Validate teardown_hook path: realpath-resolve inside repo root, regular file,
# executable. Prints absolute path on success (stdout); returns 0.
# On failure: warning on stderr, return 1 (fail-open caller skips hook).
# $1 = hook path (may be relative); $2 = optional repo root (default: git toplevel).
_wt_validate_path() {
  local hook="$1"
  local repo_root="${2:-}"
  local abs hook_real root_real

  if [ -z "$hook" ]; then
    return 1
  fi
  if _wt_has_control_chars "$hook"; then
    printf 'WARN: teardown_hook path contains control characters; skipping hook\n' >&2
    return 1
  fi

  if [ -z "$repo_root" ]; then
    repo_root="$(_wt_resolve_repo_root)"
  fi

  # Resolve relative hooks against the consuming repo root.
  case "$hook" in
    /*) abs="$hook" ;;
    *) abs="$repo_root/$hook" ;;
  esac

  if ! hook_real="$(realpath -e "$abs" 2>/dev/null)"; then
    printf 'WARN: teardown_hook not resolvable (missing?): %s; skipping hook\n' "$hook" >&2
    return 1
  fi
  if ! root_real="$(realpath -e "$repo_root" 2>/dev/null)"; then
    printf 'WARN: cannot realpath repo root %s; skipping hook\n' "$repo_root" >&2
    return 1
  fi

  # Must be inside repo root (prefix check on resolved paths). No outside-repo override.
  case "$hook_real" in
    "$root_real"|"$root_real"/*) ;;
    *)
      printf 'WARN: teardown_hook %s resolves outside repo root %s; skipping hook\n' \
        "$hook_real" "$root_real" >&2
      return 1
      ;;
  esac

  # -f follows symlinks; require ultimate target is a regular file + executable.
  if [ ! -f "$hook_real" ]; then
    printf 'WARN: teardown_hook is not a regular file: %s; skipping hook\n' "$hook_real" >&2
    return 1
  fi
  if [ ! -x "$hook_real" ]; then
    printf 'WARN: teardown_hook is not executable: %s; skipping hook\n' "$hook_real" >&2
    return 1
  fi

  printf '%s' "$hook_real"
  return 0
}

# --- _wt_open_lock_fd ---------------------------------------------------------
# Open a lock without truncating through a hostile symlink. The pre/post checks
# reject symlinks, non-regular files, foreign ownership, and path↔fd swaps. Bash
# has no portable O_NOFOLLOW redirection, so append-open plus an inode check is
# the strongest shell-only posture; this code never writes bytes to the lock fd.
_wt_open_lock_fd() {
  local lock="$1" fd fd_path
  _WT_SAFE_LOCK_FD=""
  if [ -e "$lock" ] || [ -L "$lock" ]; then
    [ -f "$lock" ] && [ ! -L "$lock" ] && [ -O "$lock" ] || return 2
  fi
  exec {fd}>>"$lock" || return 2
  fd_path="/proc/$$/fd/$fd"
  [ -e "$fd_path" ] || fd_path="/dev/fd/$fd"
  if [ -L "$lock" ] || [ ! -f "$lock" ] || [ ! -O "$lock" ] \
     || [ ! -e "$fd_path" ] || [ ! -f "$fd_path" ] || [ ! -O "$fd_path" ] \
     || ! [ "$fd_path" -ef "$lock" ]; then
    exec {fd}>&- || true
    return 2
  fi
  _WT_SAFE_LOCK_FD="$fd"
  return 0
}

# --- schema-2 ownership -------------------------------------------------------
# Parse one flat marker into _WT_MARKER_* globals. Every required key must occur
# exactly once and pass a narrow grammar; callers must treat any failure as
# unknown ownership.
_wt_read_schema2_marker() {
  local marker="$1" key val fd fd_path
  _WT_MARKER_CREATED_AT=""
  _WT_MARKER_BRANCH=""
  _WT_MARKER_BASE_SHA=""
  _WT_MARKER_RUN_ID=""
  _WT_MARKER_ROOT_RUN_ID=""
  _WT_MARKER_LOOP_ID=""
  _WT_MARKER_RETENTION=""
  _WT_MARKER_RETENTION_OWNER=""
  _WT_MARKER_RETENTION_REASON_SHA256=""
  _WT_MARKER_RETENTION_EXPIRES_AT=""
  _WT_MARKER_RETENTION_REASON=""
  _WT_MARKER_SUPERSEDED_BY=""
  [ -f "$marker" ] && [ ! -L "$marker" ] && [ -O "$marker" ] || return 1
  exec {fd}<"$marker" || return 1
  fd_path="/proc/$$/fd/$fd"
  [ -e "$fd_path" ] || fd_path="/dev/fd/$fd"
  if [ ! -f "$fd_path" ] || [ ! -O "$fd_path" ] || ! [ "$fd_path" -ef "$marker" ]; then
    exec {fd}>&-
    return 1
  fi

  for key in created_at branch base_sha run_id root_run_id loop_id schema; do
    if [ "$(grep -c "^${key}=" "$fd_path" 2>/dev/null)" -ne 1 ]; then
      exec {fd}>&-
      return 1
    fi
  done
  # Optional keys. Each may occur at most once; the line count must equal
  # 7 required keys + the optional keys present (no stray lines). Accepted shapes:
  #   base                          (7)
  #   retention=inspect|""          (8)    rail/foreman keep marker, pre-R1
  #   [retention=inspect]+reason+expires    (9 / 10)  R1 default keep record
  #   retention=lease+owner+reason_sha256+expires (11)  explicit --keep-worktree lease
  # A lease never carries retention_reason; the default record never carries
  # retention_owner / retention_reason_sha256.
  local line_count expected=7 okey present_opt=""
  line_count="$(wc -l < "$fd_path" | tr -d ' ')"
  for okey in retention retention_owner retention_reason_sha256 retention_expires_at retention_reason superseded_by; do
    case "$(grep -c "^${okey}=" "$fd_path" 2>/dev/null)" in
      0) ;;
      1) expected=$((expected + 1)); present_opt="$present_opt $okey" ;;
      *) exec {fd}>&-; return 1 ;;
    esac
  done
  if [ "$line_count" -ne "$expected" ]; then
    exec {fd}>&-
    return 1
  fi
  case " $present_opt " in *" retention "*) _WT_MARKER_RETENTION="$(sed -n 's/^retention=//p' "$fd_path")" ;; esac
  case " $present_opt " in *" retention_owner "*) _WT_MARKER_RETENTION_OWNER="$(sed -n 's/^retention_owner=//p' "$fd_path")" ;; esac
  case " $present_opt " in *" retention_reason_sha256 "*)
    _WT_MARKER_RETENTION_REASON_SHA256="$(sed -n 's/^retention_reason_sha256=//p' "$fd_path")" ;; esac
  case " $present_opt " in *" retention_expires_at "*)
    _WT_MARKER_RETENTION_EXPIRES_AT="$(sed -n 's/^retention_expires_at=//p' "$fd_path")" ;; esac
  case " $present_opt " in *" retention_reason "*)
    _WT_MARKER_RETENTION_REASON="$(sed -n 's/^retention_reason=//p' "$fd_path")" ;; esac

  case " $present_opt " in *" superseded_by "*)
    _WT_MARKER_SUPERSEDED_BY="$(sed -n 's/^superseded_by=//p' "$fd_path")" ;; esac

  val="$(sed -n 's/^schema=//p' "$fd_path")"
  _WT_MARKER_CREATED_AT="$(sed -n 's/^created_at=//p' "$fd_path")"
  _WT_MARKER_BRANCH="$(sed -n 's/^branch=//p' "$fd_path")"
  _WT_MARKER_BASE_SHA="$(sed -n 's/^base_sha=//p' "$fd_path")"
  _WT_MARKER_RUN_ID="$(sed -n 's/^run_id=//p' "$fd_path")"
  _WT_MARKER_ROOT_RUN_ID="$(sed -n 's/^root_run_id=//p' "$fd_path")"
  _WT_MARKER_LOOP_ID="$(sed -n 's/^loop_id=//p' "$fd_path")"
  if ! [ "$fd_path" -ef "$marker" ]; then
    exec {fd}>&-
    return 1
  fi
  exec {fd}>&-

  [ "$val" = "2" ] || return 1
  [[ "$_WT_MARKER_CREATED_AT" =~ ^[0-9]+$ ]] || return 1
  [[ "$_WT_MARKER_BASE_SHA" =~ ^[0-9a-f]{40,64}$ ]] || return 1
  [[ "$_WT_MARKER_RUN_ID" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  [[ "$_WT_MARKER_ROOT_RUN_ID" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  [[ "$_WT_MARKER_LOOP_ID" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  if [ "$_WT_MARKER_RETENTION" = "lease" ]; then
    [[ "$_WT_MARKER_RETENTION_OWNER" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
    [[ "$_WT_MARKER_RETENTION_REASON_SHA256" =~ ^[0-9a-f]{64}$ ]] || return 1
    [[ "$_WT_MARKER_RETENTION_EXPIRES_AT" =~ ^[0-9]+$ ]] || return 1
    [ -z "$_WT_MARKER_RETENTION_REASON" ] || return 1
  else
    if [ -n "$_WT_MARKER_RETENTION" ] && [ "$_WT_MARKER_RETENTION" != "inspect" ]; then
      return 1
    fi
    [ -z "$_WT_MARKER_RETENTION_OWNER" ] && [ -z "$_WT_MARKER_RETENTION_REASON_SHA256" ] || return 1
    # reason and expires travel together or not at all
    local has_reason=0 has_exp=0
    case " $present_opt " in *" retention_reason "*) has_reason=1 ;; esac
    case " $present_opt " in *" retention_expires_at "*) has_exp=1 ;; esac
    [ "$has_reason" -eq "$has_exp" ] || return 1
    case " $present_opt " in *" retention_owner "*|*" retention_reason_sha256 "*) return 1 ;; esac
    if [[ " $present_opt " == *" retention_reason "* ]]; then
      [[ "$_WT_MARKER_RETENTION_REASON" =~ ^[a-z0-9_]+$ ]] || return 1
      [[ "$_WT_MARKER_RETENTION_EXPIRES_AT" =~ ^[0-9]+$ ]] || return 1
    fi
  fi
  case " $present_opt " in *" superseded_by "*) git check-ref-format --branch "$_WT_MARKER_SUPERSEDED_BY" >/dev/null 2>&1 || return 1 ;; esac
  git check-ref-format --branch "$_WT_MARKER_BRANCH" >/dev/null 2>&1 || return 1
  return 0
}

# --- R1 retention record ------------------------------------------------------
# Lib dir captured at source time: a detached child gets these functions via
# `declare -f` where BASH_SOURCE is gone, so it falls back to SELF_DIR.
_WT_REAP_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# _wt_residue_lease_hours — residue.lease_hours from the shared resolver
# (scripts/lib/residue-config.js: env, then ~/.autopilot/config.json, then 72).
# Prints a positive integer; any failure prints the default.
_wt_residue_lease_hours() {
  local dir="${SELF_DIR:-}" h=""
  if [ -n "$dir" ]; then dir="$dir/lib"; else dir="$_WT_REAP_LIB_DIR"; fi
  h="$(node "$dir/residue-config.js" --field lease_hours 2>/dev/null)" || h=""
  [[ "$h" =~ ^[0-9]+$ ]] && [ "$h" -gt 0 ] || h=72
  printf '%s' "$h"
}

_wt_removal_log_script() {
  local dir="${SELF_DIR:-${self_dir:-}}"
  if [ -n "$dir" ]; then
    printf '%s/lib/worktree-removal-log.js' "$dir"
  else
    printf '%s/worktree-removal-log.js' "$_WT_REAP_LIB_DIR"
  fi
}

# _wt_check_live_or_log_skip <remover> <path> <branch> <reason> [lock]
# Returns 0 when no process has its cwd inside <path>; returns 1 (and appends a
# skipped audit line with live_pids) when any live process cwd is inside <path>.
_wt_check_live_or_log_skip() {
  local remover="${1:-worktree-reap.sh}" path="${2:-}" branch="${3:-}" reason="${4:-live_process_cwd}" lock="${5:-}"
  local js rc=0
  _WT_LIVE_PIDS_JSON="[]"
  [ -n "$path" ] || return 0
  js="$(_wt_removal_log_script)"
  [ -f "$js" ] || return 0
  _WT_LIVE_PIDS_JSON="$(
    node "$js" check-live \
      --path "$path" \
      --log-skip \
      --remover "$remover" \
      --branch "$branch" \
      --reason "$reason" \
      ${lock:+--lock "$lock"} 2>/dev/null
  )" || rc=$?
  if [ "$rc" -eq 1 ]; then
    return 1
  fi
  _WT_LIVE_PIDS_JSON="[]"
  return 0
}

# _wt_announce_kept <path> <why>
# One stderr line per path+reason for this process. The removal log is the
# same key, outcome kept.
_wt_announce_kept() {
  local path="${1:-}" why="${2:-}" key
  [ -n "$path" ] || return 0
  [ -n "$why" ] || why="use_unknown"
  declare -gA _WT_KEEP_SEEN
  key="${path}"$'\x1f'"${why}"
  if [ -n "${_WT_KEEP_SEEN[$key]:-}" ]; then
    return 0
  fi
  _WT_KEEP_SEEN[$key]=1
  printf '留著：%s 原因：%s\n' "$path" "$why" >&2
}

# One line per dispatch. Later batches in the same process stay quiet.
_wt_note_safe_remove_ms() {
  local ms="${1:-}"
  [[ "$ms" =~ ^[0-9]+$ ]] || return 0
  if [ -n "${_WT_SAFE_REMOVE_MS_PRINTED:-}" ]; then
    return 0
  fi
  _WT_SAFE_REMOVE_MS_PRINTED=1
  printf '派工多花：%s 毫秒\n' "$ms" >&2
}

# _wt_safe_remove_batch <repo> <mode> <base> <remover>
# stdin JSON lines {path,branch,site,lock}. No stdin => no process scan.
# Sets _WT_SAFE_LAST_<path-key> is not used; prints nothing. Caller reads
# nothing: results are logged here. Associative results:
#   _WT_SAFE_ACTION[path]=kept|removed|failed
#   _WT_SAFE_REASONS[path]=comma-separated keep reasons
# A kept tree is free of the dispatch slot only when _wt_safe_keep_is_free
# says so: removed, or kept for not_merged alone. Dirty, in use, and unknown
# keeps still occupy.
_wt_safe_keep_is_free() {
  local path="$1" action reasons
  action="${_WT_SAFE_ACTION[$path]:-}"
  [ "$action" = "removed" ] && return 0
  [ "$action" = "kept" ] || return 1
  reasons="${_WT_SAFE_REASONS[$path]:-}"
  [ "$reasons" = "not_merged" ]
}

_wt_safe_remove_batch() {
  local repo="${1:-}" mode="${2:-reconcile}" base="${3:-}" remover="${4:-dispatch-hetero.sh}"
  local js line path action reasons pids site branch lock
  local -a rows=()
  js="$_WT_REAP_LIB_DIR/dispatch-wt-safe-remove.js"
  [ -f "$js" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    rows+=("$line")
  done
  if [ "${#rows[@]}" -eq 0 ]; then
    return 0
  fi
  declare -gA _WT_SAFE_ACTION
  declare -gA _WT_SAFE_REASONS
  local out ms=""
  out="$(printf '%s\n' "${rows[@]}" | node "$js" --repo "$repo" --mode "$mode" ${base:+--base "$base"})" || return 1
  # US (\x1f) keeps empty fields. A tab delimiter would collapse an empty pid list
  # and record the branch name as the lock.
  while IFS=$'\x1f' read -r action path reasons pids site branch lock; do
    [ -n "$action" ] || continue
    if [ "$action" = "MS" ]; then
      ms="$path"
      continue
    fi
    [ -n "$path" ] || continue
    _WT_SAFE_REASONS["$path"]="$reasons"
    case "$action" in
      REMOVED)
        _WT_SAFE_ACTION["$path"]="removed"
        _wt_log_removal "$remover" "$path" "$branch" "${site:-safe_remove}" "${lock:-free}" "removed" || true
        ;;
      FAILED)
        _WT_SAFE_ACTION["$path"]="failed"
        _wt_log_removal "$remover" "$path" "$branch" "${site:-safe_remove}" "${lock:-free}" "failed" "$pids" || true
        ;;
      KEPT|*)
        _WT_SAFE_ACTION["$path"]="kept"
        _wt_announce_kept "$path" "${reasons:-use_unknown}"
        _wt_log_removal "$remover" "$path" "$branch" "${site:-safe_remove}:${reasons:-use_unknown}" "${lock:-free}" "kept" "$pids" || true
        ;;
    esac
  done <<< "$out"
  _wt_note_safe_remove_ms "$ms"
  return 0
}

# _wt_log_removal <remover> <path> <branch> <reason> [lock] <outcome> [live_pids] [head]
# Returns the logger's status (0 written, non-zero not written) so pre-delete
# callers can refuse to delete; legacy callers ignore the status as before.
_wt_log_removal() {
  local remover="${1:-worktree-reap.sh}" path="${2:-}" branch="${3:-}" reason="${4:-}" lock="${5:-}" outcome="${6:-failed}" live_pids="${7:-}" head="${8:-}"
  local js rc
  [ -n "$path" ] || return 0
  js="$(_wt_removal_log_script)"
  [ -f "$js" ] || return 1
  node "$js" log \
    --remover "$remover" \
    --path "$path" \
    --branch "$branch" \
    --reason "$reason" \
    ${lock:+--lock "$lock"} \
    --outcome "$outcome" \
    ${live_pids:+--live-pids "$live_pids"} \
    ${head:+--head "$head"} >/dev/null 2>&1
  rc=$?
  return "$rc"
}

# _wt_head40 <path> — print the worktree's 40-hex HEAD; fail when unreadable.
_wt_head40() {
  local h
  h="$(git -C "$1" rev-parse HEAD 2>/dev/null)" || return 1
  [[ "$h" =~ ^[0-9a-f]{40}$ ]] || return 1
  printf '%s' "$h"
}

# _wt_log_intent <remover> <path> <branch> <reason> [lock] <head>
# Pre-delete record: succeeds only with a 40-hex head and a written intent row.
_wt_log_intent() {
  local remover="${1:-worktree-reap.sh}" path="${2:-}" branch="${3:-}" reason="${4:-}" lock="${5:-}" head="${6:-}"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || return 1
  _wt_log_removal "$remover" "$path" "$branch" "$reason" "$lock" "intent" "" "$head"
}

# _wt_record_retention <worktree> <reason> [hours]
# Called by a rail at the moment it decides to KEEP a worktree, while it still holds
# the worktree's lifetime flock. Rewrites the schema-2 marker atomically (tmp + mv)
# with `retention_reason=<token>` and `retention_expires_at=<now + lease hours>`.
#   - the marker must already pass _wt_read_schema2_marker (else untouched, rc 1)
#   - retention=lease (explicit --keep-worktree) is left exactly as written: rc 0
#   - retention=inspect is preserved; previous reason/expires are replaced
# reason is reduced to [a-z0-9_]+ (empty → "kept").
_wt_record_retention() {
  local wt="${1:-}" reason="${2:-}" hours="${3:-}" marker tmp now expires line
  [ -n "$wt" ] && [ -d "$wt" ] || return 1
  marker="$wt/.autopilot-worktree"
  _wt_read_schema2_marker "$marker" || return 1
  [ "$_WT_MARKER_RETENTION" = "lease" ] && return 0
  reason="$(printf '%s' "$reason" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_' '_' | sed 's/_*$//; s/^_*//' | cut -c1-48)"
  [ -n "$reason" ] || reason="kept"
  [[ "$hours" =~ ^[0-9]+$ ]] && [ "$hours" -gt 0 ] || hours="$(_wt_residue_lease_hours)"
  now="$(date +%s)"
  expires=$((now + hours * 3600))
  tmp="$marker.tmp.$$"
  {
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        retention_reason=*|retention_expires_at=*|schema=*) ;;
        *) printf '%s\n' "$line" ;;
      esac
    done < "$marker"
    printf 'retention_reason=%s\n' "$reason"
    printf 'retention_expires_at=%s\n' "$expires"
    printf 'schema=2\n'
  } > "$tmp" 2>/dev/null || { rm -f -- "$tmp"; return 1; }
  if ! _wt_read_schema2_marker "$tmp"; then
    rm -f -- "$tmp"
    return 1
  fi
  mv -f -- "$tmp" "$marker" || { rm -f -- "$tmp"; return 1; }
  return 0
}

_wt_resolve_common_dir() {
  local repo="${1:-.}" raw
  raw="$(git -C "$repo" rev-parse --git-common-dir 2>/dev/null)" || return 1
  case "$raw" in
    /*) realpath -e "$raw" 2>/dev/null ;;
    *) realpath -e "$repo/$raw" 2>/dev/null ;;
  esac
}

_wt_is_registered_path() {
  local repo="$1" expected="$2" line list
  _WT_REGISTRATION_ERROR=0
  list="$(git -C "$repo" worktree list --porcelain 2>/dev/null)" || {
    _WT_REGISTRATION_ERROR=1
    return 2
  }
  # Compare after canonicalising the parent directory of each side, so a symlinked
  # TMPDIR (macOS /tmp, /var) matches git's recorded real path. The final component
  # is kept as-is: an entry that is itself a symlink never resolves to its target.
  local want have
  want="$(_wt_canon_parent "$expected")"
  while IFS= read -r line; do
    have="${line#worktree }"
    [ "$have" = "$expected" ] && return 0
    [ "$(_wt_canon_parent "$have")" = "$want" ] && return 0
  done < <(printf '%s\n' "$list" | sed -n '/^worktree /p')
  return 1
}

_wt_canon_parent() { # <path> — physical parent dir + literal basename; raw path if the parent is unresolvable
  local p="${1%/}" dir
  case "$p" in /*/*) ;; *) printf '%s' "$1"; return 0 ;; esac
  dir="$(cd -P -- "${p%/*}" 2>/dev/null && pwd -P)" || { printf '%s' "$1"; return 0; }
  printf '%s/%s' "${dir%/}" "${p##*/}"
}

_wt_is_clean() {
  local wt="$1" status
  status="$(git -C "$wt" status --porcelain=v1 2>/dev/null)" || return 2
  [ -z "$status" ] && return 0
  return 1
}

# _wt_has_leftovers <worktree>
# 0 = keep the worktree; prints the reason(s) to stdout. 1 = clean, safe to remove.
# Any node/check failure is treated as "keep" (prints status_unknown).
_wt_has_leftovers() {
  local out
  if out="$(node -e 'const s=require(process.argv[1]);process.stdout.write(s.checkClean(process.argv[2],s.createContext()).reasons.join(","))' "$_WT_REAP_LIB_DIR/safe-delete.js" "$1" 2>/dev/null)" && [ -z "$out" ]; then
    return 1
  fi
  printf '%s' "${out:-status_unknown}"
}

# --- _wt_is_live --------------------------------------------------------------
# Atomic ownership probe via flock -n on $WT/.autopilot-worktree.lock.
# Side effect on "owned" (dead owner): sets _WT_PROBE_FD to the held probe fd
# (caller must close via `exec {_WT_PROBE_FD}>&-` after reap).
#
# Return codes:
#   0  lock acquired (not live — safe to reap); _WT_PROBE_FD set
#   1  live (lock held by another process)
#   2  lock unsupported / open failed (fail-closed: do NOT reap)
_wt_is_live() {
  local wt="$1"
  local lock="$wt/.autopilot-worktree.lock"
  local frc probe

  _WT_PROBE_FD=""
  if [ ! -e "$lock" ]; then
    # No lock file — treat as lock-openable: create and try exclusive.
    # If we can't open, fail-closed.
    :
  fi

  # Open (create if missing) on a dedicated, non-truncating, verified fd.
  _wt_open_lock_fd "$lock" || return 2
  probe="$_WT_SAFE_LOCK_FD"
  flock -n "$probe"
  frc=$?
  if [ "$frc" -eq 0 ]; then
    _WT_PROBE_FD="$probe"
    return 0
  fi
  # Did not acquire — close probe fd.
  exec {probe}>&- || true
  if [ "$frc" -eq 1 ]; then
    return 1   # EWOULDBLOCK — live
  fi
  return 2     # ≥2 — lock unsupported
}

# --- config cache helpers -----------------------------------------------------
# Cache resolved teardown config in caller scope (TEARDOWN_HOOK, TEARDOWN_CONFIG_LOADED).
# Resolve once via resolve-worktree-teardown.sh.
_wt_ensure_config() {
  if [ "${TEARDOWN_CONFIG_LOADED:-0}" = "1" ]; then
    return 0
  fi
  local resolver self_dir json
  # Prefer SELF_DIR from dispatch-hetero when sourced there; else derive from this lib path.
  if [ -n "${SELF_DIR:-}" ]; then
    resolver="$SELF_DIR/resolve-worktree-teardown.sh"
  else
    self_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
    resolver="$self_dir/resolve-worktree-teardown.sh"
  fi
  TEARDOWN_HOOK=""
  if [ -r "$resolver" ]; then
    # stderr deliberately NOT silenced: a removed key (stale_reaper_age_days) must be loud.
    json="$(bash "$resolver")" || json=""
    if [ -n "$json" ]; then
      TEARDOWN_HOOK="$(printf '%s' "$json" | sed -n 's/.*"teardown_hook"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
    fi
  fi
  TEARDOWN_CONFIG_LOADED=1
}

# --- reap_worktree ------------------------------------------------------------
# Full teardown: optional project hook + git worktree remove --force.
# NEVER deletes a branch. Sets OUTCOME_ORPHAN (empty|path). Clears global WT=""
# on full reclaim. Fail-open on hook error/timeout.
reap_worktree() {
  local wt="${1:-}"
  local hook_abs="" repo_root hook_rc rm_status rm_stderr managed_tip=""
  local wt_branch="" wt_lock_state="" hook_intent_head="" hook_intent_ok=0

  OUTCOME_ORPHAN="${OUTCOME_ORPHAN:-}"
  if [ -z "$wt" ]; then
    return 0
  fi
  if _wt_has_control_chars "$wt"; then
    printf 'WARN: worktree path contains control characters; refusing reap: %s\n' "$wt" >&2
    OUTCOME_ORPHAN="$wt"
    return 0
  fi

  wt_branch="$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  [ -n "${WT_LOCK_FD:-}" ] && wt_lock_state="held_by_us"
  if ! _wt_check_live_or_log_skip "worktree-reap.sh" "$wt" "$wt_branch" "live_process_cwd" "$wt_lock_state"; then
    printf 'WARN: live process cwd inside worktree (%s); refusing reap: %s\n' "$_WT_LIVE_PIDS_JSON" "$wt" >&2
    OUTCOME_ORPHAN="$wt"
    return 0
  fi

  _wt_ensure_config
  repo_root="$(_wt_resolve_repo_root)"

  if [ -n "${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-}" ] \
     && [ -n "${SELF_DIR:-}" ] \
     && [ -x "$SELF_DIR/reap-dispatch-worktrees.sh" ]; then
    # Release the leaf lifetime proof, then durably journal its exact branch
    # before any project hook can remove or mutate the worktree.
    if [ -n "${WT_LOCK_FD:-}" ]; then
      exec {WT_LOCK_FD}>&- || true
      WT_LOCK_FD=""
    fi
    managed_tip="$(git -C "$wt" rev-parse HEAD 2>/dev/null || true)"
    if ! [[ "$managed_tip" =~ ^[0-9a-f]{40,64}$ ]] \
       || ! bash "$SELF_DIR/reap-dispatch-worktrees.sh" journal \
      --repo "$repo_root" --root-run-id "$AUTOPILOT_WORKTREE_ROOT_RUN_ID" \
      --path "$wt" >/dev/null 2>&1; then
      _wt_log_removal "worktree-reap.sh" "$wt" "$wt_branch" "managed_journal_failed" "free" "failed" || true
      printf 'WARN: managed worktree journal failed; preserving %s\n' "$wt" >&2
      OUTCOME_ORPHAN="$wt"
      return 0
    fi
  fi

  if [ -n "${TEARDOWN_HOOK:-}" ]; then
    if hook_abs="$(_wt_validate_path "$TEARDOWN_HOOK" "$repo_root")"; then
      # Record-first: an intent row (with the pre-delete head) must land before
      # the hook can delete the tree; if it cannot, do not call the hook.
      if ! hook_intent_head="$(_wt_head40 "$wt")" \
         || ! _wt_log_intent "worktree-reap.sh" "$wt" "$wt_branch" "teardown_hook_removed" "$wt_lock_state" "$hook_intent_head"; then
        printf 'WARN: removal record could not be written before teardown hook; preserving %s\n' "$wt" >&2
        OUTCOME_ORPHAN="$wt"
        return 0
      fi
      hook_intent_ok=1
      # argv exec under timeout; fail-open
      if command -v timeout >/dev/null 2>&1; then
        timeout 120 "$hook_abs" "$wt" >&2
        hook_rc=$?
      else
        "$hook_abs" "$wt" >&2
        hook_rc=$?
      fi
      if [ "$hook_rc" -ne 0 ]; then
        if [ "$hook_rc" -eq 124 ]; then
          printf 'WARN: teardown hook timed out (120s); continuing with worktree remove\n' >&2
        else
          printf 'WARN: teardown hook failed (exit %s); continuing with worktree remove\n' "$hook_rc" >&2
        fi
      fi
    fi
  fi

  if [ -n "${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-}" ] \
     && [ -n "${SELF_DIR:-}" ] \
     && [ -x "$SELF_DIR/reap-dispatch-worktrees.sh" ]; then
    # Managed leaves must enter the exact branch journal before their worktree
    # disappears. Release this leaf's lifetime proof, then let the lifecycle
    # controller perform the write-ahead inventory + compare/remove sequence.
    local hook_removed=0
    [ ! -d "$wt" ] && hook_removed=1
    rm_stderr="$(
      bash "$SELF_DIR/reap-dispatch-worktrees.sh" reap \
        --repo "$repo_root" --root-run-id "$AUTOPILOT_WORKTREE_ROOT_RUN_ID" \
        --path "$wt" --expected-tip "$managed_tip" --yes 2>&1
    )"
    rm_status=$?
    if [ "$hook_removed" -eq 1 ] && [ ! -d "$wt" ]; then
      _wt_log_removal "worktree-reap.sh" "$wt" "$wt_branch" "teardown_hook_removed" "free" "removed" "" "$hook_intent_head" || true
    fi
    if [ "$rm_status" -eq 0 ] && [ -d "$wt" ]; then
      rm_status=1
      rm_stderr="lifecycle controller preserved the managed worktree"
    fi
  else
    local reap_head="$hook_intent_head"
    if [ "$hook_intent_ok" -ne 1 ]; then
      # Record-first: intent (with the pre-delete head) before the delete;
      # no readable head or no writable record means keep the tree.
      if ! reap_head="$(_wt_head40 "$wt")" \
         || ! _wt_log_intent "worktree-reap.sh" "$wt" "$wt_branch" "round_committed_reap" "$wt_lock_state" "$reap_head"; then
        printf 'WARN: removal record could not be written; preserving %s\n' "$wt" >&2
        OUTCOME_ORPHAN="$wt"
        return 0
      fi
    fi
    rm_stderr="$(_wt_git_worktree_remove "$wt")"
    rm_status=$?
    if [ "$rm_status" -ne 0 ] && [ -d "$wt" ]; then
      _wt_log_removal "worktree-reap.sh" "$wt" "$wt_branch" "remove_failed" "$wt_lock_state" "failed" "" "$reap_head" || true
    else
      _wt_log_removal "worktree-reap.sh" "$wt" "$wt_branch" "round_committed_reap" "$wt_lock_state" "removed" "" "$reap_head" || true
    fi
  fi

  if [ "$rm_status" -ne 0 ] && [ -d "$wt" ]; then
    printf 'WARN: worktree remove failed; orphan kept at %s (%s)\n' "$wt" "$rm_stderr" >&2
    OUTCOME_ORPHAN="$wt"
  else
    _wt_tmp_registry_cleanup_outer "$wt"
    # fully reclaimed (or already gone)
    if [ -n "${WT:-}" ] && [ "$WT" = "$wt" ]; then
      WT=""
    fi
    OUTCOME_ORPHAN=""
  fi
  return 0
}

# Append one path without racing rewrite_orphan_log. The separate lock file
# survives atomic replacement of ORPHAN_LOG itself.
_wt_append_orphan_path() {
  local path="$1" log="${ORPHAN_LOG:-}" lock_fd rc
  [ -n "$log" ] || return 1
  _wt_open_lock_fd "${log}.lock" || return 1
  lock_fd="$_WT_SAFE_LOCK_FD"
  flock -x "$lock_fd" || { exec {lock_fd}>&-; return 1; }
  printf '%s\n' "$path" >> "$log"; rc=$?
  exec {lock_fd}>&-
  return "$rc"
}

# --- reap_worktree_minimal ----------------------------------------------------
# Signal-safe path: remove worktree only; on failure append path to ORPHAN_LOG.
# Does NOT run the project hook. Does NOT delete a branch (caller does).
reap_worktree_minimal() {
  local wt="${1:-}" wt_branch="" payload=""
  if [ -z "$wt" ]; then
    return 0
  fi
  # The caller may still hold the lifetime lock. Drop it before the shared
  # use check so our own fd is not mistaken for another user of the tree.
  if [ -n "${WT_LOCK_FD:-}" ]; then
    exec {WT_LOCK_FD}>&- || true
    WT_LOCK_FD=""
  fi
  wt_branch="$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  payload="$(node -e 'process.stdout.write(JSON.stringify({path:process.argv[1],branch:process.argv[2],site:"minimal_abort_reap",lock:"free"}))' "$wt" "$wt_branch")"
  printf '%s\n' "$payload" | _wt_safe_remove_batch "${_wt_repo_root:-${repo:-.}}" fresh-base "${BASE_SHA:-}" "worktree-reap.sh" || true
  [ ! -d "$wt" ] && _wt_tmp_registry_cleanup_outer "$wt"
  if [ -d "$wt" ]; then
    _wt_append_orphan_path "$wt" || printf 'WARN: cannot record orphan worktree: %s\n' "$wt" >&2
  fi
  return 0
}

# After reap_worktree_minimal, before the engine starts.
# True when any worktree currently has refs/heads/<branch> checked out.
_wt_branch_checked_out() {
  local branch="$1" line listing="" rc=0
  [ -n "$branch" ] || return 1
  # A failed listing is "someone may have it". Callers then keep the ref:
  # retry returns 1, abort returns 0.
  listing="$(git worktree list --porcelain 2>/dev/null)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    return 0
  fi
  while IFS= read -r line; do
    [ "$line" = "branch refs/heads/$branch" ] && return 0
  done <<< "$listing"
  return 1
}

# retry: if the tree stayed, detach so the branch name can be reused; delete
# the branch ref only when it still equals base. checkout --detach failure
# leaves the ref in place and returns 1 so the caller does not reuse the name.
# abort: delete with update-ref -d <ref> <base> only when the tree is gone,
# the ref still equals base, and no worktree has the branch checked out.
_wt_finish_minimal_reap() {
  local mode="${1:-abort}" wt="${2:-}" branch="${3:-}" base="${4:-}" tip=""
  reap_worktree_minimal "$wt" || true
  if [ "$mode" = "retry" ] && [ -n "$wt" ] && [ -d "$wt" ]; then
    if ! git -C "$wt" checkout --detach >/dev/null 2>&1; then
      return 1
    fi
  fi
  if [ "$mode" = "abort" ] && [ -n "$wt" ] && [ -d "$wt" ]; then
    return 0
  fi
  [ -n "$branch" ] && [ -n "$base" ] || return 0
  tip="$(git rev-parse --verify --quiet "refs/heads/$branch" 2>/dev/null || true)"
  if [ "$tip" = "$base" ]; then
    if _wt_branch_checked_out "$branch"; then
      [ "$mode" = "retry" ] && return 1
      return 0
    fi
    if ! git update-ref -d "refs/heads/$branch" "$base" >/dev/null 2>&1; then
      [ "$mode" = "retry" ] && return 1
      return 0
    fi
  fi
  return 0
}
