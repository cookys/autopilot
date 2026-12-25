#!/usr/bin/env bash
# fast-gate: full-only (14-day gate review: end-to-end dispatch runs, no red record; runs in post-merge-suite only)
# suite-timeout-secs: 420
# dispatch-hetero-target-release.test.sh — the once-per-dispatch target-release sweep
# (Fleet-Task 01MAEFWF7YH3SYDDV7XKWK91DG).
#
# When the dispatch's own worktree carries a deploy/target-release.sh (shipped by THAT
# repo, never this one), the rail runs it once at closeout as
# `deploy/target-release.sh --worktree <full real path>` so it reaps compiled build
# output. All cases here are sandboxed: a throwaway git repo, a fake grok engine, and a
# fake target-release.sh that appends its --worktree argument to a count file and prints
# the contract JSON line ({"tool":"target-release","path":...,"result":...,"reason":...,
# "bytes":...}) as its last stdout line.
#
#   (1) inline success            — called exactly once with the full worktree path, exit 0
#   (2) inline engine failure     — still exactly once, exit 1 (same as without the tool)
#   (3) detached success          — the CHILD (the real closer) makes the one call, exit 0
#   (4) detached parent TERM      — the child still lands the result and makes the one call
#   (5) no tool                   — not called; the record carries no error
#   (6) stuck tool                — timeout seam shortens 60s; dispatch finishes in time,
#                                   exit unchanged, record is result=error reason=timeout
#   (7) engine modified the tool  — not run, reason modified (base-commit hash guard)
#   (8) tool links outside        — not run (realpath must stay under the worktree)
#   (9) negative control A        — mutant copy with the cleanup() call removed: (1) goes red
#  (10) negative control B        — mutant copy with the content check removed: (7) goes red
#  (11) closeout reached before the runner-tree check is defined — kept/not_ready, no noise
#
# The dispatches are independent (own repo, runs dir, count file) and run in the background
# together: each one is fork-heavy and takes tens of seconds on a busy host. Assertions stay
# in the main shell, after the wait.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh): the
# suite must not create the shipped per-uid default under a shared /tmp.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: the rail's Fleet-Task probe reads $FLEET_BIN; a real host binary would
# answer not_found for the fixture ids and every dispatch would die precondition_failed.
FLEET_STUB="$TEST_TMP/fleet-open"
printf '#!/usr/bin/env bash\nprintf '"'"'{"status":"open"}\\n'"'"'\nexit 0\n' > "$FLEET_STUB"; chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"
# The deny sandbox cannot nest inside this suite's own sandbox (same pin as the sibling
# dispatch suites); worker isolation is not the subject of this test.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

