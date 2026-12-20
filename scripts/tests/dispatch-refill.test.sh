#!/usr/bin/env bash
. "$(dirname "$0")/../../hooks/tests/lib.sh"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/state" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TEST_TMP/repo"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fleet" DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/ticket" DISPATCH_REFILL_RESOLVE_DISPATCH="$TEST_TMP/resolve"
git -C "$TEST_TMP/repo" init -q
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo" update-ref refs/remotes/origin/develop HEAD
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P1"}]' ;;
 'task list') echo '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P2"}]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test"}' ;;
 *) exit 0 ;;
esac
STUB
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
cat "$HOME/route"
STUB
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
sleep 1
printf '%s\n' "$*" > "$HOME/args"
STUB
wait_nonempty() {
  local file="$1" i
  for ((i=0; i<100; i++)); do
    [ -s "$file" ] && return 0
    sleep 0.1
  done
  return 1
}
chmod +x "$AUTOPILOT_FLEET_BIN" "$DISPATCH_REFILL_RESOLVE_DISPATCH" "$DISPATCH_REFILL_TICKET_RUN"
echo '{"runner":"agy","model":"gemini"}' > "$HOME/route"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" 2>&1)"
assert_contains "$out" 'no_local_engine' 'cloud route rejected'
assert_file_absent "$HOME/args" 'cloud route not dispatched'
echo '{"runner":"local","model":"qwen-local","endpoint":"https://cloud.example.com"}' > "$HOME/route"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" 2>&1)"
assert_contains "$out" 'no_local_engine' 'local runner with cloud endpoint rejected'
assert_file_absent "$HOME/args" 'cloud endpoint not dispatched'
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"
assert_contains "$out" 'task=01CCCCCCCCCCCCCCCCCCCCCCCC' 'explicit seat queue wins over assignee-self'
# Restore the legacy fallback for the remaining cases.
sed -i '/tasks --assignee/d' "$AUTOPILOT_FLEET_BIN"
printf '%s\n' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' > "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" 2>&1)"
assert_contains "$out" 'stuck_repeat_failure:precondition_failed' 'repeated failure skipped'
assert_contains "$out" 'task=01BBBBBBBBBBBBBBBBBBBBBBBB' 'next task dispatched'
wait_nonempty "$HOME/args" || echo "timed out waiting for ticket arguments" >&2
assert_contains "$(cat "$HOME/args" 2>/dev/null)" '--impl-runner local --impl-model qwen-local' 'local engine passed to ticket-run'
# A failed run writes its structured reason to the shared state directory.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
sleep 1
while [ "$#" -gt 0 ]; do
  if [ "$1" = --out ]; then printf '%s\n' '{"steps":[{"status":"ok"},{"status":"failed","reason":"precondition_failed"}]}' > "$2"; break; fi
  shift
done
exit 7
STUB
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" >/dev/null 2>&1 || true
wait_nonempty "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" || echo "timed out waiting for failure record" >&2
row="$(cat "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 2>/dev/null)"
assert_contains "$row" '"reason":"precondition_failed"' 'failure reason recorded'
assert_contains "$row" '"rc":7' 'failure exit code recorded'
# The failures file records the REAL refusal reason from the impl log, never "skipped".
# End-to-end: a rail stub that refuses with {"status":"refused","reason":"already_merged"} →
# the real ticket-run parses the refusal into detail.impl_reason → dispatch-refill's wrapper
# records already_merged (not the "skipped" step statuses) in the failures file.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
cat > "$TEST_TMP/rail-refuse" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' '{"status":"refused","reason":"already_merged","fleet_task":"01CCCCCCCCCCCCCCCCCCCCCCCC"}'
exit 3
STUB
cat > "$TEST_TMP/ticket-real" <<STUB
#!/usr/bin/env bash
exec bash "$REPO_ROOT/scripts/ticket-run.sh" --no-push "\$@"
STUB
chmod +x "$TEST_TMP/rail-refuse" "$TEST_TMP/ticket-real"
export TICKET_RUN_HETERO="$TEST_TMP/rail-refuse"
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/ticket-real" \
  bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" >/dev/null 2>&1 || true
