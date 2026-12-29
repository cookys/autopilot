#!/usr/bin/env bash
# scripts/mainline-digest.sh — one idempotent git-only call replacing the
# usual `git status` + branch + HEAD + origin/develop merge-base + worktree
# list + unmerged-branch check. Prints ONLY decision fields.
#
# Usage: scripts/mainline-digest.sh [--fetch]
#   --fetch  run `git fetch origin develop` first (the only network use).
# is-ancestor: yes iff HEAD is an ancestor of origin/develop.
set -uo pipefail

FETCH=0
[[ "${1:-}" == "--fetch" ]] && FETCH=1
[[ $# -le 1 ]] || { echo "usage: mainline-digest.sh [--fetch]" >&2; exit 2; }

git rev-parse --git-dir >/dev/null 2>&1 || { echo "mainline-digest: not a git repository" >&2; exit 1; }
if [[ "$FETCH" == 1 ]]; then
  git fetch origin develop:refs/remotes/origin/develop >/dev/null 2>&1 || { echo "mainline-digest: fetch failed (git fetch origin develop:refs/remotes/origin/develop)" >&2; exit 1; }
  # Never report against a stale tracking ref after a successful fetch:
  # the explicit refspec must have left refs/remotes/origin/develop resolvable.
  git rev-parse --verify -q refs/remotes/origin/develop >/dev/null || { echo "mainline-digest: refs/remotes/origin/develop did not resolve after fetch" >&2; exit 1; }
fi

BRANCH="$(git symbolic-ref --short -q HEAD || echo detached)"
STATUS_ERR=""
trap 'rm -f "${STATUS_ERR:-}"' EXIT
STATUS_ERR="$(mktemp)"
if ! STATUS_OUT="$(git status --porcelain 2>"$STATUS_ERR")"; then
  echo "mainline-digest: git status failed: $(head -1 "$STATUS_ERR")" >&2
  rm -f "$STATUS_ERR"
  exit 1
fi
rm -f "$STATUS_ERR"
if [[ -z "$STATUS_OUT" ]]; then DIRTY=0; else DIRTY="$(printf '%s\n' "$STATUS_OUT" | wc -l | tr -d ' ')"; fi
HEAD_SHA="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
WT_COUNT="$(git worktree list --porcelain | grep -c '^worktree ' || true)"

echo "branch=$BRANCH"
echo "dirty=$DIRTY"
echo "HEAD=$HEAD_SHA"
echo "worktrees=$WT_COUNT"

if git rev-parse --verify -q refs/remotes/origin/develop >/dev/null; then
  read -r BEHIND AHEAD <<<"$(git rev-list --left-right --count refs/remotes/origin/develop...HEAD 2>/dev/null)"
  echo "behind_origin/develop=${BEHIND:-unknown}"
  echo "ahead_origin/develop=${AHEAD:-unknown}"
  if git merge-base --is-ancestor HEAD refs/remotes/origin/develop 2>/dev/null; then
    echo "is-ancestor=yes"
  else
    echo "is-ancestor=no"
  fi
  UNMERGED=0
  while read -r b; do
    [[ -n "$b" ]] || continue
    git merge-base --is-ancestor "$b" refs/remotes/origin/develop 2>/dev/null || UNMERGED=$((UNMERGED + 1))
  done < <(git for-each-ref --format='%(refname:short)' refs/heads/)
  echo "unmerged_branches=$UNMERGED"
else
  echo "behind_origin/develop=unknown"
  echo "ahead_origin/develop=unknown"
  echo "is-ancestor=unknown"
  echo "unmerged_branches=unknown"
fi
exit 0
