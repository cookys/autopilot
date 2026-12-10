#!/usr/bin/env bash
# Sandbox coverage for scripts/reap-retained-hetero-worktrees.sh.
. "$(dirname "$0")/lib.sh"

export HOME
HOME="$(mktemp -d)"
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
# Own throwaway global config: never write the shared scripts/lib/test-gitconfig.
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git config --global protocol.file.allow always
git config --global user.name t
git config --global user.email t@t
SCRIPT="$REPO_ROOT/scripts/reap-retained-hetero-worktrees.sh"
OLD_DATE="2020-01-01T00:00:00Z"

new_origin_repo() {
  local label="$1"
  local bare="$TEST_TMP/${label}-origin.git"
  local work="$TEST_TMP/${label}-repo"
  git init -q --bare "$bare"
  git -C "$bare" symbolic-ref HEAD refs/heads/develop
  git -c protocol.file.allow=always clone -q "$bare" "$work"
  git -C "$work" checkout -q -b develop
  echo base >"$work/README"
  git -C "$work" add README
  GIT_AUTHOR_DATE="$OLD_DATE" GIT_COMMITTER_DATE="$OLD_DATE" \
    git -C "$work" commit -q --date="$OLD_DATE" -m "base"
  git -C "$work" push -q -u origin develop
  CASE_REPO="$work"
}

add_wt() {
  local repo="$1" branch="$2" wt="$3" msg="$4" when="$5"
  git -C "$repo" worktree add -q -b "$branch" "$wt" develop
  echo "$msg" >"$wt/NOTE"
  git -C "$wt" add NOTE
  GIT_AUTHOR_DATE="$when" GIT_COMMITTER_DATE="$when" \
    git -C "$wt" commit -q --date="$when" -m "$msg"
}

assert_file_exists "$SCRIPT" "reap script exists"

# 1. Merged tip is removed.
new_origin_repo merged
WT_M="$TEST_TMP/hetero-merged"
add_wt "$CASE_REPO" hetero-merged "$WT_M" "merged-change" "$OLD_DATE"
git -C "$CASE_REPO" merge -q --no-ff hetero-merged -m "merge hetero-merged"
git -C "$CASE_REPO" push -q origin develop
tip_m="$(git -C "$WT_M" rev-parse HEAD)"
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --yes)"
rc=$?
assert_eq "$rc" "0" "merged reap exits 0"
assert_contains "$out" "remove $WT_M hetero-merged merged" "merged line"
assert_file_absent "$WT_M" "merged worktree removed"
assert_eq "$(git -C "$CASE_REPO" branch --list hetero-merged)" "" "merged branch deleted"
assert_eq "$(git -C "$CASE_REPO" rev-parse --verify develop)" "$(git -C "$CASE_REPO" rev-parse HEAD)" "develop remains"

# 2. Clean, older than 3 days, unmerged: archive then remove after readback.
new_origin_repo old
WT_O="$TEST_TMP/hetero-old"
add_wt "$CASE_REPO" hetero-old "$WT_O" "old-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_O"
tip_o="$(git -C "$WT_O" rev-parse HEAD)"
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --yes)"
rc=$?
assert_eq "$rc" "0" "old reap exits 0"
assert_contains "$out" "archive+remove $WT_O hetero-old aged_clean" "old line"
assert_file_absent "$WT_O" "old worktree removed"
remote_o="$(timeout 20s git -C "$CASE_REPO" ls-remote origin refs/heads/archive/hetero-old)"
assert_eq "$remote_o" "$tip_o	refs/heads/archive/hetero-old" "archive ref matches tip"
assert_eq "$(git -C "$CASE_REPO" branch --list hetero-old)" "" "old branch deleted"

# 3. Live cwd keeps the worktree.
new_origin_repo live
WT_L="$TEST_TMP/hetero-live"
add_wt "$CASE_REPO" hetero-live "$WT_L" "live-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_L"
PROC="$TEST_TMP/proc-live"
mkdir -p "$PROC/4242"
ln -s "$WT_L" "$PROC/4242/cwd"
out="$(timeout 30s env AUTOPILOT_REAP_PROC_ROOT="$PROC" bash "$SCRIPT" --repo "$CASE_REPO" --yes)"
assert_contains "$out" "keep $WT_L hetero-live live_cwd" "live cwd kept"
assert_file_exists "$WT_L/NOTE" "live worktree still present"
assert_eq "$(timeout 20s git -C "$CASE_REPO" ls-remote origin refs/heads/archive/hetero-live)" "" "live tree was not archived"

# 4. Dirty worktree is kept.
new_origin_repo dirty
WT_D="$TEST_TMP/hetero-dirty"
add_wt "$CASE_REPO" hetero-dirty "$WT_D" "dirty-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_D"
echo extra >>"$WT_D/NOTE"
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --yes)"
assert_contains "$out" "keep $WT_D hetero-dirty dirty" "dirty kept"
assert_file_exists "$WT_D/NOTE" "dirty worktree still present"

# 5. Younger than 3 days and unmerged is kept.
new_origin_repo young
WT_Y="$TEST_TMP/hetero-young"
add_wt "$CASE_REPO" hetero-young "$WT_Y" "young-change" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --yes)"
assert_contains "$out" "keep $WT_Y hetero-young within_max_age" "young kept"
assert_file_exists "$WT_Y/NOTE" "young worktree still present"

# 6. Default dry-run changes nothing.
new_origin_repo dry
WT_R="$TEST_TMP/hetero-dry"
add_wt "$CASE_REPO" hetero-dry "$WT_R" "dry-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_R"
tip_r="$(git -C "$WT_R" rev-parse HEAD)"
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --dry-run)"
assert_contains "$out" "archive+remove $WT_R hetero-dry aged_clean" "dry-run lists archive"
assert_file_exists "$WT_R/NOTE" "dry-run leaves the worktree"
assert_eq "$(timeout 20s git -C "$CASE_REPO" ls-remote origin refs/heads/archive/hetero-dry)" "" "dry-run does not push"
assert_eq "$(git -C "$CASE_REPO" rev-parse hetero-dry)" "$tip_r" "dry-run leaves the branch"

# Bad args.
set +e
timeout 15s bash "$SCRIPT" --nope >/tmp/reap-retained-bad.out 2>/tmp/reap-retained-bad.err
bad_rc=$?
set -e
assert_eq "$bad_rc" "2" "bad args exit 2"

# Main worktree is never a candidate even when its branch name matches.
new_origin_repo mainname
git -C "$CASE_REPO" branch -m develop hetero-main-kept
out="$(timeout 30s bash "$SCRIPT" --repo "$CASE_REPO" --base hetero-main-kept --yes)"
assert_not_contains "$out" "$CASE_REPO" "main worktree is omitted"
assert_file_exists "$CASE_REPO/README" "main checkout remains"

finalize_test
