#!/usr/bin/env bash
# refill-adapter.test.sh — the courier-lease refill transfer layer.
#
# Every case is its own negative control: the assertion reds if the logic under it is removed
# (the parser, the expiry check, the resend check, the validation). The relay's fleet binary and
# dispatch script are stubs that RECORD what they were called with, so the suite verifies the
# sequence and the (lease, task) pairing, not just the exit code. The dispatch stub sleeps long
# enough that the wrapper is still running when the relay sends `child start`, so start always
# precedes end (as with a real multi-minute ticket-run).
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="$REPO_ROOT/scripts/refill-adapter.sh"
assert_file_exists "$SCRIPT" 'refill-adapter.sh ships'

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/state" TMPDIR="$TEST_TMP/tmp"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$TEST_TMP/tmp"
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls" DISPATCH_CALLS="$TEST_TMP/dispatch-calls"
mkdir -p "$FAKE_DIR"

# Fake fleet: record every call, answer 0. Pointed at through the documented seam AND placed in
# front of PATH so a stray bare `fleet` cannot reach the real courier.
cat > "$FAKE_DIR/fleet" <<FLEET
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FAKE_CALLS"
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
export PATH="$FAKE_DIR:$PATH"

# Fake engine resolver: a fixed implementer route the relay maps to a legal --engine value.
cat > "$TEST_TMP/resolve" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"agy","model":"agy-1"}'
RESOLVE
chmod +x "$TEST_TMP/resolve"
export REFILL_ADAPTER_RESOLVE_DISPATCH="$TEST_TMP/resolve"

# Fake dispatch: record the launch, then stay alive (DURATION s) so the relay's child-start lands
# while the wrapper is running; the wrapper's child-end fires right after DURATION.
DURATION=2
cat > "$TEST_TMP/dispatch" <<DISPATCH
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$DISPATCH_CALLS"
sleep $DURATION
exit 0
DISPATCH
chmod +x "$TEST_TMP/dispatch"
export REFILL_ADAPTER_DISPATCH_REFILL="$TEST_TMP/dispatch"

# Test-side bounded wait for a line to appear in the call log (the relay itself never polls).
wait_for() { # <file> <fixed-string> <tries>
  local f="$1" pat="$2" tries="${3:-150}" i
  for ((i=0; i<tries; i++)); do
    grep -Fq -- "$pat" "$f" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}
count_calls() { # <file> <fixed-string> -> count (0 if absent)
  local c
  c="$(grep -Fc -- "$2" "$1" 2>/dev/null)" || c=0
  printf '%s' "${c:-0}"
}

TASK="01M9SXAA8GA8QRQPYJ9DKDN1CF"
LEASE="lease-abc123"
FUTURE=$(( $(date +%s%3N) + 3600000 ))
CHAT_OK="補單:${TASK} child_id 使用 ${LEASE} 到期時間 ${FUTURE} ms"

# ---- case 1: parse the chat and dispatch it; child start then child end, lease and task paired ------
: > "$FAKE_CALLS" ; rm -f "$DISPATCH_CALLS" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
out="$(bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'case1: a valid lease exits 0'
assert_contains "$out" "refill: dispatched task=${TASK} lease=${LEASE}" 'case1: reports the parsed task and lease'
assert_file_exists "$DISPATCH_CALLS" 'case1: dispatch-refill was launched'
assert_contains "$(cat "$DISPATCH_CALLS")" '--seat alpha' 'case1: dispatch reuses the sweep-style --seat call'
assert_contains "$(cat "$DISPATCH_CALLS")" "--slots ${AUTOPILOT_REFILL_SLOTS:-8}" 'case1: dispatch reuses the sweep-style --slots call'
wait_for "$FAKE_CALLS" 'child start' 150 || fail 'case1: child start was never sent'
start_line="$(grep -F 'child start' "$FAKE_CALLS" | head -n 1)"
assert_contains "$start_line" "--child ${LEASE}" 'case1: child start carries the lease as child_id'
assert_contains "$start_line" "--task ${TASK}" 'case1: child start carries the task'
assert_contains "$start_line" '--engine agy' 'case1: child start carries the resolved engine'
assert_contains "$start_line" '--pid ' 'case1: child start carries the background pid'
assert_contains "$start_line" '--proc-start-time ' 'case1: child start carries the proc start time'
wait_for "$FAKE_CALLS" 'child end' 150 || fail 'case1: child end was never sent'
end_line="$(grep -F 'child end' "$FAKE_CALLS" | head -n 1)"
assert_contains "$end_line" "--child ${LEASE}" 'case1: child end carries the lease'
assert_contains "$end_line" "--task ${TASK}" 'case1: child end carries the task'
assert_contains "$end_line" '--status ok' 'case1: a clean dispatch reports status ok'
start_ln="$(grep -nF 'child start' "$FAKE_CALLS" | head -n 1 | cut -d: -f1)"
end_ln="$(grep -nF 'child end' "$FAKE_CALLS" | head -n 1 | cut -d: -f1)"
[ -n "$start_ln" ] && [ -n "$end_ln" ] && [ "$start_ln" -lt "$end_ln" ] \
  || fail "case1: child start (line $start_ln) must precede child end (line $end_ln)"
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl" 2>/dev/null)" '"step":"start"' 'case1: the start row is in the jsonl'

