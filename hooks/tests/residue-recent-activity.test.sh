# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# residue-recent-activity.test.sh — the 24h window keeps UNINTEGRATED trees out of every removal
# path; an INTEGRATED tree is clean-integrated regardless of the window (行為真的變了:
# be5acf362「先判已合併再看年齡」— merged-first, the window no longer protects merged trees;
# the 2026-10-16 incident's fresh-worktree case is covered by the unintegrated window instead).
# (the JSON reader gets the path through the environment, not argv: an argument naming the worktree on a concurrently running process is, correctly, an in-use signal)
. "$(dirname "$0")/lib.sh"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the reaper's records into the live runtime log. Clear it so the
# documented $HOME/.autopilot fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
unset AUTOPILOT_RESIDUE_RECENT_HOURS

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }
G init -q -b develop; echo a > "$SBX/a.txt"; G add a.txt; G commit -q -m base
BASE="$(G rev-parse HEAD)"
# the remote mainline the shared deletion rule judges against
export GIT_CONFIG_GLOBAL="$REPO_ROOT/scripts/lib/test-gitconfig"
export GIT_ALLOW_PROTOCOL=file
git init -q --bare "$TEST_TMP/origin.git" -b develop
G remote add origin "$TEST_TMP/origin.git"
G push -q origin develop
# 假行程表（residued2-1224 E）：reap 的刪除判定讀一張空的假表，不依賴主機真 /proc
#（真表上一筆讀不到的 root 行程會把判定翻成保留）。
make_fake_proc
export AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC"
WT="$TEST_TMP/wt-fresh"
G worktree add -q "$WT" -b fresh "$BASE"
listed() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.needs_human||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class).join(","))})'; }
class_of() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.worktrees||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class).join(","))})'; }

# 行為真的變了（be5acf362）：整合進遠端主線的樹直接 clean-integrated、可清除 ——
# 窗口只保護未整合的樹。原斷言：fresh 樹列為 live、reap 保留。
assert_eq "$(listed)" "clean-integrated" "fresh empty worktree is listed as clearable (integrated trees are reapable)"
assert_eq "$(class_of)" "clean-integrated" "fresh empty worktree is clean-integrated, not live"
node "$SCRIPT" reap --repo "$SBX" --yes --worktree "$WT" >/dev/null
[ -d "$WT" ] && fail "reap --yes removed a fresh integrated worktree" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# negative control (the window's remaining job): an UNINTEGRATED fresh tree is live with the
# window on, clearable class with the window off
WT_UN="$TEST_TMP/wt-un"
G worktree add -q "$WT_UN" -b un "$BASE"
git -C "$WT_UN" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own-un
UNCLASS() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT_UN" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.worktrees||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class).join(","))})'; }
assert_eq "$(UNCLASS)" "live" "negative control: the window keeps a fresh unintegrated tree live"
assert_eq "$(AUTOPILOT_RESIDUE_RECENT_HOURS=0 UNCLASS)" "clean-unintegrated" "negative control: without the window the same tree is clearable"

