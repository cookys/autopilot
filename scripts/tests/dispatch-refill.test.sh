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
 'tasks --assignee') echo '[{"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","title":"test","state":"open","priority":"P1","refill_ok":true}]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"title":"test","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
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
# The classic single-shot path reads the local gateway's free slots before the lease; give it
# a readable, non-full gateway so the pre-existing single-path cases dispatch as before. The
# target-gateway section below re-points this seam at its own file.
printf '%s\n' '{"free":9,"draining":false}' > "$TEST_TMP/gw-default.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$TEST_TMP/gw-default.json\""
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
sed -i "s|'task list') exit 1 ;;|'task list') echo '[{\"task_id\":\"01AAAAAAAAAAAAAAAAAAAAAAAA\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"01BBBBBBBBBBBBBBBBBBBBBBBB\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P2\",\"refill_ok\":true}]' ;;|" "$AUTOPILOT_FLEET_BIN"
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
 'tasks --assignee') echo '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","title":"test","state":"open","priority":"P1","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","title":"test","state":"task_accepted","priority":"P0","refill_ok":true},{"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","title":"test","state":"result_reported","priority":"P0","refill_ok":true}]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"title":"test","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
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
 'tasks --assignee') echo '[{"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","title":"test","state":"open","priority":"P0","refill_ok":true},{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","title":"test","state":"open","priority":"P1","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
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
 'tasks --assignee') echo '[{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","title":"test","state":"open","priority":"P1","refill_ok":true}]' ;;
 'lock acquire')
   case "$3" in
     digest:*) printf 'lock %s is already held by another seat\n' "$3" >&2; exit 1 ;;
     *) echo "acquired: $3" ;;
   esac ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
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
  'task show') echo '{"title":"test","state":"task_accepted","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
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
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"title":"test","state":"task_accepted","waiting_on":null,"refill_ok":true}' ;;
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
printf '{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","attempt_id":"live1","stage":"running","lease_until":%s,"pid":%s,"refill_ok":true}\n' "$(( $(date +%s) + 6000 ))" "$$" > "$AUTOPILOT_STATE_DIR/refill-leases/01BBBBBBBBBBBBBBBBBBBBBBBB.json"
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
  'task show') echo '{"title":"test","state":"task_accepted","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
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
  'task show') echo '{"title":"test","state":"result_reported","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinned result_reported ticket exits 1 (not 0)'
assert_contains "$out" 'state not dispatchable (state=result_reported)' 'the result_reported refusal names the state'
assert_file_absent "$HOME/taskargs" 'the result_reported refusal runs no ticket-run'
# ---- lane_busy reaching refill is not retried and not recorded as a failure -----
# dispatch-hetero now answers lane_busy with rc 75, but refill runs ticket-run,
# which waits on lane_busy by JSON status and only ends impl_failed at its own
# bound. If a lane_busy answer does surface here (ticket-run's own impl_failed
# with the lane_busy reason), it is TRANSIENT: the foreground path must not write
# a refill-sweep-failures.jsonl row for it and must not re-dispatch — a real
# failure still writes its row (the fg_boom case above).
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee') echo '[{"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"open","priority":"P1","title":"lane busy fixture","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
 'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$HOME/lane-busy-args"
while [ "$#" -gt 0 ]; do if [ "$1" = --out ]; then printf '%s\n' '{"terminal":"impl_failed","steps":[{"status":"impl_failed","detail":{"impl_reason":"lane_busy: the ticket lane lock was still held after 2s of waiting"}}]}' > "$2"; break; fi; shift; done
exit 1
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
# Clear any admission lease left by earlier cases for this ticket: a stale
# unexpired record makes the foreground run exit `refill: blocked` (rc 0)
# before ticket-run ever runs.
rm -f "$HOME/lane-busy-args" "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" "$AUTOPILOT_STATE_DIR/refill-leases/01BBBBBBBBBBBBBBBBBBBBBBBB.json"
assert_file_absent "$HOME/lane-busy-args" 'lane_busy: args file empty before the case (append counts are meaningful)'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'lane_busy impl_failed returns ticket-run rc 1 (no refill retry, no rc 75 leak)'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 'lane_busy impl_failed writes no failure ledger row'
assert_eq "$(grep -c . "$HOME/lane-busy-args")" '1' 'lane_busy dispatched exactly once — no retry'
# ---- lane_busy by rc 75 alone (no lane_busy marker in --out) is also transient -----
# A bare rc 75 with an otherwise plain failure JSON must likewise write no row.
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$HOME/lane-busy-args"
while [ "$#" -gt 0 ]; do if [ "$1" = --out ]; then printf '%s\n' '{"steps":[{"status":"failed","reason":"generic"}]}' > "$2"; break; fi; shift; done
exit 75
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
rm -f "$HOME/lane-busy-args" "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" "$AUTOPILOT_STATE_DIR/refill-leases/01BBBBBBBBBBBBBBBBBBBBBBBB.json"
assert_file_absent "$HOME/lane-busy-args" 'rc 75: args file empty before the case (append counts are meaningful)'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '75' 'rc 75 passes through unchanged'
assert_file_absent "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" 'rc 75 writes no failure ledger row'
assert_eq "$(grep -c . "$HOME/lane-busy-args")" '1' 'rc 75 dispatched exactly once — no retry'
# ---- a real failure still writes a row after the lane_busy cases ------------------
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do if [ "$1" = --out ]; then printf '%s\n' '{"steps":[{"status":"failed","reason":"real_boom"}]}' > "$2"; break; fi; shift; done
exit 7
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" "$AUTOPILOT_STATE_DIR/refill-leases/01BBBBBBBBBBBBBBBBBBBBBBBB.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01BBBBBBBBBBBBBBBBBBBBBBBB --foreground 2>&1)"; rc=$?
assert_eq "$rc" '7' 'real failure returns its rc'
wait_nonempty "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" || fail 'real failure wrote no ledger row after lane_busy cases'
row="$(cat "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl")"
assert_contains "$row" '"reason":"real_boom"' 'real failure still recorded after lane_busy guard'
assert_contains "$row" '"rc":7' 'real failure rc recorded after lane_busy guard'
# ---- pinseat (a): a queue=true ticket named to another seat is not picked -----------------
# Negative control on the old picker: the other-seat row is open/queued and would dispatch.
PIN_OTHER="01P1NTHERSEAT0000000000001"
PIN_SELF="01P1NSE1FSEAT0000000000001"
PIN_NONE="01P1NN0NESEAT0000000000001"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$PIN_OTHER","state":"open","queue":true,"to":"fleet-glm--claude","assignee":"fleet-glm--claude","priority":"P0","title":"pinned-other","refill_ok":true}]' ;;
 'task list') echo '[{"task_id":"$PIN_OTHER","state":"open","queue":true,"to":"fleet-glm--claude","assignee":"fleet-glm--claude","priority":"P0","title":"pinned-other","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"pinned-other","state":"open","queue":true,"to":"fleet-glm--claude","assignee":"fleet-glm--claude","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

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
 'tasks --assignee') echo '[{"task_id":"$PIN_SELF","state":"open","to":"alpha","assignee":"alpha","priority":"P0","title":"pinned-self","refill_ok":true}]' ;;
 'task list') echo '[{"task_id":"$PIN_SELF","state":"open","to":"alpha","assignee":"alpha","priority":"P0","title":"pinned-self","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"pinned-self","state":"open","to":"alpha","assignee":"alpha","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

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
 'tasks --assignee') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed","refill_ok":true}]' ;;
 'task list') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"unnamed","state":"open","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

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
 'tasks --assignee') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed","refill_ok":true}]' ;;
 'task list') echo '[{"task_id":"$PIN_NONE","state":"open","priority":"P1","title":"unnamed","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"unnamed","state":"open","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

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
# Pin the chain this assertion exercises; the production routing order may change.
printf '%s\n' '{"chains":{"implementer":["agy","grok","glm"]}}' > "$TEST_TMP/pinseat-chain.json"
out="$(AUTOPILOT_FALLBACK_CHAIN_FILE="$TEST_TMP/pinseat-chain.json" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pinseat (c): no resolvable engine returns the failed-run rc'
assert_eq "$(grep -c . "$HOME/ticket-calls" 2>/dev/null || true)" '1' 'pinseat (c): no resolvable engine does not retry'
# zhipu is a repo-allowlist family (aa82f7c8a2, PM 01MB4ZW4868): this sandbox repo is off the
# allowlist, so the glm seat is skipped before any resolve and is not among the tried.
assert_contains "$out" 'a3b fallback: no resolvable engine (tried agy grok cursor)' 'pinseat (c): total failure logs one line, not silent'
# ============================== --target: the water-level round (lane-pipe-cutover u1) =============================
# The queue-owner quota state machine is absorbed into dispatch-refill's --target N: strictly
# single shot (no resident mode, no watch, no sleep loop, and no --once flag exists), ONE
# per-seat flock around the recompute + claim, started <= min(max(0, N - active - reserved), S),
# and one census row {at,seat,target,active,reserved,eligible,cap,started,reason} per round in
# <state>/refill-census.jsonl (started=0 is legal when nothing is eligible). Every start is one
# detached single-ticket round (a self re-invocation --task <id> --foreground) that rides the
# FULL classic path — eligibility, claims, and the admission lease that consumes the round's
# reservation through its token.
T22="$(printf 'A%.0s' $(seq 1 22))"  # 22 A's: every id below is exactly 26 chars
install_target_fleet() { # <queue-json> — the target round's queue read stub (fixed show/lock rows)
  printf '%s\n' "$1" > "$TEST_TMP/fleet-queue.json"
  cat > "$AUTOPILOT_FLEET_BIN" <<EOF
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') cat "$TEST_TMP/fleet-queue.json" ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
EOF
  chmod +x "$AUTOPILOT_FLEET_BIN"
}
wait_lines() { # <file> <n> — bounded wait until the file has >= n lines
  local f="$1" want="$2" i n
  for ((i = 0; i < 150; i++)); do
    n="$(grep -c . "$f" 2>/dev/null || true)"
    [ "${n:-0}" -ge "$want" ] && return 0
    sleep 0.1
  done
  return 1
}
lease_count() { find "$AUTOPILOT_STATE_DIR/refill-leases" -name '*.json' 2>/dev/null | grep -c . || true; }
lease_gone() { local i; for ((i = 0; i < 60; i++)); do [ "$(lease_count)" -eq 0 ] && return 0; sleep 0.1; done; return 1; }
# The recording ticket-run: the spawned starts run through it in the foreground; each run
# appends its fleet-task id so the test can count real runs (a refused start never reaches it).
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
task=""
prev=""
for a in "$@"; do [ "$prev" = "--fleet-task" ] && task="$a"; prev="$a"; done
printf '%s\n' "$task" >> "$HOME/target-calls"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
# The target round reads the local gateway's free slots through the ONE slots reader
# (scripts/lib/local-impl-slot.js). The stub rides the module's own cmd seam; the default
# 9 free slots IS the round's cap whenever S is absent (no --slots, unset
# REFILL_TARGET_SLOTS) and leaves every explicit --slots case untouched. Individual cases
# rewrite the file (or export a failing command) to exercise the bound.
GW_SLOTS_JSON="$TEST_TMP/gw-slots.json"
printf '%s\n' '{"free":9,"draining":false}' > "$GW_SLOTS_JSON"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$GW_SLOTS_JSON\""
rm -f "$HOME/target-calls" "$AUTOPILOT_STATE_DIR/refill-census.jsonl" "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl" "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
# ---- target-below-target: a seat below its target starts up to the water level, no further -------------
# Three eligible tickets, --target 2 (no --slots: S is absent — 01MATKAC9X5G9PBB9PMWDXQ44C
# removed the LOCAL_START_CAP fallback — so the water level and the gateway's free slots bound
# the round; the water level is the tighter): exactly 2 start — P0 and P1 — the P3 is NOT
# started, the census row says started=2,
# and the spawned children actually run (reservation consumed, lease ended, store back to empty).
BT1="01T${T22}1" ; BT2="01T${T22}2" ; BT3="01T${T22}3"
install_target_fleet "[{\"task_id\":\"$BT1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$BT2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"$BT3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P3\",\"refill_ok\":true}]"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-below --repo-root "$TEST_TMP/repo" --target 2 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-below: the round exits 0'
assert_contains "$out" 'target=2 active=0 reserved=0 eligible=3 cap=2 started=2' 'target-below: starts up to the water level'
assert_contains "$out" "ids=$BT1 $BT2" 'target-below: the two highest-priority tickets start'
assert_not_contains "$out" " $BT3" 'target-below: the third eligible ticket does not start'
wait_lines "$HOME/target-calls" 2 || fail 'target-below: the spawned starts never reached ticket-run'
assert_eq "$(grep -c . "$HOME/target-calls")" '2' 'target-below: exactly two runs reached ticket-run'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"target":2,' 'target-below: the census row records the target'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"started":2' 'target-below: the census row records started=2'
assert_eq "$(grep -c . "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl")" '2' 'target-below: one starts-ledger row per start'
lease_gone || fail 'target-below: the spawned runs never ended their leases'
assert_eq "$(lease_count)" '0' 'target-below: no live lease record remains after the runs end'
# ---- target-slots-min-semantics: started <= min(max(0, N - active - reserved), S) -------------------------
# (a) S (--slots) is the tighter bound: 5 eligible, target 5, slots 2 -> 2 start.
ST1="01T${T22}4" ; ST2="01T${T22}5" ; ST3="01T${T22}B" ; ST4="01T${T22}C" ; ST5="01T${T22}D"
install_target_fleet "[{\"task_id\":\"$ST1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$ST2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"$ST3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P2\",\"refill_ok\":true},{\"task_id\":\"$ST4\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P3\",\"refill_ok\":true},{\"task_id\":\"$ST5\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P4\",\"refill_ok\":true}]"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; : > "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl"
rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-min-a --repo-root "$TEST_TMP/repo" --target 5 --slots 2 2>&1)"
assert_contains "$out" 'eligible=5 cap=2 started=2' 'target-slots (a): the explicit --slots caps the round'
wait_lines "$HOME/target-calls" 2 || fail 'target-slots (a): the starts never ran'
assert_eq "$(grep -c . "$HOME/target-calls")" '2' 'target-slots (a): exactly two runs (S caps, not N)'
lease_gone || fail 'target-slots (a): leases never ended'
# (b) the water level is the tighter bound: the same 5 eligible, target 1, no --slots (S absent) -> 1 starts.
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-min-b --repo-root "$TEST_TMP/repo" --target 1 2>&1)"
assert_contains "$out" 'cap=1 started=1' 'target-slots (b): the water level caps the round'
assert_contains "$out" "ids=$ST1" 'target-slots (b): only the first eligible starts'
wait_lines "$HOME/target-calls" 1 || fail 'target-slots (b): the start never ran'
assert_eq "$(grep -c . "$HOME/target-calls")" '1' 'target-slots (b): exactly one run'
lease_gone || fail 'target-slots (b): leases never ended'
# (c) target 0: nothing starts, and started=0 with reason at_target is the LEGAL census row.
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-min-c --repo-root "$TEST_TMP/repo" --target 0 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-slots (c): target 0 exits 0'
assert_contains "$out" 'target=0 active=0 reserved=0 eligible=5 cap=0 started=0 reason=at_target' 'target-slots (c): zero target is a legal no-start round'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"started":0,"reason":"at_target"' 'target-slots (c): the census row is the at_target no-start'
# (d) the gateway's free count is the bound when S is absent (01MATKAC9X5G9PBB9PMWDXQ44C:
# the LOCAL_START_CAP fallback is gone): 5 eligible, target 10, no --slots -> cap = min(10,
# F=9) = 9, so all five start. (On the pre-change base S=4, this read cap=4 started=4 — the
# red that proves the hardcoded cap is what this case retires.)
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-min-d --repo-root "$TEST_TMP/repo" --target 10 --dry-run 2>&1)"
assert_contains "$out" 'eligible=5 cap=9 started=5 reason=ok' 'target-slots (d): no S — the gateway free count caps the round, not a hardcoded 4'
# ---- target-no-eligible: the blocked classes never start; the clean control does -------------------------
# Migrated from the old test-qo (queue-owner) blocked-class assertions into the water-level
# vocabulary: a typed-wait ticket, a waiting ticket and an other-seat ticket are never started
# (the round's eligibility filter is the same dispatch-skip seat guard + state rule the old
# owner's schedule() ran), and one unmarked ticket on the same queue still starts (the control
# that proves the refusals are the predicate's, not a general block).
NB1="01T${T22}E" ; NB2="01T${T22}F" ; NB3="01T${T22}G" ; NB4="01T${T22}H"
install_target_fleet "[{\"task_id\":\"$NB1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"waiting_on\":\"typed\",\"refill_ok\":true},{\"task_id\":\"$NB2\",\"title\":\"test\",\"state\":\"waiting\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"$NB3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P2\",\"queue\":true,\"to\":\"other-seat\",\"assignee\":\"other-seat\",\"refill_ok\":true},{\"task_id\":\"$NB4\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P3\",\"refill_ok\":true}]"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; : > "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl"
rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-no-elig --repo-root "$TEST_TMP/repo" --target 2 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-no-eligible: the round exits 0'
assert_contains "$out" 'eligible=1 cap=2 started=1' 'target-no-eligible: only the unmarked ticket is eligible'
assert_contains "$out" "ids=$NB4" 'target-no-eligible: the control ticket starts (refusals are the predicates, not a general block)'
# The blocked tickets must not be STARTED (the summary line's ids): NB3 gets a visible skip line
# on stderr, which is the refusal, not a start — so check the summary, not the whole output.
summary_line="$(printf '%s\n' "$out" | grep -m1 '^refill: target ')"
assert_not_contains "$summary_line" "$NB1" 'target-no-eligible: the typed-wait ticket never starts'
assert_not_contains "$summary_line" "$NB2" 'target-no-eligible: the waiting ticket never starts'
assert_not_contains "$summary_line" "$NB3" 'target-no-eligible: the other-seat ticket never starts'
assert_contains "$out" 'skip task='"$NB3"' reason=pinned_to_other_seat' 'target-no-eligible: the other-seat refusal is reported, not silent'
wait_lines "$HOME/target-calls" 1 || fail 'target-no-eligible: the control ticket never ran'
assert_eq "$(grep -c . "$HOME/target-calls")" '1' 'target-no-eligible: exactly the control ticket ran'
lease_gone || fail 'target-no-eligible: leases never ended'
# Migrated fail-closed: an UNREADABLE queue is a refusal, never a guess — started=0 (legal) with
# the queue reason on the census row, exit 0, nothing dispatched (the old owner blocked its
# unreadable rows and failed closed; the round does the same for the whole read).
printf 'not json\n' > "$TEST_TMP/fleet-queue.json"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-no-elig --repo-root "$TEST_TMP/repo" --target 2 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-no-eligible (unreadable queue): exits 0, nothing dispatched'
assert_contains "$out" 'started=0 reason=queue_unreadable' 'target-no-eligible (unreadable queue): the refusal is visible on stdout'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"reason":"queue_unreadable"' 'target-no-eligible (unreadable queue): the census row names it'
assert_file_absent "$HOME/target-calls" 'target-no-eligible (unreadable queue): nothing reached ticket-run'
# ---- target-claim-conflict: a ticket already held by a live lease is refused, never reserved over --------
CC1="01T${T22}J"
install_target_fleet "[{\"task_id\":\"$CC1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]"
mkdir -p "$AUTOPILOT_STATE_DIR/refill-leases"
# A live, unexpired lease record for the ticket (holder pid $$ is the test's own live process):
# the round must refuse both entries and leave the record byte-for-byte untouched.
CC1_BEFORE='{"task_id":"'"$CC1"'","attempt_id":"live1","stage":"running","lease_until":'"$(( $(date +%s) + 6000 ))"',"pid":'$$',"seat":"t-conflict"}'
printf '%s\n' "$CC1_BEFORE" > "$AUTOPILOT_STATE_DIR/refill-leases/$CC1.json"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-conflict --repo-root "$TEST_TMP/repo" --target 4 --task "$CC1" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-claim-conflict (pinned): the round exits 0'
assert_contains "$out" 'TARGET_NOT_STARTED' 'target-claim-conflict (pinned): the held ticket is refused'
assert_not_contains "$out" 'TARGET_ADMITTED=1' 'target-claim-conflict (pinned): nothing is admitted over the live hold'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-conflict --repo-root "$TEST_TMP/repo" --target 4 2>&1)"
assert_contains "$out" 'started=0 reason=no_eligible' 'target-claim-conflict (queue): the held ticket is not eligible, started=0 is legal'
assert_eq "$(cat "$AUTOPILOT_STATE_DIR/refill-leases/$CC1.json")" "$CC1_BEFORE" 'target-claim-conflict: the live lease record is not rewritten'
assert_file_absent "$HOME/target-calls" 'target-claim-conflict: nothing reached ticket-run'
rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$CC1.json"
# ---- target-unexpired-reservation: a prior round's unexpired reservation (dead round pid) is a HOLD ----
# The admitting --target round exits (its pid dies) BEFORE the spawned child consumes the
# reservation, so the next round must (a) count the unexpired reserved: 1 record as reserved
# regardless of the round's dead pid (it cannot admit past the water level) and (b) refuse to
# reserve over it. Liveness is pinned via the REFILL_CLAIM_PROC_ROOT seam (a dead pid file) so the
# case is deterministic; a live pid would need a real (and flaky) process to die.
UR1="01T${T22}N" ; UR2="01T${T22}P"
install_target_fleet "[{\"task_id\":\"$UR1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$UR2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true}]"
mkdir -p "$AUTOPILOT_STATE_DIR/refill-leases" "$TEST_TMP/ur-proc"
echo "dead" > "$TEST_TMP/ur-proc/424242"
printf '{"task_id":"%s","attempt_id":"seed","stage":"reserved","reserved":1,"seat":"t-ur","pid":424242,"reserve_token":"seedtok","lease_until":%s}\n' "$UR1" "$(( $(date +%s) + 6000 ))" > "$AUTOPILOT_STATE_DIR/refill-leases/$UR1.json"
ur_before="$(cat "$AUTOPILOT_STATE_DIR/refill-leases/$UR1.json")"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
# (a) the queue round counts the dead-pid unexpired reservation as reserved: headroom 2-0-1 = 1.
out="$(REFILL_CLAIM_PROC_ROOT="$TEST_TMP/ur-proc" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-ur --repo-root "$TEST_TMP/repo" --target 2 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-unexpired-reservation: the dry-run round exits 0'
assert_contains "$out" 'active=0 reserved=1' 'target-unexpired-reservation: the dead-pid unexpired reservation counts as reserved'
assert_contains "$out" 'cap=1' 'target-unexpired-reservation: headroom is 1, not 2 (cannot admit past the level)'
# (b) the pinned round refuses to reserve over the held ticket and leaves it byte-for-byte untouched.
out="$(REFILL_CLAIM_PROC_ROOT="$TEST_TMP/ur-proc" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-ur --repo-root "$TEST_TMP/repo" --target 2 --task "$UR1" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-unexpired-reservation: the pinned round exits 0'
assert_contains "$out" 'TARGET_NOT_STARTED' 'target-unexpired-reservation: the held ticket is refused, never reserved over'
assert_not_contains "$out" 'TARGET_ADMITTED=1' 'target-unexpired-reservation: nothing is admitted over the hold'
assert_eq "$(cat "$AUTOPILOT_STATE_DIR/refill-leases/$UR1.json")" "$ur_before" 'target-unexpired-reservation: the held reservation is not rewritten'
rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$UR1.json"
rm -rf "$TEST_TMP/ur-proc"
# ---- target-nonterminal-completion: non-terminal completion rows occupy NO slot without a live lease --
# A store with several non-terminal completion rows and NO live lease must report active=0 and
# start the next eligible ticket. Before the fix target_occupying_extra folded every
# completion/attempt/start id into active forever, so stale rows filled the water level.
NT1="01T${T22}Q" ; NT2="01T${T22}R" ; NT3="01T${T22}S" ; NT4="01T${T22}T"
NT_STORE="$TEST_TMP/nonterm-store"
for nt in "$NT1" "$NT2" "$NT3"; do
  sha="$(printf '%s' "$nt" | sha1sum | cut -c1-40)"
  mkdir -p "$NT_STORE/completion/$nt"
  printf '{"schema_version":1,"task":"%s","stage":"committed"}\n' "$nt" > "$NT_STORE/completion/$nt/$sha.json"
