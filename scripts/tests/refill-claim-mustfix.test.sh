#!/usr/bin/env bash
# MUST-FIX: one version key, live executor pid, title tabs, node argv separator.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

CLAIM="$REPO_ROOT/scripts/refill-claim.sh"
SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"
ADAPTER="$REPO_ROOT/scripts/refill-adapter.sh"
DISPATCH="$REPO_ROOT/scripts/dispatch-ticket.sh"
TICKET_RUN="$REPO_ROOT/scripts/ticket-run.sh"

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$AUTOPILOT_STATE_DIR" "$HOME"
export REFILL_CLAIM_STORE="$AUTOPILOT_STATE_DIR/refill-claims"

PIDS=()
cleanup_pids() {
  local p
  if [ -f "$TEST_TMP/fake/groups" ]; then
    while read -r p; do kill -- -"$p" 2>/dev/null || true; done < "$TEST_TMP/fake/groups"
  fi
  for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done
}
trap 'cleanup_pids; cleanup_test_tmp' EXIT
# Detached children must not inherit the test harness sandbox locks.
[ -z "$__TEST_LIVE_LOCK_FD" ] || { exec {__TEST_LIVE_LOCK_FD}>&-; }
[ -z "$__TEST_SHORT_LOCK_FD" ] || { exec {__TEST_SHORT_LOCK_FD}>&-; }

hold_sleep() {
  sleep 60 >/dev/null 2>&1 &
  PIDS+=($!)
  printf '%s' "$!"
}

T=01AAAAAAMSTFXREVKEYAAAAAAA
REV=rev-shared-1

# ---- node: a leading-dash revision is data, and --require is not a preload ----
payload="$TEST_TMP/preload.js"
printf '%s\n' 'require("fs").writeFileSync(process.env.PRELOAD_MARK, "ran\n")' > "$payload"
mark="$TEST_TMP/preload-mark"
export PRELOAD_MARK="$mark"
out="$(bash "$CLAIM" version --ticket "$T" --revision '-rev1' 2>"$TEST_TMP/ver.err")" && rc_ver=0 || rc_ver=$?
assert_eq "$rc_ver" "0" "leading-dash revision is a version, not a node flag"
assert_eq "$out" "-rev1" "version prints the leading-dash revision"
bash "$CLAIM" version --ticket "$T" --revision "--require=$payload" >"$TEST_TMP/req.out" 2>"$TEST_TMP/req.err" && rc_req=0 || rc_req=$?
assert_eq "$rc_req" "2" "require-shaped revision is rejected by the version grammar"
assert_file_absent "$mark" "require-shaped revision does not preload"

# Reconcile archives a claim whose executor has exited.
sleep 0 & dead_pid=$!
wait "$dead_pid" || true
bash "$CLAIM" acquire --ticket "$T" --version dead-reconcile --seat alpha --run dead --executor "$dead_pid" >/dev/null
bash "$CLAIM" reconcile >/dev/null
assert_file_absent "$REFILL_CLAIM_STORE/active/$T/dead-reconcile/claim.json" "reconcile archives a dead executor"

# ---- one version for sweep, dispatch, adapter, and ticket-run ----
expect="$(bash "$CLAIM" version --ticket "$T" --revision "$REV")"
assert_eq "$expect" "$REV" "shared version function keeps the task revision"

FAKE="$TEST_TMP/fake"
mkdir -p "$FAKE"
REAL_TIMEOUT="$(command -v timeout)"
cat > "$FAKE/timeout" <<TIMEOUT
#!/usr/bin/env bash
[ "\$1" != 14400 ] || set -- 60 "\${@:2}"
exec "$REAL_TIMEOUT" "\$@"
TIMEOUT
chmod +x "$FAKE/timeout"
export PATH="$FAKE:$PATH"
export AUTOPILOT_FLEET_BIN="$FAKE/fleet"
cat > "$FAKE/fleet" <<FLEET
#!/usr/bin/env bash
case "\$1 \$2" in
  "directory --local") printf 'alpha state=live\n' ;;
  "whoami ") printf 'alpha\n' ;;
  "peers --json") printf '[]\n' ;;
  "lock list") printf '[]\n' ;;
  "child live") printf '{"seats":[]}\n' ;;
  "task show") [ "\${FAKE_SHOW_FAIL:-}" != 1 ] || exit 1; [ "\${FAKE_SHOW_BAD:-}" != 1 ] || { printf invalid; exit 0; }; printf '%s\n' '{"title":"goal","body":"goal","done_when_items":["done"],"revision":"outer-revision","version":"outer-version","task":{"revision":"$REV","version":"nested-version"},"repo_root":"$TEST_TMP/repo"}' ;;
  "tasks --assignee")
    cat "$FAKE/queue" 2>/dev/null || printf '[]\n'
    ;;
  "child start") exit 0 ;;
  "child end") exit 0 ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE/fleet"