# --- fake target-release tool variants (all print the contract JSON line last) ---
TOOL_OK="$TEST_TMP/tool-ok.sh"
cat > "$TOOL_OK" <<'EOF'
#!/usr/bin/env bash
wt=""
while [ $# -gt 0 ]; do case "$1" in --worktree) wt="${2:-}"; shift 2 ;; *) shift ;; esac; done
echo "$wt" >> "${TR_TEST_COUNT_FILE:?TR_TEST_COUNT_FILE unset}"
printf '{"tool":"target-release","path":"%s","result":"removed","reason":"ok","bytes":4}\n' "$wt"
EOF
TOOL_STUCK="$TEST_TMP/tool-stuck.sh"
cat > "$TOOL_STUCK" <<'EOF'
#!/usr/bin/env bash
sleep 30
echo "never" >> "${TR_TEST_COUNT_FILE:?TR_TEST_COUNT_FILE unset}"
printf '{"tool":"target-release","path":"x","result":"kept","reason":"ok","bytes":0}\n'
EOF
TOOL_OUTSIDE="$TEST_TMP/tool-outside.sh"
cat > "$TOOL_OUTSIDE" <<'EOF'
#!/usr/bin/env bash
echo "outside" >> "${TR_TEST_COUNT_FILE:?TR_TEST_COUNT_FILE unset}"
printf '{"tool":"target-release","path":"x","result":"removed","reason":"ok","bytes":0}\n'
EOF

# --- fake grok engine stubs (the same response shape the live grok runner parses) ---
mk_stub() { # <path> <body-lines...>  → executable stub that prints the grok response last
  local path="$1"; shift
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\n'
    printf '%s\n' "$@"
    printf "node -e 'process.stdout.write(JSON.stringify({text:\"done\",stopReason:\"EndTurn\"})+\"\\\\n\")'\n"
    printf 'exit 0\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}
STUB_OK="$(mk_stub "$TEST_TMP/grok-ok" 'echo feature > feature.txt' 'mkdir -p target; echo o > target/x.o')"
# the failing stub still emits a valid response (a parsed response + non-zero exit is the
# rail's "clean commit but exited non-zero" failure, not an engine_unavailable refusal)
STUB_FAIL="$TEST_TMP/grok-fail"
cat > "$STUB_FAIL" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi
echo feature > feature.txt
node -e 'process.stdout.write(JSON.stringify({text:"done",stopReason:"EndTurn"})+"\n")'
exit 1
EOF
chmod +x "$STUB_FAIL"
STUB_MODIFY="$(mk_stub "$TEST_TMP/grok-modify" 'echo feature > feature.txt' 'echo "# tampered by the engine" >> deploy/target-release.sh')"
STUB_SLOW="$(mk_stub "$TEST_TMP/grok-slow" 'sleep 5' 'echo ok > ok.txt')"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"; }
manifest_get() { # <runs-dir> <dotted-key>
  local mf; mf="$(ls "$1"/*.manifest.json 2>/dev/null | head -n 1)"
  [ -n "$mf" ] || { echo "manifest_get: no manifest in $1" >&2; return 1; }
  node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$mf" "$2"
}

# setup_repo <dir> <tool-path|-> — fresh sandbox repo on develop; the base commit carries
# the fake tool (so its worktree copy passes the base-commit hash guard) unless tool is "-".
setup_repo() {
  local dir="$1" tool="$2"
  mkdir -p "$dir"
  git -C "$dir" init -q -b develop
  git -C "$dir" config user.email t@t; git -C "$dir" config user.name t
  if [ "$tool" != "-" ]; then
    mkdir -p "$dir/deploy"
    cp "$tool" "$dir/deploy/target-release.sh"
    chmod +x "$dir/deploy/target-release.sh"
  fi
  echo base > "$dir/base.txt"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m base
}

PROMPT="$TEST_TMP/prompt.txt"; printf 'add a file\n' > "$PROMPT"

# run_inline <script> <repo> <wtp> <stub> <runs> <count> <branch> [extra-flags...]
# One inline (DISPATCH_DETACH=0) dispatch. The wrapper's stdout (ending in the result
# JSON) is the function's stdout; its exit code is the function's exit code. The count
# file is handed to the fake tool through TR_TEST_COUNT_FILE (inherited env, like the
# real dispatcher's environment).
run_inline() {
  local script="$1" repo="$2" wtp="$3" stub="$4" runs="$5" count="$6" branch="$7"
  shift 7
  mkdir -p "$runs" "$wtp"
  rm -f "$count"
  (cd "$repo" && \
    TR_TEST_COUNT_FILE="$count" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
    --grok-bin "$stub" --worktree-parent "$wtp" --context-window off \
    --branch "$branch" --prompt-file "$PROMPT" "$@" 2>"$runs/dispatch.stderr")
}

# start <case> <cmd...> — run one dispatch in the background; stdout and rc land in files.
# collect <case> — wait for it, then set OUT / RUN_RC / J.
declare -A CASE_PID=()
start() {
  local c="$1"; shift
  ( "$@" >"$TEST_TMP/$c.out"; echo "$?" >"$TEST_TMP/$c.rc" ) &
  CASE_PID[$c]=$!
}
collect() {
  wait "${CASE_PID[$1]}" 2>/dev/null || true
  OUT="$(cat "$TEST_TMP/$1.out" 2>/dev/null)"
  RUN_RC="$(cat "$TEST_TMP/$1.rc" 2>/dev/null)"
  J="$(last_json "$OUT")"
}

# mutant_tree <dir> — a tree the rail can run from: every repo entry is a link, scripts/
# is a real directory of links, and dispatch-hetero.sh is a real copy to be mutated.
# (A lone copy cannot source scripts/lib and dies early, which would pass (9) vacuously.)
mutant_tree() {
  local dir="$1" e
  mkdir -p "$dir/scripts"
  for e in "$REPO_ROOT"/*; do [ "${e##*/}" = scripts ] || ln -s "$e" "$dir/${e##*/}"; done
  for e in "$REPO_ROOT"/scripts/*; do
    [ "${e##*/}" = dispatch-hetero.sh ] || ln -s "$e" "$dir/scripts/${e##*/}"
  done
  cp "$SCRIPT" "$dir/scripts/dispatch-hetero.sh"; chmod +x "$dir/scripts/dispatch-hetero.sh"
}

# =====================================================================
# (1) inline success: the tool is called exactly once, with the FULL
# worktree path; exit code and result are as without the tool.
# =====================================================================
R1="$TEST_TMP/c1"; setup_repo "$R1/repo" "$TOOL_OK"
C1="$TEST_TMP/c1/count"; RUNS1="$TEST_TMP/c1/runs"; W1="$TEST_TMP/c1/wts"
mkdir -p "$R1"
start c1 run_inline "$SCRIPT" "$R1/repo" "$W1" "$STUB_OK" "$RUNS1" "$C1" feat-ok

# =====================================================================
# (2) inline engine failure: the sweep still runs exactly once; the exit
# code stays the failure's own.
# =====================================================================
R2="$TEST_TMP/c2"; setup_repo "$R2/repo" "$TOOL_OK"
C2="$TEST_TMP/c2/count"; RUNS2="$TEST_TMP/c2/runs"; W2="$TEST_TMP/c2/wts"; mkdir -p "$R2"
start c2 run_inline "$SCRIPT" "$R2/repo" "$W2" "$STUB_FAIL" "$RUNS2" "$C2" feat-fail

# =====================================================================
# (3) detached success: the detached CHILD is the real closer and makes
# the one call; the parent's cleanup must not add a second one.
# =====================================================================
R3="$TEST_TMP/c3"; setup_repo "$R3/repo" "$TOOL_OK"
C3="$TEST_TMP/c3/count"; RUNS3="$TEST_TMP/c3/runs"; W3="$TEST_TMP/c3/wts"; mkdir -p "$R3" "$RUNS3" "$W3"
LEDGER3="$TEST_TMP/c3/ledger.jsonl"; bash "$LEDGER_SH" init --ledger "$LEDGER3" >/dev/null
run_detached3() {
  cd "$R3/repo" || return 1
  DISPATCH_HEARTBEAT_SECS=1 TR_TEST_COUNT_FILE="$C3" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS3" \
  env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
    --grok-bin "$STUB_OK" --worktree-parent "$W3" --context-window off \
    --branch feat/detach --prompt-file "$PROMPT" --ledger "$LEDGER3" --run-id trd3 --stage implement \
    >"$RUNS3/wrapper.out" 2>"$RUNS3/wrapper.err"
}
start c3 run_detached3

# =====================================================================
# (5) no tool in the worktree: not called, and the record carries no
# error (result kept, reason tool_missing).
# =====================================================================
R5="$TEST_TMP/c5"; setup_repo "$R5/repo" "-"
C5="$TEST_TMP/c5/count"; RUNS5="$TEST_TMP/c5/runs"; W5="$TEST_TMP/c5/wts"; mkdir -p "$R5"
start c5 run_inline "$SCRIPT" "$R5/repo" "$W5" "$STUB_OK" "$RUNS5" "$C5" feat-notool

# =====================================================================
# (6) stuck tool: the seam var shortens the 60s timeout (only under
# AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1); the dispatch finishes in time,
# the exit code is unchanged, the record is result=error reason=timeout.
# =====================================================================
R6="$TEST_TMP/c6"; setup_repo "$R6/repo" "$TOOL_STUCK"
C6="$TEST_TMP/c6/count"; RUNS6="$TEST_TMP/c6/runs"; W6="$TEST_TMP/c6/wts"; mkdir -p "$R6"
AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 HETERO_TEST_TARGET_RELEASE_TIMEOUT=1 \
  start c6 run_inline "$SCRIPT" "$R6/repo" "$W6" "$STUB_OK" "$RUNS6" "$C6" feat-stuck

# =====================================================================
# (7) engine modified the tool: on-disk bytes no longer match the base
# commit's copy — not run, reason modified.
# =====================================================================
R7="$TEST_TMP/c7"; setup_repo "$R7/repo" "$TOOL_OK"
C7="$TEST_TMP/c7/count"; RUNS7="$TEST_TMP/c7/runs"; W7="$TEST_TMP/c7/wts"; mkdir -p "$R7"
start c7 run_inline "$SCRIPT" "$R7/repo" "$W7" "$STUB_MODIFY" "$RUNS7" "$C7" feat-modified

# =====================================================================
# (8) the tool is a symlink pointing outside the worktree: not run
# (the real path must stay under the worktree). The link is in the base
# commit: an engine-ADDED symlink is refused earlier by the content gate
# (boundary_rejected, unsafe_commit_content) and would not test this.
# =====================================================================
R8="$TEST_TMP/c8"; setup_repo "$R8/repo" "-"
mkdir -p "$R8/repo/deploy"; ln -s "$TOOL_OUTSIDE" "$R8/repo/deploy/target-release.sh"; chmod +x "$TOOL_OUTSIDE"
git -C "$R8/repo" add -A; git -C "$R8/repo" commit -q -m link
C8="$TEST_TMP/c8/count"; RUNS8="$TEST_TMP/c8/runs"; W8="$TEST_TMP/c8/wts"; mkdir -p "$R8"
start c8 run_inline "$SCRIPT" "$R8/repo" "$W8" "$STUB_OK" "$RUNS8" "$C8" feat-symlink

# =====================================================================
# (9) negative control A: mutant copy with the cleanup() call removed.
# Case (1)'s flow must then go red: the tool is never called.
# =====================================================================
mutant_tree "$TEST_TMP/mutant-a"; MUT_A="$TEST_TMP/mutant-a/scripts/dispatch-hetero.sh"
node -e '
const fs = require("fs");
const f = process.argv[1];
const s = fs.readFileSync(f, "utf8");
const i = s.indexOf("  target_release_step || true");
if (i < 0) { console.error("mutant A: call site not found"); process.exit(1); }
fs.writeFileSync(f, s.slice(0, i) + s.slice(i).replace("  target_release_step || true\n", ""));
' "$MUT_A" || fail "(9) mutant A was not produced"
R9="$TEST_TMP/c9"; setup_repo "$R9/repo" "$TOOL_OK"
C9="$TEST_TMP/c9/count"; RUNS9="$TEST_TMP/c9/runs"; W9="$TEST_TMP/c9/wts"; mkdir -p "$R9"
start c9 run_inline "$MUT_A" "$R9/repo" "$W9" "$STUB_OK" "$RUNS9" "$C9" feat-negcall

# =====================================================================
# (10) negative control B: mutant copy with the base-commit content
# check removed. Case (7)'s flow must then go red: the modified tool
# runs anyway.
# =====================================================================
mutant_tree "$TEST_TMP/mutant-b"; MUT_B="$TEST_TMP/mutant-b/scripts/dispatch-hetero.sh"
node -e '
const fs = require("fs");
const f = process.argv[1];
let s = fs.readFileSync(f, "utf8");
const block = [
  "  if [ -z \"$file_hash\" ] || [ -z \"$base_hash\" ] || [ \"$file_hash\" != \"$base_hash\" ]; then",
  "    _target_release_record kept modified \"$wt_real\"; return 0",
  "  fi",
].join("\n");
if (!s.includes(block)) { console.error("mutant B: content-check block not found"); process.exit(1); }
s = s.replace(block, "  : # content check removed by negative control B");
fs.writeFileSync(f, s);
' "$MUT_B" || fail "(10) mutant B was not produced"
R10="$TEST_TMP/c10"; setup_repo "$R10/repo" "$TOOL_OK"
C10="$TEST_TMP/c10/count"; RUNS10="$TEST_TMP/c10/runs"; W10="$TEST_TMP/c10/wts"; mkdir -p "$R10"
start c10 run_inline "$MUT_B" "$R10/repo" "$W10" "$STUB_MODIFY" "$RUNS10" "$C10" feat-negcheck

# =====================================================================
# (4) detached mode, parent SIGTERM: the child survives, lands the
# result, and makes the one call (the interrupted parent does not).
# =====================================================================
R4="$TEST_TMP/c4"; setup_repo "$R4/repo" "$TOOL_OK"
C4="$TEST_TMP/c4/count"; RUNS4="$TEST_TMP/c4/runs"; W4="$TEST_TMP/c4/wts"; mkdir -p "$R4" "$RUNS4" "$W4"
LEDGER4="$TEST_TMP/c4/ledger.jsonl"; bash "$LEDGER_SH" init --ledger "$LEDGER4" >/dev/null
_prev_pwd="$PWD"
cd "$R4/repo"
DISPATCH_HEARTBEAT_SECS=1 TR_TEST_COUNT_FILE="$C4" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS4" \
env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
"$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
  --grok-bin "$STUB_SLOW" --worktree-parent "$W4" --context-window off \
  --branch feat/term --prompt-file "$PROMPT" --ledger "$LEDGER4" --run-id trd4 --stage implement \
  >"$RUNS4/wrapper.out" 2>"$RUNS4/wrapper.err" &
WRAPPER_PID=$!
cd "$_prev_pwd"
poll_until 180 grep -q '"kind":"heartbeat"' "$LEDGER4" \
  || fail "(4) detached worker never heartbeated before SIGTERM (wrapper: $(tail -n 5 "$RUNS4/wrapper.err" 2>/dev/null | tr '\n' ' '))"
kill -TERM "$WRAPPER_PID" 2>/dev/null || true
WRAPPER_RC=0
wait "$WRAPPER_PID" 2>/dev/null || WRAPPER_RC=$?
RESULT4="${LEDGER4}.results/trd4.implement.result.json"
if ! poll_until 180 test -f "$RESULT4"; then
  fail "(4) detached child never landed its result after the parent TERM (child stderr: $(tail -n 5 "$RUNS4/wrapper.err" 2>/dev/null | tr '\n' ' '))"
fi
J="$(last_json "$(cat "$RESULT4")")"
assert_eq "$(jget "$J" status)" "committed" "(4) interrupted parent: the child still committed"
assert_eq "$(wc -l < "$C4" 2>/dev/null || echo 0)" "1" "(4) the child made the one call; the TERM'd parent made none"
assert_eq "$(head -n 1 "$C4")" "$(jget "$J" path)" "(4) tool received the full worktree path"
assert_eq "$(manifest_get "$RUNS4" target_release.result)" "removed" "(4) manifest verdict after the TERM interrupt"
assert_eq "$WRAPPER_RC" "143" "(4) TERM'd detached parent exit code"

# =====================================================================
# Collect and assert.
# =====================================================================
collect c1
assert_eq "$RUN_RC" "0" "(1) inline success exit code (same as without the tool)"
assert_eq "$(jget "$J" status)" "committed" "(1) status committed"
assert_eq "$(wc -l < "$C1" 2>/dev/null || echo 0)" "1" "(1) tool called exactly once"
assert_eq "$(head -n 1 "$C1")" "$(jget "$J" path)" "(1) tool received the full worktree path"
assert_eq "$(manifest_get "$RUNS1" target_release.tool)" "target-release" "(1) manifest target_release.tool"
assert_eq "$(manifest_get "$RUNS1" target_release.result)" "removed" "(1) manifest verdict from the tool"
assert_eq "$(manifest_get "$RUNS1" target_release.path)" "$(jget "$J" path)" "(1) manifest path is the full worktree path"
collect c2
assert_eq "$RUN_RC" "1" "(2) engine failure exit code (same as without the tool)"
assert_eq "$(jget "$J" status)" "failure" "(2) status failure"
assert_eq "$(wc -l < "$C2" 2>/dev/null || echo 0)" "1" "(2) tool called exactly once on failure"
assert_eq "$(head -n 1 "$C2")" "$(jget "$J" path)" "(2) tool received the full worktree path"
collect c3
J="$(last_json "$(cat "$RUNS3/wrapper.out")")"
assert_eq "$RUN_RC" "0" "(3) detached success exit code (same as without the tool)"
assert_eq "$(jget "$J" status)" "committed" "(3) relayed status committed"
assert_eq "$(wc -l < "$C3" 2>/dev/null || echo 0)" "1" "(3) exactly one call (child only, not child+parent)"
assert_eq "$(head -n 1 "$C3")" "$(jget "$J" path)" "(3) tool received the full worktree path"
assert_eq "$(manifest_get "$RUNS3" target_release.result)" "removed" "(3) manifest verdict from the child's run"
collect c5
assert_eq "$RUN_RC" "0" "(5) no-tool exit code (same as without the tool)"
assert_eq "$(jget "$J" status)" "committed" "(5) status committed"
[ ! -e "$C5" ] || fail "(5) the tool was called although the worktree carries no deploy/target-release.sh"
assert_eq "$(manifest_get "$RUNS5" target_release.result)" "kept" "(5) record has no error (result kept)"
assert_eq "$(manifest_get "$RUNS5" target_release.reason)" "tool_missing" "(5) skip reason recorded"
collect c6
assert_eq "$RUN_RC" "0" "(6) stuck tool: dispatch exit code unchanged"
assert_eq "$(jget "$J" status)" "committed" "(6) status committed"
assert_eq "$(wc -l < "$C6" 2>/dev/null || echo 0)" "0" "(6) the stuck tool never finished"
assert_eq "$(manifest_get "$RUNS6" target_release.result)" "error" "(6) record is result=error"
assert_eq "$(manifest_get "$RUNS6" target_release.reason)" "timeout" "(6) record reason is timeout"
collect c7
assert_eq "$RUN_RC" "0" "(7) modified-tool exit code (same as without the tool)"
assert_eq "$(wc -l < "$C7" 2>/dev/null || echo 0)" "0" "(7) the engine-modified tool was not run"
assert_eq "$(manifest_get "$RUNS7" target_release.result)" "kept" "(7) record has no error"
assert_eq "$(manifest_get "$RUNS7" target_release.reason)" "modified" "(7) skip reason is modified"
collect c8
assert_eq "$RUN_RC" "0" "(8) outside-symlink exit code (same as without the tool)"
assert_eq "$(wc -l < "$C8" 2>/dev/null || echo 0)" "0" "(8) the outside-pointing link was not run"
assert_eq "$(manifest_get "$RUNS8" target_release.result)" "kept" "(8) record has no error"
assert_eq "$(manifest_get "$RUNS8" target_release.reason)" "outside_worktree" "(8) skip reason is outside_worktree"
collect c9
# committed first: a mutant that dies early also never calls the tool.
assert_eq "$(jget "$J" status)" "committed" "(9) NEG-CONTROL: the mutant still dispatches"
assert_eq "$(wc -l < "$C9" 2>/dev/null || echo 0)" "0" \
  "(9) NEG-CONTROL: without the cleanup() call the tool is never invoked (red as expected)"
collect c10
assert_eq "$(wc -l < "$C10" 2>/dev/null || echo 0)" "1" \
  "(10) NEG-CONTROL: without the content check the engine-modified tool runs (red as expected)"

# =====================================================================
# (11) an exit during startup reaches the closeout before
# _runner_tree_live_pids is defined: kept / not_ready, nothing on stderr.
# Driven on the two functions lifted from the rail (the signal window itself
# cannot be hit deterministically).
# =====================================================================
EARLY="$TEST_TMP/early.sh"
awk '/^(_target_release_record|target_release_step)\(\) \{/{f=1} f{print} f&&/^}/{f=0}' "$SCRIPT" > "$EARLY"
OUT="$(OUTCOME_WT="$R1/repo" bash -c 'set -uo pipefail; . "$1"; target_release_step; printf "%s" "$MANIFEST_TARGET_RELEASE_JSON"' bash "$EARLY" 2>"$TEST_TMP/early.err")"
assert_eq "$(jget "$OUT" result)/$(jget "$OUT" reason)" "kept/not_ready" "(11) early closeout keeps the build output and says why"
assert_eq "$(cat "$TEST_TMP/early.err")" "" "(11) early closeout prints nothing"

# =====================================================================
# (12) refused before any worktree (single ticket lock held elsewhere):
# the lane_busy exit must not fabricate a manifest record in the runs dir.
# Negative control: removing the new no-worktree + existence judgment makes
# the same refused dispatch fabricate one (red as expected).
# =====================================================================
TASK_REJ=01ARZ3NDEKTSV4RRFFQ69G5FAV
LOCK_REJ="$AUTOPILOT_TICKET_LOCK_DIR/autopilot-ticket-$TASK_REJ.lock"
R_REJ="$TEST_TMP/c12"; setup_repo "$R_REJ/repo" "$TOOL_OK"
C_REJ="$TEST_TMP/c12/count"; RUNS_REJ="$TEST_TMP/c12/runs"; W_REJ="$TEST_TMP/c12/wts"
mkdir -p "$R_REJ" "$W_REJ"
REJ_RC=0
( flock -x 9
  run_inline "$SCRIPT" "$R_REJ/repo" "$W_REJ" "$STUB_OK" "$RUNS_REJ" "$C_REJ" feat-busy --fleet-task "$TASK_REJ"
) 9> "$LOCK_REJ" > "$TEST_TMP/c12.out" 2> "$TEST_TMP/c12.err" || REJ_RC=$?
J="$(last_json "$(cat "$TEST_TMP/c12.out")")"
assert_eq "$REJ_RC" "75" "(12) lane_busy refusal exits 75"
assert_eq "$(jget "$J" status)" "lane_busy" "(12) the dispatch was refused before a worktree existed"
assert_eq "$(ls "$RUNS_REJ"/*.manifest.json 2>/dev/null | wc -l | tr -d ' ')" "0" \
  "(12) refused dispatch left no manifest record in the runs dir"

mutant_tree "$TEST_TMP/mutant-rej"; MUT_REJ="$TEST_TMP/mutant-rej/scripts/dispatch-hetero.sh"
node -e '
const fs = require("fs");
const f = process.argv[1];
let s = fs.readFileSync(f, "utf8");
const nb = "  [ -n \"$wt\" ] || return 0";
if (!s.includes(nb)) { console.error("mutant rej: no-worktree return not found"); process.exit(1); }
s = s.replace(nb, "  [ -n \"$wt\" ] || { _target_release_record kept no_worktree; return 0; }");
const gate = [
  "  if [ -n \"$mf\" ] && [ -f \"$mf\" ] && declare -F write_manifest >/dev/null 2>&1; then",
  "    write_manifest >/dev/null 2>&1 || true",
  "  fi",
].join("\n");
if (!s.includes(gate)) { console.error("mutant rej: manifest existence gate not found"); process.exit(1); }
s = s.replace(gate, "  if declare -F write_manifest >/dev/null 2>&1; then write_manifest >/dev/null 2>&1 || true; fi");
fs.writeFileSync(f, s);
' "$MUT_REJ" || fail "(12) negative-control mutant was not produced"
R_REJ_M="$TEST_TMP/c12m"; setup_repo "$R_REJ_M/repo" "$TOOL_OK"
C_REJ_M="$TEST_TMP/c12m/count"; RUNS_REJ_M="$TEST_TMP/c12m/runs"; W_REJ_M="$TEST_TMP/c12m/wts"
mkdir -p "$R_REJ_M" "$W_REJ_M"
REJ_M_RC=0
( flock -x 9
  run_inline "$MUT_REJ" "$R_REJ_M/repo" "$W_REJ_M" "$STUB_OK" "$RUNS_REJ_M" "$C_REJ_M" feat-busy-m --fleet-task "$TASK_REJ"
) 9> "$LOCK_REJ" > "$TEST_TMP/c12m.out" 2> "$TEST_TMP/c12m.err" || REJ_M_RC=$?
J="$(last_json "$(cat "$TEST_TMP/c12m.out")")"
assert_eq "$REJ_M_RC" "75" "(12) NEG-CONTROL: mutant refusal still exits 75"
assert_eq "$(jget "$J" status)" "lane_busy" "(12) NEG-CONTROL: mutant is still refused"
assert_eq "$(ls "$RUNS_REJ_M"/*.manifest.json 2>/dev/null | wc -l | tr -d ' ')" "1" \
  "(12) NEG-CONTROL: without the new judgment a manifest is fabricated (red as expected)"
assert_eq "$(manifest_get "$RUNS_REJ_M" target_release.reason)" "no_worktree" \
  "(12) NEG-CONTROL: fabricated record carries the old no_worktree marker"

# =====================================================================
# (13) foreground TERM while the engine runs: the sweep still makes its
# one call with the full path, records removed, and the exit code is the
# one abort_dispatch already had (verified against a call-less mutant).
# =====================================================================
make_term_stub() { # <path> <started-marker>
  local path="$1" marker="$2"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\n'
    printf 'printf "started\\n" > %q\n' "$marker"
    printf 'sleep 60\nexit 0\n'
  } > "$path"
  chmod +x "$path"
}
term_inline_start() { # <label> <script> <stub> <repo> <wtp> <runs> <count> <branch>
  local label="$1" script="$2" stub="$3" repo="$4" wtp="$5" runs="$6" count="$7" branch="$8"
  mkdir -p "$runs" "$wtp"
  rm -f "$count"
  (
    cd "$repo" || exit 1
    exec env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
      TR_TEST_COUNT_FILE="$count" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
      --grok-bin "$stub" --worktree-parent "$wtp" --context-window off \
      --branch "$branch" --prompt-file "$PROMPT"
  ) >"$TEST_TMP/$label.out" 2>"$TEST_TMP/$label.err" &
  LAST_BG_PID=$!
}
R_TERM="$TEST_TMP/c13"; setup_repo "$R_TERM/repo" "$TOOL_OK"
C_TERM="$TEST_TMP/c13/count"; RUNS_TERM="$TEST_TMP/c13/runs"; W_TERM="$TEST_TMP/c13/wts"
MARK_TERM="$TEST_TMP/c13/started"; STUB_TERM="$TEST_TMP/grok-term"
mkdir -p "$R_TERM"; make_term_stub "$STUB_TERM" "$MARK_TERM"
term_inline_start c13 "$SCRIPT" "$STUB_TERM" "$R_TERM/repo" "$W_TERM" "$RUNS_TERM" "$C_TERM" feat-termfg
TERM_PID=$LAST_BG_PID

mutant_tree "$TEST_TMP/mutant-term"; MUT_TERM="$TEST_TMP/mutant-term/scripts/dispatch-hetero.sh"
node -e '
const fs = require("fs");
const f = process.argv[1];
const s = fs.readFileSync(f, "utf8");
const call = "  target_release_step || true\n";
const i = s.indexOf(call);
if (i < 0) { console.error("mutant term: call site not found"); process.exit(1); }
fs.writeFileSync(f, s.slice(0, i) + s.slice(i + call.length));
' "$MUT_TERM" || fail "(13) baseline mutant was not produced"
R_TERM_B="$TEST_TMP/c13b"; setup_repo "$R_TERM_B/repo" "$TOOL_OK"
C_TERM_B="$TEST_TMP/c13b/count"; RUNS_TERM_B="$TEST_TMP/c13b/runs"; W_TERM_B="$TEST_TMP/c13b/wts"
MARK_TERM_B="$TEST_TMP/c13b/started"; STUB_TERM_B="$TEST_TMP/grok-term-b"
mkdir -p "$R_TERM_B"; make_term_stub "$STUB_TERM_B" "$MARK_TERM_B"
term_inline_start c13b "$MUT_TERM" "$STUB_TERM_B" "$R_TERM_B/repo" "$W_TERM_B" "$RUNS_TERM_B" "$C_TERM_B" feat-termbase
TERM_BASE_PID=$LAST_BG_PID

if ! poll_until 180 test -s "$MARK_TERM"; then
  kill -TERM "$TERM_PID" "$TERM_BASE_PID" 2>/dev/null || true
  fail "(13) foreground engine never started before TERM (stderr: $(tail -n 5 "$TEST_TMP/c13.err" 2>/dev/null | tr '\n' ' '))"
fi
if ! poll_until 180 test -s "$MARK_TERM_B"; then
  kill -TERM "$TERM_PID" "$TERM_BASE_PID" 2>/dev/null || true
  fail "(13) baseline foreground engine never started before TERM (stderr: $(tail -n 5 "$TEST_TMP/c13b.err" 2>/dev/null | tr '\n' ' '))"
fi
kill -TERM "$TERM_PID" 2>/dev/null || true
kill -TERM "$TERM_BASE_PID" 2>/dev/null || true
TERM_RC=0
wait "$TERM_PID" 2>/dev/null || TERM_RC=$?
TERM_BASE_RC=0
wait "$TERM_BASE_PID" 2>/dev/null || TERM_BASE_RC=$?
assert_eq "$TERM_RC" "$TERM_BASE_RC" "(13) foreground TERM exit code matches the run without the sweep"
assert_eq "$TERM_RC" "2" "(13) foreground TERM exits via abort_dispatch (2)"
assert_eq "$(wc -l < "$C_TERM" 2>/dev/null || echo 0)" "1" "(13) foreground TERM: tool called exactly once"
assert_eq "$(head -n 1 "$C_TERM")" "$(manifest_get "$RUNS_TERM" target_release.path)" \
  "(13) tool received the full worktree path"
assert_eq "$(manifest_get "$RUNS_TERM" target_release.result)" "removed" \
  "(13) manifest verdict after foreground TERM"

finalize_test