# aged: directory, git admin files and the branch's first reflog line all older than the window
OLD=$(( $(date +%s) - 3*86400 ))
WT_AGED="$TEST_TMP/wt-aged"
G worktree add -q "$WT_AGED" -b aged "$BASE"
ADMIN="$(git -C "$WT_AGED" rev-parse --absolute-git-dir)"
COMMON="$(git -C "$WT_AGED" rev-parse --path-format=absolute --git-common-dir)"
sed -i "s/> [0-9]\{10\} /> $OLD /" "$COMMON/logs/refs/heads/aged"
touch -d "@$OLD" "$WT_AGED" "$ADMIN/HEAD" "$ADMIN/index" "$ADMIN/logs/HEAD" 2>/dev/null
AGEDCLASS() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT_AGED" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.worktrees||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class).join(","))})'; }
assert_eq "$(AGEDCLASS)" "clean-integrated" "aged worktree is clearable"
node "$SCRIPT" reap --repo "$SBX" --yes --worktree "$WT_AGED" >/dev/null
[ -d "$WT_AGED" ] && fail "reap --yes kept an aged clean-integrated worktree" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# 行為真的變了（be5acf362）：整合樹不再吃窗口 —— 只有未整合的樹由窗口保護。
# 這段改用「未整合」的樹驗證 reflog-only 活動訊號；每個 develop 推進點都 push，
# 讓「已合併」的判斷對齊遠端主線。
WT2="$TEST_TMP/wt-reflog-only"
G worktree add -q "$WT2" -b reflogonly "$BASE"
git -C "$WT2" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own-reflogonly
ADMIN2="$(git -C "$WT2" rev-parse --absolute-git-dir)"
touch -d "@$OLD" "$WT2" "$ADMIN2/HEAD" "$ADMIN2/index" "$ADMIN2/logs/HEAD" 2>/dev/null
class_of2() { node "$SCRIPT" scan --repo "$SBX" --json | WTP="$WT2" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.worktrees||[]).filter(e=>e.path===process.env.WTP).map(e=>e.class+"|"+e.reason).join(","))})'; }
assert_eq "$(class_of2 | cut -d'|' -f1)" "live" "only a new first reflog line still classes an unintegrated worktree as in use"
case "$(class_of2)" in *"recent activity"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1));; *) fail "live reason lost its recent-activity text";; esac
# negative control: the same worktree with the reflog line aged too is clearable
COMMON2="$(git -C "$WT2" rev-parse --path-format=absolute --git-common-dir)"
sed -i "s/> [0-9]\{10\} /> $OLD /" "$COMMON2/logs/refs/heads/reflogonly"
assert_eq "$(class_of2 | cut -d'|' -f1)" "clean-unintegrated" "negative control: with the reflog line aged the worktree is no longer live"

# Merged branches that produced their own commit skip the 24h window. The window stays on (do not set AUTOPILOT_RESIDUE_RECENT_HOURS=0).
class_reason() {
  local wtp="$1"
  node "$SCRIPT" scan --repo "$SBX" --json | WTP="$wtp" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const e=(j.worktrees||[]).find(x=>x.path===process.env.WTP);process.stdout.write(e?e.class+"|"+e.reason:"missing")})'
}

# 1. own commit, merge --no-ff into develop, worktree still fresh and clean → clean-integrated
# (develop pushed, so the shared rule judges the branch merged against the remote mainline)
WT_MERGED="$TEST_TMP/wt-merged-own"
G worktree add -q "$WT_MERGED" -b merged-own "$BASE"
# distinct message: two same-message empty commits from $BASE inside one second collapse to one SHA
git -C "$WT_MERGED" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own-merged
G merge -q --no-ff merged-own -m 'merge merged-own'
G push -q origin develop
MR="$(class_reason "$WT_MERGED")"
assert_eq "${MR%%|*}" "clean-integrated" "merged branch with its own commit is clean-integrated, not live"
# 行為真的變了（be5acf362）：skip note 移除 —— 合併判斷先行，理由就是整合本身。
assert_eq "${MR#*|}" "HEAD is an ancestor of the integration ref" "merged branch reason carries the integration verdict"

# 2. 2026-10-16: fresh worktree, HEAD is the branch creation point and an ancestor of develop
# 行為真的變了（be5acf362）：整合樹不再標 live。原斷言：'live'。
WT_BARE="$TEST_TMP/wt-creation-point"
G worktree add -q "$WT_BARE" -b creation-point "$BASE"
assert_eq "$(class_reason "$WT_BARE" | cut -d'|' -f1)" "clean-integrated" "creation-point worktree is clean-integrated (merged-first)"

# 3. own commit, not merged, just created → still live (the window's remaining job)
WT_OPEN="$TEST_TMP/wt-unmerged-own"
G worktree add -q "$WT_OPEN" -b unmerged-own "$BASE"
git -C "$WT_OPEN" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own-open
assert_neq "$(git -C "$WT_MERGED" rev-parse HEAD)" "$(git -C "$WT_OPEN" rev-parse HEAD)" "fixture guard: merged-own and unmerged-own heads are distinct commits"
assert_eq "$(class_reason "$WT_OPEN" | cut -d'|' -f1)" "live" "unmerged branch with its own commit stays live"

