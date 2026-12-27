#!/usr/bin/env bash
# Exercise the closeout build-output cleaner through the real dispatcher using a
# disposable agy runner: a KEPT worktree comes back with its re-creatable build
# output stripped and the result JSON carrying artifacts_cleaned (one record line:
# time, run_id, the removed directory paths, freed bytes, kept reasons), on both a
# committed dispatch and a failing one; the R1 ledger-detached child carries
# clean_worktree_artifacts across the declare -f boundary (positive: the field
# is set and the target is gone; negative control: the function dropped from the
# serialized state and the target survives with the field null).
# Assertions put actual first.
# The in-use leg is hermetic: the cleaner's process scan is pointed at a benign fake proc
# root (one harmless readable process) through the module's test seam
# (AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 + AUTOPILOT_TEST_PROC_ROOT), so a transient
# unreadable process on a busy host cannot fail closed to "keep" and flip a removal
# expectation. The env is exported, so the R1 detached child inherits it too.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/.tmp/dispatch-artifacts-test-tmp"
export TMPDIR="$ROOT/.tmp/dispatch-artifacts-test-tmp"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL 2>/dev/null || true
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0
# The closer is opt-in (unset = nothing cleaned): the test host enables it for every
# case, and the env crosses into the R1 detached child, which inherits it.
export AUTOPILOT_WORKTREE_ARTIFACTS_CLEAN=1
# Benign fake proc root (one readable, harmless process — the shape safe-delete's own
# suite uses): zero processes using anything. An EMPTY root would not be quiet:
# safe-delete reports it unknown (EMPTY_PROC) and fails closed to "keep".
BENIGN_PROC="$TEST_TMP/benign-proc"
mkdir -p "$BENIGN_PROC/1" "$BENIGN_PROC/self"
printf '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n' > "$BENIGN_PROC/self/mountinfo"
printf 'node\0benign\0' > "$BENIGN_PROC/1/cmdline"
ln -s / "$BENIGN_PROC/1/cwd"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 AUTOPILOT_TEST_PROC_ROOT="$BENIGN_PROC"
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
# A re-creatable build output at the worktree root: the closed-list name, a
# build-tool marker, and payload (nested dir for freed-byte mass).
mkdir -p target/deps
printf '# see https://cachedir.org\n' > target/CACHEDIR.TAG
printf 'x%.0s' $(seq 1 5000) > target/deps/big.o
printf 'artifact\n' > target/deps/extra.o
node -e 'process.stdout.write(JSON.stringify({conversation_id:"artifacts-fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{input_tokens:10,output_tokens:5,total_tokens:15}}))'
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
PROMPT="$TEST_TMP/brief"
printf 'build the tree\n' > "$PROMPT"
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{try{const x=JSON.parse(s)[process.argv[1]];process.stdout.write(x==null?"":typeof x==="object"?JSON.stringify(x):String(x))}catch{}})' "$2"; }
no_command_not_found() { # <out>: a run must never degrade to command not found
  case "$1" in
    *"command not found"*) return 1 ;;
    *) return 0 ;;
  esac
}
# The module's own verdict on a surviving target, for the failure message. It takes the
# worktree AND this run's id: the module's record gate is always on, so the diagnostic must
# carry --run-id and the run's manifest (derived from the id, as write_manifest names it) or
# it would report not_this_run instead of the real keep reason.
kept_reasons() {
  local wt="$1" rid="$2"
  local rec="$AUTOPILOT_DISPATCH_RUNS_DIR/$(printf '%s' "$rid" | tr -c 'A-Za-z0-9._-' '-').manifest.json"
  TMPDIR="$TEST_TMP" node "$REPO_ROOT/scripts/lib/worktree-artifacts.js" clean "$wt" --dry-run --run-id "$rid" --record "$rec" 2>&1 | \
    node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);process.stdout.write((o.kept||[]).map(k=>k.path+"="+k.reason).join(" "))}catch{process.stdout.write("unparseable")}})'
}
new_repo() {
  SBX="$TEST_TMP/$1"; mkdir -p "$SBX/data" "$SBX/.claude"
  git -C "$SBX" init -q -b develop
  git -C "$SBX" config user.name Test
  git -C "$SBX" config user.email artifacts-test
  printf 'large data\n' > "$SBX/data/tracked.txt"
  printf 'root file\n' > "$SBX/root.txt"
  printf 'target/\n' > "$SBX/.gitignore"
  git -C "$SBX" add -A
  git -C "$SBX" commit -qm base
}
# --no-verify-tip --no-verify-reason test-stub-scores-own-output is refused together with --verify-cmd, so the failing case
# runs without it; the success and detached cases pass the flag as an arg.
run_case() {
  local rc=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch fix/artifacts-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture "$@" 2>&1)" || rc=$?
  EXIT="$rc"; J="$(last_json "$OUT")"
}
# --keep-worktree validates the full retention tuple everywhere it appears.
RET_ARGS=(--retain-owner artifacts-root --retain-reason fixture --retain-until "$(($(date +%s) + 7200))")

