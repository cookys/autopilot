#!/usr/bin/env bash
# repo-residue-auto.test.sh — `repo-residue-sweep.js reap --auto --yes` (the canonical automatic
# reaper) and the schema-2 marker grammar it shares with scripts/lib/worktree-reap.sh.
#
# Every removal rule gets a case that proves the matching safety condition BLOCKS removal:
# live lock, process cwd, dirty, detached HEAD, no/invalid marker, unexpired lease (default and
# explicit), HEAD != branch tip, unresolved campaign (journal and Mission registry), unreadable
# campaign signal, checked-out/young/recently-touched/campaign/lease-pointed branches.
. "$(dirname "$0")/lib.sh"

# The product writes removal records to ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl.
# An ambient XDG_RUNTIME_DIR (this host's environment carries one) sends those records outside the
# $HOME pinned below, so every read of the jsonl comes back empty; drop the variable to exercise
# the documented $HOME/.autopilot fallback (same pattern as dispatch-hetero-local-default.test.sh).
export XDG_RUNTIME_DIR=""

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.autopilot"
unset AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_LEASE_HOURS AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS AUTOPILOT_RESIDUE_DELETE_BRANCHES
export AUTOPILOT_RESIDUE_AUTO_REAP=1 # explicit opt-in: auto reap is off by default
# Hermetic seat table: the auto run must not depend on the host's fleet daemon (a sandbox host
# without a live courier answers `fleet peers --json` with a non-JSON error line and every judged
# worktree would keep for `seat_table_unavailable`). The fake prints an EMPTY member table — the
# shape of a host with no seats — so no fixture is a seat cwd and the seat leg passes through.
FAKE_BIN="$TEST_TMP/bin"; mkdir -p "$FAKE_BIN"
printf '#!/bin/sh\necho '\''{"members":[]}'\''\n' > "$FAKE_BIN/fleet"
chmod +x "$FAKE_BIN/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_BIN/fleet"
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
# Identity-verified remote (weak-merge-proof fix): the release condition pins ONE develop_sha from
# a remote whose URL the repo's own config confirms (autopilot.identityRemote + autopilot.identityRemoteUrl
# must equal remote.<name>.url). The fixture uses the repo ITSELF as the remote path: a local path
# remote is identity-verifiable exactly like a real one, and `git ls-remote <path> refs/heads/develop`
# reads the authoritative tip. Without this wiring no pin can be drawn and every release check reads
# "no verdict = skip" (the conservative direction the suite then asserts on).
G remote add origin "$SBX"
G config autopilot.identityRemote origin
G config autopilot.identityRemoteUrl "$SBX"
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
# A marker worktree ALWAYS carries its lifetime lock file (unregistered-cwd-idle fix, finding 4:
# its absence is no registration evidence, and runAuto keeps a marker worktree whose lock file is
# missing — 'lock_missing'). The rail holds the flock while it runs; an idle worktree has the FILE
# and no holder (flock -n succeeds → lock_held false → judged).
mk_lock() { : > "$TEST_TMP/wt-$1/.autopilot-worktree.lock"; }
# The residue record of a judged marker: the run family it registered at closeout. These ids are
# dead (the /proc listing never carries them), so the process-group leg reads idle — the shape a
# finished rail leaves. A record WITHOUT such ids keeps the worktree (unregistered_process_group).
mk_rec() { # <run-id> <branch> <worktree-dir>
  mkdir -p "$COMMON/autopilot/residue"
  printf '{"run_id":"%s","branch":"%s","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' \
    "$1" "$2" "$3" > "$COMMON/autopilot/residue/$1.json"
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
# Every fixture that is expected to be JUDGED at all (removed or kept past the process gates)
# carries the two registration shapes the new gates demand: the lifetime lock FILE (a marker
# worktree without it is kept 'lock_missing' before anything else is read) and a residue record
# with a DEAD registered run family (no usable registration is kept 'unregistered_process_group').
# removable
mk_wt w-expired unintegrated;   mk_marker "$TEST_TMP/wt-w-expired" w-expired root-a run-a "retention_reason=failure" "$EXPIRED"; mk_lock w-expired; mk_rec run-a w-expired "$TEST_TMP/wt-w-expired"
mk_wt w-integrated;             mk_marker "$TEST_TMP/wt-w-integrated" w-integrated root-b run-b; mk_lock w-integrated; mk_rec run-b w-integrated "$TEST_TMP/wt-w-integrated"
mk_wt w-created-old unintegrated; CREATED=$((NOW - 100 * 3600)) mk_marker "$TEST_TMP/wt-w-created-old" w-created-old root-c run-c; mk_lock w-created-old; mk_rec run-c w-created-old "$TEST_TMP/wt-w-created-old"
mk_wt w-lease-expired unintegrated; mk_marker "$TEST_TMP/wt-w-lease-expired" w-lease-expired root-d run-d retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$EXPIRED"; mk_lock w-lease-expired; mk_rec run-d w-lease-expired "$TEST_TMP/wt-w-lease-expired"
mk_wt w-campaign-done unintegrated; mk_marker "$TEST_TMP/wt-w-campaign-done" w-campaign-done camp-done run-cd "retention_reason=failure" "$EXPIRED"; mk_lock w-campaign-done; mk_rec run-cd w-campaign-done "$TEST_TMP/wt-w-campaign-done"
# The unmerged control (unmerged-auto-remove fix, finding 2): a REGISTERED, LOCKED, otherwise idle
# marker worktree whose lease expired, with its tip one commit OUTSIDE the pinned develop_sha and no
# merge-record binding. The old lease-expired path removed it on expiry alone; the release condition
# must now refuse it ('unmerged_content') — the worktree, its branch and its content must all stay.
# RED BEFORE GREEN (finding 2, stored under evidence/worktree-lifecycle/finding-2-*): the pin-leg
# mutant defined further down removes this fixture when the release condition's develop_sha gate is
# collapsed (the old behaviour in one line: lease expiry alone deletes). The kept +
# unmerged_content assertions after the auto run are the green side.
mk_wt w-unlanded unintegrated;  mk_marker "$TEST_TMP/wt-w-unlanded" w-unlanded root-nu run-nu "retention_reason=failure" "$EXPIRED"; mk_lock w-unlanded; mk_rec run-nu w-unlanded "$TEST_TMP/wt-w-unlanded"
mk_wt w-gone;                   rm -rf "$TEST_TMP/wt-w-gone"
# blocked
mk_wt b-unexpired unintegrated; mk_marker "$TEST_TMP/wt-b-unexpired" b-unexpired root-e run-e "retention_reason=failure" "$FUTURE"; mk_lock b-unexpired; mk_rec run-e b-unexpired "$TEST_TMP/wt-b-unexpired"
mk_wt b-created-recent unintegrated; mk_marker "$TEST_TMP/wt-b-created-recent" b-created-recent root-f run-f; mk_lock b-created-recent; mk_rec run-f b-created-recent "$TEST_TMP/wt-b-created-recent"
mk_wt b-lease-integrated;       mk_marker "$TEST_TMP/wt-b-lease-integrated" b-lease-integrated root-g run-g retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$FUTURE"; mk_lock b-lease-integrated; mk_rec run-g b-lease-integrated "$TEST_TMP/wt-b-lease-integrated"
mk_wt b-dirty unintegrated;     mk_marker "$TEST_TMP/wt-b-dirty" b-dirty root-h run-h "retention_reason=dirty" "$EXPIRED"; mk_lock b-dirty; mk_rec run-h b-dirty "$TEST_TMP/wt-b-dirty"; echo x > "$TEST_TMP/wt-b-dirty/new.txt"
mk_wt b-live unintegrated;      mk_marker "$TEST_TMP/wt-b-live" b-live root-i run-i "retention_reason=failure" "$EXPIRED"; mk_lock b-live; mk_rec run-i b-live "$TEST_TMP/wt-b-live"; exec 9>"$TEST_TMP/wt-b-live/.autopilot-worktree.lock"; flock -n 9
mk_wt b-busy unintegrated;      mk_marker "$TEST_TMP/wt-b-busy" b-busy root-j run-j "retention_reason=failure" "$EXPIRED"; mk_lock b-busy; mk_rec run-j b-busy "$TEST_TMP/wt-b-busy"
( cd "$TEST_TMP/wt-b-busy" && exec sleep 600 ) & BUSY_PID=$!
mk_wt b-detached unintegrated;  mk_marker "$TEST_TMP/wt-b-detached" b-detached root-k run-k "retention_reason=failure" "$EXPIRED"; mk_lock b-detached; mk_rec run-k b-detached "$TEST_TMP/wt-b-detached"; git -C "$TEST_TMP/wt-b-detached" checkout -q --detach
mk_wt b-mismatch unintegrated;  mk_marker "$TEST_TMP/wt-b-mismatch" some-other-branch root-mm run-mm "retention_reason=failure" "$EXPIRED"; mk_lock b-mismatch; mk_rec run-mm b-mismatch "$TEST_TMP/wt-b-mismatch"
mk_wt b-nomarker unintegrated
mk_wt b-nomarker-int
mk_wt b-badmarker unintegrated; mk_marker "$TEST_TMP/wt-b-badmarker" b-badmarker root-m run-m "retention_reason=failure" "$EXPIRED"; mk_lock b-badmarker; echo 'stray line' >> "$TEST_TMP/wt-b-badmarker/.autopilot-worktree"
mk_wt b-lease-unexpired unintegrated; mk_marker "$TEST_TMP/wt-b-lease-unexpired" b-lease-unexpired root-n run-n retention=lease retention_owner=o "retention_reason_sha256=$SHA64" "$FUTURE"; mk_lock b-lease-unexpired; mk_rec run-n b-lease-unexpired "$TEST_TMP/wt-b-lease-unexpired"
mk_wt b-campaign unintegrated;  mk_marker "$TEST_TMP/wt-b-campaign" b-campaign camp-open run-bc "retention_reason=failure" "$EXPIRED"; mk_lock b-campaign; mk_rec run-bc b-campaign "$TEST_TMP/wt-b-campaign"
mk_wt b-mission unintegrated;   mk_marker "$TEST_TMP/wt-b-mission" b-mission "mission-$(printf 'b%.0s' {1..24})" run-bm "retention_reason=failure" "$EXPIRED"; mk_lock b-mission; mk_rec run-bm b-mission "$TEST_TMP/wt-b-mission"
mk_wt b-nolock unintegrated;    mk_marker "$TEST_TMP/wt-b-nolock" b-nolock root-ny run-ny "retention_reason=failure" "$EXPIRED"; mk_rec run-ny b-nolock "$TEST_TMP/wt-b-nolock"
mk_wt b-noreg unintegrated;     mk_marker "$TEST_TMP/wt-b-noreg" b-noreg root-nr run-nr "retention_reason=failure" "$EXPIRED"; mk_lock b-noreg
# The two finding-4 registration shapes, pinned: a marker worktree with NO lock file, and one with
# a lock file but NO usable registered run family. Neither may ever be judged idle (they sit at the
# base tip with an EXPIRED lease: every gate past the process legs would release them).
# a dirty worktree under .claude/worktrees with a process inside: never listed
mkdir -p "$SBX/.claude/worktrees"
G worktree add -q "$SBX/.claude/worktrees/session" -b session-branch "$BASE" 2>/dev/null; echo y > "$SBX/.claude/worktrees/session/dirty.txt"
( cd "$SBX/.claude/worktrees/session" && exec sleep 600 ) & SESS_PID=$!
# a RAIL worktree under .claude/worktrees (marker, expired lease, dirty) with a process inside: its
# liveness is the flock, not a cwd, so it is still listed (D10)
G worktree add -q "$SBX/.claude/worktrees/hetero-rail-busy-abc123" -b rail-busy "$BASE" 2>/dev/null; git -C "$SBX/.claude/worktrees/hetero-rail-busy-abc123" -c user.email=t@t -c user.name=t commit -q --allow-empty -m ahead-rail-busy
mk_marker "$SBX/.claude/worktrees/hetero-rail-busy-abc123" rail-busy root-rb run-rb "retention_reason=dirty" "$EXPIRED"; echo z > "$SBX/.claude/worktrees/hetero-rail-busy-abc123/dirty.txt"
( cd "$SBX/.claude/worktrees/hetero-rail-busy-abc123" && exec sleep 600 ) & RAIL_BUSY_PID=$!

# 假行程表（residued2-1224 E）：真行程各一列 cwd 指向其工作樹；之後所有 sweep 的刪除/保留判定
# 讀假表，不依賴主機 /proc 的內容。rail-busy 不加列：它的 liveness 是 flock 與 marker（D10）。
make_fake_proc
fake_proc_add_row "$BUSY_PID" "$TEST_TMP/wt-b-busy"
fake_proc_add_row "$SESS_PID" "$SBX/.claude/worktrees/session"
export AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC"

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
node "$SCRIPT" reap --repo "$SBX" --auto --dry-run --yes >/dev/null 2>&1; assert_eq "$?" "2" "--dry-run + --yes refused"
node "$SCRIPT" reap --repo "$SBX" --dry-run --yes >/dev/null 2>&1; assert_eq "$?" "2" "--dry-run without --auto refused"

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

# ------------------------------------------------------------ item 1: worktree-creation intent scan
# Stale creation-intent records (<common>/autopilot-worktree-creation/, written by the rail BEFORE
# `git worktree add`) ride needs_human (kind "intent") with a clear condition and a controlled
# cleanup command; the sweep NEVER deletes one. The registry seam (AUTOPILOT_WT_REGISTRY_CLI)
# supplies the registry verdict; an isolated state root keeps the fixture off the real registry.
INTENT_DIR="$COMMON/autopilot-worktree-creation"
INTENT_STATE="$TEST_TMP/int-reg-state"; mkdir -p "$INTENT_STATE"
mkdir -p "$INTENT_DIR"
intent_rec() { # <file> <run> <branch> <planned-path>
  printf '{"schema":1,"root_run_id":"root-int","run_id":"%s","loop_id":"%s","branch":"%s","base_sha":"%s","planned_path":"%s"}\n' "$2" "$2" "$3" "$BASE" "$4" > "$1"
}
# (a) registry says the record is ABSENT (create never persisted): leg 1 clears with evidence.
G branch feat/int-absent "$BASE"
intent_rec "$INTENT_DIR/run-int-absent.aaaaaa.json" "run-int-absent" "feat/int-absent" "$TEST_TMP/int-absent-wt"
# (b) registry state finished (released): leg 1 clears — the lifecycle finished, the file is stale.
# The fixture's release only accepts an ACTIVE record whose recorded owner is alive: create ->
# activate (this shell's pid) -> finish -> release (same identity) walks the real state machine.
INTENT_REG="$REPO_ROOT/hooks/tests/fixtures/fake-wt-registry.sh"
export WT_REGISTRY_STATE="$INTENT_STATE"
bash "$INTENT_REG" create \
  --id run-int-finished --path "$TEST_TMP/int-finished-wt" --source test --resource-type worktree \
  --owner-seat seat-int --run-id run-int-finished --branch-ref feat/int-finished --integration-ref develop >/dev/null
bash "$INTENT_REG" activate \
  --id run-int-finished --expect-revision 1 --expect-generation 1 \
  --path "$TEST_TMP/int-finished-wt" --repo "$SBX" --git-common-dir "$COMMON" --git-dir "$COMMON" \
  --device 1 --inode 1 --branch-ref feat/int-finished --integration-ref develop \
  --owner-seat seat-int --run-id run-int-finished --pid "$$" >/dev/null
bash "$INTENT_REG" finish \
  --id run-int-finished --expect-revision 2 --expect-generation 1 --exit-code 0 --reason test >/dev/null
bash "$INTENT_REG" release \
  --id run-int-finished --owner-generation 1 --handoff complete --expect-revision 3 --seat seat-int --pid "$$" >/dev/null
bash "$INTENT_REG" get --id run-int-finished --json | jq -e '.state=="released"' >/dev/null \
  || fail "intent fixture: run-int-finished must be released before the scan"
unset WT_REGISTRY_STATE
G branch feat/int-finished "$BASE"
intent_rec "$INTENT_DIR/run-int-finished.bbbbbb.json" "run-int-finished" "feat/int-finished" "$TEST_TMP/int-finished-wt-gone"
# (c) broken record: unparseable JSON; never cleared, named for a human.
printf '{"schema":1,"run_id": broken json' > "$INTENT_DIR/run-int-broken.cccccc.json"
# Owner-liveness fixtures: planned paths that exist with a lock file, so the OWNER-DEAD leg (leg 2)
# can judge them. Leg 2 runs only when the registry gives no verdict — i.e. with the seam UNSET or
# a non-terminal registry state — so these records are asserted under SCAN_NOSEAM, not SCAN_INT.
#   (d) owner provably dead: lock file present but NOT held, no process inside, branch resolves.
G branch feat/int-dead "$BASE"
mkdir -p "$TEST_TMP/int-dead-wt"; : > "$TEST_TMP/int-dead-wt/.autopilot-worktree.lock"
intent_rec "$INTENT_DIR/run-int-dead.eeeeee.json" "run-int-dead" "feat/int-dead" "$TEST_TMP/int-dead-wt"
#   (e) owner not provably dead: lock file HELD by this shell (flock -n fails on the fixture).
mkdir -p "$TEST_TMP/int-live-wt"; exec 8>"$TEST_TMP/int-live-wt/.autopilot-worktree.lock"; flock -n 8
intent_rec "$INTENT_DIR/run-int-live.ffffff.json" "run-int-live" "feat/int-live" "$TEST_TMP/int-live-wt"
# 假行程表（residued2-1224 E）：owner-alive 的證據改讀假表——一列 cwd 指向 planned path 的可讀列
# （真表上這原本是測試 shell 自己的 fd；假表不帶主機行程）。
fake_proc_add_row 4242 "$TEST_TMP/int-live-wt"
#   (f) planned path missing: owner liveness unknowable; kept.
intent_rec "$INTENT_DIR/run-int-lost.dddddd.json" "run-int-lost" "feat/int-lost" "$TEST_TMP/int-lost-wt-gone"
# SCAN_INT — the registry seam IS configured. Leg 1 fires first: a run id with NO registry record
# reads `get` rc 22 => registry_absent_with_evidence, so the owner-liveness records (dead/live)
# and the planned-missing record all classify through leg 1 here. Only the registry evidence is
# asserted under this scan; the broken record has no run id and skips leg 1 entirely.
SCAN_INT="$(AUTOPILOT_WT_REGISTRY_CLI="$REPO_ROOT/hooks/tests/fixtures/fake-wt-registry.sh" WT_REGISTRY_STATE="$INTENT_STATE" node "$SCRIPT" scan --repo "$SBX")"
# find() predicates guard with e.kind==="intent"&&e.path&&: the needs_human list also carries
# branch/archive-ref entries that have no .path, and an unguarded e.path.endsWith would throw.
assert_eq "$(jx "$SCAN_INT" 'j.needs_human.some(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-absent.aaaaaa.json")&&e.class==="registry_absent_with_evidence")')" "true" "intent: registry-absent record carries the clear condition"
assert_eq "$(jx "$SCAN_INT" 'j.needs_human.find(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-absent.aaaaaa.json")).command.startsWith("rm -f --")')" "true" "intent: clear condition ships a controlled rm command"
assert_eq "$(jx "$SCAN_INT" 'j.needs_human.some(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-finished.bbbbbb.json")&&e.class==="registry_finished")')" "true" "intent: registry-finished record carries the clear condition"
assert_eq "$(jx "$SCAN_INT" 'j.needs_human.find(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-broken.cccccc.json")).class')" "intent-broken" "intent: broken record is intent-broken"
assert_eq "$(jx "$SCAN_INT" 'j.needs_human.find(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-broken.cccccc.json")).command')" "null" "intent: broken record carries no command"
# The sweep deletes nothing: every intent file is still there after the scan.
assert_eq "$(find "$INTENT_DIR" -name '*.json' | wc -l)" "6" "intent: scan leaves every record file in place"
# Negative control 1: with the seam pointing at a CLI that does not exist, no registry verdict is
# possible and the absent-run record must NOT be cleared (leg 1 impossible); it is named for a
# human instead (intent-seam-unusable).
SCAN_BADSEAM="$(AUTOPILOT_WT_REGISTRY_CLI="$TEST_TMP/no-such-registry-cli" node "$SCRIPT" scan --repo "$SBX")"
assert_eq "$(jx "$SCAN_BADSEAM" 'j.needs_human.some(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-absent.aaaaaa.json")&&e.class==="registry_absent_with_evidence")')" "false" "intent: unusable seam never clears (negative control)"
assert_eq "$(jx "$SCAN_BADSEAM" 'j.needs_human.find(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-absent.aaaaaa.json")).class')" "intent-seam-unusable" "intent: unusable seam named for a human"
# Negative control 2 — the OWNER-DEAD leg (leg 2), reached only when the seam is UNSET: leg 1
# cannot fire, so the planned-path / lock / branch evidence decides.
SCAN_NOSEAM="$(node "$SCRIPT" scan --repo "$SBX")"
#   planned path missing, no registry verdict: kept (owner liveness unknowable).
assert_eq "$(jx "$SCAN_NOSEAM" 'j.needs_human.some(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-lost.dddddd.json")&&e.class==="intent-planned-missing")')" "true" "intent: missing planned path without registry verdict is kept"
assert_eq "$(jx "$SCAN_NOSEAM" 'j.needs_human.find(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-lost.dddddd.json")).command')" "null" "intent: planned-missing record carries no command"
#   owner provably dead: lock free, no process, branch resolves => clear with a controlled rm.
assert_eq "$(jx "$SCAN_NOSEAM" 'j.needs_human.some(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-dead.eeeeee.json")&&e.class==="owner_provably_dead")')" "true" "intent: dead-owner record carries the clear condition"
assert_eq "$(jx "$SCAN_NOSEAM" 'j.needs_human.find(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-dead.eeeeee.json")).command.startsWith("rm -f --")')" "true" "intent: dead-owner clear ships a controlled rm command"
#   owner not provably dead: lock HELD by this shell => kept (intent-owner-live).
assert_eq "$(jx "$SCAN_NOSEAM" 'j.needs_human.some(e=>e.kind==="intent"&&e.path&&e.path.endsWith("run-int-live.ffffff.json")&&e.class==="intent-owner-live")')" "true" "intent: held-lock owner record is kept"
exec 8>&-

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
# The w-* marker fixtures: the five UNINTEGRATED ones carry tips one commit outside the pinned
# develop_sha and the auto run's ticket rule is OFF, so the release condition must refuse every one
# of them ('unmerged_content') — the unmerged-auto-remove fix (finding 2). The old run removed them
# on lease expiry alone. w-integrated is the positive release case: it sits AT the pin (created
# from BASE while develop == BASE), so it is released with reason 'integrated'. Only the missing-dir
# entry is pruned without judgement.
gone w-gone
gone w-integrated
kept w-expired "expired lease is not a release without landed content"; assert_eq "$(why w-expired)" "unmerged_content" "reason: unlanded expired lease kept"
kept w-created-old "old creation, unlanded tip"; assert_eq "$(why w-created-old)" "unmerged_content" "reason: unlanded tip kept"
kept w-lease-expired "explicit lease expired, unlanded tip"; assert_eq "$(why w-lease-expired)" "unmerged_content" "reason: unlanded tip kept"
kept w-campaign-done "finished campaign, unlanded tip"; assert_eq "$(why w-campaign-done)" "unmerged_content" "reason: unlanded tip kept"
kept w-unlanded "unmerged control (finding 2)"; assert_eq "$(why w-unlanded)" "unmerged_content" "reason: unmerged control kept"
# the refused worktrees keep their branches, their tips and their content
for b in w-expired w-created-old w-lease-expired w-campaign-done w-unlanded; do
  G rev-parse --verify -q "refs/heads/$b" >/dev/null && [ -f "$TEST_TMP/wt-$b/.autopilot-worktree" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "refused worktree $b must keep its branch, marker and content"
done
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-w-integrated")&&r.reason==="integrated")')" "true" "reason: at-the-pin integrated worktree released"
G rev-parse --verify -q "refs/heads/w-integrated" >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "released worktree w-integrated must keep its branch"
G rev-parse --verify -q "refs/heads/w-unlanded" >/dev/null && [ "$(G rev-parse refs/heads/w-unlanded)" != "$BASE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "refused control w-unlanded must keep its own commit"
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
kept b-nolock "expired lease but no lock file"; assert_eq "$(why b-nolock)" "lock_missing" "reason: a missing lifetime lock is no registration (finding 4)"
kept b-noreg "expired lease but no registered record"; assert_eq "$(why b-noreg)" "unregistered_process_group" "reason: an unregistered tree is never judged idle (finding 4)"
kept ptr-holder "explicit lease"
# removed worktrees leave their branches
G rev-parse --verify -q "refs/heads/w-gone" >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "branch w-gone must survive its worktree"
# The lease path can still remove: a SECOND registered, locked, idle worktree at the same base tip
# is released with reason 'integrated' — the release condition must still release the landed shape,
# not just keep everything. (The base run above already removed wt-w-integrated the same way.)
mk_wt_at_tip() { # <name> — worktree at the CURRENT develop tip (the pin), branch <name>
  G worktree add -q "$TEST_TMP/wt-$1" -b "$1" develop 2>/dev/null
}
mk_wt_at_tip w-landed; mk_marker "$TEST_TMP/wt-w-landed" w-landed root-nl run-nl "retention_reason=failure" "$EXPIRED"
mk_lock w-landed; mk_rec run-nl w-landed "$TEST_TMP/wt-w-landed"
OUTW="$(node "$SCRIPT" reap --repo "$TEST_TMP/wt-w-landed" --auto --yes)"
[ ! -d "$TEST_TMP/wt-w-landed" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "lease path: a registered, locked, landed idle worktree must be removable"
assert_eq "$(jx "$OUTW" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-w-landed")&&r.reason==="integrated")')" "true" "lease path: removal with reason integrated"
G rev-parse --verify -q refs/heads/w-landed >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "lease path: the branch survives its worktree"
assert_eq "$(jx "$OUT" 'j.removed.filter(r=>r.kind==="worktree").length')" "2" "removed: the missing-dir entry and the at-the-pin integrated release; every unlanded marker worktree is refused"
assert_eq "$(jx "$OUT" 'j.removed.some(r=>r.path.endsWith("/wt-w-gone")&&r.reason==="missing_dir")')" "true" "missing-dir pruned and recorded"
[ -z "$(G worktree list --porcelain | grep 'wt-w-gone')" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "missing-dir entry gone from git"
# RED BEFORE GREEN for the unmerged control (finding 2), captured for evidence/worktree-lifecycle/
# (F2_RED/F2_GREEN). The protection itself is NEVER mutated; the negative control moves the
# mutations INTO the sweep's release condition and keeps the shared rule's verdict final:
#   mutant A (KEPT, sweep-only): headOutsideVerdictSweep always says 'none' (the pin leg: lease
#     expiry alone authorises) and autoRemovalVerdict always says ok (the 2026-12-22 incident
#     verdict: origin ancestry + cleanliness + no process user) — the sweep's whole release chain
#     is collapsed, but scripts/lib/safe-delete.js is intact. The unlanded control must SURVIVE,
#     and the record must show the shared rule made the refusal under the lifetime lock (legacy
#     row outcome failed, lock held_by_us) where the real version refuses earlier, at the release
#     condition (outcome skipped, lock free) — same why, different record, protection visible.
#   mutant B (REMOVED, both legs broken): the same two sweep mutations PLUS the shared rule's
#     checkMerged collapsed to "merged". Only now can the worktree actually be deleted — which
#     proves the scenario really reaches the removal step and that the merge legs are what keep
#     the tree.
# Both run in a DEDICATED repo, never this one: a mutant run over $SBX would delete every kept
# unlanded fixture and pollute every later assertion. The dedicated repo has the exact shape of the
# w-unlanded control (registered, locked, expired lease, tip one commit outside the pin, no
# merge-record binding); the real script's base run above kept the same shape ('unmerged_content'
# — the green side).
MUTP="$TEST_TMP/mutp"; mkdir -p "$MUTP/scripts"; ln -s "$REPO_ROOT/src" "$MUTP/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUTP/scripts/$(basename "$f")"; done
rm -f "$MUTP/scripts/repo-residue-sweep.js"
# One sed command per call (lib.sh rule): first copies src→dest, the second mutates the copy in place.
sed_mutant "$SCRIPT" "$MUTP/scripts/repo-residue-sweep.js" \
  's/^function headOutsideVerdictSweep(repo, tip, developSha, ev) {$/function headOutsideVerdictSweep(repo, tip, developSha, ev) { return "none"; \/\/ MUTANT: pin leg collapsed/' \
  || fail "finding-2 pin-leg mutation did not apply"
sed_mutate "$MUTP/scripts/repo-residue-sweep.js" \
  's/^function autoRemovalVerdict(mainPath, row, ctx) {$/function autoRemovalVerdict(mainPath, row, ctx) { return { ok: true, code: "auto_verdict_ok", basis: {} }; \/\/ MUTANT: shared verdict collapsed/' \
  || fail "finding-2 verdict-leg mutation did not apply"
PSBX="$TEST_TMP/mutp-repo"; mkdir -p "$PSBX"
P() { git -C "$PSBX" -c user.email=t@t -c user.name=t "$@"; }
P init -q -b develop
P config core.logAllRefUpdates true
P remote add origin "$PSBX"; P config autopilot.identityRemote origin; P config autopilot.identityRemoteUrl "$PSBX"
echo a > "$PSBX/a.txt"; P add a.txt; P commit -q -m base
PBASE="$(P rev-parse HEAD)"
printf '.autopilot-worktree\n.autopilot-worktree.lock\n' >> "$PSBX/.git/info/exclude"
PCOMMON="$PSBX/.git"; mkdir -p "$PCOMMON/autopilot/residue"
mk_mutp() { # <dir> <branch> <run> — the unlanded control shape, one worktree per mutant run
  P worktree add -q "$TEST_TMP/$1" -b "$2" "$PBASE" 2>/dev/null
  git -C "$TEST_TMP/$1" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "ahead-$2"
  mk_marker "$TEST_TMP/$1" "$2" root-mp "$3" "retention_reason=failure" "$EXPIRED"
  : > "$TEST_TMP/$1/.autopilot-worktree.lock"
  printf '{"run_id":"%s","branch":"%s","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$3" "$2" "$TEST_TMP/$1" > "$PCOMMON/autopilot/residue/$3.json"
}
mk_mutp mutp-wt mutp-w run-mp
mk_mutp mutp2-wt mutp2-w run-m2
F2LOG="$HOME/.autopilot/autopilot/worktree-removals.jsonl"
f2_legacy_row() { # <dir-name> — the LAST legacy (no phase) removal-log row for the path
  grep -F "/$1" "$F2LOG" 2>/dev/null | grep '"reason":"unmerged_content"' | grep -v '"phase"' | tail -n 1
}
OUTP="$(node "$MUTP/scripts/repo-residue-sweep.js" reap --repo "$TEST_TMP/mutp-wt" --auto --yes)"
F2_RED="$TEST_TMP/finding-2-red.txt"; F2_GREEN="$TEST_TMP/finding-2-green.txt"
{
  printf 'finding 2 (unmerged-auto-remove) — RED side: release-condition mutant, shared rule intact\n'
  printf 'mutant: scripts/repo-residue-sweep.js headOutsideVerdictSweep collapses to "none" and autoRemovalVerdict to ok; scripts/lib/safe-delete.js is UNTOUCHED\n'
  printf 'fixture repo: %s (identity remote = itself, pin = %s)\n' "$PSBX" "$PBASE"
  printf 'fixture: registered + locked idle marker worktree, expired lease, tip one commit outside the pin, no merge-record binding\n'
  printf 'expected: the shared rule keeps the tree (its own not_merged verdict, final) and the legacy log row reads outcome failed / lock held_by_us\n'
  printf '\n--- mutant run report ---\n%s\n' "$OUTP"
} > "$F2_RED"
{
  printf 'finding 2 (unmerged-auto-remove) — GREEN side: the real script\n'
  printf 'the same shape is KEPT by the release condition in the base run above\n'
  printf '\n--- base-run kept entry for the control ---\n'
  jx "$OUT" 'JSON.stringify(j.kept.find(k=>k.path&&k.path.endsWith("/wt-w-unlanded")),null,1)'
  printf '\n--- base-run report (kept/unmerged_content entries) ---\n'
  jx "$OUT" 'JSON.stringify(j.kept.filter(k=>k.why==="unmerged_content"),null,1)'
  printf '\n'
} > "$F2_GREEN"
# Persist the red/green pair under evidence/worktree-lifecycle/ (the task's explicit deliverable).
# Best-effort: a read-only checkout must never fail the suite on this, so a copy failure is silent
# and the in-run assertions above still carry the red-before-green proof.
F2_EVIDENCE_DIR="$REPO_ROOT/evidence/worktree-lifecycle"
if mkdir -p "$F2_EVIDENCE_DIR" 2>/dev/null; then
  cp "$F2_RED" "$F2_EVIDENCE_DIR/finding-2-red.txt" 2>/dev/null || true
  cp "$F2_GREEN" "$F2_EVIDENCE_DIR/finding-2-green.txt" 2>/dev/null || true
fi
[ -d "$TEST_TMP/mutp-wt" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "finding-2: the sweep-only mutant must NOT remove the unlanded control — the shared rule's not_merged verdict is final"
assert_eq "$(jx "$OUTP" 'j.kept.find(k=>k.path&&k.path.endsWith("/mutp-wt")).why')" "unmerged_content" "finding-2: the sweep-only mutant keeps with why unmerged_content"
assert_contains "$(f2_legacy_row mutp-wt)" '"outcome":"failed"' "finding-2: the shared rule's refusal logs outcome failed (the removal was attempted, not skipped at the release condition)"
assert_contains "$(f2_legacy_row mutp-wt)" '"lock":"held_by_us"' "finding-2: the refusal happened under the lifetime lock — the shared rule blocked it"
assert_contains "$(f2_legacy_row wt-w-unlanded)" '"outcome":"skipped"' "finding-2: the real version refuses earlier, at the release condition (outcome skipped)"
assert_contains "$(f2_legacy_row wt-w-unlanded)" '"lock":"free"' "finding-2: the real version's refusal never attempts a removal (lock free) — a different record from the mutant's"
P rev-parse --verify -q refs/heads/mutp-w >/dev/null && [ "$(P rev-parse refs/heads/mutp-w)" != "$PBASE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "finding-2: the mutant must not touch the branch or its unlanded commit"
# mutant B: BOTH legs broken — the sweep's release condition AND the shared rule's merge verdict.
# Only this mutant may delete: the scenario really reaches the removal step.
rm -f "$MUTP/scripts/lib"
mkdir -p "$MUTP/scripts/lib"
for f in "$REPO_ROOT"/scripts/lib/*; do ln -s "$f" "$MUTP/scripts/lib/$(basename "$f")"; done
rm -f "$MUTP/scripts/lib/safe-delete.js"
sed_mutant "$REPO_ROOT/scripts/lib/safe-delete.js" "$MUTP/scripts/lib/safe-delete.js" \
  's/^function checkMerged(repo, tips, ctx) {$/function checkMerged(repo, tips, ctx) { return { status: "merged" }; \/\/ MUTANT: shared-rule merge leg collapsed/' \
  || fail "finding-2 shared-rule merge-leg mutation did not apply"
OUTB="$(node "$MUTP/scripts/repo-residue-sweep.js" reap --repo "$TEST_TMP/mutp2-wt" --auto --yes)"
[ ! -d "$TEST_TMP/mutp2-wt" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "finding-2: only the both-legs-broken mutant may remove the unlanded control"
assert_eq "$(jx "$OUTB" 'j.removed.some(r=>r.path&&r.path.endsWith("/mutp2-wt")&&r.reason==="lease_expired")')" "true" "finding-2: the both-legs-broken mutant removes with reason lease_expired (old behaviour)"
P rev-parse --verify -q refs/heads/mutp2-w >/dev/null && [ "$(P rev-parse refs/heads/mutp2-w)" != "$PBASE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "finding-2: even the removing mutant must not touch the branch or its unlanded commit (only the worktree goes)"
[ -d "$TEST_TMP/wt-w-unlanded" ] && [ "$(G rev-parse refs/heads/w-unlanded)" != "$BASE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "finding-2: the green control must never be touched by the mutant run (dedicated repo only)"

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
assert_not_contains "$NH_TXT" '/wt-b-nolock' "needs_human: a refused-expiry worktree (lock_missing) is not listed — it is refused by the release condition and never removed, so it is not 'busy or about to be reaped' (finding 4)"
assert_not_contains "$NH_TXT" '/wt-b-noreg' "needs_human: a refused-expiry worktree (unregistered_process_group) is likewise not listed (finding 4: the removal is refused; the listing never claimed it)"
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
assert_eq "$(jx "$OUT" 'j.needs_human.some(e=>e.class==="campaign-held"&&/wt-w-campaign-done/.test(e.path||""))')" "false" "needs_human: a finished campaign is not campaign-held (its lease expired; the release condition refuses the unlanded tip instead)"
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

# ------------------------------------------------------------ reap --auto --dry-run (2026-12-22 incident rules)
# The dry run runs the FULL shared verdict but writes nothing: no deletion, no registration
# removal, no result file, no removal log, no push. The only permitted write is the origin fetch.
mk_wt_at_tip dry-1; mk_marker "$TEST_TMP/wt-dry-1" dry-1 root-dry run-dry "retention_reason=failure" "$EXPIRED"; mk_lock dry-1; mk_rec run-dry dry-1 "$TEST_TMP/wt-dry-1"
# a MISSING-dir registration: the dry run lists the would-remove but leaves the registration alone
mk_wt dry-gone; rm -rf "$TEST_TMP/wt-dry-gone"
cp "$COMMON/autopilot-residue-auto.json" "$TEST_TMP/res-before.json"
# The removal record lives on the EXISTING worktree-removals.jsonl (PM 01MAEKBCP6: no third log
# file) through the shared durable writer the manual reap uses.
LOGF="$HOME/.autopilot/autopilot/worktree-removals.jsonl"
cp "$LOGF" "$TEST_TMP/jsonl-before.jsonl" 2>/dev/null || : > "$TEST_TMP/jsonl-before.jsonl"
OUTDRY="$(node "$SCRIPT" reap --repo "$SBX" --auto --dry-run --json)"
assert_eq "$(jx "$OUTDRY" 'j.dry_run')" "true" "dry run: reports dry_run"
assert_eq "$(jx "$OUTDRY" 'j.removed.some(r=>r.kind==="worktree"&&r.path&&r.path.endsWith("/wt-dry-1"))')" "true" "dry run: the removable worktree is listed as would-remove"
assert_eq "$(jx "$OUTDRY" 'j.removed.some(r=>r.reason==="missing_dir"&&r.path&&r.path.endsWith("/wt-dry-gone"))')" "true" "dry run: the missing-dir registration is listed as would-remove"
assert_eq "$(jx "$OUTDRY" 'j.kept.some(k=>k.path&&k.path.endsWith("/wt-b-dirty"))')" "true" "dry run: keeps are listed with reasons"
[ -d "$TEST_TMP/wt-dry-1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: deletes nothing"
[ -d "$TEST_TMP/wt-b-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: kept worktrees untouched"
cmp -s "$COMMON/autopilot-residue-auto.json" "$TEST_TMP/res-before.json" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: the result file is untouched"
# the removal log predates this dry run (the base run above already removed worktrees): the dry
# run must leave it BYTE-IDENTICAL, whether or not it existed before.
if cmp -s "$LOGF" "$TEST_TMP/jsonl-before.jsonl"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "dry run: writes no removal log"
fi
[ -n "$(G worktree list --porcelain | grep 'wt-dry-gone')" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: leaves registrations in place"
# a dry run with branch deletion opted in must write no ref at all: pin-evidence-anchors apply is
# skipped, so even a receipt-referenced unreachable commit gets no anchor ref. The origin fetch is
# the only allowed write, hence refs/remotes/* is excluded from the snapshot.
ORPHAN_SHA="$(G commit-tree "$BASE^{tree}" -m dry-run-orphan)"
printf '{"candidate_sha":"%s"}\n' "$ORPHAN_SHA" > "$COMMON/autopilot/dry-run-receipt.json"
refs_snapshot() { G for-each-ref --format='%(refname) %(objectname)' | grep -v '^refs/remotes/' || true; }
DRY_REFS_BEFORE="$(refs_snapshot)"
OUTDRYB="$(node "$SCRIPT" reap --repo "$SBX" --auto --dry-run --delete-branches --json 2>/dev/null)"
DRY_REFS_AFTER="$(refs_snapshot)"
assert_eq "$DRY_REFS_AFTER" "$DRY_REFS_BEFORE" "dry run: for-each-ref output is identical before/after (refs/remotes excluded)"
assert_eq "$(jx "$OUTDRYB" 'j.anchors && j.anchors.skipped')" "dry_run" "dry run: pin-evidence-anchors apply is skipped"
assert_eq "$(jx "$OUTDRYB" 'j.removed.some(r=>r.kind==="branch"&&r.branch==="hands/merged"&&r.tip==="'"$BASE"'")')" "true" "dry run: qualifying branch is listed as would-remove"
G rev-parse --verify -q refs/heads/hands/merged >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: qualifying branch is not actually deleted"
G rev-parse --verify -q "refs/autopilot/evidence-anchors/$ORPHAN_SHA" >/dev/null && fail "dry run: no evidence anchor ref written" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
rm -f "$COMMON/autopilot/dry-run-receipt.json"
# the real run after it: wt-dry-1 goes, and the durable removal log records the deletion BEFORE
# the fact — a decision row (phase decision, outcome pending) and after it a result row (phase
# result, outcome removed) carrying who ran it, which program, path, branch, full HEAD, the
# matched mainline, its sha and the verdict basis.
OUTDR="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
[ ! -d "$TEST_TMP/wt-dry-1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: the real run after it removes the would-remove worktree"
node -e '
const fs = require("fs");
const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const fail = (m) => { console.error(m); process.exit(1); };
const hex40 = (v) => /^[0-9a-f]{40}$/.test(v || "");
const w = rows.filter((r) => (r.path || "").endsWith("/wt-dry-1"));
const dec = w.find((r) => r.phase === "decision" && r.outcome === "pending");
const res = w.find((r) => r.phase === "result" && r.outcome === "removed");
const g = rows.filter((r) => (r.reason || "") === "missing_dir" && (r.path || "").endsWith("/wt-dry-gone"));
if (!dec) fail("removal log: no pending decision row for wt-dry-1");
if (!res) fail("removal log: no removed result row for wt-dry-1");
for (const [tag, row] of [["decision", dec], ["result", res]]) {
  if (row.branch !== "dry-1") fail(`removal log (${tag}): branch ${row.branch}`);
  if (!hex40(row.tip)) fail(`removal log (${tag}): tip ${row.tip}`);
  if (row.mainline !== "origin/develop") fail(`removal log (${tag}): mainline ${row.mainline}`);
  if (!hex40(row.mainline_sha)) fail(`removal log (${tag}): mainline_sha ${row.mainline_sha}`);
  if (!row.basis) fail(`removal log (${tag}): basis missing`);
  if (!row.runner || !Number.isInteger(row.runner.pid)) fail(`removal log (${tag}): runner.pid missing`);
  if (!row.program || !String(row.program.script || "").endsWith("repo-residue-sweep.js")) fail(`removal log (${tag}): program.script ${row.program && row.program.script}`);
  if (!hex40(row.program.repo_commit)) fail(`removal log (${tag}): program.repo_commit ${row.program && row.program.repo_commit}`);
  if (!row.ts || Number.isNaN(Date.parse(row.ts))) fail(`removal log (${tag}): ts ${row.ts}`);
}
if (!g.some((r) => r.phase === "decision") || !g.some((r) => r.phase === "result")) fail("removal log: no missing_dir decision+result rows for wt-dry-gone");
' "$LOGF" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry run: removal log rows malformed or missing"
[ -z "$(G worktree list --porcelain | grep 'wt-dry-gone')" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "removal log: the real run removed the stale registration"
# the append-fails control: an unwritable removal log keeps the worktree (the decision record
# precedes the delete; a failed write must not delete). The log path made a DIRECTORY is the
# deterministic unwritable shape (a chmod keep-permission does not bind root).
mk_wt_at_tip dry-2; mk_marker "$TEST_TMP/wt-dry-2" dry-2 root-dry2 run-dry2 "retention_reason=failure" "$EXPIRED"; mk_lock dry-2; mk_rec run-dry2 dry-2 "$TEST_TMP/wt-dry-2"
rm -f "$LOGF"; mkdir -p "$LOGF"
OUTD2="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
[ -d "$TEST_TMP/wt-dry-2" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "removal log: a failed append must keep the worktree"
# a MARKED worktree's pre-delete record is its decision row: the failure surfaces as audit_write_failed
assert_eq "$(jx "$OUTD2" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-dry-2")).why')" "audit_write_failed" "removal log: failed decision write keeps with audit_write_failed"
rmdir "$LOGF"

# ------------------------------------------------------------ ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ)
# Release condition: the residue record's fleet task has a merge record AND no process uses the
# worktree. Judged by the ticket id, never by commit containment or branch name. The merge record
# is pinned to ONE develop_sha drawn from the identity-verified remote (weak-merge-proof fix,
# finding 1): a trailer on ANOTHER local branch authorizes nothing. Negative controls: an UNMERGED
# ticket keeps; a merged ticket with a live lock / process cwd / dirty tree keeps; the PM ruling
# g2 (a) group leg keeps a merged-ticket worktree whose registered run family still has a live
# member; and the whole automatic ticket remove is OFF by default (deleter-before-retirement fix,
# finding 6) — only AUTOPILOT_RESIDUE_TICKET_RECLAIM=1 releases on the ticket.
# The keep fixtures carry a FUTURE retention_expires_at: the expired-lease removal path (which
# would release them without the ticket rule) is off for them, so the ticket rule is the only
# path that can release — a release is proof the rule fired. lib.sh exports
# AUTOPILOT_RESIDUE_RECENT_HOURS=0 for every suite, so the 24h recent-activity guard is off here
# like everywhere else (residue-recent-activity.test.sh owns that guard's own coverage).
TK="01MA1SX5R37CNEKBH2T86BMMTQ"
RESIDUE_DIR="$COMMON/autopilot/residue"; mkdir -p "$RESIDUE_DIR"
rec() { # <run-id> <branch> <worktree> [fleet_task] — the judged shape: a DEAD registered run family
  printf '{"run_id":"%s","branch":"%s","worktree":"%s","fleet_task":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' \
    "$1" "$2" "$3" "${4:-}" > "$RESIDUE_DIR/$1.json"
}
# the ticket lands as a squash re-land on develop: the trailer commit exists, the worktree branch
# is not an ancestor — commit-containment judgement would miss it, the ticket judgement reads it.
# It is committed FIRST, before any worktree below is created: develop then carries the landing
# commit, so the identity-verified pin equals it, and every later fixture created from develop
# (t-sib at the tip, w-landed) sits AT the pin instead of outside it.
G checkout -q develop
echo t > "$SBX/t.txt"; G add t.txt
G commit -q -m "squash re-land t-merged

Fleet-Task: $TK"
mk_wt t-merged unintegrated
# The unbound-squash-tip fix binds the landing proof only when the candidate tip's TREE equals the
# trailer commit's tree (tipBindsCandidate). mk_wt's empty ahead commit keeps the BASE tree, so a
# fixture whose tip never carried the landed content would bind nothing and keep at lease_not_expired
# — the fixture must be a REAL merged shape: the tip carries the same content the landing carries
# (the landing wrote t.txt with "t"; the tip's commit reproduces that tree).
echo t > "$TEST_TMP/wt-t-merged/t.txt"; git -C "$TEST_TMP/wt-t-merged" -c user.email=t@t -c user.name=t add t.txt
git -C "$TEST_TMP/wt-t-merged" -c user.email=t@t -c user.name=t commit -q -m "carry landed content t-merged"
mk_marker "$TEST_TMP/wt-t-merged" t-merged root-t run-t "retention_reason=failure" "$FUTURE"
mk_lock t-merged; rec run-t t-merged "$TEST_TMP/wt-t-merged" "$TK"
# UNMERGED-ticket control: its own ticket id, which no commit in this repo ever carries. (The
# merged fixture's TK is this task's real id; reusing it here would make the unmerged fixture's
# record match the very merge record the merged fixture created — the ticket judgement is per id.)
TKU="01MA1SX5R37CNEKBH2T86BMMTA"
TKU_OK=0
printf '%s' "$TKU" | grep -qE '^[0-9A-HJKMNP-TV-Z]{26}$' && TKU_OK=1
[ "$TKU_OK" = 1 ] || fail "ticket: unmerged-fixture id is not a valid 26-char ULID"
git -C "$SBX" log --branches --format=%B --grep="$TKU" | grep -q "$TKU" && fail "ticket: unmerged-fixture id must not appear in any commit message" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
mk_wt t-unmerged unintegrated
mk_marker "$TEST_TMP/wt-t-unmerged" t-unmerged root-tu run-tu "retention_reason=failure" "$FUTURE"
mk_lock t-unmerged; rec run-tu t-unmerged "$TEST_TMP/wt-t-unmerged" "$TKU"
mk_wt t-lock unintegrated
mk_marker "$TEST_TMP/wt-t-lock" t-lock root-tl run-tl "retention_reason=failure" "$FUTURE"
mk_lock t-lock; rec run-tl t-lock "$TEST_TMP/wt-t-lock" "$TK"
exec 21>"$TEST_TMP/wt-t-lock/.autopilot-worktree.lock"; flock -n 21
mk_wt t-busy unintegrated
mk_marker "$TEST_TMP/wt-t-busy" t-busy root-tb run-tb "retention_reason=failure" "$FUTURE"
mk_lock t-busy; rec run-tb t-busy "$TEST_TMP/wt-t-busy" "$TK"
( cd "$TEST_TMP/wt-t-busy" && exec sleep 600 ) & T_BUSY_PID=$!
# at the develop tip so the ticket evidence covers its head: the release-condition gate
# (integrated/lease/ticket) precedes the status leg, and this control must reach the DIRTY leg
# with the ticket merged — proving dirt blocks a ticket-merged removal.
mk_wt_at_tip t-dirty
mk_marker "$TEST_TMP/wt-t-dirty" t-dirty root-td run-td "retention_reason=failure" "$FUTURE"
mk_lock t-dirty; rec run-td t-dirty "$TEST_TMP/wt-t-dirty" "$TK"; echo x > "$TEST_TMP/wt-t-dirty/new.txt"
mk_wt t-norec unintegrated
mk_marker "$TEST_TMP/wt-t-norec" t-norec root-tn run-tn "retention_reason=failure" "$FUTURE"
mk_lock t-norec
# weak-merge-proof negative control (finding 1): a trailer commit on ANOTHER local branch. The
# fixture branch is created from the develop tip and carries a real commit with the trailer — but
# the trailer commit's patch does NOT equal any commit on develop_sha, so the identity-verified
# pin draws no binding and the worktree must keep. The weak judgement ("any local branch contains
# the trailer") read exactly this shape as merged. Its ticket id is UNIQUE to this fixture: the
# merge-record judgement is per ticket id, and reusing $TK (the merged fixture's id, whose squash
# re-land IS bound to develop_sha) would release this worktree through the other fixture's landing.
TKS="01MA1SX5R37CNEKBH2T86BMMTB"
TKS_OK=0
printf '%s' "$TKS" | grep -qE '^[0-9A-HJKMNP-TV-Z]{26}$' && TKS_OK=1
[ "$TKS_OK" = 1 ] || fail "ticket: sibling-fixture id is not a valid 26-char ULID"
git -C "$SBX" log --branches --format=%B --grep="$TKS" | grep -q "$TKS" && fail "ticket: sibling-fixture id must not appear in any commit message" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
mk_wt_at_tip t-sib
echo sibling > "$TEST_TMP/wt-t-sib/sibling.txt"; git -C "$TEST_TMP/wt-t-sib" -c user.email=t@t -c user.name=t add sibling.txt
git -C "$TEST_TMP/wt-t-sib" -c user.email=t@t -c user.name=t commit -q -m "sibling landing

Fleet-Task: $TKS"
mk_marker "$TEST_TMP/wt-t-sib" t-sib root-tsb run-tsb "retention_reason=failure" "$FUTURE"
mk_lock t-sib
printf '{"run_id":"run-tsb","branch":"t-sib","worktree":"%s","fleet_task":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$TEST_TMP/wt-t-sib" "$TKS" > "$RESIDUE_DIR/run-tsb.json"
# g2(a) negative control (PM ruling): the registered run family's leader is DEAD while a member of
# the same group is alive, and the member's cwd stands OUTSIDE the worktree — the cwd leg cannot
# see it, only the recorded-group leg can. The leader is a bash group leader spawned with setsid;
# it forks `sleep 600` as a same-group member and then exits BY ITSELF, so the group really has a
# dead leader (no /proc entry at all) and one live member carrying its pgid/sid. (A killed leader
# would leave a zombie that /proc still lists; the fixture proves the dead-leader shape below.)
# The g2(a) fixture sits AT the develop tip (which IS the trailer commit since the re-land above):
# the ticket binding holds trivially and the shared verdict's origin-ancestry leg passes, so the
# group legs are the only thing between this worktree and a removal — exactly what the mutant below
# needs (with the legs live the main run keeps it at live_process_group, the assertion).
mk_wt_at_tip t-group
mk_marker "$TEST_TMP/wt-t-group" t-group root-tg run-tg "retention_reason=failure" "$FUTURE"
mk_lock t-group; rec run-tg t-group "$TEST_TMP/wt-t-group" "$TK"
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
# The ticket release POSITIVE case under the 2026-12-22 incident rules: the tip must ALSO pass the
# shared verdict's origin-ancestry leg. t-merged's squash re-land does NOT (patch-identity and
# ticket records do not substitute ancestry — the incident rule), so the positive case is a
# worktree sitting AT the develop tip (the landing commit itself): ticket merged AND ancestor.
mk_wt_at_tip t-landed
mk_marker "$TEST_TMP/wt-t-landed" t-landed root-tl2 run-tl2 "retention_reason=failure" "$FUTURE"
mk_lock t-landed; rec run-tl2 t-landed "$TEST_TMP/wt-t-landed" "$TK"
# 假行程表：票 leg 的兩個真行程——t-busy 的 cwd 列；g2(a) 的 group member（cwd 在樹外、stat 帶
# dead leader 的 pgid/sid，錄下來的 group leg 從假表讀）。
fake_proc_add_row "$T_BUSY_PID" "$TEST_TMP/wt-t-busy"
fake_proc_add_row "$T_GROUP_MEMBER" "$TEST_TMP" "$T_GROUP_LEADER" "$T_GROUP_LEADER"
OUTT="$(AUTOPILOT_RESIDUE_TICKET_RECLAIM=1 node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
whyT() { jx "$OUTT" "j.kept.find(k=>k.path&&k.path.endsWith('/wt-$1')).why"; }
gone() { [ ! -d "$TEST_TMP/wt-$1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: wt-$1 should be removed"; }
keptT() { [ -d "$TEST_TMP/wt-$1" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: wt-$1 must be kept ($2)"; }
gone t-landed
assert_eq "$(jx "$OUTT" 'j.removed.some(r=>r.path&&r.path.endsWith("/wt-t-landed")&&r.reason==="ticket_merged")')" "true" "ticket: removed with reason ticket_merged"
# t-merged: the merge record alone no longer releases — the shared verdict's origin-ancestry leg
# refuses a squash re-land (patch-identity is not ancestry, the 2026-12-22 incident rule). The
# worktree is kept and the reason names the leg that refused it.
keptT t-merged "a squash re-land is not origin ancestry"; assert_eq "$(whyT t-merged)" "head_not_on_remote_mainline" "ticket: squash re-land kept by the ancestry leg"
keptT t-unmerged "the ticket has no merge record"; assert_eq "$(whyT t-unmerged)" "lease_not_expired" "ticket: unmerged ticket keeps (lease not expired)"
keptT t-lock "lifetime lock held"; assert_eq "$(whyT t-lock)" "live" "ticket: live lock keeps"
keptT t-busy "process cwd inside"; assert_eq "$(whyT t-busy)" "process_cwd_inside" "ticket: process cwd keeps"
keptT t-dirty "dirty tree"; assert_eq "$(whyT t-dirty)" "dirty" "ticket: dirty keeps"
keptT t-norec "no residue record"; assert_eq "$(whyT t-norec)" "unregistered_process_group" "ticket: a record-less tree is never judged idle (finding 4)"
keptT t-group "a same-group member outlives the dead rail parent (g2(a))"; assert_eq "$(whyT t-group)" "live_process_group" "ticket: recorded-group member keeps (PM ruling g2 (a))"
keptT t-sib "the trailer lives only on another local branch (finding 1)"; assert_eq "$(whyT t-sib)" "lease_not_expired" "ticket: a sibling-branch trailer is not a merge record"
G rev-parse --verify -q refs/heads/t-merged >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: the branch survives its worktree"
G rev-parse --verify -q refs/heads/t-sib >/dev/null && [ -f "$TEST_TMP/wt-t-sib/sibling.txt" ] && [ "$(G rev-parse refs/heads/t-sib)" != "$BASE" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: the sibling worktree keeps its branch, content and unlanded commit"
# the audit log carries the removal (done_when: attach the mechanism's audit log line count)
LOGF="$HOME/.autopilot/autopilot/worktree-removals.jsonl"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "\"reason\":\"ticket_merged\"" "ticket: the audit log records the ticket_merged removal"
assert_contains "$(cat "$LOGF" 2>/dev/null)" "\"remover\":\"repo-residue-sweep.js\"" "ticket: the audit log names the remover"
# finding 5 (audit-delete-anyway): the durable decision row precedes the delete (fsynced, outcome
# pending) and the result row follows it; the ticket row carries every proof field.
node -e '
const fs = require("fs");
const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const t = rows.filter((r) => (r.path || "").endsWith("/wt-t-landed"));
const pend = t.find((r) => r.phase === "decision" && r.outcome === "pending" && r.decision === "remove");
const res = t.find((r) => r.phase === "result" && r.outcome === "removed");
const fail = (m) => { console.error(m); process.exit(1); };
if (!pend) fail("ticket: no durable pending decision row for the removed worktree");
if (!res) fail("ticket: no durable result row for the removed worktree");
if (rows.indexOf(res) < rows.indexOf(pend)) fail("ticket: the result row must follow the pending decision row");
if (pend.task !== process.argv[2]) fail(`ticket: decision row task ${pend.task}`);
if (!pend.develop_sha) fail("ticket: decision row carries no develop_sha");
if (!pend.merge_source || !pend.merge_sha) fail("ticket: decision row carries no merge binding");
if (!pend.tip || !pend.preservation) fail("ticket: decision row carries no tip/preservation");
if (!res.runner || !Number.isInteger(res.runner.pid)) fail("ticket: result row carries no runner.pid");
if (!res.program || !String(res.program.script || "").endsWith("repo-residue-sweep.js")) fail("ticket: result row carries no program.script");
if (!res.mainline || !/^[0-9a-f]{40}$/.test(res.mainline_sha || "")) fail("ticket: result row carries no mainline/mainline_sha");
if (!res.basis || !res.tip) fail("ticket: result row carries no basis/tip");
' "$LOGF" "$TK" && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: removal log proof rows missing or malformed"
# the off switch is now the DEFAULT (deleter-before-retirement fix, finding 6): the same
# merged-ticket, unexpired fixture is kept when the rule is not opted in. Its removal above proves
# the rule releases it when opted in; this proves the switch gates it by default.
mk_wt t-off unintegrated
mk_marker "$TEST_TMP/wt-t-off" t-off root-to run-to "retention_reason=failure" "$FUTURE"
mk_lock t-off; rec run-to t-off "$TEST_TMP/wt-t-off" "$TK"
OUTTOFF="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
keptT t-off "the automatic ticket remove is OFF by default"
assert_eq "$(jx "$OUTTOFF" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-t-off")).why')" "lease_not_expired" "ticket: default-off keeps (lease not expired)"
# negative control (red-before-green): with the group leg disabled in ALL THREE sites — the
# scan-time gate, the re-check AND the final re-read before removeMarkerWorktree (the
# stale-pid-lease fix added the third) — the very same fixture is removed: the
# live_process_group assertion above would fail without the leg it guards. The ticket rule stays
# ON for this run: the fixture's FUTURE retention makes the ticket rule its only release path, so
# the removal below can only happen through the disabled leg (with the leg live, OUTT above kept
# it — that pair is red-before-green).
MUTG="$TEST_TMP/mutg"; mkdir -p "$MUTG/scripts"; ln -s "$REPO_ROOT/src" "$MUTG/src"
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUTG/scripts/$(basename "$f")"; done
rm -f "$MUTG/scripts/repo-residue-sweep.js"
# the group leg now also lives inside autoRemovalVerdict (scan and fresh passes): the mutant
# disables it there too, or the control would keep for a leg it does not test
sed -e 's/ || group\.busy)/)/' -e 's/ || groupNow\.busy)/)/' -e 's/ || groupFinal\.busy//' -e "s/if (group\.busy) return { ok: false/if (false) return { ok: false/g" "$SCRIPT" > "$MUTG/scripts/repo-residue-sweep.js"
cmp -s "$SCRIPT" "$MUTG/scripts/repo-residue-sweep.js" && fail "ticket: g2(a) leg-disabled mutation did not apply"
OUTGM="$(AUTOPILOT_RESIDUE_TICKET_RECLAIM=1 node "$MUTG/scripts/repo-residue-sweep.js" reap --repo "$SBX" --auto --yes)"
[ ! -d "$TEST_TMP/wt-t-group" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "ticket: leg-disabled mutant should have removed wt-t-group (the leg is what keeps it)"
# cleanup: the lock holder and the busy process. No RECENT_HOURS unset: lib.sh exports it 0 for
# the whole suite and every later fixture depends on that.
exec 21>&-
kill "$T_BUSY_PID" 2>/dev/null; wait "$T_BUSY_PID" 2>/dev/null
kill "$T_GROUP_MEMBER" 2>/dev/null; wait "$T_GROUP_MEMBER" 2>/dev/null
G checkout -q develop 2>/dev/null

# opt-in: print "<branch> <tip>" then compare-and-swap delete. Worktrees already judged above stay
# put. ONLY branches whose tip is on a remote mainline are deleted (the shared condition 1, judged
# on the tip): hands/merged sits at the develop tip == origin/develop. The archive candidates
# (hands/old, hetero/old-two, bot/old — tips NOT on origin/develop) are no longer archive-then-
# deleted either: auto archives nothing (no refs/archive, no remote push), so they are KEPT and
# listed (auto_archive_disabled, the 2026-12-22 incident rules).
OUTD="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --delete-branches 2>"$TEST_TMP/delete-branches.err")"; assert_eq "$?" "0" "--delete-branches exit 0"
DELERR="$(cat "$TEST_TMP/delete-branches.err")"
assert_contains "$DELERR" "hands/merged $BASE" "flag: prints the integrated branch and its tip before deleting"
assert_not_contains "$DELERR" "hands/old" "flag: an archive candidate off the remote mainline is not in the delete list"
assert_not_contains "$DELERR" "bot/old" "flag: bot/old is not in the delete list"
assert_not_contains "$DELERR" "hands/young" "flag: a young branch is not in the delete list"
G rev-parse --verify -q refs/heads/hands/merged >/dev/null && fail "flag: integrated branch should be deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
keep_branch hands/old "archive candidate off the remote mainline stays (auto archives nothing)"
keep_branch hetero/old-two "archive candidate off the remote mainline stays"
keep_branch bot/old "prefix archive candidate off the remote mainline stays"
assert_eq "$(G rev-parse refs/heads/hands/old)" "$OLD15" "kept archive candidate keeps its tip"
G rev-parse --verify -q "refs/archive/$(today)/hands/old" >/dev/null && fail "flag: auto must not create an archive ref" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_eq "$(jx "$OUTD" 'j.removed.some(r=>r.kind==="branch"&&r.branch==="hands/merged"&&r.reason==="integrated"&&r.tip==="'"$BASE"'")')" "true" "flag: integrated branch recorded in removed with its tip"
assert_eq "$(jx "$OUTD" 'j.removed.find(r=>r.kind==="branch"&&r.branch==="hands/merged").mainline')" "origin/develop" "flag: branch removal records the mainline it was judged against"
assert_eq "$(jx "$OUTD" 'j.archived.length')" "0" "flag: auto archives no branch (archived list empty)"
assert_eq "$(jx "$OUTD" 'j.kept.find(k=>k.kind==="branch"&&k.branch==="hands/old").why')" "auto_archive_disabled" "flag: the archive candidate is kept with auto_archive_disabled"
assert_eq "$(jx "$OUTD" 'j.needs_human.find(e=>e.branch==="hands/old"&&e.reason==="auto_archive_disabled").tip')" "$OLD15" "flag: needs_human lists the archive candidate with its tip"
[ -d "$TEST_TMP/wt-b-dirty" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "flag: worktree reaping is unchanged (dirty stays)"
[ -d "$TEST_TMP/wt-w-expired" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "flag: an already-kept worktree stays (the refused fixtures are not reaped by any run)"

# unreadable campaign signal → only root==run markers go; archives are skipped
kill "$BUSY_PID" 2>/dev/null; wait "$BUSY_PID" 2>/dev/null
mk_wt s-same unintegrated;  mk_marker "$TEST_TMP/wt-s-same" s-same same-id same-id "retention_reason=failure" "$EXPIRED"; mk_lock s-same
# The marker's run_id is what the process gates read: this fixture's marker names run_id=same-id,
# so its registered record must live under that id (a record under any other name is no record at
# all — the worktree is then kept 'unregistered_process_group', finding 4).
printf '{"run_id":"same-id","branch":"s-same","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$TEST_TMP/wt-s-same" > "$COMMON/autopilot/residue/same-id.json"
mk_wt s-diff unintegrated;  mk_marker "$TEST_TMP/wt-s-diff" s-diff root-z run-z "retention_reason=failure" "$EXPIRED"; mk_lock s-diff; mk_rec run-z s-diff "$TEST_TMP/wt-s-diff"
no_reflog_branch hands/old2 "$(old_commit 30 "$BASE")"
printf '{ not json' > "$COMMON/autopilot/mission/registry.json"
OUT3="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes)"
# s-same: root==run passes the campaign gate, but the release condition still refuses its
# unintegrated tip (unmerged-auto-remove): the "only root==run markers go" rule no longer means
# they are REMOVED — it means only they reach the release condition. Both are kept now.
kept s-same "root==run but the tip is unlanded"; assert_eq "$(jx "$OUT3" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-s-same")).why')" "unmerged_content" "reason: unlanded tip refused even for root==run"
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
# auto never archives (2026-12-22 rules): the colliding branch is KEPT and listed, not archived behind the scenes
assert_eq "$(jx "$OUT5" 'j.kept.some(k=>k.branch==="hands/coll")')" "true" "default: collision is not attempted"
assert_eq "$(jx "$OUT5" 'j.needs_human.find(e=>e.branch==="hands/coll").reason')" "delete_branches_off" "default: colliding branch is listed, not archived"
assert_eq "$(jx "$OUT5" 'j.needs_human.find(e=>e.branch==="hands/coll").tip')" "$OLD4" "default: colliding branch is listed with its tip"
assert_eq "$(G rev-parse "refs/archive/$(today)/hands/coll")" "$BASE" "default: existing archive ref not touched"
OUT5D="$(node "$SCRIPT" reap --repo "$SBX" --auto --yes --delete-branches)"
G rev-parse --verify -q refs/heads/hands/coll >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "flag: branch with colliding archive ref must be kept"
# auto never archives: the archive-collision shape cannot arise; the keep reason names the disabled path
assert_eq "$(jx "$OUT5D" 'j.kept.find(k=>k.branch==="hands/coll").why')" "auto_archive_disabled" "flag: archive path disabled, branch kept and listed"
assert_eq "$(G rev-parse "refs/archive/$(today)/hands/coll")" "$BASE" "flag: existing ref not overwritten"
# auto never archives: the suggestion is a CAS branch delete, not an archive-then-delete create
assert_contains "$(jx "$OUT5D" 'j.needs_human.find(e=>e.branch==="hands/coll").command')" "update-ref -d 'refs/heads/hands/coll'" "needs_human branch command is a CAS branch delete (no archive write)"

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
mut_repo() { # <name> -> path; one idle integrated hands/keep; origin = the repo itself
  local sbx="$TEST_TMP/mutrepo-$1" d
  mkdir -p "$sbx"
  git -C "$sbx" init -q -b develop
  git -C "$sbx" config user.email t@t
  git -C "$sbx" config user.name t
  echo a > "$sbx/a.txt"; git -C "$sbx" add a.txt
  d="$(date -d "@$((NOW - 5 * 86400))" -R)"
  GIT_AUTHOR_DATE="$d" GIT_COMMITTER_DATE="$d" git -C "$sbx" -c user.email=t@t -c user.name=t commit -q -m base
  git -C "$sbx" -c core.logAllRefUpdates=false update-ref refs/heads/hands/keep HEAD
  git -C "$sbx" remote add origin "$sbx"
  printf '%s' "$sbx"
}
# the no-origin control (2026-12-22 incident rules): with NO origin the round-start fetch cannot
# draw a remote mainline, so NOTHING repo-wide is deleted — the integrated hands/keep stays and the
# report notes the failure. Same shape, same branch, the only difference is the missing remote.
mut_repo_noorigin() { # <name> -> path
  local sbx; sbx="$(mut_repo "$1")"
  git -C "$sbx" remote remove origin
  printf '%s' "$sbx"
}
NSB="$(mut_repo_noorigin noorigin)"
NOUT="$(node "$SCRIPT" reap --repo "$NSB" --auto --yes --delete-branches --json 2>/dev/null)"
git -C "$NSB" rev-parse --verify -q refs/heads/hands/keep >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "no-origin: nothing repo-wide may be deleted without a remote mainline"
assert_contains "$(jx "$NOUT" 'j.notes.join(" ")')" "auto_reap_origin" "no-origin: the report notes the origin failure"
assert_eq "$(jx "$NOUT" 'j.removed.filter(r=>r.kind==="branch").length')" "0" "no-origin: no branch is deleted"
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

# ------------------------------------------------------------ 共同反例（residued2-1224 E）
# 假行程表裡一筆讀不到的 root 行程：否則可放的 marker 工作樹必須保留，原因 needs_root_query。
MSB2="$(mut_repo mystery)"; MWT="$MSB2/wt-myst"
git -C "$MSB2" config autopilot.identityRemote origin
git -C "$MSB2" config autopilot.identityRemoteUrl "$MSB2"
git -C "$MSB2" worktree add -q "$MWT" -b w-myst HEAD
MB="$(git -C "$MSB2" rev-parse HEAD)"
printf 'created_at=%s\nbranch=w-myst\nbase_sha=%s\nrun_id=run-my\nroot_run_id=root-my\nloop_id=run-my\nschema=2\n' "$((NOW - 3600))" "$MB" > "$MWT/.autopilot-worktree"
: > "$MWT/.autopilot-worktree.lock"
mkdir -p "$MSB2/.git/autopilot/residue"
printf '{"run_id":"run-my","branch":"w-myst","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$MWT" > "$MSB2/.git/autopilot/residue/run-my.json"
make_fake_proc
fake_proc_add_root_mystery 4243
MYOUT="$(AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC" node "$SCRIPT" reap --repo "$MSB2" --auto --yes --json 2>/dev/null)"
[ -d "$MWT" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "mystery: an unreadable root row must keep the worktree"
assert_contains "$(jx "$MYOUT" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-myst"))')" '"uid":0' "mystery: the unreadable root row is the recorded blocker"
# The keep is the contract. On a host where the merge leg judges, the sole unknown is the root
# query and the why reads needs_root_query; where the merge leg cannot judge (the pre-existing red
# this suite carries), safe-delete's dedupe demotes needs_root_query beside it and the why reads
# merge_unknown — the root blocker is on the row either way, and the tree is never deleted.
assert_contains "$(jx "$MYOUT" 'j.kept.find(k=>k.path&&k.path.endsWith("/wt-myst")).why')" "unknown" "mystery: the keep reason is an unknown (needs_root_query; demoted beside the pre-existing merge red)"

finalize_test
