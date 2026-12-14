#!/usr/bin/env bash
# finish-hygiene-check.sh <repo>
# Print local branches other than the integration target and linked worktrees other than the main
# checkout. Exit 0 when both lists are empty.
#
# The target is scripts/lib/merged-status.js's integrationTarget, read through its CLI (this file is bash
# and must not link against node): origin/HEAD's name, else local develop, else main, else develop. The old
# check here read the two LOCAL branches directly and refused when neither existed; that refusal is kept
# (a hygiene check with no trunk to compare against has nothing to say), so a derived name with no local
# ref is still an error.
set -euo pipefail

repo="${1:?usage: finish-hygiene-check.sh <repo>}"
git -C "$repo" rev-parse --is-inside-work-tree >/dev/null

lib="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)/merged-status.js"
target=""
if [ -f "$lib" ]; then
  # The CLI prints {"target":"<name>"} and exits 1 when the repo is not a work tree (already refused above).
  target="$(node "$lib" target "$repo" 2>/dev/null | sed -n 's/.*"target":"\([^"]*\)".*/\1/p')" || target=""
fi
if [ -z "$target" ]; then
  echo "no trunk (develop or main)" >&2
  exit 1
fi
# The comparison is against a LOCAL branch: a derived name that only exists as a remote ref (or not at all)
# has nothing to list branches against, which is the same "no trunk" case as before.
if ! git -C "$repo" show-ref --verify --quiet "refs/heads/$target"; then
  echo "no trunk (develop or main)" >&2
  exit 1
fi
trunk="$target"

dirty=0
while IFS= read -r branch; do
  [ -z "$branch" ] && continue
  [ "$branch" = "$trunk" ] && continue
  printf 'branch %s\n' "$branch"
  dirty=1
done < <(git -C "$repo" for-each-ref --format='%(refname:short)' refs/heads)

main_wt="$(git -C "$repo" worktree list --porcelain | awk '/^worktree /{print substr($0, 10); exit}')"
while IFS= read -r wt; do
  [ -z "$wt" ] && continue
  [ "$wt" = "$main_wt" ] && continue
  printf 'worktree %s\n' "$wt"
  dirty=1
done < <(git -C "$repo" worktree list --porcelain | awk '/^worktree /{print substr($0, 10)}')

exit "$dirty"