done
install_target_fleet "[{\"task_id\":\"$NT4\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]"
: > "$HOME/target-calls"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
out="$(REFILL_CLAIM_STORE="$NT_STORE" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-nonterm --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-nonterminal-completion: the round exits 0'
assert_contains "$out" 'active=0 reserved=0 eligible=1 cap=1 started=1' 'target-nonterminal-completion: stale non-terminal rows occupy no slot and the ticket starts'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"active":0' 'target-nonterminal-completion: the census records active=0'
wait_lines "$HOME/target-calls" 1 || fail 'target-nonterminal-completion: the eligible ticket never reached ticket-run'
assert_eq "$(grep -c "^$NT4$" "$HOME/target-calls")" '1' 'target-nonterminal-completion: the eligible ticket started once'
# ---- target-tip-branch-no-live-lease: an ahead branch with no live lease occupies no slot, is not re-dispatched
TIP_REPO="$TEST_TMP/repo-tip-nolease"
TIP_TASK="01T${T22}V" ; TIP_CLEAN="01T${T22}W"
mkdir -p "$TIP_REPO"
git -C "$TIP_REPO" init -q -b develop
git -C "$TIP_REPO" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TIP_REPO" update-ref refs/remotes/origin/develop HEAD
git -C "$TIP_REPO" -c user.name=test -c user.email=test checkout -q -b fix/tip-ahead origin/develop
git -C "$TIP_REPO" -c user.name=test -c user.email=test commit -q --allow-empty -m "ahead work

Fleet-Task: $TIP_TASK"
git -C "$TIP_REPO" update-ref refs/remotes/origin/fix/tip-ahead HEAD
install_target_fleet "[{\"task_id\":\"$TIP_TASK\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$TIP_CLEAN\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true}]"
mkdir -p "$TEST_TMP/tip-store"
: > "$HOME/target-calls"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
out="$(REFILL_CLAIM_STORE="$TEST_TMP/tip-store" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-tipno --repo-root "$TIP_REPO" --target 1 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-tip-branch-no-live-lease: the round exits 0'
assert_contains "$out" 'active=0 reserved=0 eligible=1 cap=1 started=1' 'target-tip-branch-no-live-lease: the ahead branch occupies no slot'
assert_contains "$out" "ids=$TIP_CLEAN" 'target-tip-branch-no-live-lease: the clean ticket takes the free slot'
assert_not_contains "$out" "ids=$TIP_TASK" 'target-tip-branch-no-live-lease: the tipped ticket is not re-dispatched'
wait_lines "$HOME/target-calls" 1 || fail 'target-tip-branch-no-live-lease: the clean ticket never reached ticket-run'
assert_eq "$(grep -c "^$TIP_CLEAN$" "$HOME/target-calls")" '1' 'target-tip-branch-no-live-lease: the clean ticket started once'
assert_eq "$(grep -c "^$TIP_TASK$" "$HOME/target-calls" 2>/dev/null || true)" '0' 'target-tip-branch-no-live-lease: the tipped ticket never reached ticket-run'
# ---- target-last-slot-race-timer-vs-hook: two entries race for the last slot -> active <= N --------------
# The two entry shapes: the timer sweep's queue round (--target N) and the finished-row hook's
# pinned round (--target N --task <id>). Both take the SAME per-seat flock, so they serialize
# and the seat's water level is never crossed. N=1, one contested ticket.
QR="01T${T22}K"
install_target_fleet "[{\"task_id\":\"$QR\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]"
# Phase A — the slot is FULL (a live run holds the seat's one slot): both entries refuse.
printf '{"task_id":"%s","attempt_id":"seed1","stage":"running","lease_until":%s,"pid":%s,"seat":"t-race"}\n' "$QR" "$(( $(date +%s) + 6000 ))" "$$" > "$AUTOPILOT_STATE_DIR/refill-leases/$QR.json"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; : > "$HOME/target-calls"
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-race --repo-root "$TEST_TMP/repo" --target 1 >"$TEST_TMP/race-q.out" 2>&1 &
race_q=$!
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-race --repo-root "$TEST_TMP/repo" --target 1 --task "$QR" >"$TEST_TMP/race-h.out" 2>&1 &
race_h=$!
wait "$race_q" ; race_q_rc=$?
wait "$race_h" ; race_h_rc=$?
assert_eq "$race_q_rc" '0' 'target-race (full slot): the queue round exits 0'
assert_eq "$race_h_rc" '0' 'target-race (full slot): the pinned round exits 0'
assert_contains "$(cat "$TEST_TMP/race-q.out")" 'active=1 reserved=0 eligible=0 cap=0 started=0 reason=at_target' 'target-race (full slot): the queue round sees the live run and starts nothing'
assert_contains "$(cat "$TEST_TMP/race-h.out")" 'TARGET_NOT_STARTED' 'target-race (full slot): the pinned round is refused at the full slot'
assert_eq "$(grep -c . "$HOME/target-calls" 2>/dev/null || true)" '0' 'target-race (full slot): nothing ran (active stays at N)'
assert_eq "$(lease_count)" '1' 'target-race (full slot): exactly the seeded live run remains'
# Phase B — the slot is FREE: the two entries race for it. The ticket-run stub holds the run
# open (sleep 2) so the racing check happens while the run is in flight. Exactly ONE run of the
# contested ticket may happen: whichever entry reserves it first holds an UNEXPIRED reservation
# that blocks the other (the queue round refuses to reserve over a live reservation), so the seat
# never runs two at once (active <= N). The queue round spawns its own start; the pinned round
# (refill-sweep's entry shape) admits but does NOT spawn — its caller does. The test plays that
# caller (spawn the admitted run with the token) so the assertion is deterministic regardless of
# which entry wins the race.
rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$QR.json"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; : > "$HOME/target-calls"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
task=""
prev=""
for a in "$@"; do [ "$prev" = "--fleet-task" ] && task="$a"; prev="$a"; done
sleep 2
printf '%s\n' "$task" >> "$HOME/target-calls"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-race --repo-root "$TEST_TMP/repo" --target 1 >"$TEST_TMP/race-q.out" 2>&1 &
race_q=$!
bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-race --repo-root "$TEST_TMP/repo" --target 1 --task "$QR" >"$TEST_TMP/race-h.out" 2>&1 &
race_h=$!
wait "$race_q" ; race_q_rc=$?
wait "$race_h" ; race_h_rc=$?
assert_eq "$race_q_rc" '0' 'target-race (last slot): the queue round exits 0'
assert_eq "$race_h_rc" '0' 'target-race (last slot): the pinned round exits 0'
# The pinned round never spawns itself (refill-sweep does). If it ADMITTED — meaning the queue
# round backed off to its unexpired reservation — the test plays the caller and spawns the
# admitted run with the reservation token, so exactly one run happens whichever entry won.
h_admitted="$(grep -m1 '^TARGET_ADMITTED=' "$TEST_TMP/race-h.out" 2>/dev/null | cut -d= -f2)"
h_token="$(grep -m1 '^TARGET_RESERVE_TOKEN=' "$TEST_TMP/race-h.out" 2>/dev/null | cut -d= -f2)"
if [ "$h_admitted" = "1" ] && [ -n "$h_token" ]; then
  DISPATCH_REFILL_RESERVE_TOKEN="$h_token" \
    bash "$REPO_ROOT/scripts/dispatch-refill.sh" --task "$QR" --foreground --seat t-race --repo-root "$TEST_TMP/repo" >/dev/null 2>&1 &
