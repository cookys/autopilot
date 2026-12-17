#!/usr/bin/env bash
# repo-residue-auto.test.sh — `repo-residue-sweep.js reap --auto --yes` (the canonical automatic
# reaper) and the schema-2 marker grammar it shares with scripts/lib/worktree-reap.sh.
#
# Every removal rule gets a case that proves the matching safety condition BLOCKS removal:
# live lock, process cwd, dirty, detached HEAD, no/invalid marker, unexpired lease (default and
# explicit), HEAD != branch tip, unresolved campaign (journal and Mission registry), unreadable
# campaign signal, checked-out/young/recently-touched/campaign/lease-pointed branches.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.autopilot"
unset AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_LEASE_HOURS AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS AUTOPILOT_RESIDUE_DELETE_BRANCHES
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }
jx() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=eval(process.argv[1]);process.stdout.write(typeof v==="string"?v:JSON.stringify(v));})' "$2"; }
NOW="$(date +%s)"
old_commit() { # <days-ago> <parent> → sha of an empty-tree-delta commit dated N days ago
  local d; d="$(date -d "@$((NOW - $1 * 86400))" -R)"
  GIT_AUTHOR_DATE="$d" GIT_COMMITTER_DATE="$d" G commit-tree "$(G rev-parse "$2^{tree}")" -p "$2" -m "c$1-$RANDOM"
}
no_reflog_branch() { git -C "$SBX" -c core.logAllRefUpdates=false update-ref "refs/heads/$1" "$2"; }

G init -q -b develop
G config core.logAllRefUpdates true   # reflog activity is part of "last activity"; do not depend on ambient git config
BASE_DATE="$(date -d "@$((NOW - 5 * 86400))" -R)"
echo a > "$SBX/a.txt"; G add a.txt; GIT_AUTHOR_DATE="$BASE_DATE" GIT_COMMITTER_DATE="$BASE_DATE" G commit -q -m base
BASE="$(G rev-parse HEAD)"
printf '.autopilot-worktree\n.autopilot-worktree.lock\n' >> "$SBX/.git/info/exclude"
COMMON="$SBX/.git"

# mk_wt <name> [unintegrated] — worktree dir under $TEST_TMP, branch <name>; unintegrated = one commit ahead
mk_wt() {
  G worktree add -q "$TEST_TMP/wt-$1" -b "$1" "$BASE" 2>/dev/null
  if [ "${2:-}" = unintegrated ]; then git -C "$TEST_TMP/wt-$1" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "ahead-$1"; fi
}
# mk_marker <dir> <branch> <root> <run> [extra marker lines...]  (created_at = 1 h ago unless CREATED set)
mk_marker() {
  local dir="$1" br="$2" root="$3" run="$4"; shift 4
  { printf 'created_at=%s\nbranch=%s\nbase_sha=%s\nrun_id=%s\nroot_run_id=%s\nloop_id=%s\n' "${CREATED:-$((NOW - 3600))}" "$br" "$BASE" "$run" "$root" "$run"
    for l in "$@"; do printf '%s\n' "$l"; done
    printf 'schema=2\n'; } > "$dir/.autopilot-worktree"
}
EXPIRED="retention_expires_at=$((NOW - 100))"; FUTURE="retention_expires_at=$((NOW + 100000))"

# ------------------------------------------------------------ marker grammar: bash validator
mv_check() { bash -c '. "$1"; _wt_read_schema2_marker "$2"' _ "$REPO_ROOT/scripts/lib/worktree-reap.sh" "$1"; }
js_check() { node -e 'const r=require(process.argv[1]).parseSchema2Marker(process.argv[2]);process.exit(r&&r.valid?0:1)' "$SCRIPT" "$1"; }
M="$TEST_TMP/m"; mkdir -p "$M"
SHA64="$(printf 'a%.0s' {1..64})"
mkm() { # <file> <lines...> → full marker with the 7 required keys plus extras
  local f="$1"; shift
  { printf 'created_at=1\nbranch=feat/x\nbase_sha=%s\nrun_id=r\nroot_run_id=r\nloop_id=r\n' "$BASE"; for l in "$@"; do printf '%s\n' "$l"; done; printf 'schema=2\n'; } > "$f"
}
check_both() { # <name> <want 0|1> <lines...>
  local name="$1" want="$2"; shift 2
  mkm "$M/$name" "$@"
  mv_check "$M/$name"; local b=$?
  js_check "$M/$name"; local j=$?
  assert_eq "$([ "$b" -eq 0 ] && echo 0 || echo 1)" "$want" "marker grammar (bash) $name"
  assert_eq "$([ "$j" -eq 0 ] && echo 0 || echo 1)" "$want" "marker grammar (js parity) $name"
}
check_both base 0
check_both inspect 0 retention=inspect
check_both empty-retention 0 retention=
check_both default-record 0 retention_reason=failure retention_expires_at=1790000000
check_both inspect-record 0 retention=inspect retention_reason=no_op retention_expires_at=1790000000
check_both lease 0 retention=lease retention_owner=o.1 "retention_reason_sha256=$SHA64" retention_expires_at=1790000000
check_both reason-without-expires 1 retention_reason=failure
check_both expires-without-reason 1 retention_expires_at=1790000000
check_both reason-bad-chars 1 'retention_reason=Bad Reason' retention_expires_at=1790000000
check_both reason-uppercase 1 retention_reason=Failure retention_expires_at=1790000000
check_both expires-not-number 1 retention_reason=failure retention_expires_at=soon
check_both lease-with-reason 1 retention=lease retention_owner=o "retention_reason_sha256=$SHA64" retention_expires_at=1790000000 retention_reason=failure
check_both lease-missing-owner 1 retention=lease "retention_reason_sha256=$SHA64" retention_expires_at=1790000000
check_both lease-bad-sha 1 retention=lease retention_owner=o retention_reason_sha256=zz retention_expires_at=1790000000
check_both owner-without-lease 1 retention=inspect retention_owner=o "retention_reason_sha256=$SHA64" retention_expires_at=1790000000
check_both empty-owner-key 1 retention_owner= retention_reason=failure retention_expires_at=1790000000
check_both unknown-retention 1 retention=forever
check_both duplicate-reason 1 retention_reason=a retention_reason=b retention_expires_at=1790000000
check_both stray-line 1 'not a key value line'
check_both unknown-key 1 retention_note=x
mkm "$M/bad-schema"; sed -i 's/^schema=2$/schema=3/' "$M/bad-schema"
mv_check "$M/bad-schema" && fail "bash accepted schema=3" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
js_check "$M/bad-schema" && fail "js accepted schema=3" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))