printf '%s\n' "[{\"task_id\":\"$T\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"hello\\tworld\",\"revision\":\"outer-revision\",\"version\":\"outer-version\",\"task\":{\"revision\":\"$REV\",\"version\":\"nested-version\"}}]" > "$FAKE/queue"
cat > "$FAKE/board.js" <<'BOARD'
const fs = require("fs");
process.stdout.write('{"gateway":{"ok":true},"seats":[{"seat":"alpha","gw_in_flight":0}]}');
BOARD
cat > "$FAKE/check.js" <<'CHECK'
process.exit(0);
CHECK
cat > "$FAKE/refill" <<REFILL
#!/usr/bin/env bash
printf '%s\n' "\${AUTOPILOT_TICKET_VERSION:-}" > "$FAKE/seen-version"
printf '%s\n' "\$\$" > "$FAKE/refill-pid"
ps -o pgid= -p "\$\$" | tr -d " " >> "$FAKE/groups"
while true; do
  [ -f "$FAKE/stop-all" ] && exit 0
  sleep 0.25
done
REFILL
chmod +x "$FAKE/refill"
REPO="$TEST_TMP/repo"
mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.email t@example.com
git -C "$REPO" config user.name t
echo x > "$REPO/x"
git -C "$REPO" add x
git -C "$REPO" commit -qm init
printf 'alpha\t%s\n' "$REPO" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"
export REFILL_SWEEP_BOARD_JS="$FAKE/board.js"
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE/check.js"
export REFILL_SWEEP_REFILL_SH="$FAKE/refill"
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS"
bash "$SWEEP" --repo-root "$REPO" --seat alpha --max-per-seat 8 >"$TEST_TMP/sweep.out" 2>"$TEST_TMP/sweep.err" || true
i=0
seen=""
while [ "$i" -lt 30 ]; do
  seen="$(cat "$FAKE/seen-version" 2>/dev/null || true)"
  [ -n "$seen" ] && break
  i=$((i + 1)); sleep 0.1
done
assert_eq "$seen" "$expect" "sweep acquire key is the task revision, not a title tab"
if [ -f "$FAKE/refill-pid" ]; then PIDS+=("$(cat "$FAKE/refill-pid")"); fi

# Courier with an empty REFILL_CLAIM_REVISION still uses the task revision.
pid_hold="$(hold_sleep)"
digest="$(bash "$CLAIM" version --ticket "$T")"
# The sweep already holds $expect. A second courier start must lose on that same key.
cat > "$FAKE/resolve" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"fleet","model":"m"}'
RESOLVE
chmod +x "$FAKE/resolve"
cat > "$FAKE/dispatch-refill" <<'DISPATCH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE/dispatch-calls"
exit 0
DISPATCH
chmod +x "$FAKE/dispatch-refill"
rm -f "$FAKE/dispatch-calls"
unset REFILL_CLAIM_REVISION
out="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" \
  bash "$ADAPTER" --task "$T" --lease leaseMustfix01 --seat alpha --repo-root "$REPO" 2>&1)" && rc_ad=0 || rc_ad=$?
assert_eq "$rc_ad" "10" "courier uses the task revision and loses to the sweep claim"
assert_file_absent "$FAKE/dispatch-calls" "courier does not start a second executor"
assert_not_contains "$out" "$digest" "courier does not fall through to the ticket digest"

# Both command failure and malformed output must refuse the lookup.
for mode in FAKE_SHOW_FAIL FAKE_SHOW_BAD; do
  out="$(env "$mode=1" AUTOPILOT_FLEET_BIN="$FAKE/fleet" REFILL_ADAPTER_DISPATCH_REFILL="$FAKE/dispatch-refill" REFILL_ADAPTER_RESOLVE_DISPATCH="$FAKE/resolve" bash "$ADAPTER" --task "$T" --lease leaseMustfix01 --seat alpha --repo-root "$REPO" 2>&1)" && lookup_rc=0 || lookup_rc=$?
  assert_eq "$lookup_rc" "4" "adapter refuses failed or invalid task show ($mode)"
done

# Direct dispatch acquires the same revision and records the detached child, not its own pid.
cat > "$FAKE/ticket-run" <<'RUN'
#!/usr/bin/env bash
case "$*" in
  *--dry-run*) exit 0 ;;
