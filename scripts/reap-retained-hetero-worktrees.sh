#!/usr/bin/env bash
# reap-retained-hetero-worktrees.sh — remove retained dispatch-hetero worktrees.
#
# Usage:
#   reap-retained-hetero-worktrees.sh --repo <dir> [--base develop]
#       [--max-age-days 3] [--dry-run|--yes] [--json]
#
# Candidates come from `git worktree list --porcelain`. A worktree is a
# candidate when its path basename starts with hetero-, or its branch starts
# with hetero-, or its branch contains dispatch-hetero. The main worktree is
# never a candidate.
#
# Removal:
#   1. Tip is merged into origin/<base> (local <base> when the remote ref
#      is missing): remove. "Merged" is scripts/lib/merged-status.js's isMerged, read through its
#      CLI (this file is bash and must not link against node): ancestor, or every commit
#      patch-equivalent on the base (a cherry-pick or squash re-land). The old check here was
#      `merge-base --is-ancestor` alone, which kept a re-landed tree until the age cap.
#   2. Clean, and both the tip committer time and the directory mtime are
#      older than --max-age-days: for an unmerged branch, push
#      origin <tip>:refs/heads/archive/<branch>, read it back with ls-remote,
#      and remove only when the sha matches. A mismatch keeps the worktree
#      (reason archive_readback_mismatch).
#
# Protections (checked first): a live process cwd under the worktree
# (reason live_cwd; AUTOPILOT_REAP_PROC_ROOT replaces /proc) or a dirty
# worktree (reason dirty).
#
# --dry-run is the default and changes nothing. --yes removes with
# `git worktree remove` (no --force), then `git branch -D` only for a merged
# branch or one whose archive ref read back, then one `git worktree prune`.
# Protected names (main, master, develop, and --base) are never deleted.
#
# Text output is one line per candidate: <action> <path> <branch> <reason>
# with action remove, archive+remove, or keep. --json prints a JSON array.
# Exit 0 on success, 2 on bad arguments.
set -euo pipefail

usage() {
  echo "usage: reap-retained-hetero-worktrees.sh --repo <dir> [--base develop] [--max-age-days 3] [--dry-run|--yes] [--json]" >&2
  exit 2
}

repo=""
base="develop"
max_age_days="3"
mode="dry-run"
json=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || usage
      repo="$2"
      shift 2
      ;;
    --base)
      [[ $# -ge 2 ]] || usage
      base="$2"
      shift 2
      ;;
    --max-age-days)
      [[ $# -ge 2 ]] || usage
      max_age_days="$2"
      shift 2
      ;;
    --dry-run)
      mode="dry-run"
      shift
      ;;
    --yes)
      mode="yes"
      shift
      ;;
    --json)
      json=1
      shift
      ;;
    -h|--help)
      usage
      ;;
    *)
      usage
      ;;
  esac
done

[[ -n "$repo" && -d "$repo" ]] || usage
[[ "$max_age_days" =~ ^[0-9]+$ ]] || usage
[[ -n "$base" && "$base" != *" "* ]] || usage
git -C "$repo" rev-parse --is-inside-work-tree >/dev/null 2>&1 || usage

