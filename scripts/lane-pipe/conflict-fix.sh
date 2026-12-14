#!/usr/bin/env bash
# Merge the configured base, then send unresolved markers to a fresh fix round.
set -eu
source "$(dirname "$0")/common.sh"
short=$1 task=$2
[[ $short =~ ^[a-zA-Z0-9_.-]+$ ]] || exit 2
shopt -s nullglob
matches=("$WORKTREE_ROOT"/hetero-impl-"$short"-*)
if [[ -n ${W:-} ]]; then matches=("$W"); fi
[[ ${#matches[@]} == 1 ]] || { echo "expected one worktree for $short" >&2; exit 2; }
cd "${matches[0]}"
branch=$(git branch --show-current)
[[ $branch == impl/* && -z $(git status --porcelain) ]] || exit 2
git fetch -q origin
if git merge -q --no-edit -m "Merge $BASE into $branch" -m "Fleet-Task: $task" "$BASE"; then
  echo "clean $short"
  exit 0
fi
files=$(git diff --name-only --diff-filter=U)
[[ -n $files ]] || exit 1
git add -u
git commit -q -m "Merge $BASE into $branch (markers for repair)" -m "Fleet-Task: $task"
brief=$STATE/briefs/conflict-$short.md
cat > "$brief" <<EOB
Fleet-Task: $task
Resolve the markers from merging $BASE into $branch in these files:
$files
Keep both sides' intent. Check for remaining markers, run affected tests and
change only what the resolution requires. Let the dispatcher commit the edits.
EOB
git -C "$HETERO_CLONE" fetch -q "$PWD" "HEAD:refs/heads/rs/cf-$short"
exec bash "$BIN/launch-terra.sh" "$task" "cf-$short" "$brief" "rs/cf-$short"
