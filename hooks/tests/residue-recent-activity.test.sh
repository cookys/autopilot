# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# residue-recent-activity.test.sh — a brand-new clean worktree (0 commits, branch at the integration ref) looks exactly like a merged one.
# (the JSON reader gets the path through the environment, not argv: an argument naming the worktree on a concurrently running process is, correctly, an in-use signal)
# It must not be listed as clearable and `reap --yes` must not remove it until its on-disk activity is older than the window (2026-10-16 incident).
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_RESIDUE_RECENT_HOURS

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }
G init -q -b develop; echo a > "$SBX/a.txt"; G add a.txt; G commit -q -m base
BASE="$(G rev-parse HEAD)"
WT="$TEST_TMP/wt-fresh"
G worktree add -q "$WT" -b fresh "$BASE"
listed() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.needs_human||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class).join(","))})'; }
class_of() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.worktrees||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class).join(","))})'; }

# fresh: not clearable, not removed
assert_eq "$(listed)" "" "fresh empty worktree is not listed as clearable"
assert_eq "$(class_of)" "live" "fresh empty worktree is classed as in use"
node "$SCRIPT" reap --repo "$SBX" --yes --worktree "$WT" >/dev/null
[ -d "$WT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap --yes removed a fresh worktree"

# negative control: the window turned off (the old behaviour) lists it
assert_eq "$(AUTOPILOT_RESIDUE_RECENT_HOURS=0 listed)" "clean-integrated" "negative control: without the window the same worktree is clearable"

# aged: directory, git admin files and the branch's first reflog line all older than the window
OLD=$(( $(date +%s) - 3*86400 ))
ADMIN="$(git -C "$WT" rev-parse --absolute-git-dir)"
COMMON="$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir)"
sed -i "s/> [0-9]\{10\} /> $OLD /" "$COMMON/logs/refs/heads/fresh"
touch -d "@$OLD" "$WT" "$ADMIN/HEAD" "$ADMIN/index" "$ADMIN/logs/HEAD" 2>/dev/null
assert_eq "$(listed)" "clean-integrated" "aged worktree is clearable"
node "$SCRIPT" reap --repo "$SBX" --yes --worktree "$WT" >/dev/null
[ -d "$WT" ] && fail "reap --yes kept an aged clean-integrated worktree" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# only the branch's first reflog line is new: directory and admin files are old, yet the worktree is still in use
WT2="$TEST_TMP/wt-reflog-only"
G worktree add -q "$WT2" -b reflogonly "$BASE"
ADMIN2="$(git -C "$WT2" rev-parse --absolute-git-dir)"
touch -d "@$OLD" "$WT2" "$ADMIN2/HEAD" "$ADMIN2/index" "$ADMIN2/logs/HEAD" 2>/dev/null
class_of2() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT2" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.worktrees||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class+"|"+e.reason).join(","))})'; }
assert_eq "$(class_of2 | cut -d'|' -f1)" "live" "only a new first reflog line still classes the worktree as in use"
case "$(class_of2)" in *"recent activity"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1));; *) fail "live reason lost its recent-activity text";; esac
# negative control: the same worktree with the reflog line aged too is clearable
COMMON2="$(git -C "$WT2" rev-parse --path-format=absolute --git-common-dir)"
sed -i "s/> [0-9]\{10\} /> $OLD /" "$COMMON2/logs/refs/heads/reflogonly"
assert_eq "$(class_of2 | cut -d'|' -f1)" "clean-integrated" "negative control: with the reflog line aged the worktree is no longer live"

# Merged branches that produced their own commit skip the 24h window. The window stays on (do not set AUTOPILOT_RESIDUE_RECENT_HOURS=0).
class_reason() {
  local wtp="$1"
  node "$SCRIPT" scan --repo "$SBX" --json | WTP="$wtp" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const e=(j.worktrees||[]).find(x=>x.path===process.env.WTP);process.stdout.write(e?e.class+"|"+e.reason:"missing")})'
}