fi
wait_lines "$HOME/target-calls" 1 || fail 'target-race (last slot): the free slot was never taken'
assert_eq "$(grep -c . "$HOME/target-calls")" '1' 'target-race (last slot): exactly one run of the contested ticket (active <= N)'
assert_eq "$(grep -c '"seat":"t-race"' "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '2' 'target-race (last slot): both entries wrote their census row'
# ---- target-gateway-slots: the cap also clamps to the local gateway's free slots (01MATKAC9X5G9PBB9PMWDXQ44C)
# cap = min(max(0, N - active - reserved), S, free). The free count comes from the ONE slots
# reader (scripts/lib/local-impl-slot.js) over the module's own seams (env/config command,
# then the slots URL — the key-carrying read); an unreadable read no longer refuses the round
# (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A)) — the cap stands on headroom / S and the gateway
# lease at dispatch time decides; a free 0 is a full gateway (slots_full).
GS1="01T${T22}X" ; GS2="01T${T22}Y" ; GS3="01T${T22}Z"
install_target_fleet "[{\"task_id\":\"$GS1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$GS2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"$GS3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P2\",\"refill_ok\":true}]"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
# (a) free 1: three eligible, target 5, slots 4 -> the gateway's single free slot caps the round.
printf '%s\n' '{"free":1,"draining":false}' > "$GW_SLOTS_JSON"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-a --repo-root "$TEST_TMP/repo" --target 5 --slots 4 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (free 1): the round exits 0'
assert_contains "$out" 'active=0 reserved=0 eligible=3 cap=1 started=1' 'target-gateway (free 1): the gateway free count caps the round, not S'
assert_contains "$out" "ids=$GS1" 'target-gateway (free 1): exactly the first ticket starts'
wait_lines "$HOME/target-calls" 1 || fail 'target-gateway (free 1): the start never ran'
lease_gone || fail 'target-gateway (free 1): the lease never ended'
# (b) reverse control: free 0 is a full gateway — nothing starts, the census names slots_full.
printf '%s\n' '{"free":0,"draining":false}' > "$GW_SLOTS_JSON"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-b --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (free 0): the round exits 0'
assert_contains "$out" 'cap=0 started=0 reason=slots_full' 'target-gateway (free 0): a full gateway starts nothing'
assert_file_absent "$HOME/target-calls" 'target-gateway (free 0): nothing reached ticket-run'
# The pinned admission rides the same bound: a full gateway refuses the pin too.
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-b --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --task "$GS1" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (pinned, free 0): the round exits 0'
assert_contains "$out" 'TARGET_NOT_STARTED reason=slots_full' 'target-gateway (pinned, free 0): the pin is refused with the gateway reason'
# (c) reverse control: an unreadable gateway no longer refuses the round (PM ruling
# 01MB32HSAFDVT5KP5W6M9Y79KF (A)): the cap stands on headroom / S (here min(5,4)=4), the
# forecast gap is named on stderr, and the gateway lease at dispatch time decides.
printf '%s\n' 'not json' > "$GW_SLOTS_JSON"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-c --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (unreadable): the round exits 0'
assert_contains "$out" 'active=0 reserved=0 eligible=3 cap=4 started=3' 'target-gateway (unreadable): the round proceeds on the target cap, not a clamped zero (dry-run counts planned starts)'
assert_contains "$out" 'reason=ok' 'target-gateway (unreadable): an unreadable forecast is not a refusal'
assert_not_contains "$out" 'slots_unreadable' 'target-gateway (unreadable): the old fail-closed reason is gone'
assert_contains "$out" 'gateway free unreadable; proceeding on target cap (lease decides)' 'target-gateway (unreadable): the forecast gap is named on stderr'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"reason":"ok"' 'target-gateway (unreadable): the census row is a normal round'
assert_file_absent "$HOME/target-calls" 'target-gateway (unreadable): dry-run starts nothing'
# (e) two eligible tickets, gateway free 1: the first starts, the second names
# slots_full — an eligible ticket the cap leaves behind is never silent.
printf '%s\n' '{"free":1,"draining":false}' > "$GW_SLOTS_JSON"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-e --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (free 1, two eligible): the round exits 0'
assert_contains "$out" 'eligible=3 cap=1 started=1' 'target-gateway (free 1, two eligible): the gateway caps the round'
assert_contains "$out" "skip task=$GS2 reason=slots_full" 'target-gateway (free 1, two eligible): the second eligible ticket names slots_full'
assert_contains "$out" "skip task=$GS3 reason=slots_full" 'target-gateway (free 1, two eligible): the third eligible ticket names slots_full'
assert_not_contains "$out" "skip task=$GS1" 'target-gateway (free 1, two eligible): the started ticket gets no skip line'
assert_file_absent "$HOME/target-calls" 'target-gateway (free 1, two eligible): dry-run starts nothing'
# (f) the pinned admission names its capacity refusal on stderr too. The
# free-1 admission writes a reservation for GS1 that stays in the lease store
# (the caller would consume it), so the free-0 refusal below clears it first —
# otherwise the round refuses on record_held, not on the gateway.
printf '%s\n' '{"free":1,"draining":false}' > "$GW_SLOTS_JSON"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-f --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --task "$GS1" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (pinned, free 1): the round exits 0'
assert_contains "$out" 'TARGET_ADMITTED=1' 'target-gateway (pinned, free 1): the pin is admitted when the gateway has room'
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
printf '%s\n' '{"free":0,"draining":false}' > "$GW_SLOTS_JSON"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-f --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --task "$GS1" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (pinned, free 0): the round exits 0'
assert_contains "$out" 'TARGET_NOT_STARTED reason=slots_full' 'target-gateway (pinned, free 0): the pin is refused with the gateway reason'
assert_contains "$out" "skip task=$GS1 reason=slots_full" 'target-gateway (pinned, free 0): the refused pin names slots_full on stderr'
printf '%s\n' '{"free":9,"draining":false}' > "$GW_SLOTS_JSON"
# (d) the active count is THIS script's own lease store: a foreign dispatch (a manual run
# manifest, a dispatch-ticket job whose status is running) raises neither active nor the cap.
printf '%s\n' '{"free":9,"draining":false}' > "$GW_SLOTS_JSON"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
printf '%s\n' '{"fleet_task":"01ZZZZZZZZZZZZZZZZZZZZZZZZ","run_id":"manual-1","pid":'"$$"'}' > "$AUTOPILOT_DISPATCH_RUNS_DIR/manual-run.manifest.json"
printf '%s\n' '{"terminal":"running","pid":'"$$"'}' > "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-01ZZZZZZZZZZZZZZZZZZZZZZZZ.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-d --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (foreign locks): the round exits 0'
assert_contains "$out" 'active=0 reserved=0 eligible=3 cap=4' 'target-gateway (foreign locks): manual/foreign dispatches count into neither active nor the cap'
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/manual-run.manifest.json" "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-01ZZZZZZZZZZZZZZZZZZZZZZZZ.json"
# (g) an unpinned round with no eligible tickets never reads the gateway:
# the queue is readable, the water level leaves headroom, and the gateway
# answer is unreadable. Nothing could have started, so the census names
# no_eligible — not slots_unreadable. The counting slots cmd proves the
# read was skipped, not merely tolerated when it fails.
printf '%s\n' 'not json' > "$GW_SLOTS_JSON"
export AUTOPILOT_LOCAL_SLOTS_CMD='{ echo x >> "$HOME/gw-calls"; cat "$GW_SLOTS_JSON"; }'
# One marked row that is ineligible (state waiting): the prescan sees an
# opted-in ticket and lets the round through, the eligibility filter drops
# it, and eligible=0 is reached with headroom to spare.
install_target_fleet "[{\"task_id\":\"$GS1\",\"title\":\"test\",\"state\":\"waiting\",\"priority\":\"P0\",\"refill_ok\":true}]"
# The prescan reads `task list` first; stub it to the same marked row so the
# round is not cut short by the no-optin early exit before the cap logic.
sed -i "s|\*) exit 0 ;;| 'task list') echo '[{\\\"task_id\\\":\\\"$GS1\\\",\\\"title\\\":\\\"test\\\",\\\"state\\\":\\\"waiting\\\",\\\"priority\\\":\\\"P0\\\",\\\"refill_ok\\\":true}]' ;; \\n  *) exit 0 ;;|" "$AUTOPILOT_FLEET_BIN"
grep -q "'task list'" "$AUTOPILOT_FLEET_BIN" || fail 'target-gateway (empty queue): prescan stub was not installed'
rm -f "$HOME/gw-calls" "$HOME/target-calls"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-g --repo-root "$TEST_TMP/repo" --target 5 --slots 4 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (empty queue): the round exits 0'
assert_contains "$out" 'eligible=0 cap=4 started=0 reason=no_eligible' 'target-gateway (empty queue): no eligible tickets, an unreadable gateway does not mask it'
assert_not_contains "$out" 'slots_unreadable' 'target-gateway (empty queue): the gateway failure never surfaces'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"reason":"no_eligible"' 'target-gateway (empty queue): the census row names no_eligible'
assert_file_absent "$HOME/gw-calls" 'target-gateway (empty queue): the gateway is not read at all'
assert_file_absent "$HOME/target-calls" 'target-gateway (empty queue): nothing reached ticket-run'
# Restore the plain slots seam: the counting cmd only matters for (g).
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$GW_SLOTS_JSON\""
printf '%s\n' '{"free":9,"draining":false}' > "$GW_SLOTS_JSON"
# (h) no S at all (no --slots, unset REFILL_TARGET_SLOTS — 01MATKAC9X5G9PBB9PMWDXQ44C):
# the gateway's free count alone caps the round, and the pinned admission rides the same bound.
# install_target_fleet regenerates the fleet stub (reverting (g)'s prescan patch).
install_target_fleet "[{\"task_id\":\"$GS1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$GS2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"$GS3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P2\",\"refill_ok\":true}]"
printf '%s\n' '{"free":2,"draining":false}' > "$GW_SLOTS_JSON"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-h --repo-root "$TEST_TMP/repo" --target 10 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (h, no S, free 2): the round exits 0'
assert_contains "$out" 'eligible=3 cap=2 started=2 reason=ok' 'target-gateway (h, no S, free 2): the gateway free count caps the round by itself'
assert_contains "$out" "skip task=$GS3 reason=slots_full" 'target-gateway (h, no S, free 2): the leftover eligible ticket names slots_full'
assert_contains "$(cat "$AUTOPILOT_STATE_DIR/refill-census.jsonl")" '"cap":2' 'target-gateway (h, no S, free 2): the census row records the gateway-bound cap'
# free 0 with no S: a full gateway starts nothing, the census names slots_full.
printf '%s\n' '{"free":0,"draining":false}' > "$GW_SLOTS_JSON"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-h --repo-root "$TEST_TMP/repo" --target 10 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (h, no S, free 0): the round exits 0'
assert_contains "$out" 'eligible=3 cap=0 started=0 reason=slots_full' 'target-gateway (h, no S, free 0): a full gateway starts nothing without any S'
# The pinned admission refuses on the same bound (the pinned ladder must not lean on S).
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-gw-h --repo-root "$TEST_TMP/repo" --target 10 --task "$GS1" 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-gateway (h, no S, pinned, free 0): the round exits 0'
assert_contains "$out" 'TARGET_NOT_STARTED reason=slots_full' 'target-gateway (h, no S, pinned, free 0): the pin is refused with the gateway reason'
assert_contains "$out" "skip task=$GS1 reason=slots_full" 'target-gateway (h, no S, pinned, free 0): the refused pin names slots_full on stderr'
printf '%s\n' '{"free":9,"draining":false}' > "$GW_SLOTS_JSON"
# ---- target-skip-lines: every filtered candidate names its reason (01MATKAC9X5G9PBB9PMWDXQ44C) ----------
# The known case: a list-marked-yes ticket vanished from the round with NO output. The silent
# paths were the record-hold filter, the slot-occupancy filter, and the merged-check tail of
# candidate_is_startable. Each shape must print refill: skip task=<id> reason=<...> on stderr;
# on the pre-fix code every assertion below is red (the tickets filter with no line at all).
SL1="01T${T22}0" ; SL2="01T${T22}6" ; SL3="01T${T22}7"
SL_REPO="$TEST_TMP/repo-skip-lines"
mkdir -p "$SL_REPO"
git -C "$SL_REPO" init -q -b develop
git -C "$SL_REPO" -c user.name=test -c user.email=t@t commit -q --allow-empty -m initial
git -C "$SL_REPO" -c user.name=test -c user.email=t@t commit -q --allow-empty -m "landed work

Fleet-Task: $SL1"
git -C "$SL_REPO" update-ref refs/remotes/origin/develop HEAD
git -C "$SL_REPO" -c user.name=test -c user.email=t@t checkout -q -b fix/sl3-tip
git -C "$SL_REPO" -c user.name=test -c user.email=t@t commit -q --allow-empty -m "tip work

