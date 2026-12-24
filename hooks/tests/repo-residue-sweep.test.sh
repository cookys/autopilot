# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# repo-residue-sweep.test.sh — repo-wide residue: classification from git facts, preserve that
# verifies before it claims, reap that refuses everything it cannot prove safe.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the reaper's records into the live runtime log. Clear it so the
# documented $HOME/.autopilot fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }
G init -q -b develop; echo a > "$SBX/a.txt"; G add a.txt; G commit -q -m base
BASE="$(G rev-parse HEAD)"
# A bare origin with the mainline pushed: the shared deletion rule only deletes
# a worktree/branch whose tip is an ancestor of the REMOTE trunk, so the
# "deletable" fixtures below need a remote mainline to be deletable at all.
# Same env recipe as the node suites (scripts/lib/test-git-env.js): the fixed
# test gitconfig allows the file transport for every fixture subprocess.
export GIT_CONFIG_GLOBAL="$REPO_ROOT/scripts/lib/test-gitconfig"
export GIT_ALLOW_PROTOCOL=file
git init -q --bare "$TEST_TMP/origin.git" -b develop
G remote add origin "$TEST_TMP/origin.git"
G push -q origin HEAD:refs/heads/develop
# 假行程表（residued2-1224 E）：期待「會被刪」的判定不依賴主機的 /proc ——
# 真主機上讀不到的 root 行程會把判定翻成 needs_root_query 保留。
make_fake_proc
export AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC"
field() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);let v=j;for(const k of process.argv[1].split(".")){v=v==null?undefined:v[k];}process.stdout.write(v===undefined?"<undef>":(typeof v==="object"?JSON.stringify(v):String(v)));})' "$2"; }

# fixtures: five worktrees + branches
mk_wt() { G worktree add -q "$TEST_TMP/wt-$1" -b "$1" "$BASE" 2>/dev/null; }
mk_wt integrated-clean;   # branch tip == BASE → integrated
mk_wt unintegrated-clean; git -C "$TEST_TMP/wt-unintegrated-clean" -c user.email=t@t -c user.name=t commit -q --allow-empty -m ahead
mk_wt dirty-one; echo staged > "$TEST_TMP/wt-dirty-one/s.txt"; git -C "$TEST_TMP/wt-dirty-one" add s.txt; echo unstaged >> "$TEST_TMP/wt-dirty-one/a.txt"; echo untracked > "$TEST_TMP/wt-dirty-one/u.txt"
mk_wt live-one; exec 9>"$TEST_TMP/wt-live-one/.autopilot-worktree.lock"; flock -n 9
mk_wt gone-one; rm -rf "$TEST_TMP/wt-gone-one"
G branch merged-branch "$BASE"          # integrated, not checked out
G branch ahead-branch unintegrated-clean # unintegrated, not checked out

# ---------------------------------------------------------------- scan
OUT="$(node "$SCRIPT" scan --repo "$SBX")"; RC=$?
assert_eq "$RC" "0" "scan exit 0"
assert_eq "$(field "$OUT" summary.worktrees.clean-integrated)" "1" "scan: clean-integrated"
assert_eq "$(field "$OUT" summary.worktrees.clean-unintegrated)" "1" "scan: clean-unintegrated"
assert_eq "$(field "$OUT" summary.worktrees.dirty)" "1" "scan: dirty"
assert_eq "$(field "$OUT" summary.worktrees.live)" "1" "scan: live (lock held)"
assert_eq "$(field "$OUT" summary.worktrees.missing-dir)" "1" "scan: missing-dir"
assert_eq "$(field "$OUT" summary.branches.integrated)" "1" "scan: integrated branch (merged-branch)"
assert_eq "$(field "$OUT" summary.branches.unintegrated)" "1" "scan: unintegrated branch (ahead-branch)"
assert_eq "$(field "$OUT" summary.branches.checked-out)" "6" "scan: checked-out branches (with a remote mainline the integration ref resolves to origin/develop, so the local develop is classified checked-out like the rest)"
assert_contains "$OUT" '"dirty_lines":3' "scan: dirty inventory counts staged+unstaged+untracked"
# scan touched nothing
assert_eq "$(G worktree list | wc -l)" "6" "scan is read-only (worktrees)"

