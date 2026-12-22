#!/usr/bin/env bash
# Sandbox coverage for scripts/reap-retained-hetero-worktrees.sh (RETIRED stub).
# The old day-based deletion and archive-push path is gone; the script must print one line
# pointing at repo-residue-sweep and exit 0 without touching any worktree or ref.
. "$(dirname "$0")/lib.sh"

unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
export HOME
HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git config --global protocol.file.allow always
git config --global user.name t
git config --global user.email t@t
SCRIPT="$REPO_ROOT/scripts/reap-retained-hetero-worktrees.sh"

assert_file_exists "$SCRIPT" "reap script exists"

setup_case() {
  local label="$1"
  local bare="$TEST_TMP/${label}-origin.git"
  local work="$TEST_TMP/${label}-repo"
  git init -q --bare "$bare"
  git -C "$bare" symbolic-ref HEAD refs/heads/develop
  git -c protocol.file.allow=always clone -q "$bare" "$work"
  git -C "$work" config user.email t@t
  git -C "$work" config user.name t
  git -C "$work" checkout -q -b develop
  echo base >"$work/README"
  git -C "$work" add README
  git -C "$work" commit -qm base
  git -C "$work" push -q -u origin develop
  git -C "$work" worktree add -q -b hetero-merged "$TEST_TMP/${label}-merged" develop
  echo change >"$TEST_TMP/${label}-merged/NOTE"
  git -C "$TEST_TMP/${label}-merged" add NOTE
  git -C "$TEST_TMP/${label}-merged" commit -qm change
  git -C "$work" worktree add -q -b hetero-unmerged "$TEST_TMP/${label}-unmerged" develop
  echo other >"$TEST_TMP/${label}-unmerged/NOTE"
  git -C "$TEST_TMP/${label}-unmerged" add NOTE
  git -C "$TEST_TMP/${label}-unmerged" commit -qm other
  touch -d "2020-01-01 00:00:00" "$TEST_TMP/${label}-merged" "$TEST_TMP/${label}-unmerged"
  CASE_REPO="$work"
  CASE_MERGED="$TEST_TMP/${label}-merged"
  CASE_UNMERGED="$TEST_TMP/${label}-unmerged"
}

setup_case retired
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --yes 2>&1)"
rc=$?
assert_eq "$rc" "0" "retired script exits 0"
assert_eq "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" "1" "retired script prints one line"
assert_contains "$out" "repo-residue-sweep" "line points at repo-residue-sweep"
assert_file_exists "$CASE_MERGED/NOTE" "merged worktree is not deleted"
assert_file_exists "$CASE_UNMERGED/NOTE" "unmerged worktree is not deleted"
assert_file_exists "$CASE_REPO/README" "main checkout remains"
git -C "$CASE_REPO" rev-parse -q --verify refs/heads/hetero-merged >/dev/null
assert_eq "$?" "0" "merged branch remains"
assert_eq "$(timeout 20s git -C "$CASE_REPO" ls-remote origin refs/heads/archive/hetero-unmerged)" "" "no archive ref is pushed"

out="$(timeout 30s bash "$SCRIPT" --nope 2>&1)"
rc=$?
assert_eq "$rc" "0" "retired script ignores old args and exits 0"
assert_eq "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" "1" "old args still print one line"
assert_contains "$out" "no worktrees were removed" "stub says nothing was removed"

finalize_test
