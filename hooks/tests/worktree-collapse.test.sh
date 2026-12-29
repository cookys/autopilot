#!/usr/bin/env bash
export AUTOPILOT_DISPATCH_REMOVE_OWN_WT=0
# Exercise the worktree collapse/expand rail through the real dispatcher using a disposable
# agy runner (Fleet-Task 01MAEFWF7YH3SYDDV7XKWK91DG). Assertions put actual first.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/.tmp/dispatch-collapse-test-tmp"
export TMPDIR="$ROOT/.tmp/dispatch-collapse-test-tmp"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL 2>/dev/null || true
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_FAST_ROOT="$TEST_TMP/fast" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_FAST_ROOT" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
chmod 700 "$AUTOPILOT_DISPATCH_RUNS_DIR"
# This fixture lives below /fast, whose owner differs from the test user in the
# sandbox. Stub only the runs-dir admission: manifest writing itself stays real.
REAL_NODE="$(command -v node)"; export REAL_NODE
mkdir -p "$TEST_TMP/node-wrapper"
cat > "$TEST_TMP/node-wrapper/node" <<'WRAPPER'
#!/usr/bin/env bash
if [[ "${1:-}" == */runtime-paths.js && "${2:-}" == runs-dir && "${3:-}" == --ensure ]]; then
  printf '%s\n' "$AUTOPILOT_DISPATCH_RUNS_DIR"
  exit 0
fi
WRAPPER
printf 'exec %q "$@"\n' "$REAL_NODE" >> "$TEST_TMP/node-wrapper/node"
chmod +x "$TEST_TMP/node-wrapper/node"
export PATH="$TEST_TMP/node-wrapper:$PATH"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
STUB="$TEST_TMP/agy"
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf '%s' "$2" > prompt-copy.txt
mkdir -p build-output
printf 'artifact\n' > build-output/artifact.bin
if [ -e data/tracked.txt ]; then echo present > observed.txt; else echo absent > observed.txt; fi
if [ -f "$(dirname "$0")/round2.flag" ]; then printf 'round2\n' > reuse-round2.txt; fi
node -e 'process.stdout.write(JSON.stringify({conversation_id:"collapse-fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{input_tokens:10,output_tokens:5,total_tokens:15}}))'
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
PROMPT="$TEST_TMP/brief"
printf 'edit the tree\n' > "$PROMPT"
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{try{const x=JSON.parse(s)[process.argv[1]];process.stdout.write(x==null?"":typeof x==="object"?JSON.stringify(x):String(x))}catch{}})' "$2"; }
no_command_not_found() { # <out>: a background-mode run must never degrade to command not found
  case "$1" in
    *"command not found"*) return 1 ;;
    *) return 0 ;;
  esac
}
new_repo() {
  SBX="$TEST_TMP/$1"; mkdir -p "$SBX/data" "$SBX/.claude"
  git -C "$SBX" init -q -b develop
  git -C "$SBX" config user.name Test
  git -C "$SBX" config user.email collapse-test
  printf 'large data\n' > "$SBX/data/tracked.txt"
  printf 'root file\n' > "$SBX/root.txt"
  printf 'build-output/\n' > "$SBX/.gitignore"
  if [ "$2" = yes ]; then printf 'sparse_exclude_dirs: ["data"]\n' > "$SBX/.claude/dispatch-config.md"; fi
  git -C "$SBX" add -A
  git -C "$SBX" commit -qm base
}
run_case_script() {
  local script="$1"; shift
  local rc=0
  OUT="$(cd "$SBX" && "$script" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output "$@" 2>&1)" || rc=$?
  EXIT="$rc"; J="$(last_json "$OUT")"
}
run_case() { run_case_script "$SCRIPT" "$@"; }
clean_verdict() { # the fixed cleanliness verdict, run inside the collapsed worktree
  git -C "$1" status --porcelain --untracked-files=normal --ignore-submodules=none \
    -- . ':(exclude).autopilot-worktree' ':(exclude).autopilot-worktree.lock'
}
wt_instance_sha() {
  node - "$1" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(),
  device: stat.dev.toString(),
  inode: stat.ino.toString(),
  schema: 1,
  worktree,
})).digest('hex'));
NODE
}
# --keep-worktree validates the full retention tuple everywhere it appears.
RET_ARGS=(--retain-owner collapse-root --retain-reason fixture --retain-until "$(($(date +%s) + 7200))")
# The reuse and fleet-task paths build private runtime dirs under TMPDIR and require every
# parent to be user- or root-owned: point those runs at a HOME-based scratch.
HOME_TMP="$HOME/.tmp/dispatch-collapse-test-tmp"
mkdir -p "$HOME_TMP" "$HOME_TMP/runs" "$HOME_TMP/fast" "$HOME_TMP/capability" "$HOME_TMP/session"