esac
printf '%s\n' "$$" > "$FAKE/ticket-run-pid"
sleep 60
RUN
chmod +x "$FAKE/ticket-run"
# Drop the sweep's child so this dispatch is the only live executor, then re-acquire is the dispatch's job.
touch "$FAKE/stop-all"
if [ -f "$FAKE/refill-pid" ]; then wait "$(cat "$FAKE/refill-pid")" 2>/dev/null || true; fi
# Archive the sweep claim by marking its executor dead and reconciling.
refill_pid="$(cat "$FAKE/refill-pid" 2>/dev/null || true)"
export REFILL_CLAIM_PROC_ROOT="$TEST_TMP/proc"
mkdir -p "$REFILL_CLAIM_PROC_ROOT"
[ -n "$refill_pid" ] && printf 'dead\n' > "$REFILL_CLAIM_PROC_ROOT/$refill_pid"
bash "$CLAIM" reconcile >/dev/null 2>&1 || true
unset REFILL_CLAIM_PROC_ROOT
rm -f "$FAKE/stop-all" "$FAKE/seen-version"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" AUTOPILOT_DISPATCH_LOG_DIR="$TEST_TMP/runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
bash "$DISPATCH" "$T" --repo-root "$REPO" >"$TEST_TMP/dispatch.out" 2>"$TEST_TMP/dispatch.err" &
disp=$!
PIDS+=($disp)
i=0
exec_pid=""
while [ "$i" -lt 50 ]; do
  exec_pid="$(node -e 'const fs=require("fs"); const p=process.argv[1]; try{process.stdout.write(String(JSON.parse(fs.readFileSync(p,"utf8")).executor||""))}catch{}' "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json" 2>/dev/null || true)"
  if [ -n "$exec_pid" ] && [ "$exec_pid" != "$disp" ] && kill -0 "$exec_pid" 2>/dev/null; then break; fi
  i=$((i + 1)); sleep 0.1
done
wait "$disp" 2>/dev/null || true
kill -0 "$exec_pid" 2>/dev/null && live=1 || live=0
assert_eq "$live" "1" "dispatch binds the detached child, which stays alive after the launcher exits"
[ "$exec_pid" != "$disp" ] || fail "dispatch left its own pid on the claim"
second="$(bash "$CLAIM" acquire --ticket "$T" --version "$expect" --seat other --run r --executor "$pid_hold" 2>&1)" && rc2=0 || rc2=$?
assert_eq "$rc2" "10" "a second acquire on the shared revision loses while the child lives"
assert_file_exists "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json" "dispatch claim directory is the task revision"
assert_file_absent "$REFILL_CLAIM_STORE/active/$T/$digest/claim.json" "dispatch does not also claim the ticket digest"

# ticket-run hold rebinds the executor to its own pid before work.
tr_pid_file="$TEST_TMP/tr.pid"
cat > "$FAKE/hetero" <<'HETERO'
#!/usr/bin/env bash
sleep 60
HETERO
chmod +x "$FAKE/hetero"
brief="$TEST_TMP/brief.md"
printf '%s\n' "Fleet-Task: $T" > "$brief"
# The dispatch child still holds the revision. ticket-run joins it with the token.
tok="$(node -e 'const fs=require("fs"); const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(j.fencing)' "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json")"
AUTOPILOT_TICKET_VERSION="$expect" REFILL_CLAIM_TOKEN="$tok" TICKET_RUN_HETERO="$FAKE/hetero" AUTOPILOT_TICKET_RUN_NO_COMMENT=1 FLEET_BIN="$FAKE/fleet" \
  bash "$TICKET_RUN" --brief "$brief" --fleet-task "$T" --branch "feat/mustfix" --repo-root "$REPO" --no-push >"$TEST_TMP/tr.out" 2>"$TEST_TMP/tr.err" &
tr=$!
PIDS+=($tr)
i=0
bound=""
while [ "$i" -lt 40 ]; do
  bound="$(node -e 'const fs=require("fs"); try{process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).executor||""))}catch{}' "$REFILL_CLAIM_STORE/active/$T/$expect/claim.json" 2>/dev/null || true)"
  [ "$bound" = "$tr" ] && break
  i=$((i + 1)); sleep 0.1
done
assert_eq "$bound" "$tr" "ticket-run binds the claim to its own pid before work"
kill "$tr" 2>/dev/null || true

# Bind failure kills the detached child and does not leave the sweep pid holding a live child.
rm -rf "$REFILL_CLAIM_STORE"
mkdir -p "$AUTOPILOT_STATE_DIR"
cat > "$FAKE/claim-bind-fail" <<WRAP
#!/usr/bin/env bash
if [ "\$1" = "bind" ]; then exit 1; fi
exec bash "$CLAIM" "\$@"
WRAP
chmod +x "$FAKE/claim-bind-fail"
rm -f "$FAKE/refill-pid" "$FAKE/stop-all"
REFILL_SWEEP_CLAIM_SH="$FAKE/claim-bind-fail" bash "$SWEEP" --repo-root "$REPO" --seat alpha --max-per-seat 8 >"$TEST_TMP/sweep2.out" 2>"$TEST_TMP/sweep2.err" || true
child="$(cat "$FAKE/refill-pid" 2>/dev/null || true)"
if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then child_live=1; else child_live=0; fi
assert_eq "$child_live" "0" "bind failure does not leave the detached child running"
assert_contains "$(cat "$TEST_TMP/sweep2.err")" "bind failed" "bind failure is reported"

cleanup_pids
remaining="$(pgrep -fc "^bash $FAKE/refill( |$)" || true)"
assert_eq "$remaining" "0" "no fake refill processes remain after cleanup"
finalize_test
