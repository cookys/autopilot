# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Lease progress for dispatch-hetero.sh (fleet task 01M8YECCBY1D3TY3K26JRCZN6H, extends 01M8YBCGKXCDNGZV5ZHHNPTC9E):
#   accepted event carries lease_due_ms; a new worker commit and a `progress:test` log line become
#   state=stage events; a reclaim file under the fleet state dir kills the worker (rc 124, "reclaimed: no_progress");
#   no reclaim file means no kill; a missing fleet binary never blocks the run.
# Never touches the real fleet or state dir: AUTOPILOT_FLEET_BIN is a stub, AUTOPILOT_FLEET_STATE_DIR is a temp dir.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_HETERO_HARD_TIMEOUT 2>/dev/null || true
export AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_HETERO_SAMPLE_S=1
export AUTOPILOT_FLEET_BIN="$TEST_TMP/stub-fleet"
export AUTOPILOT_LEASE_POLL_S=1
unset AUTOPILOT_UPSTREAM_TASK_ID CLAUDE_CODE_SESSION_ID
export AUTOPILOT_FLEET_ADDRESS="test-ns/courier/seat-a"
export AUTOPILOT_FLEET_STATE_DIR="$TEST_TMP/fleet-state"
mkdir -p "$AUTOPILOT_FLEET_STATE_DIR/reclaim"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
echo "create ok.txt" > "$PROMPT"

eq() { assert_eq "$2" "$1" "$3"; }   # eq <expected> <actual> <msg>
json_get() {
  echo "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);const k=process.argv[1];let v=o;for (const p of k.split('.')) v=v==null?undefined:v[p];if(v===undefined)console.log('');else if(typeof v==='object')console.log(JSON.stringify(v));else console.log(String(v))}catch(e){console.log('')}})" "$2"
}
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

STUB_FLEET="$TEST_TMP/stub-fleet"
cat > "$STUB_FLEET" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
if [ "${1:-}" = "event" ] && [ "${2:-}" = "emit" ]; then
  cat >> "${STUB_FLEET_LOG:?}"
elif [ "${1:-}" = "event" ] && [ "${2:-}" = "child" ]; then
  shift 2; printf 'CHILD %s\n' "$*" >> "${STUB_FLEET_LOG:?}"
fi
exit 0
EOF
chmod +x "$STUB_FLEET"

install_stub() { # dest mode
  { cat <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then
  echo "cursor-grok-4.6-low - Grok 4.6 (low)"
  exit 0
fi
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: unknown effort level '__autopilot_probe__'" >&2
  exit 1 ;;
esac
EOF
    printf 'LEASE_MODE=%q\n' "${2:-}"
    cat <<'EOF'
case "$LEASE_MODE" in
  progress)
    sleep 1
    echo ok > ok.txt; git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "lease commit"
    echo "progress:test npm-test rc=0"
    sleep 4
    exit 0 ;;
  noisy)
    i=0; while [ "$i" -lt 6 ]; do echo "tool call $i output output output"; sleep 1; i=$((i + 1)); done
    echo ok > ok.txt; git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "noisy commit"
    exit 0 ;;
  hang)
    echo ok > ok.txt; git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "hang commit"
    i=0; while [ "$i" -lt 25 ]; do echo "tick $i"; sleep 1; i=$((i + 1)); done
    exit 0 ;;
esac
EOF
  } > "$1"
  chmod +x "$1"
}

run_case() {
  local branch="$1" mode="$2"
  shift 2
  local stub="$TEST_TMP/grok-$mode" runs="$TEST_TMP/runs-$mode"
  mkdir -p "$runs"
  install_stub "$stub" "$mode"
  (cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch "$branch" --prompt-file "$PROMPT" "$@" 2>&1) || true
}

