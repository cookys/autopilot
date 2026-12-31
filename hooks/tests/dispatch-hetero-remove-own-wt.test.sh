#!/usr/bin/env bash
# Exercise the worktree collapse/expand rail through the real dispatcher using a disposable
# agy runner (Fleet-Task 01MAEFWF7YH3SYDDV7XKWK91DG). Assertions put actual first.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/.tmp/dispatch-remove-test-tmp"
export TMPDIR="$ROOT/.tmp/dispatch-remove-test-tmp"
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

new_repo success no
run_case
wt="$(jget "$J" worktree)"
ref="$(jget "$J" worktree_archive_ref)"
commit="$(jget "$J" worktree_archive_commit)"
assert_eq "$(jget "$J" worktree_removed)" true "success reports removal: $OUT"
assert_eq "$([ -d "$wt" ] && echo yes || echo no)" no "success removes worktree"
assert_eq "$(git -C "$SBX" rev-parse "$ref" 2>/dev/null)" "$commit" "archive ref resolves"
assert_neq "$(git -C "$SBX" rev-parse refs/heads/fix/collapse-test 2>/dev/null)" "" "branch remains"

cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf 'recoverable\n' > recovery.txt
exit 1
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
new_repo failure no
run_case
wt="$(jget "$J" worktree)"; commit="$(jget "$J" worktree_archive_commit)"
assert_eq "$([ -d "$wt" ] && echo yes || echo no)" no "failed run removes tree: $OUT"
assert_eq "$(git -C "$SBX" show "$commit:recovery.txt" 2>/dev/null)" recoverable "failed run archives changes"

cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf 'recoverable\n' > recovery.txt
sleep 120
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
new_repo timeout no
run_case --timeout 2s --hard-timeout 3s
wt="$(jget "$J" worktree)"; commit="$(jget "$J" worktree_archive_commit)"
assert_eq "$([ -d "$wt" ] && echo yes || echo no)" no "timed out run removes tree"
assert_eq "$(git -C "$SBX" show "$commit:recovery.txt" 2>/dev/null)" recoverable "timeout archives changes"

# Keep and reuse preserve the caller-owned tree.
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf 'edit\n' > edit.txt
node -e 'process.stdout.write(JSON.stringify({conversation_id:"fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{input_tokens:10,output_tokens:5,total_tokens:15}}))'
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
new_repo keep no
export AUTOPILOT_WORKTREE_ROOT_RUN_ID=collapse-root
retain=(--keep-worktree --retain-owner collapse-root --retain-reason fixture --retain-until "$(($(date +%s) + 7200))")
run_case "${retain[@]}"
wt="$(jget "$J" worktree)"; base="$(jget "$J" commit)"
assert_eq "$([ -d "$wt" ] && echo yes || echo no)" yes "keep preserves tree"
instance="$(node - "$wt" <<'NODE'
const fs=require('fs'),p=require('path'),c=require('crypto');const w=p.resolve(process.argv[2]),s=fs.statSync(w,{bigint:true});process.stdout.write(c.createHash('sha256').update(JSON.stringify({birthtime_ns:s.birthtimeNs.toString(),device:s.dev.toString(),inode:s.ino.toString(),schema:1,worktree:w})).digest('hex'));
NODE
)"
run_case --base "$base" "${retain[@]}" --reuse-worktree "$wt" --expected-worktree-instance "$instance"
assert_eq "$([ -d "$wt" ] && echo yes || echo no)" yes "reuse preserves tree"
unset AUTOPILOT_WORKTREE_ROOT_RUN_ID

# Keep the first dispatch inline so killing its session kills the owner process.
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf 'recoverable\n' > recovery.txt
mkdir -p "$(dirname "$0")/ready"
printf '%s\n' "$PWD" > "$(dirname "$0")/ready/path"
printf '%s\n' "$$" > "$(dirname "$0")/ready/worker"
sleep 120
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
new_repo interrupted no
export READY_DIR="$TEST_TMP/ready"
mkdir -p "$READY_DIR"
(cd "$SBX" && exec setsid env DISPATCH_DETACH=0 "$SCRIPT" --branch fix/first --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output > "$READY_DIR/first.log" 2>&1) &
first_pid=$!
for _ in $(seq 1 200); do [ -s "$READY_DIR/path" ] && break; sleep .1; done
first_wt="$(cat "$READY_DIR/path" 2>/dev/null || true)"
assert_neq "$first_wt" "" "first dispatch reached engine"
first_gitdir="$(git -C "$first_wt" rev-parse --path-format=absolute --git-dir 2>/dev/null || true)"
first_id="$(cat "$first_gitdir/autopilot-inflight" 2>/dev/null || true)"
# A concurrent dispatch must leave the live tree alone.
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf 'second\n' > second.txt
node -e 'process.stdout.write(JSON.stringify({conversation_id:"fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{input_tokens:10,output_tokens:5,total_tokens:15}}))'
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
run_case
assert_eq "$([ -d "$first_wt" ] && echo yes || echo no)" yes "live dispatch is not reaped"
kill -9 -- "-$first_pid" 2>/dev/null || true
worker_pid="$(cat "$READY_DIR/worker" 2>/dev/null || true)"
worker_pgid="$(ps -o pgid= -p "$worker_pid" 2>/dev/null | tr -d ' ')"
[ -z "$worker_pgid" ] || kill -9 -- "-$worker_pgid" 2>/dev/null || true
wait "$first_pid" 2>/dev/null || true
# A new branch avoids the previous dispatch's retained branch.
OUT="$(cd "$SBX" && "$SCRIPT" --branch fix/recovery --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output 2>&1)" || true
assert_eq "$([ -d "$first_wt" ] && echo yes || echo no)" no "interrupted dispatch is reaped"
assert_eq "$(no_command_not_found "$OUT" && echo clean || echo broken)" clean "the startup inflight sweep has every helper it calls"
assert_eq "$(git -C "$SBX" show "refs/archive/dispatch/$first_id:recovery.txt" 2>/dev/null)" recoverable "interrupted changes are archived"

finalize_test
