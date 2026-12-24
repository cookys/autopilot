# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# repo-residue-auto-nomarker.test.sh — reap --auto may remove an unmarked worktree only when it is
# clean-integrated and porcelain-clean and idle (no flock, no process cwd/exe/maps). Recent
# activity no longer keeps an integrated tree (Fleet-Task 01MA85S0S7R3S4WZ4X9Q6R0EGK: fleet-co's
# 41 clean-integrated worktrees read no_marker): the window only keeps UNINTEGRATED unmarked
# trees, and AUTOPILOT_RESIDUE_RECENT_HOURS=0 is the off switch. The branch always stays.
# Kept rows are not an --auto error.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.autopilot"
# The product writes removal records to ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl.
# An ambient XDG_RUNTIME_DIR (this host's environment carries one) sends those records outside the
# sandbox HOME: test rows land in the live runtime log, and the failed-append case below stops
# failing (its sabotage only covers the HOME path). Clear it so the documented $HOME/.autopilot
# fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
unset AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_RECENT_HOURS AUTOPILOT_RESIDUE_DELETE_BRANCHES
export AUTOPILOT_RESIDUE_AUTO_REAP=1 # explicit opt-in: auto reap is off by default
# The shared verdict fetches the remote mainline (a file-path origin here); the
# harness ships a GIT_CONFIG_* set that refuses the file transport.
export GIT_CONFIG_GLOBAL="$REPO_ROOT/scripts/lib/test-gitconfig"
export GIT_ALLOW_PROTOCOL=file
# Hermetic seat table: the auto run must not depend on the host's fleet daemon (a sandbox host
# without a live courier answers `fleet peers --json` with a non-JSON error line and every judged
# worktree would keep for `seat_table_unavailable`). The fake prints an EMPTY member table.
FAKE_BIN="$TEST_TMP/bin"; mkdir -p "$FAKE_BIN"
printf '#!/bin/sh\necho '\''{"members":[]}'\''\n' > "$FAKE_BIN/fleet"
chmod +x "$FAKE_BIN/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_BIN/fleet"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }
jx() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=eval(process.argv[1]);process.stdout.write(typeof v==="string"?v:JSON.stringify(v));})' "$2"; }

G init -q -b develop
G config core.logAllRefUpdates true
# The shared verdict (2026-12-22 incident rules) judges origin ancestry on every automatic
# removal: the fixture repo is its own origin, so the round-start fetch draws
# refs/remotes/origin/develop and the integrated tips (at BASE == the develop tip) pass it.
G remote add origin "$SBX"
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
# reap: unmarked, integrated, clean, but activity inside 24 h — the window no longer keeps a
# clean-integrated tree (Fleet-Task 01MA85S0S7R3S4WZ4X9Q6R0EGK)
mk_wt nm-recent
# keep: unmarked, integrated, clean, aged, but a process cwd is inside
mk_wt nm-busy
age_wt "$TEST_TMP/wt-nm-busy" nm-busy
( cd "$TEST_TMP/wt-nm-busy" && exec sleep 600 ) & BUSY_PID=$!
# 假行程表（residued2-1224 E）：busy 案例的保留判定讀假表（cwd 列指向工作樹），
# 「會被刪」與「會被留」都不依賴主機真 /proc 的內容。
make_fake_proc
fake_proc_add_row "$BUSY_PID" "$TEST_TMP/wt-nm-busy"
export AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC"

OUT="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --json)"; RC=$?
assert_eq "$RC" "0" "auto: kept rows with no git/errors failure exit 0"
assert_eq "$(jx "$OUT" 'j.kept.length>0')" "true" "auto: kept is non-empty on this fixture (dirty/unmerged/busy remain)"

