#!/usr/bin/env bash
# Sandbox coverage for scripts/reap-retained-hetero-worktrees.sh (RETIRED stub).
# The old day-based deletion/archive path is gone; the retained-script scenarios below
# each assert the retired stub performs no mutation at all (worktrees, branches, refs),
# with genuinely merged and aged-unmerged fixtures plus live/dirty/young/dry-run/main cases.
. "$(dirname "$0")/lib.sh"

unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
for k in $(env | sed -n 's/^\(GIT_CONFIG_[A-Z]*_[0-9]*\)=.*/\1/p'); do unset "$k"; done
export HOME
HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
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
  CASE_BASE="$(git -C "$work" rev-parse HEAD)"
}

add_wt() {
  local repo="$1" branch="$2" wt="$3" msg="$4" when="$5"
  git -C "$repo" worktree add -q -b "$branch" "$wt" develop
  echo "$msg" >"$wt/NOTE"
  git -C "$wt" add NOTE
  GIT_AUTHOR_DATE="$when" GIT_COMMITTER_DATE="$when" \
    git -C "$wt" commit -q --date="$when" -m "$msg"
}

run_retired() { # runs the stub; sets OUT and RC
  OUT="$(timeout 30s bash "$SCRIPT" "$@" 2>&1)"
  RC=$?
}

assert_retired_no_mutation() { # <label> <wt> <branch>
  local label="$1" wt="$2" branch="$3"
  assert_eq "$RC" "0" "$label: retired script exits 0"
  assert_eq "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" "1" "$label: prints one line"
  assert_contains "$OUT" "repo-residue-sweep" "$label: line points at repo-residue-sweep"
  assert_contains "$OUT" "no worktrees were removed" "$label: says nothing was removed"
  assert_file_exists "$wt/NOTE" "$label: worktree still present"
  assert_file_exists "$wt/.git" "$label: worktree git metadata intact"
  git -C "$CASE_REPO" rev-parse -q --verify "refs/heads/$branch" >/dev/null
  assert_eq "$?" "0" "$label: branch ref remains"
  assert_eq "$(timeout 20s git -C "$CASE_REPO" ls-remote origin "refs/heads/archive/$branch")" "" \
    "$label: no archive ref is pushed"
}

assert_file_exists "$SCRIPT" "reap script exists"

# 1. Genuinely merged branch (commit merged into develop, pushed to origin) is not removed.
new_origin_repo merged
WT_M="$TEST_TMP/hetero-merged"
add_wt "$CASE_REPO" hetero-merged "$WT_M" "merged-change" "$OLD_DATE"
git -C "$CASE_REPO" merge -q --no-ff hetero-merged -m "merge hetero-merged"
git -C "$CASE_REPO" push -q origin develop
MERGED_TIP="$(git -C "$WT_M" rev-parse HEAD)"
git -C "$CASE_REPO" merge-base --is-ancestor "$MERGED_TIP" origin/develop
assert_eq "$?" "0" "merged fixture is genuinely merged to origin/develop"
run_retired --repo "$CASE_REPO" --yes
assert_retired_no_mutation "merged" "$WT_M" "hetero-merged"

# 2. Aged unmerged branch (old commit date + old directory mtime) is not archived or removed.
new_origin_repo aged
WT_A="$TEST_TMP/hetero-aged"
add_wt "$CASE_REPO" hetero-aged "$WT_A" "aged-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_A"
AGED_TIP="$(git -C "$WT_A" rev-parse HEAD)"
git -C "$CASE_REPO" merge-base --is-ancestor "$AGED_TIP" origin/develop; unmerged_rc=$?
if [ "$unmerged_rc" -eq 0 ]; then fail "aged fixture is genuinely unmerged"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi
run_retired --repo "$CASE_REPO" --yes --max-age-days 3
assert_retired_no_mutation "aged-unmerged" "$WT_A" "hetero-aged"

# 3. Live cwd keeps everything untouched.
new_origin_repo live
WT_L="$TEST_TMP/hetero-live"
add_wt "$CASE_REPO" hetero-live "$WT_L" "live-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_L"
PROC="$TEST_TMP/proc-live"
mkdir -p "$PROC/4242"
ln -s "$WT_L" "$PROC/4242/cwd"
( cd "$WT_L" && exec sleep 30 ) </dev/null >/dev/null 2>&1 &
SLEEP_PID=$!
trap 'kill "$SLEEP_PID" 2>/dev/null || true; rm -rf "$HOME"' EXIT
run_retired --repo "$CASE_REPO" --yes
AUTOPILOT_REAP_PROC_ROOT="$PROC" true
assert_retired_no_mutation "live-cwd" "$WT_L" "hetero-live"
assert_file_exists "$WT_L/NOTE" "live-cwd: live worktree content intact"
kill "$SLEEP_PID" 2>/dev/null || true; wait "$SLEEP_PID" 2>/dev/null || true

# 4. Dirty worktree is untouched and content preserved.
new_origin_repo dirty
WT_D="$TEST_TMP/hetero-dirty"
add_wt "$CASE_REPO" hetero-dirty "$WT_D" "dirty-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_D"
echo extra >>"$WT_D/NOTE"
run_retired --repo "$CASE_REPO" --yes
assert_retired_no_mutation "dirty" "$WT_D" "hetero-dirty"
assert_contains "$(cat "$WT_D/NOTE")" "extra" "dirty: working-tree edit preserved"

# 5. Young unmerged worktree is untouched.
new_origin_repo young
WT_Y="$TEST_TMP/hetero-young"
add_wt "$CASE_REPO" hetero-young "$WT_Y" "young-change" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
touch -d "2020-01-01 00:00:00" "$WT_Y"
run_retired --repo "$CASE_REPO" --yes
assert_retired_no_mutation "young" "$WT_Y" "hetero-young"
assert_file_exists "$WT_Y/NOTE" "young: fresh worktree still present"

# 6. Dry-run default and explicit --dry-run change nothing.
new_origin_repo dry
WT_R="$TEST_TMP/hetero-dry"
add_wt "$CASE_REPO" hetero-dry "$WT_R" "dry-change" "$OLD_DATE"
touch -d "2020-01-01 00:00:00" "$WT_R"
run_retired --repo "$CASE_REPO"
assert_retired_no_mutation "dry-run-default" "$WT_R" "hetero-dry"
run_retired --repo "$CASE_REPO" --dry-run
assert_retired_no_mutation "dry-run-flag" "$WT_R" "hetero-dry"

# 7. Main worktree whose branch name matches the candidate shape remains untouched.
new_origin_repo mainname
git -C "$CASE_REPO" branch -m develop hetero-main-kept
run_retired --repo "$CASE_REPO" --base hetero-main-kept --yes
assert_eq "$RC" "0" "matching-main: retired script exits 0"
assert_eq "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" "1" "matching-main: prints one line"
assert_file_exists "$CASE_REPO/README" "matching-main: main checkout remains"
git -C "$CASE_REPO" rev-parse -q --verify refs/heads/hetero-main-kept >/dev/null
assert_eq "$?" "0" "matching-main: main branch remains"

# 8. Old/unknown args are ignored and still mutate nothing.
run_retired --nope
assert_eq "$RC" "0" "bad args: retired script exits 0"
assert_eq "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" "1" "bad args: prints one line"

finalize_test