# ------------------------------------------------------------ _wt_record_retention
mkm "$M/rec" retention=inspect retention_reason=old retention_expires_at=5
bash -c '. "$1"; _wt_record_retention_dir() { :; }; mkdir -p "$2/w"; cp "$3" "$2/w/.autopilot-worktree"; _wt_record_retention "$2/w" "Main Checkout!" 3' _ "$REPO_ROOT/scripts/lib/worktree-reap.sh" "$M" "$M/rec"
R="$(cat "$M/w/.autopilot-worktree")"
assert_contains "$R" 'retention=inspect' "record keeps retention=inspect"
assert_contains "$R" 'retention_reason=main_checkout' "record sanitises the reason token"
assert_not_contains "$R" 'retention_reason=old' "record replaces the previous reason"
assert_eq "$(grep -c '^retention_expires_at=' "$M/w/.autopilot-worktree")" "1" "record leaves one expiry line"
mv_check "$M/w/.autopilot-worktree" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "recorded marker still validates"
mkm "$M/lease-keep" retention=lease retention_owner=o "retention_reason_sha256=$SHA64" retention_expires_at=1790000000
mkdir -p "$M/lw"; cp "$M/lease-keep" "$M/lw/.autopilot-worktree"
bash -c '. "$1"; _wt_record_retention "$2" failure 3' _ "$REPO_ROOT/scripts/lib/worktree-reap.sh" "$M/lw"
assert_eq "$(cat "$M/lease-keep")" "$(cat "$M/lw/.autopilot-worktree")" "record never touches an explicit lease"
printf 'garbage\n' > "$M/lw/.autopilot-worktree"
bash -c '. "$1"; _wt_record_retention "$2" failure 3' _ "$REPO_ROOT/scripts/lib/worktree-reap.sh" "$M/lw" && fail "record rewrote an invalid marker" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_eq "$(cat "$M/lw/.autopilot-worktree")" "garbage" "invalid marker left untouched"

# ------------------------------------------------------------ fixture: worktrees
# removable
mk_wt w-expired unintegrated;   mk_marker "$TEST_TMP/wt-w-expired" w-expired root-a run-a "retention_reason=failure" "$EXPIRED"
mk_wt w-integrated;             mk_marker "$TEST_TMP/wt-w-integrated" w-integrated root-b run-b
mk_wt w-created-old unintegrated; CREATED=$((NOW - 100 * 3600)) mk_marker "$TEST_TMP/wt-w-created-old" w-created-old root-c run-c
mk_wt w-lease-expired unintegrated; mk_marker "$TEST_TMP/wt-w-lease-expired" w-lease-expired root-d run-d retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$EXPIRED"
mk_wt w-campaign-done unintegrated; mk_marker "$TEST_TMP/wt-w-campaign-done" w-campaign-done camp-done run-cd "retention_reason=failure" "$EXPIRED"
mk_wt w-gone;                   rm -rf "$TEST_TMP/wt-w-gone"
# blocked
mk_wt b-unexpired unintegrated; mk_marker "$TEST_TMP/wt-b-unexpired" b-unexpired root-e run-e "retention_reason=failure" "$FUTURE"
mk_wt b-created-recent unintegrated; mk_marker "$TEST_TMP/wt-b-created-recent" b-created-recent root-f run-f
mk_wt b-lease-integrated;       mk_marker "$TEST_TMP/wt-b-lease-integrated" b-lease-integrated root-g run-g retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$FUTURE"
mk_wt b-dirty unintegrated;     mk_marker "$TEST_TMP/wt-b-dirty" b-dirty root-h run-h "retention_reason=dirty" "$EXPIRED"; echo x > "$TEST_TMP/wt-b-dirty/new.txt"
mk_wt b-live unintegrated;      mk_marker "$TEST_TMP/wt-b-live" b-live root-i run-i "retention_reason=failure" "$EXPIRED"; exec 9>"$TEST_TMP/wt-b-live/.autopilot-worktree.lock"; flock -n 9
mk_wt b-busy unintegrated;      mk_marker "$TEST_TMP/wt-b-busy" b-busy root-j run-j "retention_reason=failure" "$EXPIRED"
( cd "$TEST_TMP/wt-b-busy" && exec sleep 600 ) & BUSY_PID=$!
mk_wt b-detached unintegrated;  mk_marker "$TEST_TMP/wt-b-detached" b-detached root-k run-k "retention_reason=failure" "$EXPIRED"; git -C "$TEST_TMP/wt-b-detached" checkout -q --detach
mk_wt b-mismatch unintegrated;  mk_marker "$TEST_TMP/wt-b-mismatch" some-other-branch root-mm run-mm "retention_reason=failure" "$EXPIRED"
mk_wt b-nomarker unintegrated
mk_wt b-nomarker-int
mk_wt b-badmarker unintegrated; mk_marker "$TEST_TMP/wt-b-badmarker" b-badmarker root-m run-m "retention_reason=failure" "$EXPIRED"; echo 'stray line' >> "$TEST_TMP/wt-b-badmarker/.autopilot-worktree"
mk_wt b-lease-unexpired unintegrated; mk_marker "$TEST_TMP/wt-b-lease-unexpired" b-lease-unexpired root-n run-n retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$FUTURE"
mk_wt b-campaign unintegrated;  mk_marker "$TEST_TMP/wt-b-campaign" b-campaign camp-open run-bc "retention_reason=failure" "$EXPIRED"
mk_wt b-mission unintegrated;   mk_marker "$TEST_TMP/wt-b-mission" b-mission "mission-$(printf 'b%.0s' {1..24})" run-bm "retention_reason=failure" "$EXPIRED"
# a dirty worktree under .claude/worktrees with a process inside: never listed
mkdir -p "$SBX/.claude/worktrees"
G worktree add -q "$SBX/.claude/worktrees/session" -b session-branch "$BASE" 2>/dev/null; echo y > "$SBX/.claude/worktrees/session/dirty.txt"
( cd "$SBX/.claude/worktrees/session" && exec sleep 600 ) & SESS_PID=$!
# a RAIL worktree under .claude/worktrees (marker, expired lease, dirty) with a process inside: its
# liveness is the flock, not a cwd, so it is still listed (D10)
G worktree add -q "$SBX/.claude/worktrees/hetero-rail-busy-abc123" -b rail-busy "$BASE" 2>/dev/null; git -C "$SBX/.claude/worktrees/hetero-rail-busy-abc123" -c user.email=t@t -c user.name=t commit -q --allow-empty -m ahead-rail-busy
mk_marker "$SBX/.claude/worktrees/hetero-rail-busy-abc123" rail-busy root-rb run-rb "retention_reason=dirty" "$EXPIRED"; echo z > "$SBX/.claude/worktrees/hetero-rail-busy-abc123/dirty.txt"
( cd "$SBX/.claude/worktrees/hetero-rail-busy-abc123" && exec sleep 600 ) & RAIL_BUSY_PID=$!

# campaign journal + Mission registry (the authoritative signals)
mkdir -p "$COMMON/autopilot/mission/states"
row() { node -e 'process.stdout.write(JSON.stringify({kind:"journal",op:"campaign_event",payload:JSON.stringify({campaign_id:process.argv[1],event:{event_type:process.argv[2]}})})+"\n")' "$1" "$2"; }
{ row camp-open review_started; row camp-done terminal_ready; row camp-12345678 review_started; } > "$COMMON/autopilot/implementation-campaign.jsonl"
MKEY="$(printf 'b%.0s' {1..64})"
printf '{"schema_version":1,"missions":{"%s":{}}}\n' "$MKEY" > "$COMMON/autopilot/mission/registry.json"
printf '{"state":"ACTIVE","terminal":false,"root_run_id":"mission-%s"}\n' "$(printf 'b%.0s' {1..24})" > "$COMMON/autopilot/mission/states/$MKEY.json"