wait_nonempty "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" || echo "timed out waiting for refusal record" >&2
row="$(cat "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 2>/dev/null)"
assert_contains "$row" '"reason":"already_merged"' 'real refusal reason recorded, not skipped'
assert_not_contains "$row" '"reason":"skipped"' 'skipped never recorded as the failure reason'
# rc is ticket-run's OWN exit code (1 = impl_failed), not the rail's refusal rc (3).
assert_contains "$row" '"rc":1' 'ticket-run exit code recorded'
unset TICKET_RUN_HETERO
# Exercise the actual run_impl function with a second-round local endpoint.
cat > "$TEST_TMP/impl-stub" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/impl-args"
STUB
eval "$(sed -n '/^run_impl() {/,/^}/p' "$REPO_ROOT/scripts/ticket-run.sh")"
now_iso() { :; }
# run_impl reads APPROVED_SHA (--approved-sha passthrough) and LANE_BUSY_TIMEOUT (the lane-busy
# retry deadline) beyond the vars this case sets; under lib.sh's `set -u` an unset one kills the
# suite mid-run. Give both their script defaults: empty sha (no passthrough), 600s lane bound.
APPROVED_SHA= LANE_BUSY_TIMEOUT=600 \
FLEET_TASK=x BRANCH=x BASE=x REPO_ROOT="$TEST_TMP/repo" IMPL_RUNNER=local IMPL_MODEL=qwen IMPL_ENDPOINT=http://localhost:1234 ROUNDS=2 ALLOW_MERGED=0 TIMEOUT_IMPL=10 HETERO_SCRIPT="$TEST_TMP/impl-stub" WORKTREE_PARENT=
run_impl "$TEST_TMP/prompt"
assert_contains "$(cat "$HOME/impl-args")" '--endpoint http://localhost:1234' 'second round preserves implementation endpoint'
# The run_impl line above sets REPO_ROOT for its own scope and leaves it set; restore the repo
# root before the cases below, which resolve the script through $REPO_ROOT.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Ask (1): only `open` is pickable. task_accepted (the assignee already owns it) and
# result_reported (handed in) must never be re-picked, or one ticket gets double-dispatched.
# `tasks --assignee` is consulted before `task list`, so all rows go on the winning one.
# The two non-open rows outrank the open one (P0 < P1): were the state filter dropped, the pick
# would return a non-open row, so both assertions below go red — the filter is load-bearing.
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"task_accepted","priority":"P0"},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"result_reported","priority":"P0"}]' ;;
 'task list') echo '[]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test"}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"
assert_contains "$out" 'task=01AAAAAAAAAAAAAAAAAAAAAAAA' 'only open ticket is pickable'
assert_not_contains "$out" 'task=01BBBBBBBBBBBBBBBBBBBBBBBB' 'task_accepted is not re-picked'
assert_not_contains "$out" 'task=01DDDDDDDDDDDDDDDDDDDDDDDD' 'result_reported is not re-picked'
# Ask (2): re-dispatching the same ticket must rotate to a free branch when feat/auto-<id8>
# already exists, so the rail's already-exists precondition (rc 3) is never tripped.
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
git -C "$TEST_TMP/repo" branch feat/auto-aaaaaaaa 2>/dev/null || true
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"
assert_not_contains "$out" 'branch=feat/auto-aaaaaaaa ' 'occupied branch is not reused'
assert_contains "$out" 'branch=feat/auto-aaaaaaaa-r' 'branch rotated to a free name on re-dispatch'
# Different tickets share their last eight characters. Delay the first creation
# beyond detach so a lock released by the parent alone cannot protect it.
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
while [ "$1" != --branch ]; do shift; done
echo "$2" > "$HOME/$SEQUENCE.pick"
[ "$SEQUENCE" = first ] && sleep 2
git -C "$HOME/../repo" branch "$2" && echo "$2" > "$HOME/$SEQUENCE.created"
STUB
SEQUENCE=first bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo"
wait_nonempty "$HOME/first.pick" || fail 'first dispatch never started'
sed -i 's/01AAAAAAAAAAAAAAAAAAAAAAAA/01BBBBBBBBBBBBBBBBAAAAAAAA/g' "$AUTOPILOT_FLEET_BIN"
SEQUENCE=second bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat beta --repo-root "$TEST_TMP/repo"
wait_nonempty "$HOME/second.pick" || fail 'second dispatch never started'
assert_eq "$(cat "$HOME/second.pick")" 'feat/auto-aaaaaaaa-r2' 'second ticket skips pending r1'
wait_nonempty "$HOME/first.created" || fail 'first branch creation failed'
wait_nonempty "$HOME/second.created" || fail 'second branch creation failed'
# ---- --task: pin the courier's ticket (scripts/refill-adapter.sh passes it) ------------------------
# A (P0) outranks B (P1) in the queue: without --task the pick would take A. With --task B, only B
# is dispatched — the queue is not read and no other ticket is ever selected. Removing the --task
# handling makes the pick fall through to the queue and dispatch A, so both assertions below red.
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P0"},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P1"}]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"open","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/taskargs"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' '--task: the pinned ticket dispatches and returns 0'
assert_file_exists "$HOME/taskargs" '--task: the pinned ticket reached ticket-run'
assert_contains "$(cat "$HOME/taskargs" 2>/dev/null)" '--fleet-task 01BBBBBBBBBBBBBBBBBBBBBBBB' '--task: the pinned ticket is the one dispatched'
assert_not_contains "$(cat "$HOME/taskargs" 2>/dev/null)" '01AAAAAAAAAAAAAAAAAAAAAAAA' '--task: the higher-priority ticket ahead is not dispatched'
# ---- --task --foreground failure: the ledger row carries the rc and the reason -----------------------
# The failure recorder is called with the rc BEFORE the ledger file; a reversed order wrote a row to a
# file named by the rc (e.g. "7" in the cwd) and left the ledger itself untouched.
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do if [ "$1" = --out ]; then printf '%s\n' '{"steps":[{"status":"failed","reason":"fg_boom"}]}' > "$2"; break; fi; shift; done
exit 7
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '7' 'foreground pinned failure returns the ticket-run rc'
wait_nonempty "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" || fail 'foreground failure wrote no ledger row'
row="$(cat "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl")"
assert_contains "$row" '"rc":7' 'foreground failure rc recorded in the ledger'
assert_contains "$row" '"reason":"fg_boom"' 'foreground failure reason recorded in the ledger'
# ---- --task (pinned) refusals return NON-zero: the relay must not report ok for an undispatched lease -
# (a) no local engine available:
echo '{"runner":"agy","model":"cloud-1"}' > "$HOME/route"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinned task with no local engine exits 1 (not 0)'
assert_contains "$out" 'no local engine' 'the pinned no-engine refusal carries a reason'
assert_file_absent "$HOME/taskargs" 'the pinned no-engine refusal runs no ticket-run'
# (b) the ticket's per-ticket lock is held elsewhere:
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P1"}]' ;;
 'lock acquire')
   case "$3" in
     digest:*) printf 'lock %s is already held by another seat\n' "$3" >&2; exit 1 ;;
     *) echo "acquired: $3" ;;
   esac ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"open","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinned task with a held per-ticket lock exits 1 (not 0)'
