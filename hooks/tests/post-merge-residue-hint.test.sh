#!/usr/bin/env bash
# post-merge-residue-hint.test.sh — .githooks/post-merge still prints the list-only residue line
# for a scratch directory, and deletes nothing.
. "$(dirname "$0")/lib.sh"

unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR 2>/dev/null || true
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
repo="$TEST_TMP/repo" scratch="$TEST_TMP/scratch"
git init -q -b develop "$repo"
git -C "$repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
git -C "$repo" checkout -q -b side
git -C "$repo" -c user.email=t@t -c user.name=t commit -q --allow-empty -m side
git -C "$repo" checkout -q develop
git -C "$repo" -c user.email=t@t -c user.name=t -c core.hooksPath=/dev/null merge -q --no-ff side -m merge
mkdir -p "$scratch/orphan"
printf 'gitdir: %s/gone/.git/worktrees/orphan\n' "$TEST_TMP" > "$scratch/orphan/.git"

out="$(cd "$repo" && AUTOPILOT_SCRATCH_ROOT="$scratch" bash "$REPO_ROOT/.githooks/post-merge" 0 2>&1)"
assert_exit_code "$?" 0 "post-merge exits 0"
assert_contains "$out" "1 item(s): 0 worktree(s), 1 orphan dir(s)" "post-merge prints the residue line"
assert_file_exists "$scratch/orphan/.git" "post-merge deletes nothing"

finalize_test
