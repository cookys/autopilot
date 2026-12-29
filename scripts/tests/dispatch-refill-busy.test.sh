#!/usr/bin/env bash
# dispatch-refill-busy.test.sh — auto-refill must not drop a ticket when the
# implementation engine answers with a TRANSIENT endpoint-busy result. The
# engine's terminal --out carries the busy category: error_category (or the
# impl reason) is one of endpoint_busy / overloaded / endpoint_unreachable.
# Like lane_busy (or rc 75), that answer is TRANSIENT: it is NEVER written to
# refill-sweep-failures.jsonl, so the next refill round re-picks the ticket
# instead of parking it as a stuck_repeat_failure. A real failure (test red,
# pre-commit block, quota exhausted, auth failure) still records its row.
#
# Mirrors dispatch-refill.test.sh's fake fleet + DISPATCH_REFILL_TICKET_RUN
# seam. The ticket-run stub writes the terminal --out and returns a fixed rc;
# the seat's dispatch is exercised through the foreground pinned path
# (--task <id> --foreground), which records failures at the foreground write
# point. This test uses no process-signal helpers, so it also runs through
# the engine-sandbox isolation fallback (the lease cases in
# dispatch-refill.test.sh use such helpers and SKIP there).
. "$(dirname "$0")/../../hooks/tests/lib.sh"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/state" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TEST_TMP/repo"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet" DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/ticket" DISPATCH_REFILL_RESOLVE_DISPATCH="$TEST_TMP/resolve"
git -C "$TEST_TMP/repo" init -q
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo" update-ref refs/remotes/origin/develop HEAD

# The classic single-shot path reads the local gateway's free slots before the lease.
export AUTOPILOT_LOCAL_SLOTS_CMD="printf '{\"free\":9,\"draining\":false}'"
# The fake fleet. `tasks --assignee` must return a readable (possibly empty)
# JSON array so the opt-in gate does not fail closed on an unreadable queue;
# with an empty queue the gate judges the show row, whose refill_ok:true opts
# the pinned ticket in. The dispatch count is tracked by the ticket-run stub
# appending to $HOME/dispatch-args (HOME is exported into the stub).
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[]' ;;
 'task show') echo '{"title":"busy fixture","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 *) exit 0 ;;
esac
STUB
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
cat "$HOME/route"
STUB
printf '%s\n' '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
chmod +x "$AUTOPILOT_FLEET_BIN" "$DISPATCH_REFILL_RESOLVE_DISPATCH"

wait_nonempty() {
  local file="$1" i
  for ((i=0; i<100; i++)); do
    [ -s "$file" ] && return 0
    sleep 0.1
  done
  return 1
}

# A ticket-run stub that appends its argv to $HOME/dispatch-args (so a
# dispatch is provably executed), copies $HOME/out.json to its --out, and
# returns <rc> (arg 2). The JSON (arg 1) is written to $HOME/out.json first,
# because embedding it inline would let its double-quotes re-parse inside the
# stub; only the numeric rc is expanded into the (unquoted) heredoc.
ticket_stub() {
  local json="$1" rc="$2"
  printf '%s\n' "$json" > "$HOME/out.json"
  cat > "$DISPATCH_REFILL_TICKET_RUN" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "\$HOME/dispatch-args"
out=""
while [ "\$#" -gt 0 ]; do if [ "\$1" = --out ]; then out="\$2"; break; fi; shift; done
[ -n "\$out" ] && cat "\$HOME/out.json" > "\$out"
exit "$rc"
STUB
  chmod +x "$DISPATCH_REFILL_TICKET_RUN"
}

reset_ledger() {
  rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" "$HOME/dispatch-args"
}
ledger_rows() {
  grep -c . "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 2>/dev/null || echo 0
}

# 10 valid 26-char ticket ids (charset 0-9A-HJKMNP-TV-Z).
IDS=()
for i in 1 2 3 4 5 6 7 8 9 10; do
  IDS+=("01HHHHHHHHHHHHHHHHHHHHHH$(printf '%02d' "$i")")
done

# ---- Phase 1: 10 tickets, the engine answers endpoint_busy and exits non-0 -> 0 failure rows ----
# Before the fix each busy answer was recorded (10 rows); the fix makes the
# transient endpoint-busy category, like lane_busy, write no row at all.
ticket_stub '{"task":"x","terminal":"impl_failed","detail":{"impl_rc":1,"impl_status":"engine_unavailable","error_category":"endpoint_busy","impl_reason":null},"steps":[{"step":"impl","status":"failed"}]}' 1
reset_ledger
for id in "${IDS[@]}"; do
  rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$id.json"
  out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$id" --foreground 2>&1)"; rc=$?
  assert_eq "$rc" '1' "endpoint_busy ticket $id returns the ticket-run rc 1 (no retry, no rc 75 leak)"
done
assert_eq "$(grep -c . "$HOME/dispatch-args" 2>/dev/null || echo 0)" '10' 'all 10 endpoint_busy tickets were dispatched (not refused)'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 'endpoint_busy (10 tickets) writes no failure ledger rows'

# ---- Phase 2: the same 10, the engine now succeeds -> all 10 re-pick and end rc 0 ----
# A busy answer must not park the ticket: with no failure row the next round
# re-picks every one of them and the run succeeds.
ticket_stub '{"task":"x","terminal":"merged","steps":[{"step":"impl","status":"ok"}]}' 0
rm -f "$HOME/dispatch-args"
for id in "${IDS[@]}"; do
  rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$id.json"
  out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$id" --foreground 2>&1)"; rc=$?
  assert_eq "$rc" '0' "re-picked ticket $id dispatches and ends rc 0 after the busy round"
done
assert_eq "$(grep -c . "$HOME/dispatch-args" 2>/dev/null || echo 0)" '10' 'all 10 tickets re-dispatched on the success round'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 'still no failure ledger rows after the busy tickets re-run to success'

# ---- Phase 3 (counter-example): a REAL failure (not busy) still records exactly one row ----
ticket_stub '{"task":"x","terminal":"impl_failed","detail":{"impl_rc":7,"impl_status":"failed","impl_reason":"real_boom"},"steps":[{"status":"failed","reason":"real_boom"}]}' 7
reset_ledger
id="${IDS[0]}"
rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$id.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$id" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '7' 'real failure returns its rc'
wait_nonempty "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" || fail 'real failure wrote no ledger row'
assert_eq "$(ledger_rows)" '1' 'real (non-busy) failure records exactly one row'
row="$(cat "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl")"
assert_contains "$row" '"reason":"real_boom"' 'the real failure reason is recorded'
assert_contains "$row" '"rc":7' 'the real failure rc is recorded'

# ---- Phase 4: the other two transient categories are dropped the same way ----
# overloaded and endpoint_unreachable are endpoint-busy answers too; each must
# write no row (the failure file must keep exactly Phase 3's one row).
for cat in overloaded endpoint_unreachable; do
  ticket_stub "{\"task\":\"x\",\"terminal\":\"impl_failed\",\"detail\":{\"impl_rc\":1,\"impl_status\":\"engine_unavailable\",\"error_category\":\"$cat\",\"impl_reason\":null},\"steps\":[{\"step\":\"impl\",\"status\":\"failed\"}]}" 1
  id="${IDS[1]}"
  rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$id.json"
  out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$id" --foreground 2>&1)"; rc=$?
  assert_eq "$rc" '1' "$cat ticket returns the ticket-run rc 1"
done
assert_eq "$(ledger_rows)" '1' 'overloaded and endpoint_unreachable add no rows (still only the real-failure row)'

finalize_test