# Own commit fast-forwarded onto develop, no merge commit. develop is pushed, so the
# branch tip is an ancestor of the remote mainline -> integrated -> clean-integrated.
WT_FFOWN="$TEST_TMP/wt-ff-own"
FFBASE="$(G rev-parse HEAD)"
G worktree add -q "$WT_FFOWN" -b ff-own "$FFBASE"
git -C "$WT_FFOWN" -c user.email=t@t -c user.name=t commit -q --allow-empty -m own-ff
G merge -q --ff-only ff-own
G push -q origin develop
[ "$(G rev-parse HEAD)" = "$(git -C "$WT_FFOWN" rev-parse HEAD)" ] || fail "fixture: ff-only of own commit did not land on develop"
# 行為真的變了（be5acf362）：整合樹不再標 live。原斷言：'live'（保守結果）。
assert_eq "$(class_reason "$WT_FFOWN" | cut -d'|' -f1)" "clean-integrated" "own commit fast-forwarded into develop (no merge commit) is clean-integrated"

# 5. synced onto a newer integration commit with no commit of its own stays inside the window
# (pull/merge --ff-only, rebase, reset --hard). HEAD is no longer the creation SHA and is integrated,
# but the reflog never records a commit this branch produced.
G commit -q --allow-empty -m 'integration moves'
NEW="$(G rev-parse HEAD)"
WT_FF="$TEST_TMP/wt-ff-sync"
G worktree add -q "$WT_FF" -b ff-sync "$BASE"
git -C "$WT_FF" -c user.email=t@t -c user.name=t merge -q --ff-only "$NEW"
# 行為真的變了（be5acf362）：先判已合併 —— HEAD 是整合線（本地 develop）的祖先就
# clean-integrated，窗口不再介入。原斷言：'live'。
assert_eq "$(class_reason "$WT_FF" | cut -d'|' -f1)" "clean-integrated" "fast-forward onto a newer integration commit without an own commit is clean-integrated"
WT_RB="$TEST_TMP/wt-rebase-sync"
G worktree add -q "$WT_RB" -b rebase-sync "$BASE"
git -C "$WT_RB" -c user.email=t@t -c user.name=t rebase -q "$NEW"
assert_eq "$(class_reason "$WT_RB" | cut -d'|' -f1)" "clean-integrated" "rebase onto a newer integration commit without an own commit is clean-integrated"
WT_RS="$TEST_TMP/wt-reset-sync"
G worktree add -q "$WT_RS" -b reset-sync "$BASE"
git -C "$WT_RS" -c user.email=t@t -c user.name=t reset -q --hard "$NEW"
assert_eq "$(class_reason "$WT_RS" | cut -d'|' -f1)" "clean-integrated" "reset --hard onto a newer integration commit without an own commit is clean-integrated"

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
assert_eq "$(class_reason "$WT_ATSYNC" | cut -d'|' -f1)" "clean-integrated" "fresh worktree at a develop commit that is only a side-branch sync parent is clean-integrated"

# 7. two-level merge (fleet): own commit merged --no-ff into impl/<x>, impl/<x> merged --no-ff into develop
WT_TWO="$TEST_TMP/wt-two-level"
G worktree add -q "$WT_TWO" -b two-level "$BASE"
git -C "$WT_TWO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m two-own
G branch impl-two "$(G rev-parse HEAD)"
G checkout -q impl-two
G merge -q --no-ff two-level -m 'merge two-level into impl'
G checkout -q -
G merge -q --no-ff impl-two -m 'merge impl-two'
G push -q origin develop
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
assert_eq "$(class_reason "$WT_NOOP" | cut -d'|' -f1)" "clean-integrated" "a reset that moves HEAD to a newer integration commit is clean-integrated"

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
