#!/usr/bin/env bash
# open-worktree.sh — Open one locked git worktree for a fleet task.
#
# Usage:
#   open-worktree.sh <task-id> <slug> <repo> <start-point> [branch]
#   open-worktree.sh --help
#
# <task-id> is exactly 26 Crockford base32 uppercase characters, e.g.
# 01MB8ZEW5W0N2PQ6699VC4N3CH. <slug> names the worktree directory and, by
# default, the branch feat/<slug>. The worktree is created under
# ${AUTOPILOT_WT_ROOT:-/fast/seats-twgame/autopilot-wt} as
# <task-id>-<slug> and locked with reason "Fleet-Task: <task-id>".
# On success only the absolute worktree path is printed on stdout.
set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR

usage() {
  cat <<'EOF'
Usage: open-worktree.sh <task-id> <slug> <repo> <start-point> [branch]
       open-worktree.sh --help

<task-id> must be exactly 26 Crockford base32 uppercase characters
(example: 01MB8ZEW5W0N2PQ6699VC4N3CH).
<slug> matches ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$.
<repo> is a git worktree path; <start-point> must resolve to a commit.
[branch] defaults to feat/<slug>.
The worktree root is ${AUTOPILOT_WT_ROOT:-/fast/seats-twgame/autopilot-wt}.
EOF
}

fail_usage() {
  echo "open-worktree.sh: $1" >&2
  usage >&2
  exit 2
}

if [ "${1:-}" = "--help" ]; then
  [ "$#" -eq 1 ] || fail_usage "--help takes no other arguments"
  usage
  exit 0
fi

[ "$#" -ge 4 ] && [ "$#" -le 5 ] || fail_usage "expected 4 or 5 arguments (see usage; task-id is 26 characters)"

task_id="$1"
slug="$2"
repo="$3"
start_point="$4"
branch="${5:-feat/$slug}"

[[ "$task_id" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || fail_usage "task-id must be exactly 26 Crockford base32 uppercase characters (example: 01MB8ZEW5W0N2PQ6699VC4N3CH)"
[[ "$slug" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || fail_usage "slug must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ and must not contain '/'"

git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || fail_usage "repo is not a git worktree: $repo"

start_sha="$(git -C "$repo" rev-parse --verify --quiet "$start_point^{commit}" 2>/dev/null)" || fail_usage "start-point does not resolve to a commit: $start_point"
[ -n "$start_sha" ] || fail_usage "start-point does not resolve to a commit: $start_point"

git check-ref-format --branch "$branch" >/dev/null 2>&1 || fail_usage "invalid branch name: $branch"

root="${AUTOPILOT_WT_ROOT:-/fast/seats-twgame/autopilot-wt}"
case "$root" in
  /*) ;;
  *) fail_usage "worktree root must be an absolute path: $root" ;;
esac
mkdir -p "$root"

dir="$root/$task_id-$slug"

if [ -e "$dir" ] || [ -L "$dir" ]; then
  echo "open-worktree.sh: worktree directory already exists: $dir" >&2
  exit 3
fi
if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
  echo "open-worktree.sh: branch already exists: $branch" >&2
  exit 3
fi

git -C "$repo" worktree add --lock --reason "Fleet-Task: $task_id" -b "$branch" "$dir" "$start_sha" 1>&2

printf '%s\n' "$dir"
