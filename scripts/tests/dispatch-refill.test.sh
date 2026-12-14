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
git -C "$TEST_TMP/repo" branch feat/auto-cccccccc
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"
assert_contains "$out" 'branch=feat/auto-cccccccc-2' 'existing branch gets next free name'
git -C "$TEST_TMP/repo" branch feat/auto-cccccccc-2
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run 2>&1)"
assert_contains "$out" 'branch=feat/auto-cccccccc-3' 'multiple existing branches get next free name'
# Restore the legacy fallback for the remaining cases.
sed -i '/tasks --assignee/d' "$AUTOPILOT_FLEET_BIN"
printf '%s\n' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' '{"task":"01AAAAAAAAAAAAAAAAAAAAAAAA","reason":"precondition_failed"}' > "$AUTOPILOT_STATE_DIR/refill-sweep-failures.jsonl"
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test commit -q --allow-empty -m earlier-work
git -C "$TEST_TMP/repo" branch feat/auto-bbbbbbbb
out="$(bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat alpha --repo-root "$TEST_TMP/repo" 2>&1)"
assert_contains "$out" 'stuck_repeat_failure:precondition_failed' 'repeated failure skipped'
assert_contains "$out" 'task=01BBBBBBBBBBBBBBBBBBBBBBBB' 'next task dispatched'
wait_nonempty "$HOME/args" || echo "timed out waiting for ticket arguments" >&2
assert_contains "$(cat "$HOME/args" 2>/dev/null)" '--impl-runner local --impl-model qwen-local' 'local engine passed to ticket-run'
assert_contains "$(cat "$HOME/args" 2>/dev/null)" '--branch feat/auto-bbbbbbbb-2' 'dispatch uses free branch'
assert_contains "$(cat "$HOME/args" 2>/dev/null)" '--base feat/auto-bbbbbbbb' 'dispatch preserves earlier unmerged work'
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
# Exercise the actual run_impl function with a second-round local endpoint.
cat > "$TEST_TMP/impl-stub" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$HOME/impl-args"
STUB
eval "$(sed -n '/^run_impl() {/,/^}/p' "$REPO_ROOT/scripts/ticket-run.sh")"
now_iso() { :; }
FLEET_TASK=x BRANCH=x BASE=x REPO_ROOT="$TEST_TMP/repo" IMPL_RUNNER=local IMPL_MODEL=qwen IMPL_ENDPOINT=http://localhost:1234 ROUNDS=2 ALLOW_MERGED=0 TIMEOUT_IMPL=10 HETERO_SCRIPT="$TEST_TMP/impl-stub"
run_impl "$TEST_TMP/prompt"
assert_contains "$(cat "$HOME/impl-args")" '--endpoint http://localhost:1234' 'second round preserves implementation endpoint'
finalize_test
