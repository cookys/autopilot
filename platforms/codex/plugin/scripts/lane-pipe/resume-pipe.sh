#!/usr/bin/env bash
# resume-pipe.sh <name> <worktree> <task> — re-enter the pipe at an existing
# committed tip (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2). When the implementation
# engine died AFTER the commit (or the closeout stopped before the review), the
# work is not re-dispatched as implement: the review/gate/merge path re-runs
# from the tip. This script verifies the worktree exists and its HEAD resolves,
# then hands to pipe4.sh unchanged.
set -eu
n=${1:-}
wt=${2:-}
task=${3:-}
[[ $n =~ ^[a-zA-Z0-9_.-]+$ && -n $wt && -n $task ]] || {
  echo "usage: resume-pipe.sh <name> <worktree> <task>" >&2
  exit 2
}
[[ -d $wt ]] || { echo "resume-pipe: worktree missing: $wt" >&2; exit 3; }
sha=$(git -C "$wt" rev-parse HEAD 2>/dev/null) || {
  echo "resume-pipe: HEAD does not resolve in $wt" >&2
  exit 3
}
echo "resume-pipe: $n tip=$sha worktree=$wt" >&2
exec "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pipe4.sh" "$n" "$wt" "$task"
