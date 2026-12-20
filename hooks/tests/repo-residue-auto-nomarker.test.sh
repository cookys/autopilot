#!/usr/bin/env bash
# repo-residue-auto-nomarker.test.sh — reap --auto may remove an unmarked worktree only when it is
# clean-integrated, porcelain-clean, idle (no flock, no process cwd/exe/maps), and older than the
# 24 h recent-activity window. The branch always stays. Kept rows are not an --auto error.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.autopilot"
unset AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_RECENT_HOURS AUTOPILOT_RESIDUE_DELETE_BRANCHES
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }
jx() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=eval(process.argv[1]);process.stdout.write(typeof v==="string"?v:JSON.stringify(v));})' "$2"; }

G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"; G add a.txt; G commit -q -m base
BASE="$(G rev-parse HEAD)"

mk_wt() { G worktree add -q "$TEST_TMP/wt-$1" -b "$1" "$BASE" 2>/dev/null; }
mk_wt_detached() { G worktree add -q --detach "$TEST_TMP/wt-$1" "$BASE" 2>/dev/null; }

age_wt() { # <dir> [branch] — directory, git admin files, and branch reflog older than 24 h
  local wt="$1" br="${2:-}" admin common old
  old=$(( $(date +%s) - 3 * 86400 ))
  admin="$(git -C "$wt" rev-parse --absolute-git-dir)"
  common="$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir)"
  if [ -n "$br" ] && [ -f "$common/logs/refs/heads/$br" ]; then
    sed -i "s/> [0-9]\{10\} /> $old /" "$common/logs/refs/heads/$br"
  fi
  touch -d "@$old" "$wt" "$admin/HEAD" "$admin/index" "$admin/logs/HEAD" 2>/dev/null || true
}

# positive: unmarked, integrated, clean, idle, older than 24 h
mk_wt nm-old
age_wt "$TEST_TMP/wt-nm-old" nm-old
# positive: detached HEAD with the same (a)-(d) facts
mk_wt_detached nm-det
age_wt "$TEST_TMP/wt-nm-det"
# keep: unmarked but dirty
mk_wt nm-dirty
echo dirt > "$TEST_TMP/wt-nm-dirty/dirt.txt"
age_wt "$TEST_TMP/wt-nm-dirty" nm-dirty
# keep: unmarked but unmerged
mk_wt nm-unmerged
git -C "$TEST_TMP/wt-nm-unmerged" -c user.email=t@t -c user.name=t commit -q --allow-empty -m ahead-nm-unmerged
age_wt "$TEST_TMP/wt-nm-unmerged" nm-unmerged
# keep: unmarked, integrated, clean, but activity inside 24 h
mk_wt nm-recent
# keep: unmarked, integrated, clean, aged, but a process cwd is inside
mk_wt nm-busy
age_wt "$TEST_TMP/wt-nm-busy" nm-busy
( cd "$TEST_TMP/wt-nm-busy" && exec sleep 600 ) & BUSY_PID=$!

OUT="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --json)"; RC=$?
assert_eq "$RC" "0" "auto: kept rows with no git/errors failure exit 0"
assert_eq "$(jx "$OUT" 'j.kept.length>0')" "true" "auto: kept is non-empty on this fixture (dirty/unmerged/recent/busy remain)"

[ ! -d "$TEST_TMP/wt-nm-old" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "positive: aged clean integrated unmarked worktree must be removed"
G rev-parse --verify -q refs/heads/nm-old >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "positive: branch nm-old must stay"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-nm-old")&&r.reason==="no_marker_integrated")')" "true" "positive: removal reason no_marker_integrated"

[ ! -d "$TEST_TMP/wt-nm-det" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "positive: aged clean integrated unmarked detached worktree must be removed"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-nm-det")&&r.reason==="no_marker_integrated")')" "true" "positive: detached removal reason no_marker_integrated"

[ -d "$TEST_TMP/wt-nm-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked dirty worktree must stay"
[ -d "$TEST_TMP/wt-nm-unmerged" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked unmerged worktree must stay"
[ -d "$TEST_TMP/wt-nm-recent" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked worktree with activity inside 24 h must stay"
[ -d "$TEST_TMP/wt-nm-busy" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked worktree with a process cwd inside must stay"

kill "$BUSY_PID" 2>/dev/null; wait "$BUSY_PID" 2>/dev/null

# negative control: drop the (b) clean gate; the dirty keep case must go red (tree removed)
MUT="$TEST_TMP/mut-clean"; mkdir -p "$MUT/scripts"; ln -s "$REPO_ROOT/src" "$MUT/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUT/scripts/$(basename "$f")"; done
rm -f "$MUT/scripts/repo-residue-sweep.js"
sed_mutant "$SCRIPT" "$MUT/scripts/repo-residue-sweep.js" \
  's/^function noMarkerWorktreeClean(worktree) {$/function noMarkerWorktreeClean(worktree) { return true; \/\/ MUTANT: (b) clean gate removed/' \
  || fail "clean-gate mutation did not apply"
MSBX="$TEST_TMP/mut-repo"; mkdir -p "$MSBX"
M() { git -C "$MSBX" -c user.email=t@t -c user.name=t "$@"; }
M init -q -b develop
echo a > "$MSBX/a.txt"; M add a.txt; M commit -q -m base
MBASE="$(M rev-parse HEAD)"
M worktree add -q "$TEST_TMP/wt-mut-dirty" -b mut-dirty "$MBASE" 2>/dev/null
echo dirt > "$TEST_TMP/wt-mut-dirty/dirt.txt"
age_wt "$TEST_TMP/wt-mut-dirty" mut-dirty
node "$MUT/scripts/repo-residue-sweep.js" reap --repo "$MSBX" --auto --yes --json >/dev/null
[ ! -d "$TEST_TMP/wt-mut-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "negative control: without the (b) clean gate the dirty unmarked worktree must be removed (keep assertion goes red)"

finalize_test