# ---------------------------------------------------------------- reap without preserve: dirty/live/unintegrated stay
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes)"; RC=$?
assert_eq "$RC" "0" "reap exit 0 (nothing it was asked to remove was left)"
[ -d "$TEST_TMP/wt-integrated-clean" ] && fail "reap: clean-integrated removed" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
[ -d "$TEST_TMP/wt-unintegrated-clean" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: clean-unintegrated kept"
[ -d "$TEST_TMP/wt-dirty-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: dirty kept without preserve record"
[ -d "$TEST_TMP/wt-live-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: live kept"
assert_contains "$OUT" '"why":"no verified preserve record under --preserve-dir"' "reap: dirty kept names the reason"
G rev-parse --verify --quiet refs/heads/merged-branch >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: integrated branch stays without --delete-branches"
G rev-parse --verify --quiet refs/heads/ahead-branch >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: unintegrated branch kept"
G rev-parse --verify --quiet refs/heads/integrated-clean >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: branch of a removed worktree is only deleted when integrated AND not checked out — it IS integrated, so it goes on the next pass or now"
assert_contains "$(field "$OUT" actions.worktrees_removed)" 'wt-gone-one' "reap: missing-dir pruned"
assert_contains "$(field "$OUT" actions.branches_kept)" "\"branch\":\"merged-branch\",\"class\":\"integrated\",\"why\":\"delete_branches_off\",\"tip\":\"$BASE\"" "reap: integrated branch listed with its tip, not deleted"
# the removed worktree's branch was class checked-out on the pass above, so it stayed; opt in now
OUTD="$(node "$SCRIPT" reap --repo "$SBX" --yes --delete-branches 2>"$TEST_TMP/reap-del.err")"; assert_eq "$?" "0" "reap --delete-branches exit 0"
assert_contains "$(cat "$TEST_TMP/reap-del.err")" "merged-branch $BASE" "reap --delete-branches prints merged-branch and its tip before deleting"
G rev-parse --verify --quiet refs/heads/merged-branch >/dev/null && fail "reap --delete-branches deletes merged-branch" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$(field "$OUTD" actions.branches_deleted)" 'merged-branch' "reap --delete-branches lists merged-branch"

# ---------------------------------------------------------------- preserve dirty, verify, then reap it
PRES="$TEST_TMP/preserve"
OUT="$(node "$SCRIPT" preserve --repo "$SBX" --out "$PRES")"; RC=$?
assert_eq "$RC" "0" "preserve exit 0"
assert_eq "$(field "$OUT" preserved.0.preserved)" "true" "preserve: dirty worktree preserved"
PDIR="$(field "$OUT" preserved.0.dir)"
assert_file_exists "$PDIR/manifest.json" "preserve: manifest"
assert_file_exists "$PDIR/head-to-worktree.patch" "preserve: combined patch"
assert_file_exists "$PDIR/untracked.tar" "preserve: untracked archive"
assert_contains "$(cat "$PDIR/head-to-worktree.patch")" '+unstaged' "preserve: unstaged edit captured"
assert_contains "$(cat "$PDIR/staged.patch")" '+staged' "preserve: staged edit captured"
assert_contains "$(tar -tf "$PDIR/untracked.tar")" 'u.txt' "preserve: untracked file archived"
assert_eq "$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.parts["head-to-worktree.patch"].applies_to_head))' "$PDIR/manifest.json")" "true" "preserve: patch verified against HEAD"
[ -d "$TEST_TMP/wt-dirty-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "preserve does not remove"

# tamper: change the worktree after preserving → record invalid → kept
echo more >> "$TEST_TMP/wt-dirty-one/a.txt"
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --preserve-dir "$PRES")"
[ -d "$TEST_TMP/wt-dirty-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: changed-since-preserve worktree kept"
assert_contains "$OUT" 'worktree changed since it was preserved' "reap: names the drift"
# a NEW untracked file after preserve (invisible to `git diff HEAD` and to the tar's sha256) → kept
node "$SCRIPT" preserve --repo "$SBX" --out "$PRES" >/dev/null
echo late > "$TEST_TMP/wt-dirty-one/late.txt"
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --preserve-dir "$PRES")"
[ -d "$TEST_TMP/wt-dirty-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: new untracked file after preserve → kept"
assert_contains "$OUT" 'untracked files changed since it was preserved' "reap: names the untracked drift"
# an EDITED untracked file after preserve → kept
node "$SCRIPT" preserve --repo "$SBX" --out "$PRES" >/dev/null
echo edited > "$TEST_TMP/wt-dirty-one/late.txt"
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --preserve-dir "$PRES")"
[ -d "$TEST_TMP/wt-dirty-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: edited untracked file after preserve → kept"
# re-preserve, then reap: dirty worktrees are LISTED ONLY (residued2-1224 A) — a fresh verified
# preserve record does not re-enable removal. 期望改了：本題原本期待「有備份的髒樹會被刪」，
# 規則改後髒樹一律只列不刪，改期待保留，且保留列帶備份目錄。
node "$SCRIPT" preserve --repo "$SBX" --out "$PRES" >/dev/null
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --preserve-dir "$PRES")"; RC=$?
[ -d "$TEST_TMP/wt-dirty-one" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: preserved dirty worktree kept (dirty is list-only)"
assert_contains "$(field "$OUT" actions.worktrees_kept)" '"preserve_record"' "reap: the kept dirty row cites the preserve record"
assert_contains "$(field "$OUT" actions.worktrees_kept)" '髒工作樹只列不刪，備份已驗過' "reap: the kept dirty row names the list-only rule"

# tampered preserve bytes → refused (fresh dirty worktree)
mk_wt dirty-two; echo x > "$TEST_TMP/wt-dirty-two/x.txt"
node "$SCRIPT" preserve --repo "$SBX" --out "$PRES" --worktree "$TEST_TMP/wt-dirty-two" >/dev/null
P2="$(ls -d "$PRES"/wt-dirty-two-* | head -1)"; echo corrupt >> "$P2/untracked.tar"
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --preserve-dir "$PRES")"
[ -d "$TEST_TMP/wt-dirty-two" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "reap: tampered preserve record refused"
assert_contains "$OUT" 'sha256 mismatch' "reap: names the tamper"

# ---------------------------------------------------------------- residued2-1224 A: dirty worktrees are listed only
# Three shapes — unmerged tip, merged tip, an ignored config file inside — preserved first, then
# `reap --yes --worktree <樹> --preserve-dir <目錄>`: the worktree stays, every file is
# byte-identical (the ignored config included), and the kept row cites the backup.
mk_dirty_case() { # <name> <merged|unmerged>
  mk_wt "dc-$1"
  local wt="$TEST_TMP/wt-dc-$1"
  if [ "$2" = unmerged ]; then git -C "$wt" -c user.email=t@t -c user.name=t commit -q --allow-empty -m ahead-dc; fi
  echo staged > "$wt/s.txt"; git -C "$wt" add s.txt
  echo unstaged >> "$wt/a.txt"
  printf 'token=secret\n' > "$wt/ignored.env"
  printf 'ignored.env\n' >> "$SBX/.git/info/exclude"
  sha256sum "$wt/s.txt" "$wt/a.txt" "$wt/ignored.env" | awk '{print $1}' > "$TEST_TMP/dc-$1.before"
  node "$SCRIPT" preserve --repo "$SBX" --out "$DCPRES" --worktree "$wt" >/dev/null
}
DCPRES="$TEST_TMP/dc-preserve"
mk_dirty_case unmerged unmerged
mk_dirty_case merged merged
mk_dirty_case ignored unmerged
for dc in unmerged merged ignored; do
  DCWT="$TEST_TMP/wt-dc-$dc"
  OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --worktree "$DCWT" --preserve-dir "$DCPRES")"; RC=$?
  assert_eq "$RC" "0" "residued2 A $dc: reap exit 0 (a kept dirty tree is not an error)"
  [ -d "$DCWT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "residued2 A $dc: dirty worktree kept (list-only)"
  sha256sum "$DCWT/s.txt" "$DCWT/a.txt" "$DCWT/ignored.env" | awk '{print $1}' > "$TEST_TMP/dc-$dc.after"
  cmp -s "$TEST_TMP/dc-$dc.before" "$TEST_TMP/dc-$dc.after" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "residued2 A $dc: every file byte-identical after reap"
  assert_contains "$(field "$OUT" actions.worktrees_kept)" '"preserve_record"' "residued2 A $dc: kept row cites the preserve record"
  assert_contains "$(field "$OUT" actions.worktrees_kept)" '髒工作樹只列不刪，備份已驗過' "residued2 A $dc: kept row names the list-only rule"
done
# 負對照：把 reset 那行放回去（突變副本），位元組不變的斷言要紅 —— 樹的內容先被清掉。
DC_MUT="$TEST_TMP/dc-mut"; mkdir -p "$DC_MUT/scripts"; ln -s "$REPO_ROOT/src" "$DC_MUT/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$DC_MUT/scripts/$(basename "$f")"; done
rm -f "$DC_MUT/scripts/repo-residue-sweep.js"
sed_mutant "$SCRIPT" "$DC_MUT/scripts/repo-residue-sweep.js" \
  "s/const rec = findPreserveRecord(o.preserveDir, w);/const rec = findPreserveRecord(o.preserveDir, w); git(w.path, ['reset', '--hard', w.head || 'HEAD']);/" \
  || fail "residued2 A: reset-line mutation did not apply"
DCWT="$TEST_TMP/wt-dc-unmerged"
node "$DC_MUT/scripts/repo-residue-sweep.js" reap --repo "$SBX" --yes --worktree "$DCWT" --preserve-dir "$DCPRES" >/dev/null 2>&1
cmp -s "$TEST_TMP/dc-unmerged.before" <(sha256sum "$DCWT/s.txt" "$DCWT/a.txt" "$DCWT/ignored.env" | awk '{print $1}') \
  && fail "residued2 A negative control: the reset mutant must clear the dirt (the byte-identity assertion would go red)" \
  || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
[ -d "$DCWT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "residued2 A negative control: even the mutant keeps the tree on disk"

# ---------------------------------------------------------------- --older-than-days narrows
mk_wt young-clean
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --older-than-days 30)"
[ -d "$TEST_TMP/wt-young-clean" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "older-than: young clean-integrated kept"
assert_contains "$OUT" 'younger than 30 days' "older-than: reason named"

# An empty GIT_ALLOW_PROTOCOL (this sandbox) blocks the local file clone below.
unset GIT_ALLOW_PROTOCOL
# ---------------------------------------------------------------- stale local develop: integration = newer of local and upstream
# Main checkout's local develop is BEHIND origin/develop (a HEAD merged+pushed elsewhere). A worktree whose
# HEAD is only on origin/develop is integrated; one on neither is not; a dirty one is never removed.
UP="$TEST_TMP/up"; mkdir -p "$UP"
U() { git -C "$UP" -c user.email=t@t -c user.name=t "$@"; }
ORIGIN="$TEST_TMP/origin.git"; git init -q --bare -b develop "$ORIGIN"
git clone -q "$ORIGIN" "$UP" 2>/dev/null; U checkout -q -b develop 2>/dev/null; echo a > "$UP/a.txt"; U add a.txt; U commit -q -m base; U push -q -u origin develop 2>/dev/null
echo b > "$UP/b.txt"; U add b.txt; U commit -q -m merged-elsewhere; PUSHED="$(U rev-parse HEAD)"; U push -q origin develop 2>/dev/null
U reset -q --hard HEAD~1                     # local develop behind origin/develop by one commit
U worktree add -q --detach "$TEST_TMP/up-wt-remote" "$PUSHED" 2>/dev/null          # HEAD only on origin/develop
U worktree add -q --detach "$TEST_TMP/up-wt-dirty" "$PUSHED" 2>/dev/null; echo x >> "$TEST_TMP/up-wt-dirty/a.txt"
U worktree add -q --detach "$TEST_TMP/up-wt-neither" "$PUSHED" 2>/dev/null; git -C "$TEST_TMP/up-wt-neither" -c user.email=t@t -c user.name=t commit -q --allow-empty -m unpushed
assert_eq "$(U merge-base --is-ancestor "$PUSHED" develop >/dev/null 2>&1; echo $?)" "1" "stale fixture: pushed HEAD is NOT on local develop"
assert_eq "$(U merge-base --is-ancestor "$PUSHED" origin/develop >/dev/null 2>&1; echo $?)" "0" "stale fixture: pushed HEAD is on origin/develop"
OUT="$(node "$SCRIPT" scan --repo "$UP")"
assert_eq "$(field "$OUT" summary.worktrees.clean-integrated)" "1" "stale develop: HEAD only on origin/develop is clean-integrated"
assert_eq "$(field "$OUT" integration_ref)" "origin/develop" "stale develop: widened baseline is reported as the upstream ref, not HEAD (BL-0127)"
assert_eq "$(field "$OUT" integration_sha)" "$PUSHED" "stale develop: integration_sha is the upstream tip"
assert_eq "$(field "$OUT" summary.worktrees.clean-unintegrated)" "1" "stale develop: HEAD on neither stays clean-unintegrated"
assert_eq "$(field "$OUT" summary.worktrees.dirty)" "1" "stale develop: dirty stays dirty"
OUT="$(node "$SCRIPT" scan --repo "$UP" --integration-ref develop)"
assert_eq "$(field "$OUT" summary.worktrees.clean-integrated)" "<undef>" "explicit --integration-ref develop is literal (stale, not widened)"
node "$SCRIPT" reap --repo "$UP" --yes >/dev/null
[ -d "$TEST_TMP/up-wt-remote" ] && fail "stale develop: origin-only integrated worktree removed" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
[ -d "$TEST_TMP/up-wt-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "stale develop: dirty worktree kept"
[ -d "$TEST_TMP/up-wt-neither" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "stale develop: unintegrated worktree kept"

# ---- diverged: local develop gains its own commit -> local stays the baseline, origin-only HEAD is NOT integrated
U commit -q --allow-empty -m local-only
U worktree add -q --detach "$TEST_TMP/up-wt-diverged" "$PUSHED" 2>/dev/null     # the earlier origin-only worktree was reaped
OUT="$(node "$SCRIPT" scan --repo "$UP")"
assert_eq "$(field "$OUT" summary.worktrees.clean-integrated)" "<undef>" "diverged develop: origin-only HEAD stays unintegrated (local baseline kept)"

# ---- local-branch upstream must not widen: develop tracks local hands/x, behind it
LP="$TEST_TMP/lp"; mkdir -p "$LP"
L() { git -C "$LP" -c user.email=t@t -c user.name=t "$@"; }
L init -q -b develop; echo a > "$LP/a.txt"; L add a.txt; L commit -q -m base
L checkout -q -b hands/x; L commit -q --allow-empty -m only-on-hands; L checkout -q develop
L branch --set-upstream-to=hands/x develop >/dev/null 2>&1
node "$SCRIPT" reap --repo "$LP" --yes >/dev/null
L rev-parse --verify --quiet refs/heads/hands/x >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "local-branch upstream: hands/x deleted"
OUT="$(node "$SCRIPT" scan --repo "$LP")"
assert_eq "$(field "$OUT" summary.branches.unintegrated)" "1" "local-branch upstream: hands/x stays unintegrated"

# ---------------------------------------------------------------- argv hygiene
node "$SCRIPT" reap --repo "$SBX" >/dev/null 2>&1; assert_eq "$?" "2" "reap without --yes → 2"
node "$SCRIPT" preserve --repo "$SBX" >/dev/null 2>&1; assert_eq "$?" "2" "preserve without --out → 2"
node "$SCRIPT" scan >/dev/null 2>&1; assert_eq "$?" "2" "no --repo → 2"
node "$SCRIPT" scan --repo "$TEST_TMP" >/dev/null 2>&1; assert_eq "$?" "2" "non-repo → 2"

# ---------------------------------------------------------------- orphan_worktree_dir (parent repo deleted)
OR="$TEST_TMP/orphan-root"; mkdir -p "$OR"
FP="$TEST_TMP/fakeparent"; git init -q -b develop "$FP"; git -C "$FP" -c user.email=t@t -c user.name=t commit -q --allow-empty -m b
git -C "$FP" worktree add -q "$OR/old-orphan" -b o1 2>/dev/null
git -C "$FP" worktree add -q "$OR/new-orphan" -b o2 2>/dev/null
# healthy worktree of a separate live parent repo (gitdir target exists, never reaped)
HP="$TEST_TMP/healthyparent"; git init -q -b develop "$HP"; git -C "$HP" -c user.email=t@t -c user.name=t commit -q --allow-empty -m b
git -C "$HP" worktree add -q "$OR/healthy" -b healthy-b 2>/dev/null
rm -rf "$FP"
find "$OR/old-orphan" -exec touch -h -d '10 days ago' {} +
OUT="$(node "$SCRIPT" scan --repo "$SBX" --orphan-root "$OR")"
assert_eq "$(field "$OUT" orphan_worktree_dirs.count)" "2" "orphan scan: 2 orphans listed (healthy worktree not listed)"
assert_eq "$(field "$OUT" orphan_worktree_dirs.reapable)" "0" "orphan scan: listed orphans are never reapable"
assert_not_contains "$OUT" '/orphan-root/healthy"' "orphan scan negative control: healthy worktree absent"
assert_eq "$(ls "$OR" | wc -l)" "3" "orphan scan is read-only"
OUT="$(node "$SCRIPT" reap --repo "$SBX" --yes --orphan-root "$OR" 2>"$TEST_TMP/orphan-audit.err")"
assert_eq "$([ -d "$OR/old-orphan" ] && echo y || echo n)" "y" "orphan reap: missing parent repo idle 10 days still on disk"
assert_contains "$OUT" "\"path\":\"$OR/old-orphan\"" "orphan reap: idle dir is in orphan_worktree_dirs_kept"
assert_contains "$OUT" '"why":"orphan_listed_gitdir_missing_idle_3d"' "orphan reap: idle why names the list-only threshold"
assert_contains "$OUT" '"orphan_worktree_dirs_removed":[]' "orphan reap: removed list stays empty"
assert_eq "$([ -d "$OR/new-orphan" ] && echo y || echo n)" "y" "orphan reap: recent orphan kept"
assert_eq "$([ -d "$OR/healthy" ] && echo y || echo n)" "y" "orphan reap: healthy worktree kept"
assert_contains "$OUT" '"why":"recent_activity"' "orphan reap: keep reason reported"

# relative gitdir under a symlinked orphan-root: healthy worktree must not be listed or reaped
mkdir -p "$TEST_TMP/elsewhere/deep/root/rel" "$TEST_TMP/elsewhere/deep/target"
printf 'gitdir: ../../target\n' > "$TEST_TMP/elsewhere/deep/root/rel/.git"
find "$TEST_TMP/elsewhere/deep/root/rel" -exec touch -h -d '10 days ago' {} +
ln -s "$TEST_TMP/elsewhere/deep/root" "$TEST_TMP/lnk"
OUT="$(node "$SCRIPT" scan --repo "$SBX" --orphan-root "$TEST_TMP/lnk")"
assert_eq "$(field "$OUT" orphan_worktree_dirs.count)" "0" "symlinked orphan-root + relative gitdir: healthy not listed"
node "$SCRIPT" reap --repo "$SBX" --yes --orphan-root "$TEST_TMP/lnk" >/dev/null 2>&1
assert_eq "$([ -d "$TEST_TMP/elsewhere/deep/root/rel" ] && echo y || echo n)" "y" "symlinked orphan-root: healthy relative-gitdir worktree survives reap"
# negative control: relative gitdir to a truly missing target is still an orphan
printf 'gitdir: ../../missing\n' > "$TEST_TMP/elsewhere/deep/root/rel/.git"
OUT="$(node "$SCRIPT" scan --repo "$SBX" --orphan-root "$TEST_TMP/lnk")"
assert_eq "$(field "$OUT" orphan_worktree_dirs.count)" "1" "symlinked orphan-root: missing relative target still listed"

# --- autoreapc1222: ignored-file exemption is whole top-level dirs only (item 1) ---
# RED BEFORE GREEN: reverting the slash+single-segment guard in autoCleanStatus (back to the
# old top-segment check) makes the build/README and ignored-file-named-build cases below delete.
# The auto run needs an explicit opt-in and a hermetic empty seat table, like repo-residue-auto.
export AUTOPILOT_RESIDUE_AUTO_REAP=1
mkdir -p "$TEST_TMP/ac-bin"; printf '#!/bin/sh\necho '\''{"members":[]}'\''\n' > "$TEST_TMP/ac-bin/fleet"; chmod +x "$TEST_TMP/ac-bin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/ac-bin/fleet"
AC="$TEST_TMP/ac-repo"; mkdir -p "$AC"
git -C "$AC" init -q -b develop; git -C "$AC" config user.email t@t; git -C "$AC" config user.name t
git -C "$AC" config receive.denyCurrentBranch updateInstead
printf 'x\n' > "$AC/a.txt"; git -C "$AC" add a.txt; git -C "$AC" commit -q -m base
ACBASE_OLD="$(git -C "$AC" rev-parse HEAD)"
mkdir -p "$AC/build"; printf 'r\n' > "$AC/build/README"; git -C "$AC" add build/README; git -C "$AC" commit -q -m 'track build/README'
git -C "$AC" remote add origin "$AC"
git -C "$AC" config autopilot.identityRemote origin
git -C "$AC" config autopilot.identityRemoteUrl "$AC"
git -C "$AC" push -q -u origin develop 2>/dev/null
ACBASE="$(git -C "$AC" rev-parse HEAD)"
git -C "$AC" worktree add -q "$TEST_TMP/ac-buildreadme" -b ac-buildreadme "$ACBASE" 2>/dev/null
git -C "$AC" worktree add -q "$TEST_TMP/ac-plainfile" -b ac-plainfile "$ACBASE_OLD" 2>/dev/null
git -C "$AC" worktree add -q "$TEST_TMP/ac-node" -b ac-node "$ACBASE" 2>/dev/null
git -C "$AC" worktree add -q "$TEST_TMP/ac-control" -b ac-control "$ACBASE" 2>/dev/null
# Marker fixtures: the unmarked path is gated by recent-activity (lib.sh sets it 0), so the
# ignored-dir exemption only gets judged through the marked path below.
NOW_AC="$(date +%s)"
ac_marker() { # <dir> <branch> <run> — expired lease, marker + lock + dead residue record
  { printf 'created_at=%s\nbranch=%s\nbase_sha=%s\nrun_id=%s\nroot_run_id=%s\nloop_id=%s\nretention_reason=failure\nretention_expires_at=%s\nschema=2\n' \
    "$((NOW_AC - 3600))" "$2" "$ACBASE" "$3" "$3" "$3" "$((NOW_AC - 100))"; } > "$1/.autopilot-worktree"
  : > "$1/.autopilot-worktree.lock"
  mkdir -p "$AC/.git/autopilot/residue"
  printf '{"run_id":"%s","branch":"%s","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$3" "$2" "$1" > "$AC/.git/autopilot/residue/$3.json"
}
ac_marker "$TEST_TMP/ac-buildreadme" ac-buildreadme ac-run-br
ac_marker "$TEST_TMP/ac-plainfile" ac-plainfile ac-run-pf
ac_marker "$TEST_TMP/ac-node" ac-node ac-run-nd
ac_marker "$TEST_TMP/ac-control" ac-control ac-run-ct
mkdir -p "$TEST_TMP/ac-node/node_modules"
printf 'j\n' > "$TEST_TMP/ac-node/node_modules/pkg.json"
printf 'b\n' > "$TEST_TMP/ac-plainfile/build"
# Only the WHOLE ignored top-level dir (node_modules/) may be exempt; a tracked build/ with an
# ignored file inside it and an ignored plain file named `build` are dirt.
printf 'build/*\n' > "$AC/.git/info/exclude"
printf 'build\n' >> "$AC/.git/info/exclude"
printf 'node_modules/\n' >> "$AC/.git/info/exclude"
printf 'i\n' > "$TEST_TMP/ac-buildreadme/build/ignored.log"
git -C "$AC" worktree add -q "$TEST_TMP/ac-node2" -b ac-node2 "$ACBASE" 2>/dev/null
# --- autoreapc1222: locked registration is kept, relative gitdir resolved from the admin dir (item 4) ---
# RED BEFORE GREEN: dropping the `locked` check in removeWorktreeRegistration deletes the
# registration below; resolving a relative gitdir against the cwd instead of the admin dir
# misses this fixture's registration entirely.
git -C "$AC" worktree add -q "$TEST_TMP/ac-gone" -b ac-gone "$ACBASE" 2>/dev/null
rm -rf "$TEST_TMP/ac-gone"
git -C "$AC" worktree lock "$TEST_TMP/ac-gone"
ADMIN="$(git -C "$AC" rev-parse --path-format=absolute --git-common-dir)/worktrees/ac-gone"
# git's admin gitdir file holds the raw worktree .git path (no `gitdir: ` prefix); a relative
# value is resolved against the admin dir, not the process cwd.
printf '%s/.git\n' "$(realpath -m --relative-to="$ADMIN" "$TEST_TMP/ac-gone")" > "$ADMIN/gitdir"
# an UNLOCKED missing-dir registration with a relative gitdir must be removed
git -C "$AC" worktree add -q "$TEST_TMP/ac-gone-unlocked" -b ac-gone-unlocked "$ACBASE" 2>/dev/null
rm -rf "$TEST_TMP/ac-gone-unlocked"
ADMIN2="$(git -C "$AC" rev-parse --path-format=absolute --git-common-dir)/worktrees/ac-gone-unlocked"
printf '%s/.git\n' "$(realpath -m --relative-to="$ADMIN2" "$TEST_TMP/ac-gone-unlocked")" > "$ADMIN2/gitdir"
AC_OUT="$(node "$SCRIPT" reap --repo "$AC" --auto --yes --json 2>/dev/null || true)"
[ -d "$TEST_TMP/ac-buildreadme" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "item1: tracked build/ with ignored file inside must be kept"
assert_eq "$(printf '%s' "$AC_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const k=(j.kept||[]).find(x=>x.kind==="worktree"&&x.path&&x.path.endsWith("/ac-buildreadme"));process.stdout.write(k?String(k.why):"<missing>")})')" "unmerged_content" "item1: tracked build/ with ignored file is kept as dirty, not for ancestry"
[ -d "$TEST_TMP/ac-plainfile" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "item1: ignored plain file named build must be kept"
[ ! -d "$TEST_TMP/ac-node" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "item1: whole ignored node_modules/ dir may be removed"
[ ! -d "$TEST_TMP/ac-control" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "item1: clean control worktree removed (case is not vacuous)"
[ -f "$ADMIN/locked" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "item4: locked registration must stay locked"
assert_eq "$(git -C "$AC" worktree list --porcelain | grep -c 'worktree .*ac-gone$' || true)" "1" "item4: locked missing-dir registration stays listed"
assert_eq "$(printf '%s' "$AC_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const k=(j.kept||[]).find(x=>x.kind==="worktree"&&x.path&&x.path.endsWith("/ac-gone"));process.stdout.write(k?String(k.why):"<missing>")})')" "pruneMissingWorktree did not drop the entry (locked?)" "item4: locked registration stays because it is locked"
assert_eq "$(git -C "$AC" worktree list --porcelain | grep -c 'worktree .*ac-gone-unlocked$' || true)" "0" "item4: unlocked missing-dir registration with relative gitdir is removed"
[ ! -d "$ADMIN2" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "item4: unlocked missing-dir admin dir is removed"

# ---------------------------------------------------------------- residuec2: a branch merged only into the LOCAL mainline stays until it is pushed
# The shared deletion rule judges against the remote trunk ("commits live on the
# remote"): a local-only merge is kept and listed, and goes once the mainline is pushed.
LM="$TEST_TMP/lm"; mkdir -p "$LM"
LMG() { git -C "$LM" -c user.email=t@t -c user.name=t "$@"; }
LMG init -q -b develop; echo a > "$LM/a.txt"; LMG add a.txt; LMG commit -q -m base
git init -q --bare "$TEST_TMP/lm-origin.git" -b develop
LMG remote add origin "$TEST_TMP/lm-origin.git"
LMG push -q origin HEAD:refs/heads/develop
LMG checkout -q -b lm-branch; echo c > "$LM/c.txt"; LMG add c.txt; LMG commit -q -m c
LMG checkout -q develop; LMG merge -q --no-ff -m "local merge" lm-branch
OUT="$(node "$SCRIPT" reap --repo "$LM" --yes --delete-branches)"; assert_eq "$?" "0" "local-merged-unpushed: reap exit 0"
LMG rev-parse --verify -q refs/heads/lm-branch >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "local-merged-unpushed: the branch stays (commits must be on the remote)"
assert_contains "$(field "$OUT" actions.branches_kept)" 'lm-branch' "local-merged-unpushed: the kept row names the branch"
LMG push -q origin HEAD:refs/heads/develop
OUT="$(node "$SCRIPT" reap --repo "$LM" --yes --delete-branches 2>"$TEST_TMP/lm-del.err")"; assert_eq "$?" "0" "pushed: reap --delete-branches exit 0"
LMG rev-parse --verify -q refs/heads/lm-branch >/dev/null && fail "pushed: the branch is deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$(cat "$TEST_TMP/lm-del.err")" "lm-branch" "pushed: the delete prints the branch tip"

# ---------------------------------------------------------------- residuec2: post-merge advisory prints the scratch residue list (list only)
PM="$TEST_TMP/pm-repo"; mkdir -p "$PM"
PMG() { git -C "$PM" -c user.email=t@t -c user.name=t "$@"; }
PMG init -q -b develop; echo a > "$PM/a.txt"; PMG add a.txt; PMG commit -q -m base
PMG checkout -q -b pm-feat; echo b > "$PM/b.txt"; PMG add b.txt; PMG commit -q -m feat
PMG checkout -q develop
# The hook resolves its sweep from the directory it lives in, so the positive
# run uses a hooks dir next to a scripts/ link — and only post-merge, so no
# other checkout hook fires in this bare sandbox repo.
PM_ROOT="$TEST_TMP/pm-root"; mkdir -p "$PM_ROOT/.githooks"
ln -s "$REPO_ROOT/scripts" "$PM_ROOT/scripts"
cp "$REPO_ROOT/.githooks/post-merge" "$PM_ROOT/.githooks/post-merge"
PMG config core.hooksPath "$PM_ROOT/.githooks"
SCRATCH="$TEST_TMP/scratchpad"; mkdir -p "$SCRATCH/lane-orphan"
printf 'gitdir: %s\n' "$TEST_TMP/no-such-gitdir" > "$SCRATCH/lane-orphan/.git"
PM_OUT="$(AUTOPILOT_SCRATCH_ROOT="$SCRATCH" PMG merge --no-ff -m "pm merge" pm-feat 2>&1)"
assert_contains "$PM_OUT" "item(s)" "post-merge prints the scratch residue list on a real merge"
[ -f "$SCRATCH/lane-orphan/.git" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "post-merge deletes nothing in the scratch dir"
# negative control: the old broken catch(){} swallows every list line -> red
# The mutant hook lives under its own root with scripts/ linked, the same way
# a checkout of another repo finds the sweep next to the hook.
PM_MUT="$TEST_TMP/pm-mut"; mkdir -p "$PM_MUT/.githooks"
ln -s "$REPO_ROOT/scripts" "$PM_MUT/scripts"
sed 's/}}catch{}})/}}catch(){}})/' "$REPO_ROOT/.githooks/post-merge" > "$PM_MUT/.githooks/post-merge"
cmp -s "$REPO_ROOT/.githooks/post-merge" "$PM_MUT/.githooks/post-merge" && fail "post-merge mutation did not apply"
PMG config core.hooksPath "$PM_MUT/.githooks"
PMG checkout -q pm-feat; echo c > "$PM/c.txt"; PMG add c.txt; PMG commit -q -m feat2; PMG checkout -q develop
PM_OUT2="$(AUTOPILOT_SCRATCH_ROOT="$SCRATCH" PMG merge --no-ff -m "pm merge 2" pm-feat 2>&1)"
assert_not_contains "$PM_OUT2" "item(s)" "negative control: broken catch(){} prints no list"

exec 9>&-
finalize_test

