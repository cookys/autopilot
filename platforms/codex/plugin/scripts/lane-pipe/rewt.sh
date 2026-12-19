#!/usr/bin/env bash
# Recreate a retired implementation worktree. Prints name|path on success.
# COMPAT ONLY since fleet 01MA5P31X7ZBGZS5WVABSE8FGR: dispatch-hetero keeps a committed tip's
# worktree until merge / lane end, and after-run.sh uses that kept worktree directly. This is only
# reached for runs dispatched before the contract. Removable once no residue record older than the
# contract (outcome=committed, worktree_kept=false) is still awaiting merge.
set -eu
source "$(dirname "$0")/common.sh"
name=$1 branch=$2
[[ $name =~ ^[a-zA-Z0-9_.-]+$ ]] && git check-ref-format --branch "$branch" >/dev/null || exit 2
wt=$(git -C "$REPO" worktree list --porcelain | awk -v branch="refs/heads/$branch" '
  /^worktree / { path=substr($0,10) }
  $1=="branch" && $2==branch { print path }')
if [[ -z $wt ]]; then
  wt=$WORKTREE_ROOT/rewt-$name
  paths=$(git -C "$HETERO_CLONE" diff --name-only "$BASE...$branch" --)
  if grep -qE '(^|/)(target|\.target-local)/' <<<"$paths"; then
    echo "rewt: refusing build artifacts on $branch" >&2
    exit 9
  fi
  # The dispatch clone is a local path: allow the file transport even where an
  # inherited environment denies it (GIT_ALLOW_PROTOCOL wins over protocol.*
  # config, so this also covers a GIT_CONFIG_* injection).
  GIT_ALLOW_PROTOCOL=file git -C "$REPO" fetch -q "$HETERO_CLONE" "refs/heads/$branch:refs/heads/$branch"
  git -C "$REPO" worktree add -q "$wt" "$branch"
fi
if [[ ${3:-} == --merge-develop ]]; then
  git -C "$REPO" fetch -q origin
  if ! git -C "$wt" merge -q --no-edit -m "Merge $BASE into $branch" -m "Fleet-Task: $4" "$BASE"; then
    git -C "$wt" merge --abort
    echo "CONFLICT $name" >&2
    exit 1
  fi
fi
echo "$name|$wt"