# ------------------------------------------------------------ fixture: branches
OLD15="$(old_commit 15 "$BASE")"; OLD2="$(old_commit 2 "$BASE")"
no_reflog_branch hands/old "$OLD15"
no_reflog_branch hands/young "$OLD2"
no_reflog_branch hetero/old-two "$(old_commit 20 "$BASE")"
no_reflog_branch feature/old "$(old_commit 30 "$BASE")"
no_reflog_branch bot/old "$(old_commit 16 "$BASE")"
no_reflog_branch hands/camp-12345678-x "$(old_commit 40 "$BASE")"
no_reflog_branch hands/merged "$BASE"                      # integrated, idle 5 days
no_reflog_branch feature/merged "$BASE"                    # integrated, non-dispatch
G branch hands/touched "$(old_commit 25 "$BASE")"          # old commit, but the reflog entry is NOW
no_reflog_branch hands/ptr "$(old_commit 25 "$BASE")"
G branch hands/fresh-int "$BASE"                          # integrated, but its reflog entry is NOW
mk_wt ptr-holder unintegrated; mk_marker "$TEST_TMP/wt-ptr-holder" hands/ptr root-p run-p retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$FUTURE"
# hands/checked-out: old, checked out by an unmarked worktree
no_reflog_branch hands/checked "$(old_commit 25 "$BASE")"; G worktree add -q "$TEST_TMP/wt-hands-checked" hands/checked 2>/dev/null
printf '{"residue":{"branch_prefixes":["bot/"]}}\n' > "$HOME/.autopilot/config.json"
today() { date -u +%F; }

# ------------------------------------------------------------ CLI refusals
node "$SCRIPT" reap --repo "$SBX" --auto >/dev/null 2>&1; assert_eq "$?" "2" "--auto without --yes → usage"
node "$SCRIPT" reap --repo "$SBX" --auto --yes --preserve-dir "$TEST_TMP/p" >/dev/null 2>&1; assert_eq "$?" "2" "--auto + --preserve-dir refused"
node "$SCRIPT" reap --repo "$SBX" --auto --yes --older-than-days 3 >/dev/null 2>&1; assert_eq "$?" "2" "--auto + --older-than-days refused"
node "$SCRIPT" scan --repo "$SBX" --auto >/dev/null 2>&1; assert_eq "$?" "2" "--auto belongs to reap"
node "$SCRIPT" reap --repo "$SBX" --sizes --yes >/dev/null 2>&1; assert_eq "$?" "2" "--sizes belongs to scan"