# 1. own commit, merge --no-ff into develop, worktree still fresh and clean → clean-integrated
WT_MERGED="$TEST_TMP/wt-merged-own"
G worktree add -q "$WT_MERGED" -b merged-own "$BASE"
git -C "$WT_MERGED" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own
G merge -q --no-ff merged-own -m 'merge merged-own'
MR="$(class_reason "$WT_MERGED")"
assert_eq "${MR%%|*}" "clean-integrated" "merged branch with its own commit is clean-integrated, not live"
case "$MR" in *"merged branch: recent-activity protection not applied"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1));; *) fail "merged branch reason missing recent-activity skip note: $MR";; esac

# 2. 2026-10-16: fresh worktree, HEAD is the branch creation point and an ancestor of develop → still live
WT_BARE="$TEST_TMP/wt-creation-point"
G worktree add -q "$WT_BARE" -b creation-point "$BASE"
assert_eq "$(class_reason "$WT_BARE" | cut -d'|' -f1)" "live" "creation-point worktree stays live (2026-10-16)"

# 3. own commit, not merged, just created → still live
WT_OPEN="$TEST_TMP/wt-unmerged-own"
G worktree add -q "$WT_OPEN" -b unmerged-own "$BASE"
git -C "$WT_OPEN" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own
assert_eq "$(class_reason "$WT_OPEN" | cut -d'|' -f1)" "live" "unmerged branch with its own commit stays live"

# Own commit fast-forwarded onto develop, no merge commit. This repo merges with
# --no-ff; an ff-only update leaves no second-or-later parent equal to the branch
# tip, so the 24h window still applies. Staying live is the accepted conservative result.
WT_FFOWN="$TEST_TMP/wt-ff-own"
FFBASE="$(G rev-parse HEAD)"
G worktree add -q "$WT_FFOWN" -b ff-own "$FFBASE"
git -C "$WT_FFOWN" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own
G merge -q --ff-only ff-own
[ "$(G rev-parse HEAD)" = "$(git -C "$WT_FFOWN" rev-parse HEAD)" ] || fail "fixture: ff-only of own commit did not land on develop"
assert_eq "$(class_reason "$WT_FFOWN" | cut -d'|' -f1)" "live" "own commit fast-forwarded into develop (no merge commit) stays live"

# 5. synced onto a newer integration commit with no commit of its own stays inside the window
# (pull/merge --ff-only, rebase, reset --hard). HEAD is no longer the creation SHA and is integrated,
# but the reflog never records a commit this branch produced.
G commit -q --allow-empty -m 'integration moves'
NEW="$(G rev-parse HEAD)"
WT_FF="$TEST_TMP/wt-ff-sync"
G worktree add -q "$WT_FF" -b ff-sync "$BASE"
git -C "$WT_FF" -c user.email=t@t -c user.name=t merge -q --ff-only "$NEW"
assert_eq "$(class_reason "$WT_FF" | cut -d'|' -f1)" "live" "fast-forward onto a newer integration commit without an own commit stays live"
WT_RB="$TEST_TMP/wt-rebase-sync"
G worktree add -q "$WT_RB" -b rebase-sync "$BASE"
git -C "$WT_RB" -c user.email=t@t -c user.name=t rebase -q "$NEW"
assert_eq "$(class_reason "$WT_RB" | cut -d'|' -f1)" "live" "rebase onto a newer integration commit without an own commit stays live"
WT_RS="$TEST_TMP/wt-reset-sync"
G worktree add -q "$WT_RS" -b reset-sync "$BASE"
git -C "$WT_RS" -c user.email=t@t -c user.name=t reset -q --hard "$NEW"
assert_eq "$(class_reason "$WT_RS" | cut -d'|' -f1)" "live" "reset --hard onto a newer integration commit without an own commit stays live"

# 6. a side branch synced from develop with `git merge develop` records a develop commit as a
# second parent; once that side branch is merged --no-ff, a fresh worktree sitting at that develop
# commit must still be live (only first-parent merges on the integration branch count).
G commit -q --allow-empty -m 'dev sync point'
SYNC="$(G rev-parse HEAD)"
WT_SIDE="$TEST_TMP/wt-side-sync"
G worktree add -q "$WT_SIDE" -b side-sync "$BASE"
git -C "$WT_SIDE" -c user.email=t@t -c user.name=t commit -q --allow-empty -m side-own
git -C "$WT_SIDE" -c user.email=t@t -c user.name=t merge -q --no-ff "$SYNC" -m 'sync develop into side'
G merge -q --no-ff side-sync -m 'merge side-sync'
WT_ATSYNC="$TEST_TMP/wt-at-sync"
G worktree add -q "$WT_ATSYNC" -b at-sync "$SYNC"
assert_eq "$(class_reason "$WT_ATSYNC" | cut -d'|' -f1)" "live" "fresh worktree at a develop commit that is only a side-branch sync parent stays live"