# 1) a committed dispatch on a KEPT worktree strips the build output: the stub's
#    target is gone, every other file is present, and the result JSON carries
#    artifacts_cleaned with the removal counted.
new_repo plain no
run_case --keep-worktree "${RET_ARGS[@]}" --no-verify-tip --no-verify-reason test-stub-scores-own-output
assert_eq "$EXIT" 0 "committed dispatch succeeds: $OUT"
no_command_not_found "$OUT" || fail "run hit a command not found: $OUT"
assert_neq "$(jget "$J" commit)" "" "case 1 reports a commit"
wt1="$(jget "$J" worktree)"
assert_neq "$wt1" "" "case 1 reports a worktree"
assert_eq "$([ -d "$wt1/target" ] && echo present || echo absent)" "absent" "the build output is stripped from the kept worktree (kept reasons: $(kept_reasons "$wt1" "$(jget "$J" run_id)"))"
assert_eq "$([ -f "$wt1/root.txt" ] && echo present || echo absent)" "present" "tracked files stay in the kept worktree"
assert_eq "$([ -f "$wt1/data/tracked.txt" ] && echo present || echo absent)" "present" "other data stays in the kept worktree"
assert_eq "$([ -f "$wt1/prompt-copy.txt" ] && echo present || echo absent)" "present" "the stub's own output stays in the kept worktree"
ac1="$(jget "$J" artifacts_cleaned)"
assert_neq "$ac1" "" "the result JSON carries artifacts_cleaned"
assert_contains "$(jget "$ac1" removed)" "/target" "artifacts_cleaned names the one removed directory"
assert_eq "$(jget "$ac1" kept)" "[]" "artifacts_cleaned keeps no directory"
assert_neq "$(jget "$ac1" freed_bytes)" "" "artifacts_cleaned reports the freed bytes"
assert_neq "$(jget "$ac1" ms)" "" "artifacts_cleaned reports the elapsed time"
assert_neq "$(jget "$ac1" at)" "" "artifacts_cleaned records the closeout time"
assert_eq "$(jget "$ac1" run_id)" "$(jget "$J" run_id)" "artifacts_cleaned records this run's id"

# 2) a failing dispatch (verify_failed, exit 3) on a KEPT worktree strips it too —
#    every closeout status reaches the cleaner, not only success. The failing command is
#    red only on the tip (prompt-copy.txt exists only there): a base-red command now
#    classifies verify_inconclusive instead of verify_failed.
new_repo fail no
run_case --keep-worktree "${RET_ARGS[@]}" --verify-cmd 'test ! -f prompt-copy.txt'
assert_eq "$EXIT" 3 "verify_failed dispatch exits 3: $OUT"
assert_eq "$(jget "$J" status)" "verify_failed" "status stays verify_failed"
no_command_not_found "$OUT" || fail "fail-mode run hit a command not found: $OUT"
wt2="$(jget "$J" worktree)"
assert_neq "$wt2" "" "case 2 reports a worktree"
assert_eq "$([ -d "$wt2/target" ] && echo present || echo absent)" "absent" "the build output is stripped after a failed dispatch too (kept reasons: $(kept_reasons "$wt2" "$(jget "$J" run_id)"))"
assert_eq "$([ -f "$wt2/root.txt" ] && echo present || echo absent)" "present" "tracked files stay after a failed dispatch too"
ac2="$(jget "$J" artifacts_cleaned)"
assert_contains "$(jget "$ac2" removed)" "/target" "the failed run's result JSON names the removal"
assert_eq "$(jget "$ac2" kept)" "[]" "the failed run's result JSON keeps no directory"

# 3) positive detached: an R1 ledger dispatch (the detached child owns the
#    closeout) strips the output too — clean_worktree_artifacts rides the
#    declare -f boundary and the field is set in the child's result.
new_repo detno no
LEDGER3="$TEST_TMP/ledger3.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER3" >/dev/null
run_case --no-verify-tip --no-verify-reason test-stub-scores-own-output --ledger "$LEDGER3" --run-id artifacts-detach --stage impl
assert_eq "$EXIT" 0 "ledger-detached dispatch succeeds: $OUT"
no_command_not_found "$OUT" || fail "detached run hit a command not found: $OUT"
wt3="$(jget "$J" worktree)"
assert_neq "$wt3" "" "case 3 reports a worktree"
assert_eq "$([ -d "$wt3/target" ] && echo present || echo absent)" "absent" "the detached child stripped the build output (kept reasons: $(kept_reasons "$wt3" "$(jget "$J" run_id)"))"
ac3="$(jget "$J" artifacts_cleaned)"
assert_contains "$(jget "$ac3" removed)" "/target" "the detached child's result JSON names the removal"
assert_eq "$(jget "$ac3" kept)" "[]" "the detached child's result JSON keeps no directory"