proc_root="${AUTOPILOT_REAP_PROC_ROOT:-/proc}"
# One in-process readlink pass. A per-pid readlink fork cannot finish on a busy /proc.
# Unreadable pids are skipped (readlink fails).
proc_cwds=()
if [[ -d "$proc_root" ]]; then
  while IFS= read -r _cwd_target; do
    [[ -n "$_cwd_target" ]] || continue
    proc_cwds+=("$_cwd_target")
  done < <(perl -e '
    my $root = $ARGV[0];
    opendir my $dh, $root or exit 0;
    while (my $pid = readdir $dh) {
      next if $pid eq "." || $pid eq "..";
      my $t = readlink("$root/$pid/cwd");
      print "$t\n" if defined $t && length $t;
    }
  ' "$proc_root")
fi
now="$(date +%s)"
cutoff="$((now - max_age_days * 86400))"

base_ref=""
if git -C "$repo" rev-parse --verify --quiet "refs/remotes/origin/${base}" >/dev/null; then
  base_ref="origin/${base}"
elif git -C "$repo" rev-parse --verify --quiet "refs/heads/${base}" >/dev/null; then
  base_ref="$base"
fi

# The merged/unmerged judgement, from scripts/lib/merged-status.js through its CLI. Empty output or a
# non-zero exit means the library could not answer, and the caller treats that as not merged: a tree
# whose status is unverifiable is kept, never removed.
merged_status_lib="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)/merged-status.js"
is_merged() { # <ref> <target> -> 0 when merged
  [[ -n "$1" && -n "$2" && -f "$merged_status_lib" ]] || return 1
  local out
  out="$(node "$merged_status_lib" merged "$repo" "$1" "$2" 2>/dev/null)" || return 1
  [[ "$out" == *'"merged":true'* ]]
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

live_cwd() {
  local wt="$1" target
  for target in "${proc_cwds[@]+"${proc_cwds[@]}"}"; do
    if [[ "$target" == "$wt" || "$target" == "$wt"/* ]]; then
      return 0
    fi
  done
  return 1
}

protected_branch() {
  local branch="$1"
  case "$branch" in
    main|master|develop|"$base") return 0 ;;
    *) return 1 ;;
  esac
}

rows=()
main_wt=""

flush_record() {
  local path="$1" branch="$2"
  [[ -n "$path" ]] || return 0
  if [[ -z "$main_wt" ]]; then
    main_wt="$path"
    return 0
  fi
  local base_name
  base_name="$(basename "$path")"
  local cand=0
  [[ "$base_name" == hetero-* ]] && cand=1
  [[ "$branch" == hetero-* ]] && cand=1
  [[ "$branch" == *dispatch-hetero* ]] && cand=1
  [[ "$cand" -eq 1 ]] || return 0

  local action="keep" reason="within_max_age" do_delete_branch=0 tip merged=0
  tip="$(git -C "$path" rev-parse HEAD 2>/dev/null || true)"

  if live_cwd "$path"; then
    reason="live_cwd"
  elif [[ -n "$(git -C "$path" status --porcelain 2>/dev/null || true)" ]]; then
    reason="dirty"
  elif [[ -z "$tip" ]]; then
    reason="no_commit"
  elif [[ -n "$base_ref" ]] && is_merged "$tip" "$base_ref"; then
    merged=1
    action="remove"
    reason="merged"
    do_delete_branch=1
  else
    local commit_ts mtime
    commit_ts="$(git -C "$path" log -1 --format=%ct 2>/dev/null || echo 0)"
    mtime="$(stat -c %Y "$path" 2>/dev/null || echo 0)"
    if [[ "$commit_ts" -lt "$cutoff" && "$mtime" -lt "$cutoff" ]]; then
      if [[ -z "$branch" ]]; then
        reason="no_branch"
      elif protected_branch "$branch"; then
        reason="protected_branch"
      elif [[ "$mode" == "dry-run" ]]; then
        action="archive+remove"
        reason="aged_clean"
        do_delete_branch=1
      else
        if git -C "$repo" push origin "${tip}:refs/heads/archive/${branch}" >/dev/null 2>&1; then
          local readback
          readback="$(git -C "$repo" ls-remote origin "refs/heads/archive/${branch}" | awk 'NR==1 {print $1}')"
          if [[ "$readback" == "$tip" ]]; then
            action="archive+remove"
            reason="aged_clean"
            do_delete_branch=1
          else
            reason="archive_readback_mismatch"
          fi
        else
          reason="archive_push_failed"
        fi
      fi
    else
      reason="within_max_age"
    fi
  fi

  if [[ "$action" != "keep" && "$mode" == "yes" ]]; then
    if git -C "$repo" worktree remove "$path"; then
      if [[ "$do_delete_branch" -eq 1 && -n "$branch" ]] && ! protected_branch "$branch"; then
        git -C "$repo" branch -D "$branch" >/dev/null 2>&1 || true
      fi
    else
      action="keep"
      reason="remove_failed"
    fi
  fi

  rows+=("${action}"$'\t'"${path}"$'\t'"${branch}"$'\t'"${reason}")
}

path=""
branch=""
while IFS= read -r line || [[ -n "$line" ]]; do
  case "$line" in
    worktree\ *)
      flush_record "$path" "$branch"
      path="${line#worktree }"
      branch=""
      ;;
    branch\ *)
      ref="${line#branch }"
      branch="${ref#refs/heads/}"
      ;;
    "")
      flush_record "$path" "$branch"
      path=""
      branch=""
      ;;
  esac
done < <(git -C "$repo" worktree list --porcelain)
flush_record "$path" "$branch"

if [[ "$mode" == "yes" ]]; then
  git -C "$repo" worktree prune
fi

if [[ "$json" -eq 1 ]]; then
  printf '['
  first=1
  for row in "${rows[@]+"${rows[@]}"}"; do
    IFS=$'\t' read -r action path branch reason <<<"$row"
    [[ "$first" -eq 1 ]] || printf ','
    first=0
    printf '{"action":"%s","path":"%s","branch":"%s","reason":"%s"}' \
      "$(json_escape "$action")" \
      "$(json_escape "$path")" \
      "$(json_escape "$branch")" \
      "$(json_escape "$reason")"
  done
  printf ']\n'
else
  for row in "${rows[@]+"${rows[@]}"}"; do
    IFS=$'\t' read -r action path branch reason <<<"$row"
    [[ -n "$branch" ]] || branch="-"
    printf '%s %s %s %s\n' "$action" "$path" "$branch" "$reason"
  done
fi

exit 0