# 7. two-level merge (fleet): own commit merged --no-ff into impl/<x>, impl/<x> merged --no-ff into develop
WT_TWO="$TEST_TMP/wt-two-level"
G worktree add -q "$WT_TWO" -b two-level "$BASE"
git -C "$WT_TWO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m two-own
G branch impl-two "$(G rev-parse HEAD)"
G checkout -q impl-two
G merge -q --no-ff two-level -m 'merge two-level into impl'
G checkout -q -
G merge -q --no-ff impl-two -m 'merge impl-two'
assert_eq "$(class_reason "$WT_TWO" | cut -d'|' -f1)" "clean-integrated" "two-level --no-ff merge (branch -> impl -> develop) is clean-integrated"

# 8. only no-op HEAD reflog entries are new (a sweep tool ran `git reset` at HEAD): not activity
WT_NOOP="$TEST_TMP/wt-noop-reset"
G worktree add -q "$WT_NOOP" -b noop-reset "$BASE"
ADMINN="$(git -C "$WT_NOOP" rev-parse --absolute-git-dir)"
COMMONN="$(git -C "$WT_NOOP" rev-parse --path-format=absolute --git-common-dir)"
sed -i "s/> [0-9]\{10\} /> $OLD /" "$COMMONN/logs/refs/heads/noop-reset" "$ADMINN/logs/HEAD"
git -C "$WT_NOOP" -c user.email=t@t -c user.name=t reset -q --hard HEAD
touch -d "@$OLD" "$WT_NOOP" "$ADMINN/HEAD" "$ADMINN/index" 2>/dev/null
assert_eq "$(class_reason "$WT_NOOP" | cut -d'|' -f1)" "clean-integrated" "a no-op reset at HEAD does not count as recent activity"
# negative control: a reset that moves HEAD to a new commit is activity
G commit -q --allow-empty -m 'noop-case moves'
git -C "$WT_NOOP" -c user.email=t@t -c user.name=t reset -q --hard "$(G rev-parse HEAD)"
touch -d "@$OLD" "$WT_NOOP" "$ADMINN/HEAD" "$ADMINN/index" 2>/dev/null
assert_eq "$(class_reason "$WT_NOOP" | cut -d'|' -f1)" "live" "a reset that moves HEAD still counts as recent activity"

# 9. logs/HEAD rewritten without a new entry (fresh mtime, newest entry old): not activity
WT_RW="$TEST_TMP/wt-reflog-rewrite"
G worktree add -q "$WT_RW" -b reflog-rewrite "$BASE"
git -C "$WT_RW" -c user.email=t@t -c user.name=t reset -q --hard "$SYNC"   # newest entry moves HEAD
ADMINR="$(git -C "$WT_RW" rev-parse --absolute-git-dir)"
COMMONR="$(git -C "$WT_RW" rev-parse --path-format=absolute --git-common-dir)"
sed -i "s/> [0-9]\{10\} /> $OLD /" "$COMMONR/logs/refs/heads/reflog-rewrite" "$ADMINR/logs/HEAD"
touch -d "@$OLD" "$WT_RW" "$ADMINR/HEAD" "$ADMINR/index" 2>/dev/null
assert_eq "$(class_reason "$WT_RW" | cut -d'|' -f1)" "clean-integrated" "a rewritten logs/HEAD whose newest entry is old is not recent activity"

# 4. merged but lock held → live because of the lock
exec 8>"$WT_MERGED/.autopilot-worktree.lock"
flock -n 8
LK="$(class_reason "$WT_MERGED")"
assert_eq "${LK%%|*}" "live" "merged worktree with a held lock stays live"
case "$LK" in *"worktree lock is held"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1));; *) fail "held-lock reason lost: $LK";; esac
exec 8>&-

finalize_test