# a. progress events: accepted carries lease_due_ms; commit and test line become stage events
export STUB_FLEET_LOG="$TEST_TMP/a.log"; : > "$STUB_FLEET_LOG"
OUT="$(run_case feat/lease-a progress --timeout 30s --idle-timeout 20s --hard-timeout 60s)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "a: missing JSON: $OUT"
eq "committed" "$(json_get "$JSON" status)" "a: status committed"
EV="$(cat "$STUB_FLEET_LOG")"
assert_contains "$EV" '"state":"accepted"' "a: accepted event"
assert_contains "$EV" '"lease_due_ms":' "a: accepted carries lease_due_ms"
TS="$(grep '"state":"accepted"' "$STUB_FLEET_LOG" | head -n1 | sed -n 's/.*"ts":\([0-9]*\).*/\1/p')"
DUE="$(grep '"state":"accepted"' "$STUB_FLEET_LOG" | head -n1 | sed -n 's/.*"lease_due_ms":\([0-9]*\).*/\1/p')"
eq "1200000" "$((DUE - TS))" "a: lease_due_ms is now + 20 minutes"
SESSION="$(grep '"state":"accepted"' "$STUB_FLEET_LOG" | head -n1 | sed -n 's/.*"session_id":"\([^"]*\)".*/\1/p')"
COMMIT_SHA="$(json_get "$JSON" commit)"
assert_contains "$EV" '"state":"stage"' "a: stage event"
assert_contains "$EV" "\"detail\":\"progress:commit ${COMMIT_SHA:0:16}\"" "a: commit progress event with 16-hex sha"
assert_contains "$EV" '"detail":"progress:test npm-test rc=0"' "a: test progress event"
eq "2" "$(grep -c '"state":"stage"' "$STUB_FLEET_LOG")" "a: exactly one commit and one test event"
SEQS="$(sed -n 's/.*"seq":\([0-9]*\).*/\1/p' "$STUB_FLEET_LOG" | sort | uniq -d)"
eq "" "$SEQS" "a: no duplicate seq across accepted/stage/ended"

# b. tool-call output volume alone is not progress
export STUB_FLEET_LOG="$TEST_TMP/b.log"; : > "$STUB_FLEET_LOG"
OUT="$(run_case feat/lease-b noisy --timeout 30s --idle-timeout 20s --hard-timeout 60s)"
eq "1" "$(grep -c '"detail":"progress:commit' "$STUB_FLEET_LOG")" "b: only the real commit is a progress event"
eq "0" "$(grep -c 'progress:test' "$STUB_FLEET_LOG")" "b: output lines are not test progress"

# c. reclaim file present: worker killed, rc 124, log line
export STUB_FLEET_LOG="$TEST_TMP/c.log"; : > "$STUB_FLEET_LOG"
echo '{"reason":"no_progress"}' > "$AUTOPILOT_FLEET_STATE_DIR/reclaim/$SESSION.json"
START="$(date +%s)"
OUT="$(run_case feat/lease-c hang --timeout 60s --idle-timeout 50s --hard-timeout 120s)"
ELAPSED=$(( $(date +%s) - START ))
rm -f "$AUTOPILOT_FLEET_STATE_DIR/reclaim/$SESSION.json"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "c: missing JSON: $OUT"
eq "failure" "$(json_get "$JSON" status)" "c: status failure"
eq "true" "$(json_get "$JSON" timed_out)" "c: timed_out true"
eq "1" "$(json_get "$JSON" error | grep -c "reclaimed: no_progress")" "c: error names the reclaim"
assert_contains "$(cat "$(json_get "$JSON" agent_log)")" "reclaimed: no_progress" "c: log line"
[ "$ELAPSED" -lt 22 ] || fail "c: worker not killed early (took ${ELAPSED}s)"
assert_contains "$(grep '^CHILD end' "$STUB_FLEET_LOG")" "--rc 124" "c: runner ended with rc 124"

# d. no reclaim file: the same run is not killed
export STUB_FLEET_LOG="$TEST_TMP/d.log"; : > "$STUB_FLEET_LOG"
OUT="$(run_case feat/lease-d noisy --timeout 30s --idle-timeout 20s --hard-timeout 60s)"
JSON="$(last_json "$OUT")"
eq "committed" "$(json_get "$JSON" status)" "d: no reclaim file, run completes"
assert_not_contains "$(cat "$(json_get "$JSON" agent_log)")" "reclaimed" "d: no reclaim line"

# e. fleet binary missing: fail-open
export STUB_FLEET_LOG="$TEST_TMP/e.log"; : > "$STUB_FLEET_LOG"
OUT="$(AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-fleet" run_case feat/lease-e progress --timeout 30s --idle-timeout 20s --hard-timeout 60s)"
JSON="$(last_json "$OUT")"
eq "committed" "$(json_get "$JSON" status)" "e: missing fleet does not block the runner"

# f. detached child (ledger coordinates): the worker runs in the setsid child, which must still emit and honour reclaim
LEDGER_F="$TEST_TMP/ledger-f.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER_F" >/dev/null
export STUB_FLEET_LOG="$TEST_TMP/f.log"; : > "$STUB_FLEET_LOG"
OUT="$(run_case feat/lease-f progress --ledger "$LEDGER_F" --run-id rf --stage implement --timeout 30s --idle-timeout 20s --hard-timeout 60s)"
JSON="$(last_json "$OUT")"
eq "committed" "$(json_get "$JSON" status)" "f: detached run committed"
eq "1" "$(grep -c '"detail":"progress:commit' "$STUB_FLEET_LOG")" "f: detached child emits the commit progress event"
eq "1" "$(grep -c '"detail":"progress:test' "$STUB_FLEET_LOG")" "f: detached child emits the test progress event"
export STUB_FLEET_LOG="$TEST_TMP/g.log"; : > "$STUB_FLEET_LOG"
echo '{"reason":"no_progress"}' > "$AUTOPILOT_FLEET_STATE_DIR/reclaim/$SESSION.json"
OUT="$(run_case feat/lease-g hang --ledger "$LEDGER_F" --run-id rg --stage implement --timeout 60s --idle-timeout 50s --hard-timeout 120s)"
rm -f "$AUTOPILOT_FLEET_STATE_DIR/reclaim/$SESSION.json"
JSON="$(last_json "$OUT")"
eq "true" "$(json_get "$JSON" timed_out)" "g: detached child honours the reclaim file"

finalize_test