Fleet-Task: $SL3"
install_target_fleet "[{\"task_id\":\"$SL1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$SL2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true},{\"task_id\":\"$SL3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P2\",\"refill_ok\":true}]"
mkdir -p "$AUTOPILOT_STATE_DIR/refill-leases"
printf '%s\n' '{"task_id":"'"$SL2"'","attempt_id":"live-sl2","stage":"running","lease_until":'"$(( $(date +%s) + 6000 ))"',"pid":'"$$"',"seat":"t-skip"}' > "$AUTOPILOT_STATE_DIR/refill-leases/$SL2.json"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-skip --repo-root "$SL_REPO" --target 2 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'target-skip-lines: the round exits 0'
assert_contains "$out" "skip task=$SL1 reason=already_merged" 'target-skip-lines: the merged ticket names already_merged (the known-case shape)'
assert_contains "$out" "skip task=$SL2 reason=record_held" 'target-skip-lines: the held ticket names record_held'
assert_contains "$out" "skip task=$SL3 reason=slot_occupied" 'target-skip-lines: the tipped ticket names slot_occupied'
assert_contains "$out" 'active=1 reserved=0 eligible=0 cap=1 started=0 reason=no_eligible' 'target-skip-lines: nothing is eligible and nothing starts (SL2 counts into active)'
assert_file_absent "$HOME/target-calls" 'target-skip-lines: nothing reached ticket-run'
rm -f "$AUTOPILOT_STATE_DIR/refill-leases/$SL2.json"
# ---- target-no-resident: the round and its starts are strictly single shot ----------------------------------
# No resident mode: after the round and its spawned run settle, no dispatch-refill, ticket-run or
# renewal-loop process is left behind (the queue-owner's watch process does not exist here).
NR1="01T${T22}M"
install_target_fleet "[{\"task_id\":\"$NR1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]"
cat > "$TEST_TMP/ticket-res-stub" <<'STUB'
#!/usr/bin/env bash
task=""
prev=""
for a in "$@"; do [ "$prev" = "--fleet-task" ] && task="$a"; prev="$a"; done
printf '%s\n' "$task" >> "$HOME/target-calls"
STUB
chmod +x "$TEST_TMP/ticket-res-stub"
: > "$AUTOPILOT_STATE_DIR/refill-census.jsonl" ; rm -f "$HOME/target-calls"
DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/ticket-res-stub" \
  bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-res --repo-root "$TEST_TMP/repo" --target 1 2>&1 >/dev/null
wait_lines "$HOME/target-calls" 1 || fail 'target-no-resident: the start never ran'
lease_gone || fail 'target-no-resident: the run never ended its lease'
sleep 0.5
leftover=""
for p in /proc/[0-9]*/cmdline; do
  [ -r "$p" ] || continue
  cmd="$(tr '\0' ' ' < "$p" 2>/dev/null)" || continue
  case "$cmd" in
    *"dispatch-refill.sh --seat t-res"*|*"$TEST_TMP/ticket-res-stub"*) leftover="$p" ;;
  esac
done
assert_eq "$leftover" '' 'target-no-resident: no round/start/renewal process remains (single shot, no watch)'
# ---- qo-stub-hard-fails: the retired queue-owner scripts are hard-fail stubs --------------------------------
# rc 2 (never 0, never 75, never a forward), the pointer names the shared water-level round, nothing
# is read, written or spawned. Restoring the old owner (or making the stub forward) goes red.
qo_rc=0
qo_out="$(bash "$REPO_ROOT/scripts/lane-pipe/queue-owner.sh" --once 2>&1)" || qo_rc=$?
assert_eq "$qo_rc" '2' 'qo-stub: queue-owner.sh hard-fails rc 2'
assert_contains "$qo_out" 'dispatch-refill.sh --target' 'qo-stub: the pointer names the --target round'
qo_rc=0
qo_out="$(bash "$REPO_ROOT/scripts/lane-pipe/queue-owner.sh" --dry-run 2>&1)" || qo_rc=$?
assert_eq "$qo_rc" '2' 'qo-stub: --dry-run is refused too (no forwarding, no state read)'
qo_rc=0
qo_out="$(bash "$REPO_ROOT/scripts/lane-pipe/queue-owner-sup.sh" --once 2>&1)" || qo_rc=$?
assert_eq "$qo_rc" '2' 'qo-stub: the supervisor hard-fails rc 2'
assert_contains "$qo_out" 'dispatch-refill.sh --target' 'qo-stub: the supervisor points at the --target round'
qo_cwd="$TEST_TMP/qo-cwd"
mkdir -p "$qo_cwd"
( cd "$qo_cwd" && bash "$REPO_ROOT/scripts/lane-pipe/queue-owner.sh" --once >/dev/null 2>&1 || true )
assert_eq "$(find "$qo_cwd" -mindepth 1 | wc -l | tr -d ' ')" '0' 'qo-stub: the invocation leaves no file behind'
# ============================== the P1 duplicate-refill gates (01MAABG6GCXMNHST5SP19J9SYR) =============================
# (a) a NON-auto branch on origin, ahead of origin/develop, carrying the ticket's full 26-char
# Fleet-Task trailer in an ahead commit → the ticket is already in flight: not dispatched, the
# reason names the branch. The rail's OWN feat/auto-<id8>[-rN] names are excluded (their rotation
# logic owns re-dispatch), so a ticket whose only trailer-bearing branch is its own auto branch
# stays dispatchable.
# (b) the ticket's LAST dispatch result (the existing per-run record: the run manifest under the
# runs dir) is a no_op → the re-dispatch is held with the reason printed (no engine swap, stop).
# (c) the brief temp file lands in the engine-sandbox-readable scratch root: under $TMPDIR when
# TMPDIR is set (an absolute path the sandbox can read), else the repo's fast-root temp setting,
# else .tmp-refill beside the checkout — never /tmp.
# The ids below are 26 chars of the fleet base32 alphabet (no I/L/O/U): "01X" + 22 A's + a digit.
X22="$(printf 'A%.0s' $(seq 1 22))"
AF1="01F${X22}1" ; AF2="01G${X22}2"          # (a) in-flight / own-auto-branch control
IG1="01D${X22}1" ; IS1="01W${X22}2" ; IF1="01X${X22}3"  # (ig-pipe / is-shadow / if-unreadable) must-fix round
NF1="01M${X22}3" ; NF2="01N${X22}4"          # (b) no_op holds
NF3="01P${X22}5" ; NF4="01T${X22}6" ; NF5="01V${X22}7"  # (b) controls
SR1="01J${X22}8" ; SR2="01K${X22}9" ; SR3="01H${X22}0"  # (c) scratch root
# a fresh state: no live lease, no failure history, no manifest from an earlier section
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/"*.manifest.json 2>/dev/null || true
# the queue stub for this section: (a) starts with AF1 (P0, in flight) + AF2 (P1, control);
# the sections below rewrite it as they need.
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$AF1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$AF2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
# the recording ticket-run: records its own args (the --brief path is what (c) asserts on)
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/p1args"
brief=""
prev=""
for a in "$@"; do [ "$prev" = "--brief" ] && brief="$a"; prev="$a"; done
printf '%s\n' "$brief" > "$HOME/p1brief"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
# (a) the delivered shape: fix/other-lane is ahead of origin/develop, its commit carries
# AF1's trailer, its name is not feat/auto-<id8>. AF2 is a clean control on the same queue.
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test checkout -q -b fix/other-lane origin/develop 2>/dev/null || git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test checkout -q -B fix/other-lane origin/develop
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test commit -q --allow-empty -m "deliver AF1 on a foreign branch

Fleet-Task: $AF1"
git -C "$TEST_TMP/repo" update-ref refs/remotes/origin/fix/other-lane HEAD
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(a): the round exits 0 when the in-flight ticket is skipped'
assert_contains "$out" "already_in_flight_branch=origin/fix/other-lane" 'P1(a): the in-flight ticket is refused and the branch is named'
assert_not_contains "$out" "dry-run seat=alpha task=$AF1" 'P1(a): the in-flight ticket is not dispatched'
assert_contains "$out" "dry-run seat=alpha task=$AF2" 'P1(a): the clean control ticket is still dispatched'
# (a-neg-branch) the same trailer on the RAIL'S OWN auto branch is not "in flight": the rotation
# logic owns that name, and the ticket must stay dispatchable (over-excluding it kills the
# re-dispatch-after-failure path the -rN rotation exists for). This case owns its OWN repo and
# its OWN queue stub: its meaning is "the ticket's ONLY trailer-bearing branch is its own auto
# branch", and the shared repo leaks (a)'s fix/other-lane — a foreign in-flight branch that
# re-introduces exactly the `already_in_flight_branch=` line the last assertion denies. The
# queue drops AF1: in the fresh repo AF1 has no in-flight branch, so it would simply be picked
# first (P0) and AF2 would never be this round's ticket.
AF2_ID8="$(printf '%s' "$AF2" | tr 'A-Z' 'a-z' | tail -c 9)"; AF2_ID8="${AF2_ID8: -8}"
mkdir -p "$TEST_TMP/repo-aneg"
git -C "$TEST_TMP/repo-aneg" init -q
git -C "$TEST_TMP/repo-aneg" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-aneg" update-ref refs/remotes/origin/develop HEAD
git -C "$TEST_TMP/repo-aneg" -c user.name=test -c user.email=test checkout -q -b "feat/auto-$AF2_ID8" origin/develop
git -C "$TEST_TMP/repo-aneg" -c user.name=test -c user.email=test commit -q --allow-empty -m "AF2 on its own auto branch

Fleet-Task: $AF2"
git -C "$TEST_TMP/repo-aneg" update-ref "refs/remotes/origin/feat/auto-$AF2_ID8" HEAD
# the -rN rotation name carries the same trailer too: it is the rail's own name as well.
git -C "$TEST_TMP/repo-aneg" -c user.name=test -c user.email=test branch "feat/auto-$AF2_ID8-r2" "feat/auto-$AF2_ID8"
git -C "$TEST_TMP/repo-aneg" update-ref "refs/remotes/origin/feat/auto-$AF2_ID8-r2" HEAD
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$AF2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-aneg" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(a-neg): the round exits 0 with a trailer on the own auto branch'
assert_contains "$out" "dry-run seat=alpha task=$AF2" 'P1(a-neg): the own feat/auto-<id8> branch never blocks the re-dispatch'
assert_not_contains "$out" "already_in_flight_branch=" 'P1(a-neg): no in-flight refusal for the own auto branch'
# (a-pinned) the pinned path refuses the in-flight ticket NON-zero with the branch named (the
# relay must see why the leased ticket was not dispatched).
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$AF1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'P1(a-pinned): the in-flight pinned ticket is refused non-zero'
assert_contains "$out" "already_in_flight_branch=origin/fix/other-lane" 'P1(a-pinned): the refusal names the in-flight branch'
assert_not_contains "$out" 'refill: dispatched' 'P1(a-pinned): nothing was dispatched'
# (ig-pipe) MUST-FIX inflight-pipefail-head: the ahead-walk must not lose a REAL match when
# the in-flight branch carries MORE THAN ONE trailer commit. Pre-fix the walk piped
# `git log` into `head -n 1` under set -o pipefail: once the matched output is large enough
# to flush more than once, head exits after line one, the next flush hits the closed pipe,
# git log dies of SIGPIPE, `|| sha=""` clears the match, and refill re-dispatches live
# in-flight work. The branch below carries 2000 trailer commits — the 32KB-of-x padding keeps
# the walk slow enough that the SIGPIPE lands even on a warm object cache — and the repo is
# otherwise healthy: the only defect is the second (and later) ahead trailer commit.
mkdir -p "$TEST_TMP/repo-igpipe"
git -C "$TEST_TMP/repo-igpipe" init -q
git -C "$TEST_TMP/repo-igpipe" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-igpipe" update-ref refs/remotes/origin/develop HEAD
git -C "$TEST_TMP/repo-igpipe" checkout -q -b fix/many origin/develop
IG1_BASE="$(git -C "$TEST_TMP/repo-igpipe" rev-parse HEAD)"
IG1_PAD="$(head -c 32768 /dev/zero | tr '\0' 'x')"
{
  printf 'blob\nmark :90000\ndata 0\n\n'
  for ((i = 1; i <= 2000; i++)); do
    IG1_MSG="work $i

$IG1_PAD

Fleet-Task: $IG1
"
    printf 'commit refs/heads/fix/many\nmark :%s\nauthor test <test@test> %s +0000\ncommitter test <test@test> %s +0000\ndata %s\n%s\n' "$i" "$i" "$i" "${#IG1_MSG}" "$IG1_MSG"
    if (( i == 1 )); then printf 'from %s\n' "$IG1_BASE"; else printf 'from :%s\n' $((i-1)); fi
    printf 'M 100644 :90000 f.txt\n'
  done
} | git -C "$TEST_TMP/repo-igpipe" fast-import --quiet 2>/dev/null
git -C "$TEST_TMP/repo-igpipe" update-ref refs/remotes/origin/fix/many HEAD
assert_eq "$(git -C "$TEST_TMP/repo-igpipe" rev-list --count refs/remotes/origin/develop..refs/remotes/origin/fix/many 2>/dev/null)" '2000' 'P1(ig-pipe): the fixture imported 2000 ahead trailer commits'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$IG1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-igpipe" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(ig-pipe): the round exits 0 when the multi-commit in-flight ticket is skipped'
assert_contains "$out" "already_in_flight_branch=origin/fix/many" 'P1(ig-pipe): a second ahead trailer commit still blocks (the SIGPIPE-loss shape)'
assert_not_contains "$out" "dry-run seat=alpha task=$IG1" 'P1(ig-pipe): the multi-commit in-flight ticket is not dispatched'
# (is-shadow) MUST-FIX inflight-own-auto-shadow: the walk must not let the ticket's OWN newer
# auto-branch trailer commit shadow an OLDER foreign in-flight branch. git log is
# newest-first, so pre-fix the taken SHA was the own-auto commit; the contains-walk then saw
# only the auto ref, the name filter skipped it, and the ticket was dispatched while
# fix/late was still ahead of develop. The own auto branch below carries the SAME trailer,
# dated a day AFTER the foreign one — exactly the post-failure re-dispatch shape.
IS1_ID8="$(printf '%s' "$IS1" | tr 'A-Z' 'a-z' | tail -c 9)"; IS1_ID8="${IS1_ID8: -8}"
mkdir -p "$TEST_TMP/repo-shadow"
git -C "$TEST_TMP/repo-shadow" init -q
git -C "$TEST_TMP/repo-shadow" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-shadow" update-ref refs/remotes/origin/develop HEAD
git -C "$TEST_TMP/repo-shadow" checkout -q -b fix/late origin/develop
GIT_AUTHOR_DATE="2026-01-02T00:00:00 +0000" GIT_COMMITTER_DATE="2026-01-02T00:00:00 +0000" \
  git -C "$TEST_TMP/repo-shadow" -c user.name=test -c user.email=test commit -q --allow-empty -m "late foreign work

Fleet-Task: $IS1"
git -C "$TEST_TMP/repo-shadow" update-ref refs/remotes/origin/fix/late HEAD
git -C "$TEST_TMP/repo-shadow" checkout -q -b "feat/auto-$IS1_ID8" origin/develop
GIT_AUTHOR_DATE="2026-01-03T00:00:00 +0000" GIT_COMMITTER_DATE="2026-01-03T00:00:00 +0000" \
  git -C "$TEST_TMP/repo-shadow" -c user.name=test -c user.email=test commit -q --allow-empty -m "own auto newer

