#!/usr/bin/env bash
# hooks/tests/hetero-child-event.test.sh — scripts/lib/hetero-child-event.sh against a stub fleet.
# Never touches the real fleet: AUTOPILOT_FLEET_BIN points at a stub that appends its argv to a log.
. "$(dirname "$0")/lib.sh"

unset AUTOPILOT_SESSION_ID AUTOPILOT_UPSTREAM_TASK_ID CLAUDE_CODE_SESSION_ID

LIB="$REPO_ROOT/scripts/lib/hetero-child-event.sh"
STUB="$TEST_TMP/stub-fleet"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
[ "${STUB_FLEET_SLEEP:-0}" -gt 0 ] && sleep "$STUB_FLEET_SLEEP"
if [ "${1:-}" = "event" ] && [ "${2:-}" = "child" ]; then
  shift 2
  printf '%s\n' "$*" >> "${STUB_FLEET_LOG:?}"
fi
exit 0
EOF
chmod +x "$STUB"

export AUTOPILOT_FLEET_BIN="$STUB"
export AUTOPILOT_FLEET_ADDRESS="test-ns/courier/seat-a"
export AUTOPILOT_FLEET_TASK="01M8YBCGKXCDNGZV5ZHHNPTC9E"
export HCE_POLL_S=0.1
export TMPDIR="$TEST_TMP"

wait_for() { # <file> <pattern> : up to ~10s
  local i
  for i in $(seq 1 100); do
    grep -q -- "$2" "$1" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}
count() { grep -c -- "$2" "$1" 2>/dev/null || true; }
id_of() { sed -n "${2}p" "$1" | sed -n 's/.*--id \([^ ]*\).*/\1/p'; }

# Case 1: success (rc 0): start once, end once, same id, correct fields
export STUB_FLEET_LOG="$TEST_TMP/c1.log"
bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/x"; sleep 0.5; exit 0' _ "$LIB"
assert_eq "0" "$?" "success: runner exit code untouched"
wait_for "$STUB_FLEET_LOG" "^end " || fail "success: no end event"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "success: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "success: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "success: same id on start and end"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--seat seat-a --runner grok" "start carries member seat and runner"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--task 01M8YBCGKXCDNGZV5ZHHNPTC9E" "start carries task"
assert_contains "$(sed -n 1p "$STUB_FLEET_LOG")" "--detail feat/x; pid=" "start carries branch and pid"
assert_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--rc 0" "end carries rc 0"

# Case 2: failure (rc 3)
export STUB_FLEET_LOG="$TEST_TMP/c2.log"
bash -c '. "$1"; hce_register_exit_trap; hce_start codex "feat/y"; sleep 0.5; exit 3' _ "$LIB"
assert_eq "3" "$?" "failure: runner exit code untouched"
wait_for "$STUB_FLEET_LOG" "^end " || fail "failure: no end event"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "failure: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "failure: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "failure: same id"
assert_contains "$(sed -n 2p "$STUB_FLEET_LOG")" "--rc 3" "end carries rc 3"

# Case 3: SIGTERM with no trap in the runner: end still sent once, same id
export STUB_FLEET_LOG="$TEST_TMP/c3.log"
bash -c '. "$1"; hce_start agy "feat/z"; sleep 30' _ "$LIB" &
runner_pid=$!
wait_for "$STUB_FLEET_LOG" "^start " || fail "sigterm: no start event"
kill -TERM "$runner_pid"
wait "$runner_pid" 2>/dev/null
wait_for "$STUB_FLEET_LOG" "^end " || fail "sigterm: no end event"
sleep 0.5
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^start ')" "sigterm: one start"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "sigterm: one end"
assert_eq "$(id_of "$STUB_FLEET_LOG" 1)" "$(id_of "$STUB_FLEET_LOG" 2)" "sigterm: same id"
assert_contains "$(grep '^end ' "$STUB_FLEET_LOG")" "--rc 143" "sigterm: end rc 143"

# Case 4: a long run re-sends start with the same id, end still once
export STUB_FLEET_LOG="$TEST_TMP/c4.log"
HCE_RESEND_FIRST_S=1 HCE_RESEND_EVERY_S=1 bash -c '. "$1"; hce_register_exit_trap; hce_start opencode "feat/r"; sleep 3.5; exit 0' _ "$LIB"
wait_for "$STUB_FLEET_LOG" "^end " || fail "resend: no end event"
starts="$(count "$STUB_FLEET_LOG" '^start ')"
[ "$starts" -ge 3 ] || fail "resend: expected >=3 start lines, got $starts"
assert_eq "1" "$(count "$STUB_FLEET_LOG" '^end ')" "resend: one end"
assert_eq "1" "$(grep -o -- '--id [^ ]*' "$STUB_FLEET_LOG" | sort -u | wc -l | tr -d ' ')" "resend: every line uses one id"

# Case 5: a hung fleet never blocks the runner
export STUB_FLEET_LOG="$TEST_TMP/c5.log"
t0=$SECONDS
STUB_FLEET_SLEEP=30 bash -c '. "$1"; hce_register_exit_trap; hce_start kimi "feat/h"; exit 0' _ "$LIB"
assert_eq "0" "$?" "hung fleet: runner exit code untouched"
[ $((SECONDS - t0)) -le 3 ] || fail "hung fleet: runner was held for $((SECONDS - t0))s"

# Case 6: no resolvable seat sends nothing (a seat is never invented)
export STUB_FLEET_LOG="$TEST_TMP/c6.log"
(
  unset AUTOPILOT_FLEET_ADDRESS FLEET_ADDRESS
  export TMPDIR="$TEST_TMP/noseat"; mkdir -p "$TMPDIR"
  # whoami through the stub prints nothing, so no address resolves
  bash -c '. "$1"; hce_register_exit_trap; hce_start grok "feat/n"; sleep 0.5; exit 0' _ "$LIB"
)
sleep 1.5
assert_file_absent "$STUB_FLEET_LOG" "no seat: no event sent"

# Case 8: two runs in one shell within one second get distinct ids; each end matches its own start
export STUB_FLEET_LOG="$TEST_TMP/c8.log"
bash -c '. "$1"; hce_start grok "a"; hce_end 1; . "$1"; hce_start codex "b"; hce_end 0; sleep 0.5' _ "$LIB"
wait_for "$STUB_FLEET_LOG" "^end .*--runner codex" || fail "two runs: no codex end"
sleep 0.5
assert_eq "2" "$(grep -o -- '--id [^ ]*' "$STUB_FLEET_LOG" | sort -u | wc -l | tr -d ' ')" "two runs: two distinct ids"
g_id="$(grep '^start .*--runner grok' "$STUB_FLEET_LOG" | sed -n 's/.*--id \([^ ]*\).*/\1/p')"
assert_contains "$(grep '^end .*--runner grok' "$STUB_FLEET_LOG")" "--id $g_id" "two runs: grok end matches grok start"

finalize_test