# ---- case 4: re-sending the same lease must not start it twice ---------------------------------------
: > "$FAKE_CALLS"
n_disp_before="$(wc -l < "$DISPATCH_CALLS" | tr -d ' ')"
out="$(bash "$SCRIPT" --from-chat "$CHAT_OK" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '0' 'case4: a re-sent lease exits 0'
assert_contains "$out" 'already_started' 'case4: prints already_started'
assert_eq "$(count_calls "$FAKE_CALLS" 'child start')" '0' 'case4: no second child start'
assert_eq "$(count_calls "$FAKE_CALLS" 'child end')" '0' 'case4: no second child end'
[ "$(wc -l < "$DISPATCH_CALLS" | tr -d ' ')" = "$n_disp_before" ] \
  || fail 'case4: a re-sent lease must not re-dispatch'

# ---- case 2: an expired lease is reported, never dispatched ------------------------------------------
: > "$FAKE_CALLS" ; rm -f "$DISPATCH_CALLS"
PAST=$(( $(date +%s%3N) - 1000 ))
CHAT_PAST="補單:${TASK} child_id 使用 lease-expired9 到期時間 ${PAST} ms"
out="$(bash "$SCRIPT" --from-chat "$CHAT_PAST" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '3' 'case2: an expired lease exits 3'
assert_contains "$out" 'lease_expired' 'case2: prints lease_expired'
assert_file_absent "$DISPATCH_CALLS" 'case2: an expired lease dispatches nothing'
assert_eq "$(count_calls "$FAKE_CALLS" 'child start')" '0' 'case2: an expired lease never starts a child'

# ---- case 3: the explicit --task/--lease/--expires-at form -------------------------------------------
: > "$FAKE_CALLS" ; rm -f "$DISPATCH_CALLS" "$AUTOPILOT_STATE_DIR/refill-adapter.jsonl"
out="$(bash "$SCRIPT" --task "$TASK" --lease lease-direct7 --seat alpha --expires-at "$FUTURE" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'case3: the explicit form exits 0'
assert_contains "$out" "lease=lease-direct7" 'case3: reports the explicit lease'
wait_for "$FAKE_CALLS" 'child start' 150 || fail 'case3: child start was never sent'
assert_contains "$(grep -F 'child start' "$FAKE_CALLS" | head -n 1)" '--child lease-direct7' 'case3: child start carries the explicit lease'
assert_contains "$(grep -F 'child start' "$FAKE_CALLS" | head -n 1)" "--task ${TASK}" 'case3: child start carries the explicit task'
wait_for "$FAKE_CALLS" 'child end' 150 || fail 'case3: child end was never sent'

# ---- case 5: a chat missing a field is a parse failure (exit 2) --------------------------------------
out="$(bash "$SCRIPT" --from-chat "補單:${TASK} 到期時間 ${FUTURE} ms" --seat alpha 2>&1)"; rc=$?
assert_eq "$rc" '2' 'case5: a chat with no lease_id exits 2'
assert_not_contains "$out" 'refill: dispatched' 'case5: nothing dispatched on a parse failure'
out="$(bash "$SCRIPT" --task 01TOOSHORT --lease L 2>&1)"; rc=$?
assert_eq "$rc" '2' 'case5b: a task id that is not 26 chars exits 2'
out="$(bash "$SCRIPT" --task "$TASK" --lease L --expires-at notanumber 2>&1)"; rc=$?
assert_eq "$rc" '2' 'case5c: a non-numeric expiry exits 2'

finalize_test