[ ! -d "$TEST_TMP/wt-nm-old" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "positive: aged clean integrated unmarked worktree must be removed"
G rev-parse --verify -q refs/heads/nm-old >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "positive: branch nm-old must stay"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-nm-old")&&r.reason==="no_marker_integrated")')" "true" "positive: removal reason no_marker_integrated"

[ ! -d "$TEST_TMP/wt-nm-det" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "positive: aged clean integrated unmarked detached worktree must be removed"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-nm-det")&&r.reason==="no_marker_integrated")')" "true" "positive: detached removal reason no_marker_integrated"

[ -d "$TEST_TMP/wt-nm-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked dirty worktree must stay"
[ -d "$TEST_TMP/wt-nm-unmerged" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked unmerged worktree must stay"
[ ! -d "$TEST_TMP/wt-nm-recent" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "fix: fresh clean-integrated unmarked worktree must be removed even inside the 24 h window"
G rev-parse --verify -q refs/heads/nm-recent >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "fix: branch nm-recent must stay"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-nm-recent")&&r.reason==="no_marker_integrated")')" "true" "fix: fresh integrated removal reason no_marker_integrated"
[ -d "$TEST_TMP/wt-nm-busy" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "keep: unmarked worktree with a process cwd inside must stay"

kill "$BUSY_PID" 2>/dev/null; wait "$BUSY_PID" 2>/dev/null

# dirt introduced after classification: the independent cleanliness check keeps it, rc 0
mk_wt nm-late
age_wt "$TEST_TMP/wt-nm-late" nm-late
REAL_GIT="$(command -v git)"
WRAP="$TEST_TMP/bin"; mkdir -p "$WRAP"
cat > "$WRAP/git" <<EOF
#!/usr/bin/env bash
is_status=0
prev=""
for a in "\$@"; do
  if [ "\$prev" = "status" ] && [ "\$a" = "--porcelain" ]; then is_status=1; fi
  prev="\$a"
done
"$REAL_GIT" "\$@"
rc=\$?
in_late=0
prev=""
for a in "\$@"; do
  if [ "\$prev" = "-C" ] && [ "\$a" = "$TEST_TMP/wt-nm-late" ]; then in_late=1; fi
  prev="\$a"
done
if [ "\$is_status" = 1 ] && [ "\$in_late" = 1 ] && [ ! -f "$TEST_TMP/late-dirtied" ]; then
  : > "$TEST_TMP/late-dirtied"
  echo dirt-after-classify > "$TEST_TMP/wt-nm-late/late.txt"
  old=\$(( \$(date +%s) - 3 * 86400 ))
  touch -d "@\$old" "$TEST_TMP/wt-nm-late" 2>/dev/null || true
fi
exit \$rc
EOF
chmod +x "$WRAP/git"
OUT_LATE="$(PATH="$WRAP:$PATH" node "$SCRIPT" reap --repo "$SBX" --auto --yes --json)"; RC_LATE=$?
assert_eq "$RC_LATE" "0" "late dirt: protective dirty keep is not an --auto error"
[ -d "$TEST_TMP/wt-nm-late" ] && [ -f "$TEST_TMP/wt-nm-late/late.txt" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "late dirt: unmarked tree dirtied after classification must stay with its new file"
assert_eq "$(jx "$OUT_LATE" 'j.kept.some(k=>k.path&&k.path.endsWith("/wt-nm-late")&&k.why==="dirty")')" "true" "late dirt: independent cleanliness check reports dirty"

# git status failure after classification is an error, not a dirty keep
mk_wt nm-stfail
age_wt "$TEST_TMP/wt-nm-stfail" nm-stfail
cat > "$WRAP/git" <<EOF
#!/usr/bin/env bash
is_status=0
prev=""
for a in "\$@"; do
  if [ "\$prev" = "status" ] && [ "\$a" = "--porcelain" ]; then is_status=1; fi
  prev="\$a"
done
in_st=0
prev=""
for a in "\$@"; do
  if [ "\$prev" = "-C" ] && [ "\$a" = "$TEST_TMP/wt-nm-stfail" ]; then in_st=1; fi
  prev="\$a"
done
if [ "\$is_status" = 1 ] && [ "\$in_st" = 1 ]; then
  echo status >> "$TEST_TMP/stfail.log"
  n=\$(grep -c . "$TEST_TMP/stfail.log" || true)
  if [ "\$n" -ge 2 ]; then echo "forced status failure" >&2; exit 128; fi
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$WRAP/git"
: > "$TEST_TMP/stfail.log"
OUT_ST="$(PATH="$WRAP:$PATH" node "$SCRIPT" reap --repo "$SBX" --auto --yes --json)"; RC_ST=$?
assert_eq "$RC_ST" "1" "status failure: --auto exits nonzero"
[ -d "$TEST_TMP/wt-nm-stfail" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "status failure: worktree must stay"
assert_eq "$(jx "$OUT_ST" 'j.kept.some(k=>k.path&&k.path.endsWith("/wt-nm-stfail")&&/^git status failed/.test(k.why||""))')" "true" "status failure: keep reason is git status failed"

# lifetime lock acquired at removal time: keep, rc 0
rm -f "$WRAP/git"
mk_wt nm-lock
: > "$TEST_TMP/wt-nm-lock/.autopilot-worktree.lock"
printf '.autopilot-worktree.lock\n' >> "$SBX/.git/info/exclude"
age_wt "$TEST_TMP/wt-nm-lock" nm-lock
REAL_FLOCK="$(command -v flock)"
cat > "$WRAP/flock" <<EOF
#!/usr/bin/env bash
# The removal path locks the lifetime lock through an fd (flock -n -E 75 3,
# stdio fd 3 = the lock file itself); the free/held probe passes the path.
# Either shape starts the persistent holder once, so the sweep's own
# acquisition finds the lock held.
if [ "\$1" = "-n" ] && [ "\$2" = "-E" ] && [ "\$3" = "75" ] && { [ "\$4" = "3" ] || [ "\$4" = "$TEST_TMP/wt-nm-lock/.autopilot-worktree.lock" ]; }; then
  if [ ! -f "$TEST_TMP/lock-ready" ]; then
    rm -f "$TEST_TMP/lock-ready"
    nohup "$REAL_FLOCK" "$TEST_TMP/wt-nm-lock/.autopilot-worktree.lock" bash -c 'echo ready > "\$1"; exec sleep 30' _ "$TEST_TMP/lock-ready" </dev/null >/dev/null 2>&1 &
    echo \$! > "$TEST_TMP/lockpid"
    held=0
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40; do
      if [ -f "$TEST_TMP/lock-ready" ]; then held=1; break; fi
      sleep 0.05
    done
    [ "\$held" = 1 ] || { echo "lock holder failed to acquire" >&2; exit 1; }
  fi
fi
exec "$REAL_FLOCK" "\$@"
EOF
chmod +x "$WRAP/flock"
OUT_LK="$(PATH="$WRAP:$PATH" node "$SCRIPT" reap --repo "$SBX" --auto --yes --json)"; RC_LK=$?
assert_eq "$RC_LK" "0" "lock held at removal: protective skip is not an --auto error"
[ -d "$TEST_TMP/wt-nm-lock" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "lock held at removal: worktree must stay"
assert_eq "$(jx "$OUT_LK" 'j.kept.some(k=>k.path&&k.path.endsWith("/wt-nm-lock")&&/^lock held/.test(k.why||""))')" "true" "lock held at removal: keep reason is lock held"
[ -f "$TEST_TMP/lockpid" ] && kill "$(cat "$TEST_TMP/lockpid")" 2>/dev/null || true
rm -f "$WRAP/flock" "$WRAP/git"

# unmarked removal must not pass --force
cat > "$WRAP/git" <<EOF
#!/usr/bin/env bash
echo "\$@" >> "$TEST_TMP/git-argv.log"
if printf '%s\n' "\$@" | grep -q 'worktree' && printf '%s\n' "\$@" | grep -q 'remove' && printf '%s\n' "\$@" | grep -q -- '--force'; then
  echo "unsafe forced removal" >&2
  exit 1
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$WRAP/git"
mk_wt nm-noforce
age_wt "$TEST_TMP/wt-nm-noforce" nm-noforce
: > "$TEST_TMP/git-argv.log"
PATH="$WRAP:$PATH" node "$SCRIPT" reap --repo "$SBX" --auto --yes --json >/dev/null
[ ! -d "$TEST_TMP/wt-nm-noforce" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "no-force: clean unmarked worktree must still be removed"
grep -F -- '--force' "$TEST_TMP/git-argv.log" | grep -q 'worktree' && fail "no-force: unmarked removal must not invoke worktree remove --force" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# negative control: drop the (b) clean gate; dirt after classification must make the dirty-keep assertion go red.
# The shared verdict (2026-12-22 incident rules) is collapsed in the same mutant: its cleanliness
# leg would otherwise catch the late dirt first (kept 'unmerged_content') and the
# removal-time re-check the control exists to exercise would never be reached.
MUT="$TEST_TMP/mut-clean"; mkdir -p "$MUT/scripts"; ln -s "$REPO_ROOT/src" "$MUT/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUT/scripts/$(basename "$f")"; done
rm -f "$MUT/scripts/repo-residue-sweep.js"
# One sed command per call (lib.sh rule): first copies src→dest, the second mutates the copy in place.
sed_mutant "$SCRIPT" "$MUT/scripts/repo-residue-sweep.js" \
  's/^function noMarkerWorktreeClean(worktree) {$/function noMarkerWorktreeClean(worktree) { return { state: "clean" }; \/\/ MUTANT: (b) clean gate removed/' \
  || fail "clean-gate mutation did not apply"
sed_mutate "$MUT/scripts/repo-residue-sweep.js" \
  's/^function autoRemovalVerdict(mainPath, row, ctx) {$/function autoRemovalVerdict(mainPath, row, ctx) { return { ok: true, code: "auto_verdict_ok", basis: {} }; \/\/ MUTANT: shared verdict collapsed/' \
  || fail "verdict-collapse mutation did not apply"
MSBX="$TEST_TMP/mut-repo"; mkdir -p "$MSBX"
M() { git -C "$MSBX" -c user.email=t@t -c user.name=t "$@"; }
M init -q -b develop
echo a > "$MSBX/a.txt"; M add a.txt; M commit -q -m base
MBASE="$(M rev-parse HEAD)"
M worktree add -q "$TEST_TMP/wt-mut-late" -b mut-late "$MBASE" 2>/dev/null
age_wt "$TEST_TMP/wt-mut-late" mut-late
rm -f "$TEST_TMP/late-dirtied"
cat > "$WRAP/git" <<EOF
#!/usr/bin/env bash
is_status=0
prev=""
for a in "\$@"; do
  if [ "\$prev" = "status" ] && [ "\$a" = "--porcelain" ]; then is_status=1; fi
  prev="\$a"
done
"$REAL_GIT" "\$@"
rc=\$?
if [ "\$is_status" = 1 ] && [ ! -f "$TEST_TMP/late-dirtied" ]; then
  : > "$TEST_TMP/late-dirtied"
  echo dirt-after-classify > "$TEST_TMP/wt-mut-late/late.txt"
  old=\$(( \$(date +%s) - 3 * 86400 ))
  touch -d "@\$old" "$TEST_TMP/wt-mut-late" 2>/dev/null || true
fi
exit \$rc
EOF
chmod +x "$WRAP/git"
OUT_MUT="$(PATH="$WRAP:$PATH" node "$MUT/scripts/repo-residue-sweep.js" reap --repo "$MSBX" --auto --yes --json)"
assert_eq "$(jx "$OUT_MUT" 'j.kept.some(k=>k.path&&k.path.endsWith("/wt-mut-late")&&k.why==="became dirty")')" "true" "negative control: without the (b) clean gate late dirt is kept as became dirty, not dirty"

# negative control: --force mutant is detected as an attempted unsafe removal (no data-loss requirement)
# residuec1 moved the native removal into safe-delete's removeWorktreeUnderLock, so the mutant
# targets that call (the anchor in the sweep itself is gone).
MUT2="$TEST_TMP/mut-force"; mkdir -p "$MUT2/scripts/lib"; ln -s "$REPO_ROOT/src" "$MUT2/src"
# The sweep entry is a REAL copy (node resolves a symlinked entry to the real
# path, and its require('./lib/safe-delete') would load the unmutated lib).
cp "$SCRIPT" "$MUT2/scripts/repo-residue-sweep.js"
for f in "$REPO_ROOT"/scripts/lib/*; do ln -s "$f" "$MUT2/scripts/lib/$(basename "$f")"; done
rm -f "$MUT2/scripts/lib/safe-delete.js"
sed_mutant "$REPO_ROOT/scripts/lib/safe-delete.js" "$MUT2/scripts/lib/safe-delete.js" \
  "s/'worktree', 'remove', wt,/'worktree', 'remove', '--force', wt,/" \
  || fail "force-remove mutation did not apply"
FSBX="$TEST_TMP/mut-force-repo"; mkdir -p "$FSBX"
F() { git -C "$FSBX" -c user.email=t@t -c user.name=t "$@"; }
F init -q -b develop
# the shared verdict deletes nothing without a fetchable remote mainline: the fixture repo is its
# own origin, so the round-start fetch draws origin/develop and the at-the-tip worktree passes
F remote add origin "$FSBX"
echo a > "$FSBX/a.txt"; F add a.txt; F commit -q -m base
FBASE="$(F rev-parse HEAD)"
F worktree add -q "$TEST_TMP/wt-mut-force" -b mut-force "$FBASE" 2>/dev/null
age_wt "$TEST_TMP/wt-mut-force" mut-force
rm -f "$TEST_TMP/force-seen"
cat > "$WRAP/git" <<EOF
#!/usr/bin/env bash
if printf '%s\n' "\$@" | grep -q 'worktree' && printf '%s\n' "\$@" | grep -q 'remove' && printf '%s\n' "\$@" | grep -q -- '--force'; then
  : > "$TEST_TMP/force-seen"
  echo "unsafe forced removal" >&2
  exit 1
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$WRAP/git"
PATH="$WRAP:$PATH" node "$MUT2/scripts/repo-residue-sweep.js" reap --repo "$FSBX" --auto --yes --json >/dev/null
[ -f "$TEST_TMP/force-seen" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "negative control: --force mutant must be observed as an attempted unsafe removal"
[ -d "$TEST_TMP/wt-mut-force" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "negative control: intercepting --force must not require destroying the worktree"

# vhookcut3 (PM 01MAEKBCP6): unmarked, DETACHED, clean, HEAD three unmerged commits ahead of the
# REMOTE mainline — the shared verdict's origin-ancestry leg keeps it. A separate bare remote is
# what makes "integrated locally, absent remotely" expressible: local develop carries the three
# commits, origin/develop does not, and the round's own fetch cannot close that gap.
V="$TEST_TMP/vhook"; VR="$TEST_TMP/vhook-remote.git"
git init -q --bare -b develop "$VR"
git init -q -b develop "$V"
VG() { git -C "$V" -c user.email=t@t -c user.name=t "$@"; }
VG remote add origin "$VR"
echo v > "$V/v.txt"; VG add v.txt; VG commit -q -m vbase
# the sandbox ships an EMPTY GIT_ALLOW_PROTOCOL, which makes git refuse the file transport before
# any -c protocol.*.allow is read: the fixture's own push over a local path needs it re-allowed
GIT_ALLOW_PROTOCOL=file VG push -q origin develop
for i in 1 2 3; do echo "$i" > "$V/v$i.txt"; VG add "v$i.txt"; VG commit -q -m "vhookcut3-ahead$i"; done
VG worktree add -q --detach "$TEST_TMP/wt-vhookcut3" develop
age_wt "$TEST_TMP/wt-vhookcut3"
# --integration-ref develop is explicit (the push above already drew origin/develop, the default):
# the run also proves an explicit integration ref does NOT relax the verdict's origin-ancestry leg
OUTV="$(node "$SCRIPT" reap --repo "$V" --auto --yes --integration-ref develop --json)"; RCV=$?
assert_eq "$RCV" "0" "vhookcut3: the keep is not an error"
[ -d "$TEST_TMP/wt-vhookcut3" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "vhookcut3: detached HEAD three unmerged commits ahead of the remote mainline must stay"
assert_eq "$(jx "$OUTV" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-vhookcut3")).why')" "head_not_on_remote_mainline" "vhookcut3: kept by the origin-ancestry leg"

# the removal record precedes the delete (PM 01MAEKBCP6): an UNWRITABLE removal log keeps the
# unmarked worktree and says so. The log path made a DIRECTORY is the deterministic unwritable
# shape (a chmod keep-permission does not bind a root-run sandbox).
mk_wt nm-logfail
age_wt "$TEST_TMP/wt-nm-logfail" nm-logfail
rm -f "$HOME/.autopilot/autopilot/worktree-removals.jsonl"; mkdir -p "$HOME/.autopilot/autopilot/worktree-removals.jsonl"
OUTLF="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --json)"
[ -d "$TEST_TMP/wt-nm-logfail" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "removal log: a failed append must keep the unmarked worktree"
assert_eq "$(jx "$OUTLF" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-nm-logfail")).why')" "removal_log_write_failed" "removal log: failed append keeps with removal_log_write_failed"
rmdir "$HOME/.autopilot/autopilot/worktree-removals.jsonl"

finalize_test