# 4) negative control: with clean_worktree_artifacts dropped from the serialized
#    state the detached child can never clean — the dispatch still succeeds
#    (fail-soft), the target survives the collapse (ignored files stay on disk)
#    and the field stays null. Proves case 3 depends on the function crossing.
AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
AUTOPILOT_TEST_DETACH_DROP_FUNC=clean_worktree_artifacts
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS AUTOPILOT_TEST_DETACH_DROP_FUNC
new_repo dropped no
LEDGER4="$TEST_TMP/ledger4.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER4" >/dev/null
run_case --no-verify-tip --no-verify-reason test-stub-scores-own-output --ledger "$LEDGER4" --run-id artifacts-drop --stage impl
unset AUTOPILOT_TEST_ALLOW_HETERO_SEAMS AUTOPILOT_TEST_DETACH_DROP_FUNC
assert_eq "$EXIT" 0 "dropped-function dispatch still succeeds: $OUT"
wt4="$(jget "$J" worktree)"
assert_neq "$wt4" "" "case 4 reports a worktree"
assert_eq "$([ -d "$wt4/target" ] && echo present || echo absent)" "present" "without the function the build output survives"
assert_contains "$(printf '%s' "$J" | tr -d '[:space:]')" '"artifacts_cleaned":null' "without the function the field is explicit null"

# 5) a keep that names its keeping processes: the record line keeps procs (pid and comm)
#    next to the kept reason — a proc_cwd_unreadable keep without the process list would
#    leave the operator no way to see which process must be asked to move. The fake root
#    holds one own-uid process with an unreadable fd list AND an unreadable cwd (never a
#    PM-approved system name), so the keep is deterministic: the target survives and the
#    module names the process.
UNREAD_PROC="$TEST_TMP/unread-proc"
UID_N="$(id -u)"
mkdir -p "$UNREAD_PROC/7777" "$UNREAD_PROC/self"
printf '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n' > "$UNREAD_PROC/self/mountinfo"
printf 'btime %s\n' "$(date +%s)" > "$UNREAD_PROC/stat"
printf '7777 (bash) S 1 7777 7777 0 -1 4194304 0 0 0 0 0 0 0 20 0 1 0 123456 1000 10 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n' > "$UNREAD_PROC/7777/stat"
printf 'Uid:\t%s\t%s\t0\t0\nGid:\t0\t0\t0\t0\n' "$UID_N" "$UID_N" > "$UNREAD_PROC/7777/status"
printf 'bash\n' > "$UNREAD_PROC/7777/comm"
printf 'EACCES' > "$UNREAD_PROC/7777/fd.err"
printf 'EACCES' > "$UNREAD_PROC/7777/cwd.err"
# Case 4 unset the seam switch for its negative control: re-arm it, or the module
# scans the live host /proc and the keep below becomes host-dependent.
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 AUTOPILOT_TEST_PROC_ROOT="$UNREAD_PROC"
new_repo keeper no
run_case --keep-worktree "${RET_ARGS[@]}" --no-verify-tip --no-verify-reason test-stub-scores-own-output
assert_eq "$EXIT" 0 "kept-process dispatch succeeds: $OUT"
no_command_not_found "$OUT" || fail "keeper run hit a command not found: $OUT"
wt5="$(jget "$J" worktree)"
assert_neq "$wt5" "" "case 5 reports a worktree"
assert_eq "$([ -d "$wt5/target" ] && echo present || echo absent)" "present" "an own process with an unreadable cwd keeps the target"
ac5="$(jget "$J" artifacts_cleaned)"
assert_neq "$ac5" "" "case 5's result JSON carries artifacts_cleaned"
assert_eq "$(jget "$ac5" removed)" "[]" "the kept run removes nothing"
assert_contains "$(jget "$ac5" kept)" '"reason":"proc_cwd_unreadable"' "the kept reason is recorded"
assert_contains "$(jget "$ac5" kept)" '"procs":[{"pid":7777,"comm":"bash"}]' "the keeping process is recorded by pid and comm"

finalize_test