assert_contains "$out" 'lock held elsewhere' 'the pinned held-lock refusal carries a reason'
assert_file_absent "$HOME/taskargs" 'the pinned held-lock refusal runs no ticket-run'
# ---- pinned mode accepts a ticket the seat ALREADY ACCEPTED (task_accepted / running) — a seat that
# took the ticket must be able to refill it itself (fleet 01MA5AK0K3HWX02JVDS3B8V4NF). The widened
# gate still refuses when a LIVE dispatch holds the ticket: the ticket's own digest lock held
# elsewhere, or a live admission lease (the existing held-lock machinery). Auto-pick keeps its
# only-open rule (the case above, unchanged).
# The recording ticket-run stub (the earlier --task cases installed a failing one): every case
# below that EXPECTS a dispatch reinstalls it.
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/taskargs"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
# (1) pinned + task_accepted + no live hold → dispatched (the stub records the call):
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"task_accepted","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinned task_accepted ticket with no live hold dispatches'
assert_file_exists "$HOME/taskargs" 'pinned task_accepted ticket reached ticket-run'
assert_contains "$(cat "$HOME/taskargs" 2>/dev/null)" '--fleet-task 01BBBBBBBBBBBBBBBBBBBBBBBB' 'pinned task_accepted ticket is the one dispatched'
# (1b) the same for a ticket the hub shows `running`:
sed -i 's/"state":"task_accepted"/"state":"running"/' "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinned running ticket with no live hold dispatches'
assert_file_exists "$HOME/taskargs" 'pinned running ticket reached ticket-run'
# (2) pinned + task_accepted + the ticket lock held by a live dispatch → refused, reason printed:
sed -i 's/"state":"running"/"state":"task_accepted"/' "$AUTOPILOT_FLEET_BIN"
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[]' ;;
 'lock acquire')
   case "$3" in
     digest:*) printf 'lock %s is already held by another seat\n' "$3" >&2; exit 1 ;;
     *) echo "acquired: $3" ;;
   esac ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"task_accepted","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinned task_accepted ticket with a held ticket lock exits 1 (not 0)'