# 1) a committed dispatch collapses its released worktree: result fields, leftovers,
#    clean verdict, lifetime lock immediately acquirable, manifest fields.
new_repo plain no
run_case
assert_eq "$EXIT" 0 "committed dispatch succeeds: $OUT"
no_command_not_found "$OUT" || fail "background mode hit a command not found: $OUT"
commit="$(jget "$J" commit)"
wt="$(jget "$J" worktree)"
assert_neq "$commit" "" "case 1 reports a commit"
assert_neq "$wt" "" "case 1 reports a worktree"
assert_eq "$(jget "$J" worktree_collapsed)" "true" "result records worktree_collapsed"
assert_eq "$(jget "$J" worktree_collapse_reason)" "collapsed" "result records the collapse reason"
assert_eq "$(ls -A "$wt" | LC_ALL=C sort | tr '\n' ' ')" ".autopilot-worktree .autopilot-worktree.lock .git build-output " \
  "only the git pointer, markers and ignored files remain on disk"
assert_eq "$(clean_verdict "$wt")" "" "collapsed tree reads clean"
assert_eq "$(git -C "$wt" diff --name-only HEAD | tr '\n' ' ')" "" "no diff on the collapsed tree"
assert_eq "$(git -C "$wt" ls-files -d | tr '\n' ' ')" "" "no missing files recorded"
flock -n "$wt/.autopilot-worktree.lock" true
assert_eq "$?" 0 "lifetime lock immediately acquirable after the dispatch"
manifest="$AUTOPILOT_DISPATCH_RUNS_DIR/$(jget "$J" run_id).manifest.json"
assert_eq "$(jget "$(cat "$manifest" 2>/dev/null)" worktree_collapsed)" "true" "manifest records worktree_collapsed"
assert_eq "$(jget "$(cat "$manifest" 2>/dev/null)" worktree_collapse_reason)" "collapsed" "manifest records the reason"
expand_hint="$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)"
marker_state="$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.state||"")}catch{}' "$expand_hint/ap-collapse.json")"
assert_eq "$marker_state" "collapsed" "collapse marker is collapsed"

# 2) --keep-worktree and --retain-owner keep the tree (caller_keeps); both run in the
#    default background (detached) mode, so the collapsed-func list must cross too.
new_repo keep1 no
run_case --keep-worktree "${RET_ARGS[@]}"
assert_eq "$EXIT" 0 "keep-worktree dispatch succeeds: $OUT"
no_command_not_found "$OUT" || fail "background keep run hit a command not found: $OUT"
wt_keep="$(jget "$J" worktree)"
assert_eq "$(jget "$J" worktree_collapse_reason)" "caller_keeps" "keep-worktree records caller_keeps"
assert_eq "$(jget "$J" worktree_collapsed)" "false" "keep-worktree does not collapse"
assert_eq "$([ -f "$wt_keep/root.txt" ] && echo present || echo absent)" "present" "kept tree keeps its files"
new_repo keep2 no
run_case --keep-worktree --retain-owner retain-root --retain-reason fixture --retain-until "$(($(date +%s) + 7200))"
wt_keep2="$(jget "$J" worktree)"
assert_eq "$(jget "$J" worktree_collapse_reason)" "caller_keeps" "retain-owner records caller_keeps"
assert_eq "$([ -f "$wt_keep2/root.txt" ] && echo present || echo absent)" "present" "retained tree keeps its files"

# 3) an already-sparse worktree collapses too, keeping its sparse shape.
new_repo sparse yes
run_case
assert_eq "$EXIT" 0 "sparse dispatch succeeds: $OUT"
wt_sp="$(jget "$J" worktree)"
assert_eq "$(jget "$J" worktree_collapse_reason)" "collapsed" "sparse tree records collapsed"
assert_eq "$(jget "$J" worktree_collapsed)" "true" "sparse tree is collapsed"
assert_eq "$([ -e "$wt_sp/root.txt" ] && echo present || echo absent)" "absent" "sparse tree files are folded"
assert_eq "$(git -C "$wt_sp" config --get core.sparseCheckout || :)" "true" "sparse setting unchanged"
assert_contains "$(git -C "$wt_sp" sparse-checkout list 2>/dev/null)" "data" "sparsecheckout list unchanged"