Fleet-Task: $IS1"
git -C "$TEST_TMP/repo-shadow" update-ref "refs/remotes/origin/feat/auto-$IS1_ID8" HEAD
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$IS1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-shadow" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(is-shadow): the round exits 0 when the shadowed foreign branch is named'
assert_contains "$out" "already_in_flight_branch=origin/fix/late" 'P1(is-shadow): the older FOREIGN branch is named, not shadowed by the newer own-auto commit'
assert_not_contains "$out" "dry-run seat=alpha task=$IS1" 'P1(is-shadow): not dispatched while a foreign branch is still ahead'
# (if-unreadable) MUST-FIX inflight-git-fail-open: when the in-flight check's OWN git queries
# fail, the candidate must be refused — not re-dispatched on the merged-check's word. The
# fixture destroys the foreign branch's ahead-commit object: the ahead-walk dies on it
# (bad object) while origin/develop stays fully readable, so the merged-check PASSES (the
# trailer is not on develop) — pre-fix that was enough to dispatch a ticket whose in-flight
# state is now undecidable. (for-each-ref and rev-parse --verify only read the ref store, so
# they survive the destroyed object; it is the object-walking queries that die.)
mkdir -p "$TEST_TMP/repo-ifail"
git -C "$TEST_TMP/repo-ifail" init -q
git -C "$TEST_TMP/repo-ifail" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-ifail" update-ref refs/remotes/origin/develop HEAD
git -C "$TEST_TMP/repo-ifail" checkout -q -b fix/gone origin/develop
git -C "$TEST_TMP/repo-ifail" -c user.name=test -c user.email=test commit -q --allow-empty -m "in-flight work