assert_contains "$out" 'per-ticket lock held elsewhere' 'the held-lock refusal carries the reason'
assert_file_absent "$HOME/taskargs" 'the held-lock refusal runs no ticket-run'
# (2b) the same refusal when the ticket's admission lease is held (lease_held), the OTHER live-hold
# shape of the existing machinery:
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
mkdir -p "$AUTOPILOT_STATE_DIR/refill-leases"
printf '{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","attempt_id":"live1","stage":"running","lease_until":%s,"pid":%s}\n' "$(( $(date +%s) + 6000 ))" "$$" > "$AUTOPILOT_STATE_DIR/refill-leases/01BBBBBBBBBBBBBBBBBBBBBBBB.json"
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"task_accepted","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinned task_accepted ticket with a live admission lease ends refused-but-ok'
assert_contains "$out" 'refill: blocked' 'the live-lease refusal prints the blocked line'
assert_file_absent "$HOME/taskargs" 'the live-lease refusal runs no ticket-run'
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
# (3) pinned + result_reported → refused, the widened message names the state:
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"result_reported","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinned result_reported ticket exits 1 (not 0)'
assert_contains "$out" 'state not dispatchable (state=result_reported)' 'the result_reported refusal names the state'
assert_file_absent "$HOME/taskargs" 'the result_reported refusal runs no ticket-run'
# ---- pinseat (a): a queue=true ticket named to another seat is not picked -----------------
# Negative control on the old picker: the other-seat row is open/queued and would dispatch.
PIN_OTHER="01P1NTHERSEAT0000000000001"
PIN_SELF="01P1NSE1FSEAT0000000000001"
PIN_NONE="01P1NN0NESEAT0000000000001"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$PIN_OTHER","state":"open","queue":true,"to":"fleet-glm--claude","assignee":"fleet-glm--claude","priority":"P0","title":"pinned-other"}]' ;;
 'task list') echo '[{"task_id":"$PIN_OTHER","state":"open","queue":true,"to":"fleet-glm--claude","assignee":"fleet-glm--claude","priority":"P0","title":"pinned-other"}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
 'task show') echo '{"title":"pinned-other","state":"open","queue":true,"to":"fleet-glm--claude","assignee":"fleet-glm--claude","waiting_on":null}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
echo '{"runner":"local","model":"qwen4-a3b"}' > "$HOME/route"
rm -f "$HOME/args" "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinseat: other-seat queue ticket exits 0 with nothing dispatched'
assert_contains "$out" 'pinned_to_other_seat' 'pinseat: skip line names pinned_to_other_seat'
assert_file_absent "$HOME/args" 'pinseat: other-seat ticket starts 0 refill runs'
assert_file_absent "$HOME/taskargs" 'pinseat: other-seat ticket does not reach ticket-run'
# Negative control: named to this seat, and unnamed, are still picked.
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$PIN_SELF","state":"open","to":"alpha","assignee":"alpha","priority":"P0","title":"pinned-self"}]' ;;
 'task list') echo '[{"task_id":"$PIN_SELF","state":"open","to":"alpha","assignee":"alpha","priority":"P0","title":"pinned-self"}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
 'task show') echo '{"title":"pinned-self","state":"open","to":"alpha","assignee":"alpha"}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/args"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
rm -f "$HOME/args"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinseat: ticket named to this seat is dispatched'
assert_file_exists "$HOME/args" 'pinseat: named-to-this-seat ticket reaches ticket-run'
assert_contains "$(cat "$HOME/args" 2>/dev/null)" "--fleet-task $PIN_SELF" 'pinseat: named-to-this-seat ticket is the one dispatched'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed"}]' ;;
 'task list') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed"}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
 'task show') echo '{"title":"unnamed","state":"open"}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/args"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinseat: unnamed ticket is dispatched'
assert_contains "$(cat "$HOME/args" 2>/dev/null)" "--fleet-task $PIN_NONE" 'pinseat: unnamed ticket is the one dispatched'
# ---- pinseat (b): local a3b engine_unavailable retries once on cursor grok -----------------
# Fake a3b runner returns engine_unavailable. Negative control on the old launcher: one
# ticket-run call, refill fails. After the fix: a second launch with cursor grok, rc not fail.
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed"}]' ;;
 'task list') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed"}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
 'task show') echo '{"title":"unnamed","state":"open"}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
engine=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--engine" ]; then engine="$2"; shift 2; continue; fi
  shift
done
if [ "$engine" = "cursor" ] || [ "$engine" = "grok-4.7-low" ] || [ "$engine" = "cursor-grok-4.7-low" ]; then
  printf '%s\n' '{"runner":"cursor","model":"grok-4.7-low","mode":"default","agent":"","source":"test"}'
else
  printf '%s\n' '{"runner":"local","model":"qwen4-a3b","mode":"default","agent":"","source":"test"}'
