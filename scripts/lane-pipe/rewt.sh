#!/usr/bin/env bash
# Recreate a retired implementation worktree. Prints name|path on success.
# COMPAT ONLY since fleet 01MA5P31X7ZBGZS5WVABSE8FGR: dispatch-hetero keeps a committed tip's
# worktree until merge / lane end, and after-run.sh uses that kept worktree directly. This is only
# reached for runs dispatched before the contract. Removable once no residue record older than the
# contract (outcome=committed, worktree_kept=false) is still awaiting merge.
set -eu
source "$(dirname "$0")/common.sh"
# Same sparse_exclude_dirs policy as dispatch-hetero.sh (lib/sparse-worktree.sh): a repo
# that configures exclusions gets its recreated worktree thinned here too; an unconfigured
# repo takes the legacy path unchanged (no config grep hit, no node spawn).
source "$AP/scripts/lib/sparse-worktree.sh"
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
  SPARSE_EXCLUDED_JSON='[]'
  SPARSE_ADD_ARGS=()
  if sparse_config_configured "$REPO" ".claude/dispatch-config.md"; then
    # Invalid config: one stderr line, full checkout, tree creation proceeds — the same
    # fallback the hetero rail's parser implements.
    SPARSE_EXCLUDED_JSON="$(sparse_excluded_dirs_parse "$REPO" /dev/null '[]' ".claude/dispatch-config.md" 1 rewt)" || SPARSE_EXCLUDED_JSON='[]'
    [[ $SPARSE_EXCLUDED_JSON == '[]' ]] || SPARSE_ADD_ARGS=(--no-checkout)
  fi
  sparse_worktree_git "$SPARSE_EXCLUDED_JSON" -C "$REPO" worktree add -q "${SPARSE_ADD_ARGS[@]}" "$wt" "$branch"
  if [[ $SPARSE_EXCLUDED_JSON != '[]' ]]; then
    # Apply failure fails the tree creation, exactly like dispatch-hetero.sh's apply path.
    sparse_worktree_apply "$wt" "$SPARSE_EXCLUDED_JSON" rewt "$REPO" || {
      git -C "$REPO" worktree remove --force "$wt" >/dev/null 2>&1 || true
      exit 1
    }
  elif [ "$(git -C "$wt" config --get core.sparseCheckout 2>/dev/null || true)" = "true" ]; then
    sparse_worktree_disable_inherited "$wt" rewt "$REPO" || exit 1
  fi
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