# ------------------------------------------------------------ scan: additive fields, no tree walk
SCAN="$(node "$SCRIPT" scan --repo "$SBX")"
assert_eq "$(jx "$SCAN" 'typeof j.needs_human_count')" "number" "scan: needs_human_count present"
assert_eq "$(jx "$SCAN" 'j.needs_human.every(e=>e.bytes===null)')" "true" "scan without --sizes never measures (bytes null)"
assert_eq "$(jx "$SCAN" 'j.needs_human.some(e=>e.path&&e.path.endsWith("/wt-b-live"))')" "false" "scan: live worktree not needs_human"
assert_eq "$(jx "$SCAN" 'j.needs_human.some(e=>e.path&&e.path.endsWith("/wt-b-unexpired"))')" "false" "scan: unexpired lease not needs_human"
assert_eq "$(jx "$SCAN" 'j.needs_human.some(e=>e.path&&e.path.endsWith("/.claude/worktrees/session"))')" "false" "scan: .claude/worktrees path with a process inside excluded"
assert_eq "$(jx "$SCAN" 'j.worktrees.find(w=>w.path.endsWith("/wt-w-expired")).lease_expired')" "true" "scan: lease_expired field"
SIZED="$(node "$SCRIPT" scan --repo "$SBX" --sizes)"
assert_eq "$(jx "$SIZED" 'j.needs_human.filter(e=>e.kind==="worktree").every(e=>typeof e.bytes==="number")')" "true" "scan --sizes measures worktrees"
assert_eq "$(jx "$SIZED" 'j.needs_human_bytes>0')" "true" "scan --sizes totals bytes"
[ ! -e "$COMMON/autopilot-residue-auto.json" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "scan must not write the auto result file"

# ------------------------------------------------------------ disabled by config → nothing happens
OUT="$(AUTOPILOT_RESIDUE_AUTO_REAP=0 node "$SCRIPT" reap --repo "$SBX" --auto --yes)"; RC=$?
assert_eq "$RC" "0" "auto_reap=false exits 0"
assert_contains "$OUT" 'auto_reap_disabled' "auto_reap=false says so"
[ -d "$TEST_TMP/wt-w-expired" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "auto_reap=false must remove nothing"
[ ! -e "$COMMON/autopilot-residue-auto.json" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "auto_reap=false writes no result"

# ------------------------------------------------------------ the auto run (from a LINKED worktree: --repo is not the main checkout)
MAIN_HEAD_BEFORE="$(G rev-parse HEAD)"
OUT="$(node "$SCRIPT" reap --repo "$TEST_TMP/wt-b-nomarker" --auto --yes)"; RC=$?
assert_eq "$RC" "0" "auto run exit 0"
gone() { [ ! -d "$TEST_TMP/wt-$1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "auto: wt-$1 should be removed"; }
kept() { [ -d "$TEST_TMP/wt-$1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "auto: wt-$1 must be kept ($2)"; }
why() { jx "$OUT" "j.kept.find(k=>k.path&&k.path.endsWith('/wt-$1')).why"; }
gone w-expired; gone w-integrated; gone w-created-old; gone w-lease-expired; gone w-campaign-done; gone w-gone
[ -d "$SBX" ] && [ "$(G rev-parse HEAD)" = "$MAIN_HEAD_BEFORE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "main checkout untouched"
kept b-unexpired "default lease not expired";  assert_eq "$(why b-unexpired)" "lease_not_expired" "reason: lease_not_expired"
kept b-created-recent "created_at + lease_hours in the future"; assert_eq "$(why b-created-recent)" "lease_not_expired" "reason: created_at fallback not expired"
kept b-lease-integrated "explicit lease"; assert_eq "$(why b-lease-integrated)" "explicit_lease_unexpired" "reason: explicit lease beats integrated"
kept b-lease-unexpired "explicit lease";  assert_eq "$(why b-lease-unexpired)" "explicit_lease_unexpired" "reason: explicit lease unexpired"
kept b-dirty dirty;       assert_eq "$(why b-dirty)" "dirty" "reason: dirty"
kept b-live live;         assert_eq "$(why b-live)" "live" "reason: live (flock)"
kept b-busy "process cwd"; assert_eq "$(why b-busy)" "process_cwd_inside" "reason: process cwd inside"
kept b-detached detached; assert_eq "$(why b-detached)" "detached_or_head_not_branch_tip" "reason: detached HEAD"
kept b-mismatch "marker branch differs"; assert_eq "$(why b-mismatch)" "marker_branch_mismatch" "reason: marker branch mismatch"
kept b-nomarker "no marker"; assert_eq "$(why b-nomarker)" "no_marker" "reason: no marker"
kept b-nomarker-int "no marker (integrated)"; assert_eq "$(why b-nomarker-int)" "no_marker" "reason: integrated but no marker"
kept b-badmarker "invalid marker"; assert_eq "$(why b-badmarker)" "marker_invalid" "reason: invalid marker"
kept b-campaign "journal campaign open";  assert_eq "$(why b-campaign)" "unresolved_campaign" "reason: open campaign (journal)"
kept b-mission "mission open";            assert_eq "$(why b-mission)" "unresolved_campaign" "reason: open Mission (registry)"
kept ptr-holder "explicit lease"
# removed worktrees leave their branches
for b in w-expired w-integrated w-created-old w-lease-expired w-campaign-done; do G rev-parse --verify -q "refs/heads/$b" >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "branch $b must survive its worktree"; done
assert_eq "$(jx "$OUT" 'j.removed.filter(r=>r.kind==="worktree").length')" "6" "removed: 5 marker worktrees + the missing-dir entry"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path.endsWith("/wt-w-gone")&&r.reason==="missing_dir")')" "true" "missing-dir pruned and recorded"
[ -z "$(G worktree list --porcelain | grep 'wt-w-gone')" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "missing-dir entry gone from git"

# branches: default auto never deletes. Integrated and archive-candidate dispatch branches stay,
# and needs_human lists each one with its tip. Worktree removals above are unchanged.
HETERO_OLD="$(G rev-parse refs/heads/hetero/old-two)"
BOT_OLD="$(G rev-parse refs/heads/bot/old)"
keep_branch() { G rev-parse --verify -q "refs/heads/$1" >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "branch $1 must stay ($2)"; }
keep_branch hands/old "archive candidate stays when branch deletion is off"
keep_branch hetero/old-two "archive candidate stays when branch deletion is off"
keep_branch bot/old "prefix archive candidate stays when branch deletion is off"
keep_branch hands/merged "integrated idle dispatch branch stays when branch deletion is off"
assert_eq "$(G rev-parse refs/heads/hands/merged)" "$BASE" "integrated branch tip unchanged"
assert_eq "$(G rev-parse refs/heads/hands/old)" "$OLD15" "archive-candidate tip unchanged"
G rev-parse --verify -q "refs/archive/$(today)/hands/old" >/dev/null && fail "default auto must not create an archive ref" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.kind==="branch")')" "false" "default auto removes no branch"
assert_eq "$(jx "$OUT" 'j.archived.length')" "0" "default auto archives no branch"
keep_branch hands/young "younger than 14 days"
keep_branch hands/touched "reflog says it was touched just now"
keep_branch hands/camp-12345678-x "unresolved campaign id in the name"
keep_branch hands/ptr "an unexpired-lease marker names it"
keep_branch hands/checked "checked out"
keep_branch feature/old "not a dispatch branch"
keep_branch feature/merged "integrated but not a dispatch branch"
keep_branch hands/fresh-int "integrated but created just now"
nh_tip() { jx "$OUT" "j.needs_human.find(e=>e.branch==='$1'&&e.reason==='delete_branches_off').tip"; }
assert_eq "$(nh_tip hands/merged)" "$BASE" "needs_human lists the integrated branch with its tip"
assert_eq "$(nh_tip hands/old)" "$OLD15" "needs_human lists the archive candidate with its tip"
assert_eq "$(nh_tip hetero/old-two)" "$HETERO_OLD" "needs_human lists hetero/old-two with its tip"
assert_eq "$(nh_tip bot/old)" "$BOT_OLD" "needs_human lists bot/old with its tip"
assert_eq "$(jx "$OUT" 'j.kept.find(k=>k.branch==="hands/ptr").why')" "live_or_unexpired_lease_worktree" "reason: lease worktree points at the branch"
assert_eq "$(jx "$OUT" 'j.kept.find(k=>k.branch==="hands/camp-12345678-x").why')" "unresolved_campaign" "reason: branch in unresolved campaign"
assert_eq "$(jx "$OUT" 'j.kept.find(k=>k.branch==="hands/young").why')" "younger_than_archive_days" "reason: young branch"
assert_eq "$(jx "$OUT" 'j.kept.find(k=>k.branch==="hands/touched").why')" "younger_than_archive_days" "reason: reflog activity counts"

# needs_human
NH_TXT="$(jx "$OUT" 'j.needs_human')"
assert_contains "$NH_TXT" '/wt-b-dirty' "needs_human: expired dirty marker worktree"
assert_contains "$NH_TXT" '/wt-b-detached' "needs_human: expired detached marker worktree"
assert_contains "$NH_TXT" '/wt-b-nomarker' "needs_human: clean-unintegrated without a marker"
assert_contains "$NH_TXT" '/wt-b-badmarker' "needs_human: invalid marker counts as no marker"
assert_contains "$NH_TXT" '"branch":"feature/old"' "needs_human: unintegrated non-dispatch branch older than 14 d"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-mismatch")).class')" "marker-branch-mismatch" "needs_human: marker branch mismatch listed"
nhcmd() { jx "$OUT" "j.needs_human.find(e=>e.path&&e.path.endsWith('/wt-$1')).command"; }
DET_HEAD="$(git -C "$TEST_TMP/wt-b-detached" rev-parse HEAD)"
assert_eq "$(nhcmd b-detached)" "git -C '$SBX' update-ref 'refs/archive/$(today)/detached/wt-b-detached-${DET_HEAD:0:12}' '$DET_HEAD' '' && git -C '$SBX' worktree remove '$TEST_TMP/wt-b-detached'" "needs_human (detached): command archives HEAD first"
assert_eq "$(nhcmd b-mismatch)" "git -C '$SBX' worktree remove '$TEST_TMP/wt-b-mismatch'" "needs_human (marker mismatch): HEAD is the branch tip, plain remove"
CMD_DET="$(nhcmd b-detached)"
assert_not_contains "$NH_TXT" '/wt-b-live' "needs_human: live excluded"
assert_not_contains "$NH_TXT" '/wt-b-unexpired' "needs_human: unexpired default lease excluded"
assert_not_contains "$NH_TXT" '/wt-b-lease-unexpired' "needs_human: unexpired explicit lease excluded"
assert_not_contains "$NH_TXT" '.claude/worktrees/session' "needs_human: .claude/worktrees path with a live process excluded"
assert_contains "$NH_TXT" '.claude/worktrees/hetero-rail-busy-abc123' "needs_human: a marked rail worktree under .claude/worktrees is judged by its marker, not a cwd inside it"
assert_not_contains "$NH_TXT" 'hands/young' "needs_human: young branch excluded"
assert_not_contains "$NH_TXT" 'feature/merged' "needs_human: integrated branch excluded"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-dirty")).reason')" "dirty" "needs_human reason = retention_reason"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-dirty")).command')" "git -C '$TEST_TMP/wt-b-dirty' status --short" "needs_human exact command (dirty)"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-nomarker")).command')" "git -C '$SBX' worktree remove '$TEST_TMP/wt-b-nomarker'" "needs_human exact command (clean)"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.branch==="feature/old").command.startsWith("git -C \x27'"$SBX"'\x27 update-ref ")')" "true" "needs_human branch command archives first"
# campaign-held: retained forever by the sweep, but must reach the person once the lease ran out
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-campaign")).class')" "campaign-held" "needs_human: expired worktree of an open campaign (journal)"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-campaign")).reason')" "root_run_id=camp-open" "campaign-held reason names the root_run_id"
assert_contains "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-campaign")).command')" "repo-residue-sweep.js' scan --json" "campaign-held command points at the scan"
assert_contains "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-campaign")).command')" "camp-open" "campaign-held command cites the campaign id"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-b-mission")).class')" "campaign-held" "needs_human: expired worktree of an open Mission (registry)"
assert_eq "$(jx "$OUT" 'j.needs_human.find(e=>e.branch==="hands/camp-12345678-x").class')" "campaign-held" "needs_human: old dispatch branch of an open campaign"
assert_eq "$(jx "$OUT" 'j.needs_human.some(e=>e.class==="campaign-held"&&/wt-w-campaign-done/.test(e.path||""))')" "false" "needs_human: a finished campaign is reaped, not listed"
assert_eq "$(jx "$OUT" 'j.needs_human.filter(e=>e.kind==="worktree").every(e=>typeof e.bytes==="number")')" "true" "auto run measures worktree sizes"
assert_eq "$(jx "$OUT" 'j.needs_human_count===j.needs_human.length')" "true" "needs_human_count"
assert_eq "$(jx "$OUT" 'j.needs_human_bytes===j.needs_human.reduce((a,e)=>a+(e.bytes||0),0)')" "true" "needs_human_bytes"

# result file
RES="$COMMON/autopilot-residue-auto.json"
assert_file_exists "$RES" "result file at <git-common-dir>/autopilot-residue-auto.json"
assert_eq "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write([j.schema,typeof j.ran_at,Array.isArray(j.removed),Array.isArray(j.archived),Array.isArray(j.needs_human),typeof j.needs_human_count,typeof j.needs_human_bytes].join(","))' "$RES")" "autopilot.residue-auto/1,string,true,true,true,number,number" "result file schema"
SCAN2="$(node "$SCRIPT" scan --repo "$SBX")"
assert_eq "$(jx "$SCAN2" 'j.needs_human.filter(e=>e.kind==="worktree").every(e=>typeof e.bytes==="number")')" "true" "plain scan copies cached sizes from the auto result"

# idempotent: a second run removes nothing more
OUT2="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
assert_eq "$(jx "$OUT2" 'j.removed.length+j.archived.length')" "0" "second run is a no-op"

# ------------------------------------------------------------ ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ)
# Release condition: the residue record's fleet task has a merge record AND no process uses the
# worktree. Judged by the ticket id, never by commit containment or branch name. Negative
# controls: an UNMERGED ticket keeps; a merged ticket with a live lock / process cwd / dirty tree
# keeps; the PM ruling g2 (a) group leg keeps a merged-ticket worktree whose registered run family
# still has a live member; AUTOPILOT_RESIDUE_TICKET_RECLAIM=0 disables the rule.
# The keep fixtures carry a FUTURE retention_expires_at: the expired-lease removal path (which
# would release them without the ticket rule) is off for them, so the ticket rule is the only
# path that can release — a release is proof the rule fired. lib.sh exports
# AUTOPILOT_RESIDUE_RECENT_HOURS=0 for every suite, so the 24h recent-activity guard is off here
# like everywhere else (residue-recent-activity.test.sh owns that guard's own coverage).
TK="01MA1SX5R37CNEKBH2T86BMMTQ"
RESIDUE_DIR="$COMMON/autopilot/residue"; mkdir -p "$RESIDUE_DIR"
rec() { # <run-id> <branch> <worktree> [fleet_task]
  printf '{"run_id":"%s","branch":"%s","worktree":"%s","fleet_task":"%s","state":"open"}\n' \
    "$1" "$2" "$3" "${4:-}" > "$RESIDUE_DIR/$1.json"
}
# the ticket lands as a squash re-land on develop: the trailer commit exists, the worktree branch
# is not an ancestor — commit-containment judgement would miss it, the ticket judgement reads it.
mk_wt t-merged unintegrated
mk_marker "$TEST_TMP/wt-t-merged" t-merged root-t run-t "retention_reason=failure" "$FUTURE"
rec run-t t-merged "$TEST_TMP/wt-t-merged" "$TK"
G checkout -q develop
echo t > "$SBX/t.txt"; G add t.txt
G commit -q -m "squash re-land t-merged

Fleet-Task: $TK"
# UNMERGED-ticket control: its own ticket id, which no commit in this repo ever carries. (The
# merged fixture's TK is this task's real id; reusing it here would make the unmerged fixture's
# record match the very merge record the merged fixture created — the ticket judgement is per id.)
TKU="01MA1SX5R37CNEKBH2T86BMMAT"
TKU_OK=0
printf '%s' "$TKU" | grep -qE '^[0-9A-HJKMNP-TV-Z]{26}$' && TKU_OK=1
[ "$TKU_OK" = 1 ] || fail "ticket: unmerged-fixture id is not a valid 26-char ULID"
git -C "$SBX" log --branches --format=%B --grep="$TKU" | grep -q "$TKU" && fail "ticket: unmerged-fixture id must not appear in any commit message" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
mk_wt t-unmerged unintegrated
mk_marker "$TEST_TMP/wt-t-unmerged" t-unmerged root-tu run-tu "retention_reason=failure" "$FUTURE"
rec run-tu t-unmerged "$TEST_TMP/wt-t-unmerged" "$TKU"
mk_wt t-lock unintegrated
mk_marker "$TEST_TMP/wt-t-lock" t-lock root-tl run-tl "retention_reason=failure" "$FUTURE"
rec run-tl t-lock "$TEST_TMP/wt-t-lock" "$TK"
exec 21>"$TEST_TMP/wt-t-lock/.autopilot-worktree.lock"; flock -n 21
mk_wt t-busy unintegrated
mk_marker "$TEST_TMP/wt-t-busy" t-busy root-tb run-tb "retention_reason=failure" "$FUTURE"
rec run-tb t-busy "$TEST_TMP/wt-t-busy" "$TK"
( cd "$TEST_TMP/wt-t-busy" && exec sleep 600 ) & T_BUSY_PID=$!
mk_wt t-dirty unintegrated
mk_marker "$TEST_TMP/wt-t-dirty" t-dirty root-td run-td "retention_reason=failure" "$FUTURE"
rec run-td t-dirty "$TEST_TMP/wt-t-dirty" "$TK"; echo x > "$TEST_TMP/wt-t-dirty/new.txt"
mk_wt t-norec unintegrated
mk_marker "$TEST_TMP/wt-t-norec" t-norec root-tn run-tn "retention_reason=failure" "$FUTURE"
# g2(a) negative control (PM ruling): the registered run family's leader is DEAD while a member of
# the same group is alive, and the member's cwd stands OUTSIDE the worktree — the cwd leg cannot
# see it, only the recorded-group leg can. The leader is a bash group leader spawned with setsid;
# it forks `sleep 600` as a same-group member and then exits BY ITSELF, so the group really has a
# dead leader (no /proc entry at all) and one live member carrying its pgid/sid. (A killed leader
# would leave a zombie that /proc still lists; the fixture proves the dead-leader shape below.)
mk_wt t-group unintegrated
mk_marker "$TEST_TMP/wt-t-group" t-group root-tg run-tg "retention_reason=failure" "$FUTURE"
rec run-tg t-group "$TEST_TMP/wt-t-group" "$TK"
setsid bash -c 'echo $$ > "$1"; sleep 600 & echo $! > "$2"; exit 0' _ "$TEST_TMP/tg-leader" "$TEST_TMP/tg-member"
T_GROUP_LEADER="$(cat "$TEST_TMP/tg-leader" 2>/dev/null)"
T_GROUP_MEMBER="$(cat "$TEST_TMP/tg-member" 2>/dev/null)"
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -n "$T_GROUP_MEMBER" ] && break; sleep 0.2; done
[ -n "$T_GROUP_LEADER" ] && [ -n "$T_GROUP_MEMBER" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: g2(a) fixture never wrote its leader/member pids"
# fixture proof (no timing dependence): the leader is really gone and the member really alive,
# carrying the dead leader's pgid and sid.
TG_LEADER_STATE="$(awk '{print $3}' "/proc/$T_GROUP_LEADER/stat" 2>/dev/null)"
TG_MEMBER_STATE="$(awk '{print $3}' "/proc/$T_GROUP_MEMBER/stat" 2>/dev/null)"
TG_MEMBER_PGRP="$(awk '{print $5}' "/proc/$T_GROUP_MEMBER/stat" 2>/dev/null)"
TG_MEMBER_SESS="$(awk '{print $6}' "/proc/$T_GROUP_MEMBER/stat" 2>/dev/null)"
[ -z "$TG_LEADER_STATE" ] && [ "$TG_MEMBER_STATE" != "Z" ] && [ -n "$TG_MEMBER_STATE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: g2(a) fixture: leader gone, member alive expected, got leader='$TG_LEADER_STATE' member='$TG_MEMBER_STATE'"
[ "$TG_MEMBER_PGRP" = "$T_GROUP_LEADER" ] && [ "$TG_MEMBER_SESS" = "$T_GROUP_LEADER" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: g2(a) fixture: member must carry the dead leader pgid/sid, got pgrp='$TG_MEMBER_PGRP' sess='$TG_MEMBER_SESS'"
# register that group on the record: the real closeout registration would be this test runner's own
# family that every test shares, so the member could never be told apart from the runner.
node -e 'const fs=require("fs"),f=process.argv[1],r=JSON.parse(fs.readFileSync(f,"utf8"));r.run_pgid=Number(process.argv[2]);r.run_sid=Number(process.argv[2]);fs.writeFileSync(f,JSON.stringify(r));' "$RESIDUE_DIR/run-tg.json" "$T_GROUP_LEADER"
OUTT="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
whyT() { jx "$OUTT" "j.kept.find(k=>k.path&&k.path.endsWith('/wt-$1')).why"; }
gone() { [ ! -d "$TEST_TMP/wt-$1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: wt-$1 should be removed"; }
keptT() { [ -d "$TEST_TMP/wt-$1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: wt-$1 must be kept ($2)"; }
gone t-merged
assert_eq "$(jx "$OUTT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-t-merged")&&r.reason==="ticket_merged")')" "true" "ticket: removed with reason ticket_merged"
keptT t-unmerged "the ticket has no merge record"; assert_eq "$(whyT t-unmerged)" "lease_not_expired" "ticket: unmerged ticket keeps (lease not expired)"
keptT t-lock "lifetime lock held"; assert_eq "$(whyT t-lock)" "live" "ticket: live lock keeps"
keptT t-busy "process cwd inside"; assert_eq "$(whyT t-busy)" "process_cwd_inside" "ticket: process cwd keeps"
keptT t-dirty "dirty tree"; assert_eq "$(whyT t-dirty)" "dirty" "ticket: dirty keeps"
keptT t-norec "no residue record"; assert_eq "$(whyT t-norec)" "lease_not_expired" "ticket: no record keeps"
keptT t-group "a same-group member outlives the dead rail parent (g2(a))"; assert_eq "$(whyT t-group)" "live_process_group" "ticket: recorded-group member keeps (PM ruling g2 (a))"
G rev-parse --verify -q refs/heads/t-merged >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: the branch survives its worktree"
# the audit log carries the removal (done_when: attach the mechanism's audit log line count)
LOGF="$HOME/.autopilot/autopilot/worktree-removals.jsonl"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "\"reason\":\"ticket_merged\"" "ticket: the audit log records the ticket_merged removal"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "\"remover\":\"repo-residue-sweep.js\"" "ticket: the audit log names the remover"
# the off switch disables the rule: the same merged-ticket, unexpired fixture is kept when the
# rule is off — its removal above proves the rule releases it, this proves the switch gates it.
mk_wt t-off unintegrated
mk_marker "$TEST_TMP/wt-t-off" t-off root-to run-to "retention_reason=failure" "$FUTURE"
rec run-to t-off "$TEST_TMP/wt-t-off" "$TK"
OUTTOFF="$(AUTOPILOT_RESIDUE_TICKET_RECLAIM=0 node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
keptT t-off "AUTOPILOT_RESIDUE_TICKET_RECLAIM=0 disables the rule"
assert_eq "$(jx "$OUTTOFF" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-t-off")).why')" "lease_not_expired" "ticket: off switch keeps (lease not expired)"
# negative control (red-before-green): with the group leg disabled in BOTH the scan-time gate and
# the re-check, the very same fixture is removed — the live_process_group assertion above would
# fail without the leg it guards. The ticket rule stays ON for this run: the fixture's FUTURE
# retention makes the ticket rule its only release path, so the removal below can only happen
# through the disabled leg (with the leg live, OUTT above kept it — that pair is red-before-green).
MUTG="$TEST_TMP/mutg"; mkdir -p "$MUTG/scripts"; ln -s "$REPO_ROOT/src" "$MUTG/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUTG/scripts/$(basename "$f")"; done
rm -f "$MUTG/scripts/repo-residue-sweep.js"
sed -e 's/ || group\.busy)/)/' -e 's/ || groupNow\.busy)/)/' "$SCRIPT" > "$MUTG/scripts/repo-residue-sweep.js"
cmp -s "$SCRIPT" "$MUTG/scripts/repo-residue-sweep.js" && fail "ticket: g2(a) leg-disabled mutation did not apply"
OUTGM="$(node "$MUTG/scripts/repo-residue-sweep.js" reap --repo "$SBX" --auto --yes)"
[ ! -d "$TEST_TMP/wt-t-group" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: leg-disabled mutant should have removed wt-t-group (the leg is what keeps it)"
# cleanup: the lock holder and the busy process. No RECENT_HOURS unset: lib.sh exports it 0 for
# the whole suite and every later fixture depends on that.
exec 21>&-
kill "$T_BUSY_PID" 2>/dev/null; wait "$T_BUSY_PID" 2>/dev/null
kill "$T_GROUP_MEMBER" 2>/dev/null; wait "$T_GROUP_MEMBER" 2>/dev/null
G checkout -q develop 2>/dev/null

# opt-in: print "<branch> <tip>" then compare-and-swap delete. Worktrees already judged above stay put.
OUTD="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --delete-branches 2>"$TEST_TMP/delete-branches.err")"; assert_eq "$?" "0" "--delete-branches exit 0"
DELERR="$(cat "$TEST_TMP/delete-branches.err")"
assert_contains "$DELERR" "hands/merged $BASE" "flag: prints the integrated branch and its tip before deleting"
assert_contains "$DELERR" "hands/old $OLD15" "flag: prints the archive candidate and its tip before deleting"
assert_contains "$DELERR" "hetero/old-two $HETERO_OLD" "flag: prints hetero/old-two and its tip"
assert_contains "$DELERR" "bot/old $BOT_OLD" "flag: prints bot/old and its tip"
assert_not_contains "$DELERR" "hands/young" "flag: a young branch is not in the delete list"
G rev-parse --verify -q refs/heads/hands/merged >/dev/null && fail "flag: integrated branch should be deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
G rev-parse --verify -q refs/heads/hands/old >/dev/null && fail "flag: hands/old should be deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
G rev-parse --verify -q refs/heads/hetero/old-two >/dev/null && fail "flag: hetero/old-two should be deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
G rev-parse --verify -q refs/heads/bot/old >/dev/null && fail "flag: bot/old should be deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_eq "$(G rev-parse "refs/archive/$(today)/hands/old")" "$OLD15" "flag: archive ref resolves to the old tip"
assert_eq "$(jx "$OUTD" 'j.removed.some(r=>r.kind==="branch"&&r.branch==="hands/merged"&&r.reason==="integrated"&&r.tip==="'"$BASE"'")')" "true" "flag: integrated branch recorded in removed with its tip"
assert_eq "$(jx "$OUTD" 'j.archived.map(a=>a.branch).sort().join(",")')" "bot/old,hands/old,hetero/old-two" "flag: archived list"
G branch restored "refs/archive/$(today)/hands/old" && assert_eq "$(G rev-parse restored)" "$OLD15" "one command restores an archived branch"
[ -d "$TEST_TMP/wt-b-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "flag: worktree reaping is unchanged (dirty stays)"
[ ! -d "$TEST_TMP/wt-w-expired" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "flag: an already-reaped worktree stays gone"

# unreadable campaign signal → only root==run markers go; archives are skipped
kill "$BUSY_PID" 2>/dev/null; wait "$BUSY_PID" 2>/dev/null
mk_wt s-same unintegrated;  mk_marker "$TEST_TMP/wt-s-same" s-same same-id same-id "retention_reason=failure" "$EXPIRED"
mk_wt s-diff unintegrated;  mk_marker "$TEST_TMP/wt-s-diff" s-diff root-z run-z "retention_reason=failure" "$EXPIRED"
no_reflog_branch hands/old2 "$(old_commit 30 "$BASE")"
printf '{ not json' > "$COMMON/autopilot/mission/registry.json"
OUT3="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
gone s-same
kept s-diff "campaign signal unavailable: root_run_id != run_id"
assert_eq "$(jx "$OUT3" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-s-diff")).why')" "campaign_signal_unavailable" "reason: signal unavailable (worktree)"
G rev-parse --verify -q refs/heads/hands/old2 >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "no archive while the campaign signal is unavailable"
assert_contains "$(jx "$OUT3" 'j.notes')" 'campaign_signal_unavailable' "report says the signal was unavailable"
assert_eq "$(jx "$OUT3" 'j.needs_human.find(e=>e.path&&e.path.endsWith("/wt-s-diff")).class')" "campaign-unknown" "needs_human: unreadable signal -> campaign-unknown (worktree)"
assert_eq "$(jx "$OUT3" 'j.needs_human.find(e=>e.branch==="hands/old2").class')" "campaign-unknown" "needs_human: unreadable signal -> campaign-unknown (branch)"

# run the suggested commands exactly: the worktrees go, the old HEADs stay resolvable through the archive ref
G cat-file -e "$DET_HEAD^{commit}" && bash -c "$CMD_DET"
[ ! -d "$TEST_TMP/wt-b-detached" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "suggested commands should remove the worktrees"
assert_eq "$(G rev-parse "refs/archive/$(today)/detached/wt-b-detached-${DET_HEAD:0:12}")" "$DET_HEAD" "detached HEAD survives under the archive ref"
G branch -f probe-det "$DET_HEAD" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "old HEAD must be restorable"

# archive-ref safety: create-only, collision-proof, check-ref-format-safe names
mk_detached() { # <dir-name> -> detached, clean, expired-marker worktree
  G worktree add -q --detach "$TEST_TMP/$1" "$BASE" 2>/dev/null
  git -C "$TEST_TMP/$1" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "ahead-$1"
  mk_marker "$TEST_TMP/$1" "none" root-z run-z "retention_reason=failure" "$EXPIRED"
}
rm -f "$COMMON/autopilot/mission/registry.json"   # restore a reliable campaign signal (corrupt registry from above)
mk_detached "wt-col"; mk_detached "sp ace.lock"
COL_HEAD="$(git -C "$TEST_TMP/wt-col" rev-parse HEAD)"; SP_HEAD="$(git -C "$TEST_TMP/sp ace.lock" rev-parse HEAD)"
OUT4="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
nh4() { jx "$OUT4" "j.needs_human.find(e=>e.path&&e.path.endsWith('/$1')).command"; }
CMD_COL="$(nh4 wt-col)"; CMD_SP="$(nh4 'sp ace.lock')"
# (1) a pre-existing ref with the exact name: the command fails and the worktree stays
COL_REF="refs/archive/$(today)/detached/wt-col-${COL_HEAD:0:12}"
G update-ref "$COL_REF" "$BASE"
bash -c "$CMD_COL" 2>/dev/null && fail "collision: command should fail" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
[ -d "$TEST_TMP/wt-col" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "collision: worktree must stay"
assert_eq "$(G rev-parse "$COL_REF")" "$BASE" "collision: existing archive ref not overwritten"
# (2) space + trailing .lock: ref name is valid and the command succeeds
SP_REF="refs/archive/$(today)/detached/sp-ace-${SP_HEAD:0:12}"
assert_contains "$CMD_SP" "'$SP_REF'" "sanitized ref name (space, .lock)"
git check-ref-format "$SP_REF" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ref name must pass check-ref-format"
bash -c "$CMD_SP" && [ ! -d "$TEST_TMP/sp ace.lock" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "sanitized command should succeed and remove the worktree"
assert_eq "$(G rev-parse "$SP_REF")" "$SP_HEAD" "sanitized archive ref holds the HEAD"
# (3) branch-archive collision keeps the branch (auto mode never overwrites)
OLD4="$(old_commit 20 "$BASE")"; no_reflog_branch hands/coll "$OLD4"
G update-ref "refs/archive/$(today)/hands/coll" "$BASE"
OUT5="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
G rev-parse --verify -q refs/heads/hands/coll >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "branch with colliding archive ref must be kept"
assert_eq "$(jx "$OUT5" 'j.kept.some(k=>k.branch==="hands/coll")')" "false" "default: collision is not attempted"
assert_eq "$(jx "$OUT5" 'j.needs_human.find(e=>e.branch==="hands/coll").reason')" "delete_branches_off" "default: colliding branch is listed, not archived"
assert_eq "$(jx "$OUT5" 'j.needs_human.find(e=>e.branch==="hands/coll").tip')" "$OLD4" "default: colliding branch is listed with its tip"
assert_eq "$(G rev-parse "refs/archive/$(today)/hands/coll")" "$BASE" "default: existing archive ref not touched"
OUT5D="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --delete-branches)"
G rev-parse --verify -q refs/heads/hands/coll >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "flag: branch with colliding archive ref must be kept"
assert_eq "$(jx "$OUT5D" 'j.kept.find(k=>k.branch==="hands/coll").why')" "archive_ref_failed" "flag: archive ref collision"
assert_eq "$(G rev-parse "refs/archive/$(today)/hands/coll")" "$BASE" "flag: existing ref not overwritten"
assert_contains "$(jx "$OUT5D" 'j.needs_human.find(e=>e.branch==="hands/coll").command')" "'' && git" "needs_human branch command is create-only"

# (4) archive refs older than residue.archive_remind_days (default 90) are listed, never deleted
D100="$(date -u -d '-100 days' +%F)"; D30="$(date -u -d '-30 days' +%F)"
G update-ref "refs/archive/$D100/hands/ancient" "$BASE"; G update-ref "refs/archive/$D100/detached/wt-ancient-abc" "$BASE"; G update-ref "refs/archive/$D30/hands/recent" "$BASE"
OUT6="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
assert_eq "$(jx "$OUT6" 'j.needs_human.filter(e=>e.kind==="archive-ref").map(e=>e.ref).sort().join(",")')" "refs/archive/$D100/detached/wt-ancient-abc,refs/archive/$D100/hands/ancient" "reap --auto: only archive refs older than 90 days are listed"
assert_eq "$(jx "$OUT6" 'j.needs_human.find(e=>e.ref==="refs/archive/'"$D100"'/hands/ancient").class+"|"+j.needs_human.find(e=>e.ref==="refs/archive/'"$D100"'/hands/ancient").age_days')" "archive-old|100" "archive-ref class + age"
assert_eq "$(jx "$OUT6" 'j.needs_human.find(e=>e.ref==="refs/archive/'"$D100"'/hands/ancient").command')" "git -C '$SBX' update-ref -d 'refs/archive/$D100/hands/ancient' $BASE" "archive-ref exact command"
assert_eq "$(G rev-parse "refs/archive/$D100/hands/ancient")" "$BASE" "old archive ref is never deleted by reap --auto"
SCAN6="$(node "$SCRIPT" scan --repo "$SBX")"
assert_contains "$(jx "$SCAN6" 'j.needs_human.map(e=>e.ref||"").join(" ")')" "refs/archive/$D100/hands/ancient" "scan lists the old archive ref too"
assert_not_contains "$(jx "$SCAN6" 'j.needs_human.map(e=>e.ref||"").join(" ")')" "$D30/hands/recent" "scan: a 30-day archive ref is not listed"
OUT7="$(AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS=20 node "$SCRIPT" scan --repo "$SBX")"
assert_contains "$(jx "$OUT7" 'j.needs_human.map(e=>e.ref||"").join(" ")')" "$D30/hands/recent" "residue.archive_remind_days (env) moves the threshold"
bash -c "$(jx "$OUT6" 'j.needs_human.find(e=>e.ref==="refs/archive/'"$D100"'/hands/ancient").command')" && ! G rev-parse --verify -q "refs/archive/$D100/hands/ancient" >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "the printed command deletes the ref"
# an impossible calendar date in a ref path is skipped, not rolled over
G update-ref "refs/archive/2026-02-31/hands/impossible" "$BASE"; G update-ref "refs/archive/2026-13-01/hands/badmonth" "$BASE"
SCAN8="$(node "$SCRIPT" scan --repo "$SBX")"
assert_not_contains "$(jx "$SCAN8" 'j.needs_human.map(e=>e.ref||"").join(" ")')" "impossible" "an invalid date (02-31) in a ref path is not listed"
assert_not_contains "$(jx "$SCAN8" 'j.needs_human.map(e=>e.ref||"").join(" ")')" "badmonth" "an invalid date (month 13) is not listed"
# mutant: the age gate removed -> a 30-day ref is listed under the default threshold
MUTB="$TEST_TMP/mutb"; mkdir -p "$MUTB/scripts"; ln -s "$REPO_ROOT/src" "$MUTB/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUTB/scripts/$(basename "$f")"; done
rm "$MUTB/scripts/repo-residue-sweep.js"; sed -E 's/if \(age < remind\) continue;//' "$SCRIPT" > "$MUTB/scripts/repo-residue-sweep.js"
cmp -s "$SCRIPT" "$MUTB/scripts/repo-residue-sweep.js" && fail "archive-age mutation did not apply"
MB="$(node "$MUTB/scripts/repo-residue-sweep.js" scan --repo "$SBX")"
assert_contains "$(jx "$MB" 'j.needs_human.map(e=>e.ref||"").join(" ")')" "$D30/hands/recent" "mutant: age gate removed -> the 30-day ref is listed (default-threshold assertion would fail)"

# negative control: forcing the delete gate on makes a default auto run delete the integrated branch
# (the "left in place" assertion above would fail). Also: the config key opts in without the CLI flag.
mut_repo() { # <name> -> path; one idle integrated hands/keep
  local sbx="$TEST_TMP/mutrepo-$1" d
  mkdir -p "$sbx"
  git -C "$sbx" init -q -b develop
  git -C "$sbx" config user.email t@t
  git -C "$sbx" config user.name t
  echo a > "$sbx/a.txt"; git -C "$sbx" add a.txt
  d="$(date -d "@$((NOW - 5 * 86400))" -R)"
  GIT_AUTHOR_DATE="$d" GIT_COMMITTER_DATE="$d" git -C "$sbx" -c user.email=t@t -c user.name=t commit -q -m base
  git -C "$sbx" -c core.logAllRefUpdates=false update-ref refs/heads/hands/keep HEAD
  printf '%s' "$sbx"
}
MUTD="$TEST_TMP/mutd"; mkdir -p "$MUTD/scripts"; ln -s "$REPO_ROOT/src" "$MUTD/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUTD/scripts/$(basename "$f")"; done
rm -f "$MUTD/scripts/repo-residue-sweep.js"
sed -E 's/const branchDelete = branchDeleteOn\(o, cfg\);/const branchDelete = true;/' "$SCRIPT" > "$MUTD/scripts/repo-residue-sweep.js"
cmp -s "$SCRIPT" "$MUTD/scripts/repo-residue-sweep.js" && fail "delete-gate mutation did not apply"
MSB="$(mut_repo gate)"; MTIP="$(git -C "$MSB" rev-parse refs/heads/hands/keep)"
MOUT="$(node "$MUTD/scripts/repo-residue-sweep.js" reap --repo "$MSB" --auto --yes 2>"$TEST_TMP/mutd.err")"
git -C "$MSB" rev-parse --verify -q refs/heads/hands/keep >/dev/null && fail "mutant: gate forced on should delete hands/keep" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$(cat "$TEST_TMP/mutd.err")" "hands/keep $MTIP" "mutant: still prints the branch and tip"
CSB="$(mut_repo cfg)"; CTIP="$(git -C "$CSB" rev-parse refs/heads/hands/keep)"
node "$SCRIPT" reap --repo "$CSB" --auto --yes >/dev/null
git -C "$CSB" rev-parse --verify -q refs/heads/hands/keep >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "config default: integrated branch stays"
COUT="$(AUTOPILOT_RESIDUE_DELETE_BRANCHES=1 node "$SCRIPT" reap --repo "$CSB" --auto --yes 2>"$TEST_TMP/cfgdel.err")"
git -C "$CSB" rev-parse --verify -q refs/heads/hands/keep >/dev/null && fail "AUTOPILOT_RESIDUE_DELETE_BRANCHES=1 should delete" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$(cat "$TEST_TMP/cfgdel.err")" "hands/keep $CTIP" "config opt-in prints the branch and tip"
assert_eq "$(jx "$COUT" 'j.removed.some(r=>r.branch==="hands/keep"&&r.tip==="'"$CTIP"'")')" "true" "config opt-in records the tip"

kill "$SESS_PID" 2>/dev/null; wait "$SESS_PID" 2>/dev/null
kill "$RAIL_BUSY_PID" 2>/dev/null; wait "$RAIL_BUSY_PID" 2>/dev/null

finalize_test