fi
STUB
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
: > "$HOME/ticket-calls"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$HOME/ticket-calls"
out=""
prev=""
runner=""
for a in "$@"; do
  [ "$prev" = "--out" ] && out="$a"
  [ "$prev" = "--impl-runner" ] && runner="$a"
  prev="$a"
done
if [ "$runner" = "local" ] || [ "$runner" = "cc-shim" ]; then
  [ -n "$out" ] && printf '%s\n' '{"status":"engine_unavailable","reason":"engine_unavailable","impl_reason":"engine_unavailable"}' > "$out"
  exit 1
fi
[ -n "$out" ] && printf '%s\n' '{"terminal":"merged","status":"ok"}' > "$out"
exit 0
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:9"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinseat: a3b engine_unavailable retry is not fail'
assert_eq "$(grep -c . "$HOME/ticket-calls" 2>/dev/null || true)" '2' 'pinseat: a3b unavailable launches ticket-run twice'
assert_contains "$(sed -n '1p' "$HOME/ticket-calls" 2>/dev/null)" '--impl-model qwen4-a3b' 'pinseat: first launch is local a3b'
assert_contains "$(sed -n '2p' "$HOME/ticket-calls" 2>/dev/null)" '--impl-runner cursor' 'pinseat: second launch uses cursor'
assert_contains "$(sed -n '2p' "$HOME/ticket-calls" 2>/dev/null)" '--impl-model grok-4.7-low' 'pinseat: second launch uses grok-4.7-low'
# ---- pinseat (c): the configured chain keys (agy/grok/glm) REFUSE to resolve; cursor carries the retry
# The live defect (fleet 01MA8AQTAHF2576FVR06953AYX): the chain is the FAMILY list
# (scripts/lib/fallback-chain.js chains.implementer = agy grok glm), but resolve-dispatch only
# knows the routing-table implementer engines (qwen4-35b-a3b, cursor-grok-4.7-low). A resolver
# that exits 1 on the three family keys and serves --engine cursor: the retry must still reach
# cursor (grok's routing-table alias). Without the fix the function retires with rc 1 and
# silently — ticket-calls stays at one line and the second-launch assertions below go red.
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
engine=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--engine" ]; then engine="$2"; shift 2; continue; fi
  shift
done
if [ "$engine" = "cursor" ]; then
  printf '%s\n' '{"runner":"cursor","model":"grok-4.7-low","mode":"default","agent":"","source":"test"}'
  exit 0
fi
if [ -z "$engine" ]; then
  printf '%s\n' '{"runner":"local","model":"qwen4-a3b","mode":"default","agent":"","source":"test"}'
  exit 0
fi
echo "resolve-dispatch: engine $engine unavailable" >&2
exit 1
STUB
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
: > "$HOME/ticket-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pinseat (c): chain keys unresolvable still retries on the routing-table seat'
assert_eq "$(grep -c . "$HOME/ticket-calls" 2>/dev/null || true)" '2' 'pinseat (c): a3b unavailable launches ticket-run twice'
assert_contains "$(sed -n '1p' "$HOME/ticket-calls" 2>/dev/null)" '--impl-model qwen4-a3b' 'pinseat (c): first launch is local a3b'
assert_contains "$(sed -n '2p' "$HOME/ticket-calls" 2>/dev/null)" '--impl-runner cursor' 'pinseat (c): second launch runner is cursor'
assert_contains "$(sed -n '2p' "$HOME/ticket-calls" 2>/dev/null)" '--impl-model grok-4.7-low' 'pinseat (c): second launch uses grok-4.7-low'
# Negative control: when the routing-table seat (cursor) also refuses to resolve, the retreat
# prints one log line and does NOT retry — neither a silent no-op nor a third launch passes.
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
engine=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--engine" ]; then engine="$2"; shift 2; continue; fi
  shift
done
if [ -z "$engine" ]; then
  printf '%s\n' '{"runner":"local","model":"qwen4-a3b","mode":"default","agent":"","source":"test"}'
  exit 0
fi
echo "resolve-dispatch: engine $engine unavailable" >&2
exit 1
STUB
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
: > "$HOME/ticket-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinseat (c): no resolvable engine returns the failed-run rc'
assert_eq "$(grep -c . "$HOME/ticket-calls" 2>/dev/null || true)" '1' 'pinseat (c): no resolvable engine does not retry'
assert_contains "$out" 'a3b fallback: no resolvable engine (tried agy grok glm cursor)' 'pinseat (c): total failure logs one line, not silent'
finalize_test
