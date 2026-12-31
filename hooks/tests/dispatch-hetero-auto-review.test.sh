#!/usr/bin/env bash
# suite-timeout-secs: 180
# A direct dispatch-hetero run (no ticket-run.sh / dispatch.js caller) hands a
# committed result to auto-review.js exactly once; caller-owned review
# (AUTOPILOT_REVIEW_BY_CALLER=1) and entry-owned publish
# (AUTOPILOT_ENTRY_AUTO_PUBLISH=1) suppress it, and a run with no fleet task
# behaves exactly as before (Fleet-Task 01MB4VD4YYQT2SYS22A3ZNQSYR).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_FLEET_TASK AUTOPILOT_AUTO_REVIEW \
  AUTOPILOT_ENTRY_AUTO_PUBLISH AUTOPILOT_REVIEW_BY_CALLER 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE AUTOPILOT_DISPATCH_TIP_VERIFY DISPATCH_QUIET

SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

STUB="$TEST_TMP/agy-state"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then printf '1.1.10\n'; exit 0; fi
if [ "${1:-}" = "models" ]; then printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'; exit 0; fi
case " $* " in
  *" --input-format "*)
    cat >/dev/null
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
    printf '%s\n' '{"event":"result","result":{"conversation_id":"fixture","duration_seconds":1,"num_turns":1,"response":"done","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"total_tokens":2}}}'
    exit 0 ;;
esac
exit 1
EOF
chmod +x "$STUB"
printf 'edit the tree\n' > "$TEST_TMP/prompt.txt"

AR_CALLS="$TEST_TMP/auto-review-calls"
export AR_CALLS
export TICKET_RUN_AUTO_REVIEW="$TEST_TMP/fake-auto-review.js"
export AUTOPILOT_AUTO_REVIEW_STATE_DIR="$TEST_TMP/ar-state"
cat > "$TICKET_RUN_AUTO_REVIEW" <<'EOF'
const fs = require("fs");
const open = [];
for (const fd of fs.readdirSync("/proc/self/fd")) {
  try { open.push(fd + " " + fs.readlinkSync("/proc/self/fd/" + fd)); } catch {}
}
fs.writeFileSync(process.env.AR_CALLS + ".fds", open.join("\n") + "\n");
fs.appendFileSync(process.env.AR_CALLS, process.argv.slice(2).join(" ") + "\n");
EOF

# run_dispatch <extra-env assignments...> — prints the result JSON on stdout.
# $1: fleet-task flag value ("" for none); remaining args are env NAME=VALUE pairs.
run_dispatch() {
  local ft="$1"; shift
  rm -f "$AR_CALLS"
  local envargs=()
  local kv
  for kv in "$@"; do envargs+=("$kv"); done
  local out rc=0
  if [ -n "$ft" ]; then
    out="$(cd "$SBX" && env "${envargs[@]}" "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch "ar-test-$ft-$(date +%s%N)" --prompt-file "$TEST_TMP/prompt.txt" --fleet-task "$ft" --agy-bin "$STUB" --runner agy --pin-reason 'test fixture' 2>/dev/null)" || rc=$?
  else
    out="$(cd "$SBX" && env "${envargs[@]}" "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch ar-test-notask --prompt-file "$TEST_TMP/prompt.txt" --agy-bin "$STUB" --runner agy --pin-reason 'test fixture' 2>/dev/null)" || rc=$?
  fi
  printf '%s\n' "$out" | tail -n 1
  return $rc
}

# wait_for_calls <seconds> — 0 once $AR_CALLS is non-empty.
wait_for_calls() {
  local i
  for i in $(seq 1 "$(awk -v s="$1" 'BEGIN{print int(s*5)}')"); do
    [ -s "$AR_CALLS" ] && return 0
    sleep 0.2
  done
  [ -s "$AR_CALLS" ]
}

result_commit() { printf '%s' "$1" | node -e 'let r="";process.stdin.on("data",d=>r+=d).on("end",()=>{try{console.log(JSON.parse(r).commit||"")}catch{}})' 2>/dev/null; }
result_status() { printf '%s' "$1" | node -e 'let r="";process.stdin.on("data",d=>r+=d).on("end",()=>{try{console.log(JSON.parse(r).status||"")}catch{}})' 2>/dev/null; }

TASK="01M8F07G74HH0N19TG1BPQPE59"

# 1) direct run, fleet task, committed: fake script called exactly once, --head = result commit.
OUT="$(run_dispatch "$TASK")"; rc=$?
assert_eq "$rc" "0" "direct run commits"
assert_eq "$(result_status "$OUT")" "committed" "direct run status is committed"
HEAD_SHA="$(result_commit "$OUT")"
[ -n "$HEAD_SHA" ] || fail "direct run result has no commit"
wait_for_calls 10 || fail "auto-review was not called for a direct committed run"
assert_eq "$(wc -l < "$AR_CALLS" | tr -d ' ')" "1" "auto-review called exactly once"
assert_contains "$(cat "$AR_CALLS")" "--task $TASK" "auto-review got the fleet task"
assert_contains "$(cat "$AR_CALLS")" "--head $HEAD_SHA" "auto-review --head equals the result JSON commit"
# The review outlives the dispatch: holding a lock descriptor would refuse the ticket's next run.
# (.autopilot-live.lock belongs to this test harness, not to the dispatch.)
if grep -v '/\.autopilot-live\.lock$' "$AR_CALLS.fds" | grep -qiE '\.lock|/engines/'; then fail "auto-review inherited a lock descriptor: $(cat "$AR_CALLS.fds")"; fi

# 2) caller reviews itself: not called.
OUT="$(run_dispatch "$TASK" AUTOPILOT_REVIEW_BY_CALLER=1)"; rc=$?
assert_eq "$rc" "0" "caller-review run still commits"
if wait_for_calls 2; then fail "auto-review called despite AUTOPILOT_REVIEW_BY_CALLER=1"; fi

# 3) entry auto-publish owns the flow: not called.
OUT="$(run_dispatch "$TASK" AUTOPILOT_ENTRY_AUTO_PUBLISH=1)"; rc=$?
assert_eq "$rc" "0" "entry-publish run still commits"
if wait_for_calls 2; then fail "auto-review called despite AUTOPILOT_ENTRY_AUTO_PUBLISH=1"; fi

# 4) no fleet task: not called, exit code and result JSON unchanged.
OUT="$(run_dispatch "")"; rc=$?
assert_eq "$rc" "0" "no-task run still commits"
assert_eq "$(result_status "$OUT")" "committed" "no-task run status is committed"
[ -n "$(result_commit "$OUT")" ] || fail "no-task run result has no commit"
if wait_for_calls 2; then fail "auto-review called without a fleet task"; fi

finalize_test