Fleet-Task: $IF1"
IF1_SHA="$(git -C "$TEST_TMP/repo-ifail" rev-parse HEAD)"
git -C "$TEST_TMP/repo-ifail" update-ref refs/remotes/origin/fix/gone HEAD
rm -f "$TEST_TMP/repo-ifail/.git/objects/${IF1_SHA:0:2}/${IF1_SHA:2}"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$IF1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-ifail" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(if-unreadable): the round exits 0 when the undecidable candidate is skipped'
assert_contains "$out" "reason=in_flight_check_unreadable" 'P1(if-unreadable): the git-failed in-flight check skips the candidate (fail closed)'
assert_not_contains "$out" "dry-run seat=alpha task=$IF1" 'P1(if-unreadable): a ticket with an unreadable in-flight state is not dispatched'
rm -f "$HOME/p1args" "$HOME/p1brief"   # the (b) section below asserts p1args absent after a refusal
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-ifail" --task "$IF1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'P1(if-unreadable): the pinned ticket is refused non-zero when the check is undecidable'
assert_contains "$out" "in_flight_check_unreadable" 'P1(if-unreadable): the refusal names the undecidable check'
assert_not_contains "$out" 'refill: dispatched' 'P1(if-unreadable): nothing was dispatched'
# One OLD broken run record of ANOTHER ticket must not refuse every start; a broken record that names this ticket still does.
BR_REPO="$TEST_TMP/repo-badrun"; BR_DIR="$TEST_TMP/badruns"; mkdir -p "$BR_DIR"
git init -q "$BR_REPO"; git -C "$BR_REPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base; git -C "$BR_REPO" update-ref refs/remotes/origin/develop HEAD
printf '{"fleet_task": , "run_id":"other"' > "$BR_DIR/review-1.manifest.json"
out="$(AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$BR_DIR" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$BR_REPO" --dry-run 2>&1)"
assert_contains "$out" "in_flight_check_unreadable" 'badrun: a recent broken record may still be being written, so it refuses'
touch -d "20 minutes ago" "$BR_DIR/review-1.manifest.json"
out="$(AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$BR_DIR" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$BR_REPO" --dry-run 2>&1)"
assert_not_contains "$out" "in_flight_check_unreadable" 'badrun: a broken record of another ticket is skipped'
printf '{"fleet_task":"%s", "run_id":' "$IF1" > "$BR_DIR/review-1.manifest.json"
touch -d "20 minutes ago" "$BR_DIR/review-1.manifest.json"
out="$(AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$BR_DIR" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$BR_REPO" --dry-run 2>&1)"
assert_contains "$out" "in_flight_check_unreadable" 'badrun: a broken record naming this ticket still refuses it'
# (b) manifests under the runs dir (the existing per-run record the rails write — no new store).
# NF1: no_op kind=already_equivalent carried on the manifest itself → held.
printf '{"schema":1,"run_id":"hetero-nf1","role":"implementer","fleet_task":"%s","final_status":"no_op","no_op_kind":"already_equivalent","started_epoch":1799999900,"ended_epoch":1800000000}\n' "$NF1" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf1.manifest.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$NF1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'P1(b): a last no_op already_equivalent result is refused non-zero (no re-dispatch)'
assert_contains "$out" 'last dispatch result was no_op' 'P1(b): the refusal prints the reason'
assert_contains "$out" 'already_equivalent' 'P1(b): the reason names the kind'
assert_file_absent "$HOME/p1args" 'P1(b): the held no_op ticket never reaches ticket-run (no engine swap)'
# (b-linked) NF2: kind NOT on the manifest — the production shape — resolved from the same run's
# result document linked through the manifest (ledger-less rail: the repo-root .results dir).
mkdir -p "$TEST_TMP/repo/.results"
printf '{"schema":1,"run_id":"hetero-nf2","role":"implementer","fleet_task":"%s","final_status":"no_op","ledger":null,"stage":"impl","started_epoch":1799999950,"ended_epoch":1800000050}\n' "$NF2" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf2.manifest.json"
printf '{"status":"no_op","no_op_kind":"already_equivalent"}\n' > "$TEST_TMP/repo/.results/hetero-nf2.impl.result.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$NF2" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'P1(b-linked): a no_op whose kind lives in the run result document is held too'
assert_contains "$out" 'already_equivalent' 'P1(b-linked): the linked kind is named in the reason'
# (b-unresolved) NF5: no_op with the kind unresolvable from the existing records → fail closed
# (the finished run already spent the rail's one partner-seat re-dispatch; looping is the P1).
printf '{"schema":1,"run_id":"hetero-nf5","role":"implementer","fleet_task":"%s","final_status":"no_op","ledger":null,"stage":"impl","started_epoch":1799999990,"ended_epoch":1800000090}\n' "$NF5" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf5.manifest.json"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$NF5" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'P1(b-unresolved): an unresolvable no_op kind fails closed (no silent loop)'
assert_contains "$out" 'last dispatch result was no_op' 'P1(b-unresolved): the hold is printed, not silent'
# (b-control) NF3: an explicit no_op kind=refused stays re-dispatchable (the depth0-E swap is
# that path's own) — the gate must key on already_equivalent, not on no_op in general.
printf '{"schema":1,"run_id":"hetero-nf3","role":"implementer","fleet_task":"%s","final_status":"no_op","no_op_kind":"refused","started_epoch":1799999930,"ended_epoch":1800000030}\n' "$NF3" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf3.manifest.json"
rm -f "$HOME/p1args" "$HOME/p1brief"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$NF3" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(b-control): an explicit no_op kind=refused still dispatches'
assert_file_exists "$HOME/p1args" 'P1(b-control): the refused-kind ticket reached ticket-run'
# (b-control2) NF4: the LATEST result is a failure, not a no_op → nothing to hold.
printf '{"schema":1,"run_id":"hetero-nf4a","role":"implementer","fleet_task":"%s","final_status":"no_op","no_op_kind":"already_equivalent","started_epoch":1799900000,"ended_epoch":1799900100}\n' "$NF4" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf4a.manifest.json"
printf '{"schema":1,"run_id":"hetero-nf4b","role":"implementer","fleet_task":"%s","final_status":"failure","started_epoch":1799950000,"ended_epoch":1799950100}\n' "$NF4" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf4b.manifest.json"
rm -f "$HOME/p1args"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$NF4" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(b-control2): a latest non-no_op result does not hold the ticket'
assert_file_exists "$HOME/p1args" 'P1(b-control2): the ticket after a failed run still dispatches'
# (b-queue) queue mode: the held no_op candidate is skipped (a visible reason), the next ticket
# takes its place; nothing dispatched when the queue is only held tickets.
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$NF1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true},{\"task_id\":\"$NF3\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P1\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(b-queue): the round exits 0 when the no_op ticket is skipped'
assert_contains "$out" "reason=no_op_already_equivalent" 'P1(b-queue): the skip line carries the no_op reason'
assert_contains "$out" "dry-run seat=alpha task=$NF3" 'P1(b-queue): the next eligible ticket is picked instead'
assert_not_contains "$out" "dry-run seat=alpha task=$NF1" 'P1(b-queue): the held no_op ticket is not dispatched'
# (c) the brief lands in the engine-sandbox-readable scratch root, never /tmp.
# (c1) TMPDIR set (an absolute path the sandbox can read — not /tmp, not under the
# sandbox-masked /run/user) → the brief is under TMPDIR. The base comes from the repo's own
# big-scratch resolver (never under /run/user); the fast root is pinned to a test dir so a
# rejected TMPDIR is visible as "not under TMPDIR", not silently relocated to the host's disk.
C1ROOT="$(node "$REPO_ROOT/scripts/lib/big-tmp.js" 2>/dev/null || true)"
case "$C1ROOT" in ""|/run/user|/run/user/*) C1ROOT="$TEST_TMP" ;; esac
mkdir -p "$C1ROOT/c1tmp" "$TEST_TMP/c1fast"
rm -f "$HOME/p1args" "$HOME/p1brief"
out="$(TMPDIR="$C1ROOT/c1tmp" AUTOPILOT_FAST_ROOT="$TEST_TMP/c1fast" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$SR1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(c1): the dispatch with TMPDIR set exits 0'
assert_file_exists "$HOME/p1brief" 'P1(c1): the ticket-run received a brief path'
brief_path="$(cat "$HOME/p1brief" 2>/dev/null)"
case "$brief_path" in
  "$C1ROOT/c1tmp/"*) : ;;
  *) fail "P1(c1): the brief is not under the set TMPDIR: $brief_path" ;;
esac
assert_contains "$brief_path" 'dispatch-refill-brief-' 'P1(c1): the brief file name is the rail's own'
# (c2) TMPDIR UNSET and the repo's fast-root setting names a usable root → the brief lands in
# the fast root's tmp, never /tmp (the pre-fix mktemp -t shape).
mkdir -p "$TEST_TMP/c2fast"
rm -f "$HOME/p1args" "$HOME/p1brief"
out="$(env -u TMPDIR AUTOPILOT_FAST_ROOT="$TEST_TMP/c2fast" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$SR2" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(c2): the dispatch with an unset TMPDIR exits 0'
brief_path="$(cat "$HOME/p1brief" 2>/dev/null)"
case "$brief_path" in
  "$TEST_TMP/c2fast/tmp/"*) : ;;
  *) fail "P1(c2): the brief is not under the fast-root tmp: $brief_path" ;;
esac
# (c3) TMPDIR UNSET and no fast root (off) → .tmp-refill beside the checkout, never /tmp.
rm -f "$HOME/p1args" "$HOME/p1brief"
out="$(env -u TMPDIR AUTOPILOT_FAST_ROOT=off bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$SR3" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(c3): the dispatch with no fast root exits 0'
brief_path="$(cat "$HOME/p1brief" 2>/dev/null)"
case "$brief_path" in
  "$(dirname "$TEST_TMP/repo")/.tmp-refill/"*) : ;;
  *) fail "P1(c3): the brief is not in .tmp-refill beside the checkout: $brief_path" ;;
esac
# The isolation harness puts TEST_TMP under its private /tmp. The preceding
# assertion still verifies the selected checkout-relative fallback there.
case "$TEST_TMP:$brief_path" in
  /tmp/*:*) : ;;
  *:/tmp/*) fail 'P1(c3): the brief landed in /tmp — unreadable by the engine sandbox' ;;
esac
# (c-neg) the production incident shape: TMPDIR=/tmp must never be handed to mktemp — with a
# fast root available the brief relocates to it (pre-fix this brief sat in /tmp and the engine
# answered precondition_failed).
mkdir -p "$TEST_TMP/c4fast"
rm -f "$HOME/p1args" "$HOME/p1brief"
out="$(TMPDIR=/tmp AUTOPILOT_FAST_ROOT="$TEST_TMP/c4fast" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task "$SR1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'P1(c-neg): the dispatch with TMPDIR=/tmp exits 0'
brief_path="$(cat "$HOME/p1brief" 2>/dev/null)"
case "$brief_path" in
  "$TEST_TMP/c4fast/tmp/"*) : ;;
  /tmp/*) fail 'P1(c-neg): the brief landed in /tmp — the incident shape' ;;
  *) fail "P1(c-neg): the brief is not in the fast-root alternate: $brief_path" ;;
esac
# ============================== live-run + local-branch refill skips (01MAB4TSQE24N4SFS0WMAHDZZD) ==============================
# (3) a same-ticket run whose manifest is unfinished AND whose pid is still alive is already
# being done: skip with already_running_run=<run_id>. A dead pid is not a live run.
# (4) a LOCAL (unpushed) branch ahead of origin/develop carrying the ticket's full 26-char
# Fleet-Task trailer is in flight the same way an origin branch is. Another ticket's trailer
# on a local branch does not block.
LR1="01R${X22}1" ; LR2="01S${X22}2"          # (3) live pid / dead pid
LB1="01Y${X22}3" ; LB2="01Z${X22}4"          # (4) local trailer / other-ticket trailer
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/"*.manifest.json 2>/dev/null || true
# (a) live pid on a same-ticket unfinished manifest → skip, name the run.
mkdir -p "$TEST_TMP/repo-live"
git -C "$TEST_TMP/repo-live" init -q
git -C "$TEST_TMP/repo-live" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-live" update-ref refs/remotes/origin/develop HEAD
sleep 120 &
LR1_PID=$!
printf '{"schema":1,"run_id":"hetero-lr1","role":"implementer","fleet_task":"%s","pid":%s,"ended_at":null,"final_status":null,"started_epoch":1799999900}\n' "$LR1" "$LR1_PID" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr1.manifest.json"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$LR1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-live" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'live(a): the round exits 0 when the live-run ticket is skipped'
assert_contains "$out" "already_running_run=hetero-lr1" 'live(a): a live same-ticket run is skipped and the run_id is named'
assert_not_contains "$out" "dry-run seat=alpha task=$LR1" 'live(a): the live-run ticket is not dispatched'
# (b) the same ticket's manifest with a DEAD pid is not a live run: the ticket stays dispatchable.
kill "$LR1_PID" 2>/dev/null || true
wait "$LR1_PID" 2>/dev/null || true
sleep 30 &
LR2_PID=$!
kill "$LR2_PID" 2>/dev/null || true
wait "$LR2_PID" 2>/dev/null || true
printf '{"schema":1,"run_id":"hetero-lr2","role":"implementer","fleet_task":"%s","pid":%s,"ended_at":null,"final_status":null,"started_epoch":1799999910}\n' "$LR2" "$LR2_PID" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr2.manifest.json"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr1.manifest.json"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$LR2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-live" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'live(b): the round exits 0 when the dead-pid ticket is still dispatchable'
assert_contains "$out" "dry-run seat=alpha task=$LR2" 'live(b): a same-ticket manifest whose pid is dead does not block'
assert_not_contains "$out" "already_running_run=" 'live(b): a dead pid is not reported as a live run'
# (c) a local unpushed branch ahead of origin/develop carrying THIS ticket's trailer → skip.
mkdir -p "$TEST_TMP/repo-localbr"
git -C "$TEST_TMP/repo-localbr" init -q
git -C "$TEST_TMP/repo-localbr" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-localbr" update-ref refs/remotes/origin/develop HEAD
git -C "$TEST_TMP/repo-localbr" -c user.name=test -c user.email=test checkout -q -b fix/local-only origin/develop
git -C "$TEST_TMP/repo-localbr" -c user.name=test -c user.email=test commit -q --allow-empty -m "local unpushed work

Fleet-Task: $LB1"
# deliberately NOT update-ref'd onto origin: the branch exists only as refs/heads/fix/local-only
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$LB1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/"*.manifest.json 2>/dev/null || true
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-localbr" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'local(c): the round exits 0 when the unpushed in-flight ticket is skipped'
assert_contains "$out" "already_in_flight_branch=fix/local-only" 'local(c): a local unpushed trailer branch is named and skipped'
assert_not_contains "$out" "dry-run seat=alpha task=$LB1" 'local(c): the local-branch ticket is not dispatched'
# (d) a local branch whose trailer is a DIFFERENT ticket does not block this one.
mkdir -p "$TEST_TMP/repo-othertr"
git -C "$TEST_TMP/repo-othertr" init -q
git -C "$TEST_TMP/repo-othertr" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-othertr" update-ref refs/remotes/origin/develop HEAD
git -C "$TEST_TMP/repo-othertr" -c user.name=test -c user.email=test checkout -q -b fix/other-ticket origin/develop
git -C "$TEST_TMP/repo-othertr" -c user.name=test -c user.email=test commit -q --allow-empty -m "other ticket work

Fleet-Task: $LB1"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$LB2\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-othertr" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'local(d): the round exits 0 when the other-ticket trailer does not block'
assert_contains "$out" "dry-run seat=alpha task=$LB2" 'local(d): a local branch carrying another ticket trailer does not block'
assert_not_contains "$out" "already_in_flight_branch=" 'local(d): no in-flight refusal for a foreign trailer'
# Negative controls: dropping (3) makes live(a) dispatch; dropping (4) makes local(c) dispatch.
# Shown RED on the mutant, then the real script stays GREEN on the same fixtures.
MUT_LIVE_DIR="$TEST_TMP/mutant-live-scripts"; mkdir -p "$MUT_LIVE_DIR"
for f in "$REPO_ROOT/scripts/"*; do ln -sfn "$f" "$MUT_LIVE_DIR/$(basename "$f")"; done
rm -f "$MUT_LIVE_DIR/dispatch-refill.sh"
sed '/^live_running_run() { # <id>/a\  return 1' "$REPO_ROOT/scripts/dispatch-refill.sh" > "$MUT_LIVE_DIR/dispatch-refill.sh"
if cmp -s "$REPO_ROOT/scripts/dispatch-refill.sh" "$MUT_LIVE_DIR/dispatch-refill.sh"; then
  fail 'live(a-neg): mutation anchor missed (live_running_run)'
fi
sleep 120 &
LR1_PID=$!
printf '{"schema":1,"run_id":"hetero-lr1","role":"implementer","fleet_task":"%s","pid":%s,"ended_at":null,"final_status":null,"started_epoch":1799999900}\n' "$LR1" "$LR1_PID" > "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr1.manifest.json"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$LR1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$MUT_LIVE_DIR/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-live" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "dry-run seat=alpha task=$LR1" 'live(a-neg): RED — without the live-run check the mutant dispatches the live-run ticket'
assert_not_contains "$out" "already_running_run=" 'live(a-neg): RED — the mutant does not print already_running_run'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-live" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "already_running_run=hetero-lr1" 'live(a-neg): GREEN — the real script still skips the live-run ticket'
kill "$LR1_PID" 2>/dev/null || true
wait "$LR1_PID" 2>/dev/null || true
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr1.manifest.json"
MUT_LOCAL_DIR="$TEST_TMP/mutant-local-scripts"; mkdir -p "$MUT_LOCAL_DIR"
for f in "$REPO_ROOT/scripts/"*; do ln -sfn "$f" "$MUT_LOCAL_DIR/$(basename "$f")"; done
rm -f "$MUT_LOCAL_DIR/dispatch-refill.sh"
sed "s/for-each-ref --format='%(refname)' refs\/heads refs\/remotes/for-each-ref --format='%(refname)' refs\/remotes\/origin\//" "$REPO_ROOT/scripts/dispatch-refill.sh" > "$MUT_LOCAL_DIR/dispatch-refill.sh"
if cmp -s "$REPO_ROOT/scripts/dispatch-refill.sh" "$MUT_LOCAL_DIR/dispatch-refill.sh"; then
  fail 'local(c-neg): mutation anchor missed (local+remote for-each-ref)'
fi
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$LB1\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$MUT_LOCAL_DIR/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-localbr" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "dry-run seat=alpha task=$LB1" 'local(c-neg): RED — without the local-ref walk the mutant dispatches the unpushed-branch ticket'
assert_not_contains "$out" "already_in_flight_branch=fix/local-only" 'local(c-neg): RED — the mutant does not name the local branch'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-localbr" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "already_in_flight_branch=fix/local-only" 'local(c-neg): GREEN — the real script still skips the unpushed local branch'
# clean up the section's state so a later run of the suite starts fresh
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf1.manifest.json" "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf2.manifest.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf3.manifest.json" "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf4a.manifest.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf4b.manifest.json" "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-nf5.manifest.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr1.manifest.json" "$AUTOPILOT_DISPATCH_RUNS_DIR/hetero-lr2.manifest.json"
rm -rf "$TEST_TMP/repo/.results"
# ============================== size + self-opened refill skips (01MABAFZC0MGRJQNGQ9DEPCBXG) ==============================
# L/XL tickets need a plan first: PICK skips them with size_requires_plan. Tickets with no size
# field stay pickable (the fixtures above). A seat's own recently opened ticket stays with the
# opener for self_opened_skip_minutes (scripts/lib/refill-defaults.json); 59 min skips, 61 min
# dispatches; another seat's fresh ticket still dispatches.
SZL="01B${X22}5" ; SZS="01C${X22}5"          # L skip / S dispatch
SO59="01E${X22}5" ; SO61="01G${X22}5" ; SOF="01H${X22}6"  # self 59 / self 61 / foreign fresh
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/"*.manifest.json 2>/dev/null || true
mkdir -p "$TEST_TMP/repo-size"
git -C "$TEST_TMP/repo-size" init -q
git -C "$TEST_TMP/repo-size" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo-size" update-ref refs/remotes/origin/develop HEAD
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SZL\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"L\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'size(L): the round exits 0 when the L ticket is skipped'
assert_contains "$out" "reason=size_requires_plan size=L" 'size(L): an L ticket is skipped and the size is named'
assert_not_contains "$out" "dry-run seat=alpha task=$SZL" 'size(L): the L ticket is not dispatched'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SZS\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"S\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'size(S): the round exits 0 when the S ticket is dispatchable'
assert_contains "$out" "dry-run seat=alpha task=$SZS" 'size(S): an S ticket is still dispatched'
assert_not_contains "$out" "size_requires_plan" 'size(S): an S ticket is not reported as size_requires_plan'
# Negative control: dropping the size skip lets the L ticket through.
MUT_SIZE_DIR="$TEST_TMP/mutant-size-scripts"; mkdir -p "$MUT_SIZE_DIR"
for f in "$REPO_ROOT/scripts/"*; do ln -sfn "$f" "$MUT_SIZE_DIR/$(basename "$f")"; done
rm -rf "$MUT_SIZE_DIR/lib"
cp -a "$REPO_ROOT/scripts/lib" "$MUT_SIZE_DIR/lib"
sed 's/if (sizeUp === "L" || sizeUp === "XL")/if (false \&\& (sizeUp === "L" || sizeUp === "XL"))/g' "$REPO_ROOT/scripts/lib/refill-pick-skip.js" > "$MUT_SIZE_DIR/lib/refill-pick-skip.js"
if cmp -s "$REPO_ROOT/scripts/lib/refill-pick-skip.js" "$MUT_SIZE_DIR/lib/refill-pick-skip.js"; then
  fail 'size(L-neg): mutation anchor missed (sizeUp L/XL)'
fi
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SZL\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"L\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$MUT_SIZE_DIR/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "dry-run seat=alpha task=$SZL" 'size(L-neg): RED — without the size skip the mutant dispatches the L ticket'
assert_not_contains "$out" "reason=size_requires_plan" 'size(L-neg): RED — the mutant does not print size_requires_plan'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "reason=size_requires_plan size=L" 'size(L-neg): GREEN — the real script still skips the L ticket'
SO59_AT="$(date -u -d '59 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
SO61_AT="$(date -u -d '61 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
SOF_AT="$(date -u -d '5 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SO59\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"S\",\"requester\":\"alpha\",\"created_at\":\"$SO59_AT\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'self(59): the round exits 0 when the recent self-opened ticket is skipped'
assert_contains "$out" "reason=self_opened_recent age_min=" 'self(59): a self-opened ticket younger than the skip window is skipped'
assert_not_contains "$out" "dry-run seat=alpha task=$SO59" 'self(59): the 59-minute self-opened ticket is not dispatched'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SO61\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"S\",\"requester\":\"alpha\",\"created_at\":\"$SO61_AT\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'self(61): the round exits 0 when the aged self-opened ticket is dispatchable'
assert_contains "$out" "dry-run seat=alpha task=$SO61" 'self(61): a self-opened ticket older than the skip window is dispatched'
assert_not_contains "$out" "self_opened_recent" 'self(61): a 61-minute self-opened ticket is not reported as self_opened_recent'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SOF\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"S\",\"requester\":\"beta\",\"created_at\":\"$SOF_AT\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'self(foreign): the round exits 0 when another seat opened the fresh ticket'
assert_contains "$out" "dry-run seat=alpha task=$SOF" 'self(foreign): a fresh ticket opened by another seat is dispatched'
assert_not_contains "$out" "self_opened_recent" 'self(foreign): a foreign requester is not reported as self_opened_recent'
# Negative control: dropping the self-opened skip lets the 59-minute self ticket through.
MUT_SELF_DIR="$TEST_TMP/mutant-self-scripts"; mkdir -p "$MUT_SELF_DIR"
for f in "$REPO_ROOT/scripts/"*; do ln -sfn "$f" "$MUT_SELF_DIR/$(basename "$f")"; done
rm -rf "$MUT_SELF_DIR/lib"
cp -a "$REPO_ROOT/scripts/lib" "$MUT_SELF_DIR/lib"
sed 's/if (ageMin < selfOpenedSkipMinutes)/if (false \&\& ageMin < selfOpenedSkipMinutes)/g' "$REPO_ROOT/scripts/lib/refill-pick-skip.js" > "$MUT_SELF_DIR/lib/refill-pick-skip.js"
if cmp -s "$REPO_ROOT/scripts/lib/refill-pick-skip.js" "$MUT_SELF_DIR/lib/refill-pick-skip.js"; then
  fail 'self(59-neg): mutation anchor missed (ageMin < selfOpenedSkipMinutes)'
fi
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$SO59\",\"title\":\"test\",\"state\":\"open\",\"priority\":\"P0\",\"size\":\"S\",\"requester\":\"alpha\",\"created_at\":\"$SO59_AT\",\"refill_ok\":true}]" ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"test","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(bash "$MUT_SELF_DIR/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "dry-run seat=alpha task=$SO59" 'self(59-neg): RED — without the self-opened skip the mutant dispatches the 59-minute ticket'
assert_not_contains "$out" "reason=self_opened_recent" 'self(59-neg): RED — the mutant does not print self_opened_recent'
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_contains "$out" "reason=self_opened_recent age_min=" 'self(59-neg): GREEN — the real script still skips the 59-minute self-opened ticket'
# ---- pinned --task: the same two skips, because refill-sweep admits then runs --task --foreground ----
# Queue PICK already skips L and recent self-opened tickets. The pinned path reads fleet task show
# and must refuse with the same reason= line; an S pin still dispatches.
PZL="01K${X22}1" ; PZS="01K${X22}2" ; PSO="01K${X22}3"
PSO_AT="$(date -u -d '30 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/taskargs"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"plan-needed","state":"open","waiting_on":null,"size":"L","priority":"P0","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PZL" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pin-size(L): a pinned L ticket exits 1'
assert_contains "$out" "reason=size_requires_plan size=L" 'pin-size(L): the pinned L ticket is refused and the size is named'
assert_file_absent "$HOME/taskargs" 'pin-size(L): the pinned L ticket does not reach ticket-run'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"self-opened","state":"open","waiting_on":null,"size":"S","requester":"alpha","created_at":"$PSO_AT","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PSO" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pin-self(30): a pinned 30-minute self-opened ticket exits 1'
assert_contains "$out" "reason=self_opened_recent age_min=" 'pin-self(30): the pinned 30-minute self-opened ticket is refused'
assert_file_absent "$HOME/taskargs" 'pin-self(30): the pinned 30-minute self-opened ticket does not reach ticket-run'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"small","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PZS" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'pin-size(S): a pinned S ticket dispatches and returns 0'
assert_file_exists "$HOME/taskargs" 'pin-size(S): the pinned S ticket reached ticket-run'
assert_contains "$(cat "$HOME/taskargs" 2>/dev/null)" "--fleet-task $PZS" 'pin-size(S): the pinned S ticket is the one dispatched'
assert_not_contains "$out" "size_requires_plan" 'pin-size(S): a pinned S ticket is not reported as size_requires_plan'
# Negative control: dropping only the pinned-path application lets the L and 30-minute pins through.
MUT_PIN_DIR="$TEST_TMP/mutant-pin-scripts"; mkdir -p "$MUT_PIN_DIR"
for f in "$REPO_ROOT/scripts/"*; do ln -sfn "$f" "$MUT_PIN_DIR/$(basename "$f")"; done
# ownHeld is set by the pinned entry alone, so this drops the pick skips for pins and leaves the queue pick intact.
rm -f "$MUT_PIN_DIR/lib"; cp -r "$REPO_ROOT/scripts/lib" "$MUT_PIN_DIR/lib"
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$MUT_PIN_DIR/lib/dispatch-eligibility.js" \
  's/const skip = refillPickSkip(/const skip = c.ownHeld === true ? null : refillPickSkip(/' \
  || fail 'pin-neg: mutation anchor missed (pinned pick skip)'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"plan-needed","state":"open","waiting_on":null,"size":"L","priority":"P0","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$MUT_PIN_DIR/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PZL" --foreground 2>&1)"; rc=$?
assert_file_exists "$HOME/taskargs" 'pin-size(L-neg): RED — without the pinned skip the mutant dispatches the L ticket'
assert_not_contains "$out" "reason=size_requires_plan" 'pin-size(L-neg): RED — the mutant does not print size_requires_plan'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"self-opened","state":"open","waiting_on":null,"size":"S","requester":"alpha","created_at":"$PSO_AT","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$MUT_PIN_DIR/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PSO" --foreground 2>&1)"; rc=$?
assert_file_exists "$HOME/taskargs" 'pin-self(30-neg): RED — without the pinned skip the mutant dispatches the 30-minute self-opened ticket'
assert_not_contains "$out" "reason=self_opened_recent" 'pin-self(30-neg): RED — the mutant does not print self_opened_recent'
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"plan-needed","state":"open","waiting_on":null,"size":"L","priority":"P0","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;

 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PZL" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pin-size(L-neg): GREEN — the real script still refuses the pinned L ticket'
assert_contains "$out" "reason=size_requires_plan size=L" 'pin-size(L-neg): GREEN — the real script still prints size_requires_plan'
# ---- argv-free opt-in data: large list and show JSON never ride node argv ----------------------
# A refill-ok.tsv whose JSON form exceeds one argv string (Linux 128KB) and a task show body of
# the same size were only usable by passing the whole JSON as a node argument, which exec rejects
# with E2BIG. The list is now read in node through refill-optin.js and the show row rides stdin.
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/"*.manifest.json 2>/dev/null || true
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
BIG_LIST="$TEST_TMP/big-ok.tsv"
BIG_TASK="01Q${X22}7"
{
  printf '%s\tyes\n' "$BIG_TASK"
  node -e 'for (let i = 0; i < 6000; i++) process.stdout.write(("01" + String(i).padStart(24, "0")).slice(0, 26) + "\tno\n")'
} > "$BIG_LIST"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo "[{\"task_id\":\"$BIG_TASK\",\"state\":\"open\",\"priority\":\"P0\",\"title\":\"big-list\"}]" ;;
 'task list') echo "[{\"task_id\":\"$BIG_TASK\",\"state\":\"open\",\"priority\":\"P0\",\"title\":\"big-list\"}]" ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
 'task show') echo '{"task_id":"'"$BIG_TASK"'","title":"big-list","state":"open","waiting_on":null,"size":"S","body":"ok"}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
out="$(AUTOPILOT_REFILL_OK_FILE="$BIG_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'argv-free list (classic): large refill-ok list dispatches'
assert_contains "$out" "dry-run seat=alpha task=$BIG_TASK" 'argv-free list (classic): the listed ticket is picked'
out="$(AUTOPILOT_REFILL_OK_FILE="$BIG_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --target 1 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'argv-free list (target): large refill-ok list admits the ticket'
assert_contains "$out" "target dry-run seat=alpha task=$BIG_TASK target=1" 'argv-free list (target): the listed ticket is eligible'
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
out="$(AUTOPILOT_REFILL_OK_FILE="$BIG_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$BIG_TASK" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'argv-free list (gate): large refill-ok list passes the pinned gate'
assert_contains "$out" "dry-run seat=alpha task=$BIG_TASK" 'argv-free list (gate): the pinned ticket is dispatched'
# Large show JSON: only the show row is big; the list is tiny so this specifically catches
# passing show_json as a node argument in refill_optin_gate.
SHOW_TASK="01S${X22}8"
SHOW_LIST="$TEST_TMP/small-ok.tsv"
printf '%s\tyes\n' "$SHOW_TASK" > "$SHOW_LIST"
HUGE_SHOW="$TEST_TMP/huge-show.json"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ task_id: process.argv[2], title: "huge-show", state: "open", waiting_on: null, size: "S", body: "x".repeat(200000) }))' "$HUGE_SHOW" "$SHOW_TASK"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
 'task show') cat "$HUGE_SHOW" ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
out="$(AUTOPILOT_REFILL_OK_FILE="$SHOW_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$SHOW_TASK" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'argv-free show: large show JSON passes the pinned gate'
assert_contains "$out" "dry-run seat=alpha task=$SHOW_TASK" 'argv-free show: the pinned ticket is dispatched'
# ---- gate show_unreadable: a marked pin whose task show fails or is unparseable is refused ----
# With the transitional list naming the pin as opted in, the old gate fell back to a bare
# {task_id} row and let the ticket through; the pinned path then refused with a generic state
# reason. The gate itself must refuse show_unreadable (like approvals_unreadable), and the
# refusal must name show_unreadable.
GATE_ID="01Z${X22}9"
GATE_LIST="$TEST_TMP/gate-ok.tsv"
printf '%s\tyes\n' "$GATE_ID" > "$GATE_LIST"
for GATE_MODE in fail unparseable; do
  if [ "$GATE_MODE" = fail ]; then GATE_SHOW="exit 1"; else GATE_SHOW="printf 'not json\\n'"; fi
  cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') $GATE_SHOW ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
  chmod +x "$AUTOPILOT_FLEET_BIN"
  rm -f "$HOME/taskargs"
  out="$(AUTOPILOT_REFILL_OK_FILE="$GATE_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$GATE_ID" --dry-run 2>&1)"; rc=$?
  assert_eq "$rc" '1' "gate-show-unreadable ($GATE_MODE): the automatic pin is refused"
  assert_contains "$out" 'reason=show_unreadable' "gate-show-unreadable ($GATE_MODE): the refusal names show_unreadable"
  assert_file_absent "$HOME/taskargs" "gate-show-unreadable ($GATE_MODE): the unreadable pin never reaches ticket-run"
done
# ---- pinned --task unmarked: no prescan early exit; the gate refuses non-zero ----
PIN_UNMARKED="01Z${X22}B"
PIN_UNMARKED_LIST="$TEST_TMP/pin-unmarked-ok.tsv"
rm -f "$PIN_UNMARKED_LIST"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"unmarked","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":false}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(AUTOPILOT_REFILL_OK_FILE="$PIN_UNMARKED_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$PIN_UNMARKED" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '1' 'pin-unmarked: the automatic pin is refused non-zero (no prescan exit 0)'
assert_contains "$out" "reason=no_refill_optin" 'pin-unmarked: the gate refusal names no_refill_optin'
assert_not_contains "$out" 'no scan performed' 'pin-unmarked: the pinned task never takes the prescan early exit'
assert_file_absent "$HOME/taskargs" 'pin-unmarked: the unmarked pin never reaches ticket-run'
# ---- pinned --task: queue-row unmarked + show-only refill_ok:false ----
# A show-only explicit false vetoes the unmarked queue decision at the final gate.
SHOW_FALSE_ID="01Z${X22}F"
SHOW_FALSE_LIST="$TEST_TMP/show-false-ok.tsv"
rm -f "$SHOW_FALSE_LIST"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$SHOW_FALSE_ID","title":"show-false-default","state":"open","waiting_on":null,"priority":"P1"}]' ;;
 'task list') echo '[{"task_id":"$SHOW_FALSE_ID","title":"show-false-default","state":"open","waiting_on":null,"priority":"P1"}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"show-false-default","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":false,"done_when_items":["cmd echo hi =~ hi"]}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(AUTOPILOT_REFILL_OK_FILE="$SHOW_FALSE_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$SHOW_FALSE_ID" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '1' 'show-only-false: the final gate refuses the pin'
assert_not_contains "$out" "dry-run seat=alpha task=$SHOW_FALSE_ID" 'show-only-false: the pin is not dispatched'
assert_contains "$out" 'reason=no_refill_optin' 'show-only-false: the detail veto is named'
# ---- final gate re-derives: a stale env mark never overrides current queue/list state ----
# Three pinned cases, each with AUTOPILOT_REFILL_MARK=<id>:in (a parent's old
# decision). The gate must re-query the queue row and re-read the list: a
# current refill_ok:false, a current list `no`, or a live_service queue row
# each refuse. Pre-fix the explicit env mark won outright.
for _gate_case in false listno queuelive; do
  case "$_gate_case" in
    false) _GATE_ID="01Z${X22}H"; _GATE_QROW='{"task_id":"'${_GATE_ID}'","title":"gate-false","state":"open","waiting_on":null,"priority":"P1","refill_ok":false}'; _GATE_SHOW='{"title":"gate-false","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":true,"done_when_items":["cmd echo hi =~ hi"]}'; _GATE_LIST="$TEST_TMP/gate-false-ok.tsv"; rm -f "$_GATE_LIST" ;;
    listno) _GATE_ID="01Z${X22}J"; _GATE_QROW='{"task_id":"'${_GATE_ID}'","title":"gate-listno","state":"open","waiting_on":null,"priority":"P1"}'; _GATE_SHOW='{"title":"gate-listno","state":"open","waiting_on":null,"size":"S","priority":"P0","done_when_items":["cmd echo hi =~ hi"]}'; _GATE_LIST="$TEST_TMP/gate-listno-ok.tsv"; printf '%s\tno\n' "$_GATE_ID" > "$_GATE_LIST" ;;
    queuelive) _GATE_ID="01Z${X22}K"; _GATE_QROW='{"task_id":"'${_GATE_ID}'","title":"重啟線上服務","state":"open","waiting_on":null,"priority":"P1","refill_ok":true}'; _GATE_SHOW='{"title":"clean show","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":true,"done_when_items":["cmd echo hi =~ hi"]}'; _GATE_LIST="$TEST_TMP/gate-queuelive-ok.tsv"; rm -f "$_GATE_LIST" ;;
  esac
  cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[$_GATE_QROW]' ;;
 'task list') echo '[$_GATE_QROW]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '$_GATE_SHOW' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
  chmod +x "$AUTOPILOT_FLEET_BIN"
  rm -f "$HOME/taskargs"
  out="$(AUTOPILOT_REFILL_OK_FILE="$_GATE_LIST" AUTOPILOT_REFILL_MARK="$_GATE_ID:in" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$_GATE_ID" --dry-run 2>&1)"; rc=$?
  assert_eq "$rc" '1' "gate-rederive $_gate_case: stale env mark does not admit the pin"
  if [ "$_gate_case" = queuelive ]; then
    assert_contains "$out" 'reason=live_service' 'gate-rederive queuelive: live_service on the queue row refuses a marked pin'
  else
    assert_contains "$out" 'reason=no_refill_optin' "gate-rederive $_gate_case: current queue/list state refuses despite env mark"
  fi
  assert_file_absent "$HOME/taskargs" "gate-rederive $_gate_case: nothing is dispatched on a stale env mark"
done
# ---- --target: eligibility mark propagates to the spawned pinned child ----
# The round's eligibility reads an unmarked queue row and accepts the cmd
# default; the spawned child's final gate re-queries the queue row and
# re-reads the list. A clean show allows the queue-row mark to propagate;
# an explicit show-only false is covered by the refusal case above.
# The pin-size section above replaced the ticket stub with a taskargs writer;
# restore the target-calls stub so the spawned child is counted here.
cat > "$DISPATCH_REFILL_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
task=""
prev=""
for a in "$@"; do [ "$prev" = "--fleet-task" ] && task="$a"; prev="$a"; done
printf '%s\n' "$task" >> "$HOME/target-calls"
STUB
chmod +x "$DISPATCH_REFILL_TICKET_RUN"
MARK_ID="01Z${X22}G"
MARK_QC="$TEST_TMP/mark-queue-calls"; : > "$MARK_QC"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'task list') echo '[{"task_id":"$MARK_ID","title":"mark-prop","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z"}]' ;;
 'tasks --assignee') echo '[]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"mark-prop","repo":"autopilot","state":"open","waiting_on":null,"size":"S","priority":"P0","done_when_items":["cmd echo hi =~ hi"]}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/target-calls" "$AUTOPILOT_STATE_DIR/refill-census.jsonl" "$AUTOPILOT_STATE_DIR/refill-sweep-starts.jsonl" "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
out="$(AUTOPILOT_REFILL_OK_FILE="$TEST_TMP/no-such-mark-list.tsv" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-markprop --repo-root "$TEST_TMP/repo" --target 1 2>&1)"; rc=$?
assert_eq "$rc" '0' 'mark-prop: the target round exits 0'
assert_contains "$out" "started=1" 'mark-prop: the round starts the default-eligible ticket'
wait_lines "$HOME/target-calls" 1 || fail 'mark-prop: spawned child never reached ticket-run (gate re-derived the mark from show)'
assert_eq "$(grep -c . "$HOME/target-calls")" '1' 'mark-prop: exactly one run reached ticket-run despite later queue failures'
lease_gone || fail 'mark-prop: the spawned run never ended its lease'
# ---- approvals node failure: approvals are informational only — a failed verdict node still admits ----
# The approvals read gate is gone (01MATKAC9X5G9PBB9PMWDXQ44C): the pin is admitted
# regardless of what the approvals read returns.
APPROVAL_FAIL_ID="01Z${X22}C"
APPROVAL_FAIL_LIST="$TEST_TMP/approval-fail-ok.tsv"
rm -f "$APPROVAL_FAIL_LIST"
APPROVAL_NODE_FAIL_DIR="$TEST_TMP/approval-node-fail"; mkdir -p "$APPROVAL_NODE_FAIL_DIR"
REAL_NODE_BIN="$(command -v node)"
cat > "$APPROVAL_NODE_FAIL_DIR/node" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in
    *'j.status==="ok"'*) exit 1 ;;
  esac
done
exec "$REAL_NODE_BIN" "\$@"
EOF
chmod +x "$APPROVAL_NODE_FAIL_DIR/node"
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$APPROVAL_FAIL_ID","title":"marked","state":"open","waiting_on":null,"priority":"P1","refill_ok":true}]' ;;
 'task list') echo '[{"task_id":"$APPROVAL_FAIL_ID","title":"marked","state":"open","waiting_on":null,"priority":"P1","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"marked","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$HOME/taskargs"
out="$(PATH="$APPROVAL_NODE_FAIL_DIR:$PATH" AUTOPILOT_REFILL_OK_FILE="$APPROVAL_FAIL_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$APPROVAL_FAIL_ID" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" '0' 'approvals-node-fail: a failed approvals verdict node does not block the pin'
assert_contains "$out" "dry-run seat=alpha task=$APPROVAL_FAIL_ID" 'approvals-node-fail: the pin is admitted despite the failed approvals read'
assert_not_contains "$out" 'approvals_unreadable' 'approvals-node-fail: no approvals_unreadable refusal remains'
# ---- approvals exit 3 (Fleet-Task 01MA5P35TD47ZYS64P6YQDVNYV) -------------------------------------------------
# `fleet task approvals` documents exit 3 as "no matching approvals" and still prints
# {"approvals":[],"matched":false} — a readable EMPTY read, not a failure. The old reader
# treated every non-zero rc as unreadable, so an exit-3 read (the common no-approval state)
# refused every opt-in pin with approvals_unreadable. Negative control: on the pre-fix
# reader the exit-3 pin is refused (the "is admitted" assertion red) while exit 5 still is.
# The pinned --task path goes through fleet_approvals_row, so both cases exercise it.
for APR_RC in 3 5; do
  if [ "$APR_RC" = 3 ]; then APR_ID="01Z${X22}D"; else APR_ID="01Z${X22}E"; fi
  APR_LIST="$TEST_TMP/approval-rc$APR_RC-ok.tsv"
  rm -f "$APR_LIST"
  cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$APR_ID","title":"marked","state":"open","waiting_on":null,"priority":"P1","refill_ok":true}]' ;;
 'task list') echo '[{"task_id":"$APR_ID","title":"marked","state":"open","waiting_on":null,"priority":"P1","refill_ok":true}]' ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"marked","state":"open","waiting_on":null,"size":"S","priority":"P0","refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[],"matched":false}'; exit $APR_RC ;;
 *) exit 0 ;;
esac
STUB
  chmod +x "$AUTOPILOT_FLEET_BIN"
  rm -f "$HOME/taskargs"
  out="$(AUTOPILOT_REFILL_OK_FILE="$APR_LIST" bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo-size" --task "$APR_ID" --dry-run 2>&1)"; rc=$?
  if [ "$APR_RC" = 3 ]; then
    assert_eq "$rc" '0' "approvals-rc$APR_RC: an exit-3 no-approvals read passes the pinned gate"
    assert_contains "$out" "dry-run seat=alpha task=$APR_ID" "approvals-rc$APR_RC: the pinned ticket is admitted, not refused"
    assert_not_contains "$out" 'approvals_unreadable' "approvals-rc$APR_RC: no unreadable fallback on a readable empty read"
  else
    # exit 5 is an unreadable approvals read — and it no longer refuses either:
    # the gate is gone, so the pin is admitted on any approvals answer.
    assert_eq "$rc" '0' "approvals-rc$APR_RC: an exit-5 approvals read no longer blocks the pin"
    assert_contains "$out" "dry-run seat=alpha task=$APR_ID" "approvals-rc$APR_RC: the pinned ticket is admitted despite the unreadable read"
    assert_not_contains "$out" 'approvals_unreadable' "approvals-rc$APR_RC: no approvals_unreadable refusal remains"
  fi
done
# ---- approvals on the TWO queue readers -------------------------------------------------
# The pinned --task case above only exercises the bash fleet_approvals_row. The two inline
# node `approvalsFor` copies (the --target water-level round and the classic queue PICK)
# feed eligibilityVerdict, whose approvals gate is gone too: any approvals answer — exit 3
# (no matches) or exit 5 (scope/hub) — admits an otherwise-eligible ticket.
# Case A: the classic queue PICK — no --task, no --target.
# Case B: the ticket-run finishing hook's call form — --seat/--repo-root/--target, no --task.
for APR_QUEUE_MODE in pick target; do
  if [ "$APR_QUEUE_MODE" = pick ]; then APR_Q_SEAT="alpha"; else APR_Q_SEAT="t-qread"; fi
  for APR_RC in 3 5; do
    if [ "$APR_RC" = 3 ]; then APR_Q_ID="01Z${X22}F"; else APR_Q_ID="01Z${X22}G"; fi
    APR_Q_LIST="$TEST_TMP/approval-queue-rc$APR_RC-$APR_QUEUE_MODE.tsv"
    rm -f "$APR_Q_LIST"
    cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"$APR_Q_ID","title":"queue-read","state":"open","priority":"P1","refill_ok":true}]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') echo '{"title":"queue-read","state":"open","waiting_on":null,"refill_ok":true}' ;;
 'task approvals') printf '%s\n' '{"approvals":[],"matched":false}'; exit $APR_RC ;;
 *) exit 0 ;;
esac
STUB
    chmod +x "$AUTOPILOT_FLEET_BIN"
    rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
    rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl" "$HOME/taskargs" "$HOME/args"
    if [ "$APR_QUEUE_MODE" = pick ]; then
      out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat "$APR_Q_SEAT" --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
    else
      out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat "$APR_Q_SEAT" --repo-root "$TEST_TMP/repo" --target 1 --dry-run 2>&1)"; rc=$?
    fi
    # The approvals answer never gates admission: both rc 3 and rc 5 pick / start.
    if [ "$APR_QUEUE_MODE" = pick ]; then
      # The dry-run ADMIT line, not a bare task=<id>: the skip line names the same id.
      assert_contains "$out" "dry-run seat=$APR_Q_SEAT task=$APR_Q_ID" "approvals-queue-$APR_QUEUE_MODE-rc$APR_RC: the ticket is picked off the queue regardless of the approvals answer"
    else
      assert_contains "$out" "eligible=1" "approvals-queue-$APR_QUEUE_MODE-rc$APR_RC: the ticket is eligible in the --target round regardless of the approvals answer"
      assert_contains "$out" "started=1" "approvals-queue-$APR_QUEUE_MODE-rc$APR_RC: the ticket starts in the --target round regardless of the approvals answer"
    fi
    assert_not_contains "$out" 'approvals_unreadable' "approvals-queue-$APR_QUEUE_MODE-rc$APR_RC: no approvals_unreadable refusal remains"
  done
done
# ---- single-shot gateway admission: a classic --task start reads the gateway before the lease ----
# free 0 -> slots_full, exit 0, nothing dispatched; unreadable no longer refuses (PM ruling
# 01MB32HSAFDVT5KP5W6M9Y79KF (A)) — the forecast gap is named and the start proceeds to the
# admission lease, which decides; a readable free count dispatches as before (the control).
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"; rm -f "$HOME/target-calls"
printf '%s\n' '{"free":0,"draining":false}' > "$TEST_TMP/gw-default.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$TEST_TMP/gw-default.json\""
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01CCCCCCCCCCCCCCCCCCCCCCCC 2>&1)"; rc=$?
assert_eq "$rc" '0' 'single-shot (free 0): exits 0'
assert_contains "$out" 'refill: slots_full' 'single-shot (free 0): a full gateway names slots_full'
assert_file_absent "$HOME/target-calls" 'single-shot (free 0): nothing reaches ticket-run'
rm -f "$HOME/target-calls"
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
export AUTOPILOT_LOCAL_SLOTS_CMD="false"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01CCCCCCCCCCCCCCCCCCCCCCCC 2>&1)"; rc=$?
assert_eq "$rc" '0' 'single-shot (unreadable): exits 0'
assert_contains "$out" 'gateway free unreadable; proceeding to lease admission' 'single-shot (unreadable): the forecast gap is named, the lease decides'
assert_not_contains "$out" 'slots_unreadable' 'single-shot (unreadable): the old fail-closed refusal is gone'
wait_lines "$HOME/target-calls" 1 || fail 'single-shot (unreadable): the start never reached ticket-run'
assert_contains "$(cat "$HOME/target-calls")" '01CCCCCCCCCCCCCCCCCCCCCCCC' 'single-shot (unreadable): the admission lease admitted the start'
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$TEST_TMP/gw-default.json\""
printf '%s\n' '{"free":9,"draining":false}' > "$TEST_TMP/gw-default.json"
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"; rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --task 01CCCCCCCCCCCCCCCCCCCCCCCC 2>&1)"; rc=$?
assert_eq "$rc" '0' 'single-shot (free 9): exits 0'
wait_lines "$HOME/target-calls" 1 || fail 'single-shot (free 9): the start never reached ticket-run'
assert_contains "$(cat "$HOME/target-calls")" '01CCCCCCCCCCCCCCCCCCCCCCCC' 'single-shot (free 9): a readable gateway dispatches as before'
# Shared show normalization and denial checks across both queue paths and the final gate.
SEVEN_QUEUE="$TEST_TMP/seven-queue.json"
node -e 'const fs=require("fs"); const rows=Array.from({length:7},(_,i)=>({task_id:"01M7"+String(i+1).padStart(22,"0"),title:"routine",state:"open",priority:"P1",...(i===2?{}:{refill_ok:true})})); fs.writeFileSync(process.argv[1],JSON.stringify(rows))' "$SEVEN_QUEUE"
export SEVEN_QUEUE
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
 'tasks --assignee'|'task list') cat "$SEVEN_QUEUE" ;;
 'task show')
   case "${3: -1}" in
     1) echo '{"task":{"body":"不要自動開","done_when_items":[{"text":"cmd true =~ ok"}]}}' ;;
     2|3) echo '{"refill_ok":false,"task":{"body":"ok","done_when_items":[{"text":"cmd true =~ ok"}]}}' ;;
     4) echo '{"title":"不要自動開","task":{"body":"ok","done_when_items":[{"text":"cmd true =~ ok"}]}}' ;;
     5) echo '{"title":"outer","task":{}}' ;;
     6) echo '{"title":"outer","task":null}' ;;
     7) echo '{"task":{"title":"ok","body":"ok","done_when_items":[{"text":"cmd true =~ ok"}]}}' ;;
   esac ;;
 'task approvals') echo '{"approvals":[]}' ;;
 'lock acquire') echo "acquired: $3" ;;
 'lock release') echo "released: $3" ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
rm -f "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
GOOD="01M70000000000000000000007"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"; rc=$?
assert_eq "$rc" 0 'seven classic exits successfully'
assert_contains "$out" "dry-run seat=alpha task=$GOOD" 'seven classic admits good'
for n in 1 2 3 4 5 6; do
  id="01M7$(printf '%022d' "$n")"
  assert_not_contains "$out" "dry-run seat=alpha task=$id" "seven classic refuses $n"
  if [ "$n" -le 4 ]; then reason=no_refill_optin; else reason=show_unreadable; fi
  assert_contains "$out" "skip task=$id reason=$reason" "seven classic explains $n"
done
rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 --dry-run 2>&1)"; rc=$?
assert_eq "$rc" 0 'seven target exits successfully'
assert_contains "$out" 'eligible=1' 'seven target census'
assert_contains "$out" "target dry-run seat=alpha task=$GOOD " 'seven target starts good'
for n in 1 2 3 4 5 6; do
  id="01M7$(printf '%022d' "$n")"
  assert_not_contains "$out" "target dry-run seat=alpha task=$id " "seven target refuses $n"
done
assert_contains "$out" 'started=1' 'seven target starts one'
for n in 1 2 3 4 5 6 7; do
  id="01M7$(printf '%022d' "$n")"
  rm -rf "$AUTOPILOT_STATE_DIR/refill-leases"
  out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --target 1 --task "$id" --dry-run 2>&1)"; rc=$?
  assert_eq "$rc" 0 "seven pinned $n exits successfully"
  census="$(tail -n 1 "$AUTOPILOT_STATE_DIR/refill-census.jsonl")"
  if [ "$n" -eq 7 ]; then
    assert_contains "$census" '"eligible":1' 'seven pinned good eligible'
    assert_contains "$census" '"reason":"ok"' 'seven pinned good reason'
  else
    if [ "$n" -le 4 ]; then reason=no_refill_optin; else reason=show_unreadable; fi
    assert_contains "$out" "reason=$reason" "seven pinned $n explains refusal"
    assert_contains "$census" '"eligible":0' "seven pinned $n ineligible"
    assert_not_contains "$out" 'started=1' "seven pinned $n not started"
  fi
done
# ---- the pinned admission reads the ticket's own record (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174) -------------------
# The pinned path already fetched `task show` for this ticket, and it now hands that record to the
# merged-check: a merge whose commit carries no trailer but is registered in merge_sha is seen as merged
# here too, instead of the ticket being dispatched a second time as "not done". No extra fleet
# call — the show is the caller's. A sha that is not on origin/develop, and ticket prose
# of any wording, are not merges: the pin stays startable and the round runs as before.
# Negative controls: drop "$pinned_json" from the pinned candidate_is_startable call and PM-1 goes
# red; let the merged-check count a sha that is not on origin/develop and PM-2 goes red.
PM1="01PPPPPPPPPPPPPPPPPPPPPPPP"
PM_DIR="$TEST_TMP/progress-merge"
PM_REPO="$PM_DIR/repo"
mkdir -p "$PM_DIR" "$PM_REPO"
git -C "$PM_REPO" init -q -b develop
git -C "$PM_REPO" -c user.name=test -c user.email=t@t commit -q --allow-empty -m initial
git -C "$PM_REPO" -c user.name=test -c user.email=t@t commit -q --allow-empty -m "landed work"
git -C "$PM_REPO" update-ref refs/remotes/origin/develop HEAD
PM_MERGE="$(git -C "$PM_REPO" rev-parse HEAD)"
PM_MERGE_SHORT="${PM_MERGE:0:8}"
# A commit that exists but never reaches origin/develop, kept reachable by its own ref.
PM_TREE="$(printf '' | git -C "$PM_REPO" hash-object -t tree --stdin)"
PM_OFF="$(git -C "$PM_REPO" -c user.name=test -c user.email=t@t commit-tree -m "off develop" "$PM_TREE")"
git -C "$PM_REPO" update-ref refs/heads/fix/pm-off "$PM_OFF"
PM_OFF_SHORT="${PM_OFF:0:8}"
pm_show() { # <comment text> [merge_sha] -> the pinned ticket's show
  printf '%s\n' '{"task":{"id":"'"$PM1"'","state":"open","title":"test","waiting_on":null,"refill_ok":true,"merge_sha":"'"${2:-}"'","comments":[{"text":"'"$1"'"}]}}' > "$PM_DIR/show"
}
cat > "$AUTOPILOT_FLEET_BIN" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
 'tasks --assignee') echo '[{"task_id":"'"$PM1"'","title":"test","state":"open","priority":"P0","refill_ok":true}]' ;;
 'task list') exit 1 ;;
 'lock acquire') echo "acquired: \$3" ;;
 'lock release') echo "released: \$3" ;;
  'task show') cat "$PM_DIR/show" ;;
 'task approvals') printf '%s\n' '{"approvals":[]}' ;;
 *) exit 0 ;;
esac
STUB
chmod +x "$AUTOPILOT_FLEET_BIN"
printf '%s\n' '{"free":9,"draining":false}' > "$GW_SLOTS_JSON"
echo '{"runner":"local","model":"qwen-local"}' > "$HOME/route"
rm -f "$HOME/target-calls"
# PM-1: the merge commit lives only in merge_sha and IS on origin/develop. The pin is
# refused as not startable; a pre-fix round would have dispatched it again.
pm_show ok "$PM_MERGE_SHORT"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-pm --repo-root "$PM_REPO" --task "$PM1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '1' 'PM-1: the pinned registered merge refuses non-zero'
assert_contains "$out" 'is not startable' 'PM-1: the refusal names the not-startable verdict'
assert_file_absent "$HOME/target-calls" 'PM-1: a registered merge is not dispatched a second time'
# PM-2 (counter-example): the same field, but the commit is NOT on origin/develop. That is not a
# merge: the pin stays startable and the round dispatches exactly as it did before.
pm_show ok "$PM_OFF_SHORT"
rm -f "$HOME/target-calls"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-pm --repo-root "$PM_REPO" --task "$PM1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'PM-2: a commit off origin/develop does not refuse the pin'
assert_contains "$out" "$PM1" 'PM-2: the off-develop ticket is still dispatched'
assert_file_exists "$HOME/target-calls" 'PM-2: the off-develop ticket reached ticket-run'
# PM-3 (counter-example): prose naming a commit on origin/develop is not a merge without merge_sha.
rm -f "$HOME/target-calls"
pm_show "已併 develop：合併提交 $PM_MERGE_SHORT"
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat t-pm --repo-root "$PM_REPO" --task "$PM1" --foreground 2>&1)"; rc=$?
assert_eq "$rc" '0' 'PM-3: merge prose alone does not refuse the pin'
assert_file_exists "$HOME/target-calls" 'PM-3: the prose-only ticket reached ticket-run'
finalize_test