# 4) --reuse-worktree expands a collapsed tree before any content read; an expand
#    failure dies with die_precondition and never starts a worker. Round 1 retains the
#    tree with the lease the reuse round must match, and the tree is then folded with the
#    module CLI (the collapsed state a later reuse meets; case 1 covers the rail-side fold).
new_repo reuse no
reuse_rc=0
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID=collapse-root "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree "${RET_ARGS[@]}" 2>&1)" || reuse_rc=$?
J="$(last_json "$OUT")"; EXIT="$reuse_rc"
assert_eq "$EXIT" 0 "reuse round1 succeeds: $OUT"
wt_r1="$(jget "$J" worktree)"; commit_r1="$(jget "$J" commit)"
COLLAPSE_CLI="$REPO_ROOT/scripts/lib/worktree-collapse.js"
node "$COLLAPSE_CLI" collapse "$wt_r1" >/dev/null 2>&1
assert_eq "$([ -e "$wt_r1/root.txt" ] && echo present || echo absent)" "absent" "reuse round1 tree is folded"
instance_r1="$(wt_instance_sha "$wt_r1")"
touch "$TEST_TMP/round2.flag"
reuse_rc=0
OUT="$(cd "$SBX" && env TMPDIR="$HOME_TMP" AUTOPILOT_DISPATCH_RUNS_DIR="$HOME_TMP/runs" AUTOPILOT_FAST_ROOT="$HOME_TMP/fast" ENGINE_CAPABILITY_DIR="$HOME_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$HOME_TMP/session" AUTOPILOT_WORKTREE_ROOT_RUN_ID=collapse-root "$SCRIPT" --branch fix/collapse-test --base "$commit_r1" --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree "${RET_ARGS[@]}" --reuse-worktree "$wt_r1" --expected-worktree-instance "$instance_r1" 2>&1)" || reuse_rc=$?
J2="$(last_json "$OUT")"; EXIT="$reuse_rc"
rm -f "$TEST_TMP/round2.flag"
assert_eq "$reuse_rc" 0 "reuse round2 succeeds: $OUT"
assert_neq "$(jget "$J2" commit)" "" "reuse round2 reports a commit"
assert_eq "$([ -f "$wt_r1/root.txt" ] && echo present || echo absent)" "present" "round2 expanded the tree"
assert_eq "$(git -C "$SBX" show "$(jget "$J2" commit):observed.txt" 2>/dev/null)" "present" \
  "round2 worker ran on the expanded tree (data/tracked.txt back on disk)"
# expand failure: a fresh index.lock in the worktree git dir -> die_precondition, no worker
new_repo reusefail no
reuse_rc=0
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID=collapse-root "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree "${RET_ARGS[@]}" 2>&1)" || reuse_rc=$?
J="$(last_json "$OUT")"; EXIT="$reuse_rc"
assert_eq "$EXIT" 0 "reuse-fail round1 succeeds: $OUT"
wt_f1="$(jget "$J" worktree)"
node "$COLLAPSE_CLI" collapse "$wt_f1" >/dev/null 2>&1
gd="$(git -C "$wt_f1" rev-parse --absolute-git-dir)"
printf 'x' > "$gd/index.lock"
reuse_rc=99
OUT="$(cd "$SBX" && env TMPDIR="$HOME_TMP" AUTOPILOT_DISPATCH_RUNS_DIR="$HOME_TMP/runs" AUTOPILOT_FAST_ROOT="$HOME_TMP/fast" ENGINE_CAPABILITY_DIR="$HOME_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$HOME_TMP/session" AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 HETERO_TEST_WT_COLLAPSE_LOCK_WAIT_MS=1 \
  "$SCRIPT" --branch fix/collapse-test --base "$(jget "$J" commit)" --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree "${RET_ARGS[@]}" --reuse-worktree "$wt_f1" --expected-worktree-instance "$(wt_instance_sha "$wt_f1")" 2>&1)" || reuse_rc=$?
rm -f "$gd/index.lock"
assert_neq "$reuse_rc" 0 "locked expand refuses the dispatch"
assert_contains "$OUT" "retained worktree expand failed" "expand failure names die_precondition"
assert_contains "$OUT" "index_locked" "expand failure names the reason"

# 5) a fleet invocation that leaves a lingering background child must not inherit the
#    lifetime lock descriptors: the rail runs every fleet call through _fleet_run_nolock,
#    which closes the lock fds before the exec. The fake fleet records the descriptors its
#    release call inherited; the negative control (fd closes stripped) shows the leak.
FAKE_FLEET="$TEST_TMP/fake-fleet-bin"
mkdir -p "$FAKE_FLEET"
cat > "$FAKE_FLEET/fleet" <<'SH'
#!/usr/bin/env bash
state="$(dirname "$0")/locks"; mkdir -p "$state"
lock_file() { printf '%s/%s' "$state" "$(printf '%s' "$1" | tr '/:' '__')"; }
case "$1" in
  lock)
    case "$2" in
      acquire)
        # Record the descriptors this spawn inherited: with the rail's closes the
        # lifetime lock fds (the ticket lock among them) are gone from the spawn.
        ls -lA "/proc/$$/fd" > "$(dirname "$0")/acquire-fds.txt" 2>&1
        printf 'test-suite\n' > "$(lock_file "$3")"
        printf 'acquired: %s holder=test-suite ttl=86400s\n' "$3"; exit 0 ;;
      release)
        rm -f "$(lock_file "$3")"
        ( sleep 30 >/dev/null 2>&1 ) &
        printf '%s' "$!" > "$(dirname "$0")/lingering.pid"
        printf 'released: %s\n' "$3"; exit 0 ;;
      list)
        for f in "$state"/*; do
          [ -f "$f" ] || continue
          base="$(basename "$f")"
          name="$(printf '%s' "$base" | sed 's/_/:/')"
          printf '{"name":"%s","holder":"test-suite","state":"ACTIVE","mine":true}\n' "$name"
        done
        exit 0 ;;
    esac
    exit 1 ;;
  *) exit 0 ;;
esac
SH
chmod +x "$FAKE_FLEET/fleet"
run_fleet_dispatch() {
  local script="$1" dest="$2"
  (cd "$SBX" && env TMPDIR="$HOME_TMP" AUTOPILOT_DISPATCH_RUNS_DIR="$HOME_TMP/runs" AUTOPILOT_FAST_ROOT="$HOME_TMP/fast" ENGINE_CAPABILITY_DIR="$HOME_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$HOME_TMP/session" AUTOPILOT_FLEET_BIN="$FAKE_FLEET/fleet" \
    "$script" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree "${RET_ARGS[@]}" --fleet-task 01MAEFWF7YH3SYDDV7XKWK91DG >"$dest" 2>&1)
}
kill_lingering() {
  if [ -f "$FAKE_FLEET/lingering.pid" ]; then
    kill -9 "$(cat "$FAKE_FLEET/lingering.pid")" 2>/dev/null || true
    rm -f "$FAKE_FLEET/lingering.pid"
  fi
}
TICKET_LOCK_RE='autopilot-ticket-01MAEFWF7YH3SYDDV7XKWK91DG\.lock$'
# Negative control first: with the fd closes stripped, the release spawn still holds the
# ticket-lock descriptor and a lingering fleet child keeps the ticket locked.
NEG_SCRIPT="$ROOT/scripts/.dispatch-hetero-collapse-neg-$$.sh"
sed -e 's|eval "exec ${__frn_fd}>&-" 2>/dev/null \|\| true|:  # MUTANT: fd close removed|' "$SCRIPT" > "$NEG_SCRIPT"
chmod +x "$NEG_SCRIPT"
new_repo fleet no
fleet_rc=0
run_fleet_dispatch "$NEG_SCRIPT" "$TEST_TMP/neg-out.txt" || fleet_rc=$?
assert_eq "$fleet_rc" 0 "negative-control dispatch succeeds: $(tail -n 1 "$TEST_TMP/neg-out.txt")"
assert_neq "$(grep -c "$TICKET_LOCK_RE" "$FAKE_FLEET/acquire-fds.txt" 2>/dev/null)" "0" \
  "negative control: without the fd closes the fleet acquire spawn inherits the ticket-lock fd"
kill_lingering
# Real script: _fleet_run_nolock closed every lifetime lock fd before the exec, so the
# lingering child locks nothing and the next round on this ticket admits.
new_repo fleet2 no
fleet_rc=0
run_fleet_dispatch "$SCRIPT" "$TEST_TMP/real-out.txt" || fleet_rc=$?
OUT="$(cat "$TEST_TMP/real-out.txt")"
assert_eq "$fleet_rc" 0 "fleet dispatch succeeds: $OUT"
no_command_not_found "$OUT" || fail "fleet run hit a command not found: $OUT"
assert_eq "$(grep -c "$TICKET_LOCK_RE" "$FAKE_FLEET/acquire-fds.txt" 2>/dev/null)" "0" \
  "lifetime lock fds closed before the fleet acquire spawn despite the lingering child"
kill_lingering
rm -f "$NEG_SCRIPT"

# 6) inline mode (DISPATCH_DETACH=0): the committed retention stamp is kept_committed,
#    never reap_failed, and the inline collapse still folds the tree.
new_repo inline no
inline_rc=0
OUT="$(cd "$SBX" && env DISPATCH_DETACH=0 "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)" || inline_rc=$?
JI="$(last_json "$OUT")"
assert_eq "$inline_rc" 0 "inline dispatch succeeds: $OUT"
wt_in="$(jget "$JI" worktree)"
assert_eq "$(jget "$JI" worktree_collapsed)" "true" "inline path collapses too"
assert_contains "$(cat "$wt_in/.autopilot-worktree" 2>/dev/null)" "retention_reason=kept_committed" \
  "inline committed retention stamp is kept_committed"
if grep -q 'retention_reason=reap_failed' "$wt_in/.autopilot-worktree" 2>/dev/null; then
  fail "reap_failed must not appear in a new retention stamp"
fi

# 7) a real R1 ledger dispatch (--ledger --run-id --stage, detached child) collapses too,
#    and the negative control drops one of the two collapse functions from the serialized
#    state: the child then never folds, proving the function list carries them.
#    (Hidden index flags themselves are refused at the module boundary; the rail passes
#    the reason through — the worker sandbox cannot write the shared index, so the flag
#    is exercised in the module suite, not here.)
new_repo ledger no
LEDGER="$TEST_TMP/ledger.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER" >/dev/null
run_case --ledger "$LEDGER" --run-id collapse-ledger-run --stage impl
assert_eq "$EXIT" 0 "ledger dispatch succeeds: $OUT"
assert_eq "$(jget "$J" worktree_collapsed)" "true" "R1 ledger dispatch collapses its worktree"
assert_contains "$(grep -A60 'declare -f runs_dir_ensure' "$SCRIPT")" "collapse_worktree_after_release _fleet_run_nolock" \
  "both collapse functions ride the background-mode function list"
AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
AUTOPILOT_TEST_DETACH_DROP_FUNC=collapse_worktree_after_release
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS AUTOPILOT_TEST_DETACH_DROP_FUNC
new_repo ledgerdrop no
LEDGER2="$TEST_TMP/ledger2.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER2" >/dev/null
run_case --ledger "$LEDGER2" --run-id collapse-ledger-drop --stage impl
unset AUTOPILOT_TEST_ALLOW_HETERO_SEAMS AUTOPILOT_TEST_DETACH_DROP_FUNC
assert_eq "$EXIT" 0 "dropped-function dispatch still succeeds: $OUT"
assert_neq "$(jget "$J" worktree_collapsed)" "true" \
  "negative control: without the collapse function the child never folds"

# 8) lane-pipe legacy mode: with LANE_PIPE_CONFIG in the environment the rail never folds
#    the tree (the pipe's own closeout owns it); reason caller_keeps, files stay.
new_repo lanepipe no
printf 'lane-pipe env\n' > "$TEST_TMP/lane-pipe.env"
lanepipe_rc=0
OUT="$(cd "$SBX" && env LANE_PIPE_CONFIG="$TEST_TMP/lane-pipe.env" "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)" || lanepipe_rc=$?
J="$(last_json "$OUT")"; EXIT="$lanepipe_rc"
assert_eq "$EXIT" 0 "lane-pipe dispatch succeeds: $OUT"
wt_lp="$(jget "$J" worktree)"
assert_eq "$(jget "$J" worktree_collapsed)" "false" "lane-pipe mode does not collapse"
assert_eq "$(jget "$J" worktree_collapse_reason)" "caller_keeps" "lane-pipe mode records caller_keeps"
assert_eq "$([ -f "$wt_lp/root.txt" ] && echo present || echo absent)" "present" "lane-pipe tree keeps its files"

# 9) a verify_failed dispatch (exit 3, status unchanged) collapses its own tree too; the
#    uncommitted edits the failing verify left behind are saved first (--save-dirty) and
#    survive a collapse/expand round trip byte-identically. The failing command is red only
#    on the tip (prompt-copy.txt exists only there) — a base-red command now classifies
#    verify_inconclusive instead of verify_failed.
new_repo vf no
vf_rc=0
OUT="$(cd "$SBX" && "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture \
  --verify-cmd 'if test -f prompt-copy.txt; then printf modified >> data/tracked.txt; printf untracked-dirt > verify-dirt.txt; exit 1; fi; exit 0' 2>&1)" || vf_rc=$?
J="$(last_json "$OUT")"; EXIT="$vf_rc"
assert_eq "$EXIT" 3 "verify_failed dispatch exits 3: $OUT"
assert_eq "$(jget "$J" status)" "verify_failed" "status stays verify_failed"
assert_eq "$(jget "$J" worktree_collapsed)" "true" "verify_failed tree collapses"
assert_eq "$(jget "$J" worktree_collapse_reason)" "collapsed" "verify_failed collapse reason"
wt_vf="$(jget "$J" worktree)"
dirty_dir="$(jget "$J" worktree_collapse_dirty_saved)"
assert_contains "$dirty_dir" "ap-collapse-dirty" "result records the dirty_saved path"
assert_eq "$([ -d "$dirty_dir" ] && echo yes || echo no)" "yes" "dirty save dir exists"
assert_neq "$(wc -c < "$dirty_dir/tracked.patch" 2>/dev/null)" "0" "tracked.patch carries the modification"
assert_contains "$(node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(f.files.map(x=>Buffer.from(x.p,"base64").toString()).join("\n"))' "$dirty_dir/untracked.json" 2>/dev/null)" \
  "verify-dirt.txt" "untracked.json lists the untracked dirt"
manifest_vf="$AUTOPILOT_DISPATCH_RUNS_DIR/$(jget "$J" run_id).manifest.json"
assert_eq "$(jget "$(cat "$manifest_vf" 2>/dev/null)" worktree_collapse_dirty_saved)" "$dirty_dir" \
  "manifest records the dirty_saved path"
marker_vf="$(git -C "$wt_vf" rev-parse --absolute-git-dir)/ap-collapse.json"
assert_eq "$(node -e 'try{const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(o.state+"/"+(o.dirty?"dirty":"clean"))}catch{}' "$marker_vf")" \
  "collapsed/dirty" "collapse marker flags the dirty fold"
node "$COLLAPSE_CLI" expand "$wt_vf" >/dev/null
assert_eq "$(git -C "$wt_vf" status --porcelain)" " M data/tracked.txt
?? verify-dirt.txt" "expand restores the exact dirty state"
assert_contains "$(git -C "$wt_vf" diff)" "+modified" "the tracked edit survives the round trip"
assert_eq "$(cat "$wt_vf/verify-dirt.txt" 2>/dev/null)" "untracked-dirt" "the untracked file survives"
assert_contains "$(cat "$wt_vf/data/tracked.txt")" "modified" "the tracked content survives"
assert_eq "$([ -d "$dirty_dir" ] && echo yes || echo no)" "yes" "ap-collapse-dirty kept after expand"

# 10) a target_precommit_failed dispatch (exit 1) collapses too; the tree was committed
#     clean, so expand brings the plain files back.
new_repo precommit no
printf '#!/usr/bin/env bash\nexit 1\n' > "$SBX/.git/hooks/pre-commit"
chmod +x "$SBX/.git/hooks/pre-commit"
run_case
assert_eq "$EXIT" 1 "target_precommit_failed dispatch exits 1: $OUT"
assert_eq "$(jget "$J" status)" "target_precommit_failed" "status stays target_precommit_failed"
assert_eq "$(jget "$J" worktree_collapsed)" "true" "target_precommit_failed tree collapses"
assert_eq "$(jget "$J" worktree_collapse_reason)" "collapsed" "target_precommit_failed collapse reason"
wt_pc="$(jget "$J" worktree)"
assert_eq "$([ -f "$wt_pc/root.txt" ] && echo present || echo absent)" "absent" "precommit-failed tree folded"
node "$COLLAPSE_CLI" expand "$wt_pc" >/dev/null
assert_eq "$([ -f "$wt_pc/root.txt" ] && echo present || echo absent)" "present" "expand restores the folded tree"
assert_eq "$(clean_verdict "$wt_pc")" "" "expanded precommit tree reads clean"

# 11) a tree another run brought in (--reuse-worktree) is never folded by this run:
#     verify_failed on the reuse round records not_own_worktree and keeps the files.
new_repo ownwt no
reuse_rc=0
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID=collapse-root "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture \
  --keep-worktree "${RET_ARGS[@]}" --verify-cmd 'test ! -f prompt-copy.txt' 2>&1)" || reuse_rc=$?
J="$(last_json "$OUT")"; EXIT="$reuse_rc"
assert_eq "$EXIT" 3 "own-tree verify_failed round 1 exits 3: $OUT"
assert_eq "$(jget "$J" worktree_collapse_reason)" "caller_keeps" "round 1 keeps the tree for the lease"
wt_own="$(jget "$J" worktree)"
touch "$TEST_TMP/round2.flag"
reuse_rc=0
OUT="$(cd "$SBX" && env TMPDIR="$HOME_TMP" AUTOPILOT_DISPATCH_RUNS_DIR="$HOME_TMP/runs" AUTOPILOT_FAST_ROOT="$HOME_TMP/fast" ENGINE_CAPABILITY_DIR="$HOME_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$HOME_TMP/session" AUTOPILOT_WORKTREE_ROOT_RUN_ID=collapse-root "$SCRIPT" --branch fix/collapse-test --base "$(jget "$J" commit)" --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture \
  --keep-worktree "${RET_ARGS[@]}" --verify-cmd 'test ! -f reuse-round2.txt' \
  --reuse-worktree "$wt_own" --expected-worktree-instance "$(wt_instance_sha "$wt_own")" 2>&1)" || reuse_rc=$?
J="$(last_json "$OUT")"; EXIT="$reuse_rc"
rm -f "$TEST_TMP/round2.flag"
assert_eq "$EXIT" 3 "reused-tree verify round 2 exits 3: $OUT"
assert_eq "$(jget "$J" status)" "verify_failed" "round 2 status is verify_failed"
assert_eq "$(jget "$J" worktree_collapsed)" "false" "reused tree is not collapsed"
assert_eq "$(jget "$J" worktree_collapse_reason)" "not_own_worktree" "reused tree records not_own_worktree"
assert_eq "$([ -f "$wt_own/root.txt" ] && echo present || echo absent)" "present" "reused tree keeps its files"

# 12) a tree something live is using is never folded: the lifetime lock probe fails
#     closed (the verify command replaces the lock file with a directory) and the tree
#     stays expanded with reason live.
new_repo live no
cat > "$TEST_TMP/lock-to-dir.sh" <<'EOF'
#!/usr/bin/env bash
# Red only on the tip (prompt-copy.txt exists only there): the base run exits 0, so the
# run classifies verify_failed, not verify_env_error / verify_inconclusive.
if test -f prompt-copy.txt; then
  node -e 'const fs=require("fs");fs.unlinkSync(".autopilot-worktree.lock");fs.mkdirSync(".autopilot-worktree.lock")'
  exit 1
fi
exit 0
EOF
chmod +x "$TEST_TMP/lock-to-dir.sh"
live_rc=0
OUT="$(cd "$SBX" && "$SCRIPT" --branch fix/collapse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture \
  --verify-cmd "$TEST_TMP/lock-to-dir.sh" 2>&1)" || live_rc=$?
J="$(last_json "$OUT")"; EXIT="$live_rc"
assert_eq "$EXIT" 3 "live-tree verify_failed dispatch exits 3: $OUT"
wt_lv="$(jget "$J" worktree)"
assert_eq "$(jget "$J" worktree_collapsed)" "false" "live tree is not collapsed"
assert_eq "$(jget "$J" worktree_collapse_reason)" "live" "live tree records reason live"
assert_eq "$([ -f "$wt_lv/root.txt" ] && echo present || echo absent)" "present" "live tree keeps its files"

finalize_test
