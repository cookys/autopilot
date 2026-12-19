#!/usr/bin/env bash
# BL-0293: dispatch-review.sh --idle-timeout. A seat whose capture output stops growing is killed
# (whole process group, no orphan) and reported no_verdict / seat_idle_timeout; a slow but steady
# seat is left alone; with the knob unset nothing changes. Stub grok only, no model is called.
# Every case is bounded by `timeout`. The negative control swaps the watcher for a no-op and must
# lose the idle verdict (so the assertions above it cannot pass without the real check).
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"
# Keep the stub grandchild in the host PID namespace so the rail cases can check its survival.
# The non-Claude home deny sandbox has its own suites (nonclaude-home-deny*.test.sh).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# The dispatch's private dirs (runs/manifests, worker scratch) go through
# scripts/lib/runtime-paths.js, which refuses any chain below a parent not owned by this user
# or root. Some sandboxes make the whole ambient TMPDIR chain unusable (manifest never written,
# scratch missing); pick the first candidate the check accepts, same as
# dispatch-kimi.test.sh / dispatch-hetero-local-busy-minimax.test.sh, so the suite runs in both
# places. Only run_seat goes through the rail; the watcher cases call idle-watch.sh directly.
REAL_NODE_PROBE="$(command -v node)"
rt19_private_ok() { # $1 = candidate base dir
  "$REAL_NODE_PROBE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    const r = rp.evaluateRunsDir(env);
    process.exit(r.decision === "refuse" ? 1 : 0);
  ' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
RT19_PRIVATE_BASE=""
for _cand in "${TMPDIR:-/tmp}" /dev/shm "$HOME"; do
  [ -n "$_cand" ] && [ -d "$_cand" ] && [ -w "$_cand" ] || continue
  if rt19_private_ok "$_cand/rt19-probe"; then RT19_PRIVATE_BASE="$_cand"; break; fi
done
unset _cand REAL_NODE_PROBE
if [ -n "$RT19_PRIVATE_BASE" ]; then
  # Only the rail's runs dir and the scratch TMPDIR move; TEST_TMP itself stays on the ambient
  # TMPDIR, so the watcher cases and the stub below are unaffected.
  RT19_RUNS="$(mktemp -d "$RT19_PRIVATE_BASE/rt19-runs-XXXXXX")" \
    || { echo "FAIL [dispatch-review-idle-timeout] cannot create the runs base under $RT19_PRIVATE_BASE" >&2; exit 1; }
  RT19_TMP="$(mktemp -d "$RT19_PRIVATE_BASE/rt19-tmp-XXXXXX")" \
    || { echo "FAIL [dispatch-review-idle-timeout] cannot create the scratch TMPDIR under $RT19_PRIVATE_BASE" >&2; exit 1; }
  export TMPDIR="$RT19_TMP"
  export AUTOPILOT_DISPATCH_RUNS_DIR="$RT19_RUNS"
  # Chain lib.sh's EXIT trap: the runs base and the scratch TMPDIR may live outside TEST_TMP
  # (e.g. /dev/shm when the ambient chain is refused here); clean both up, then hand back to
  # the standard TEST_TMP cleanup.
  cleanup_rt19_private() {
    if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then
      rm -rf "$RT19_RUNS" "$RT19_TMP" 2>/dev/null || true
    fi
    cleanup_test_tmp
  }
  trap cleanup_rt19_private EXIT
fi
# supplier-preflight (0e6a1714df / 314fe527a2, 2026-12-10/11) runs before every runner spawn, and
# this suite's seat calls the rail with `--model fixture` — a name with no static family. Only the
# family step refuses (exit 3, no seat ever runs). Same fixture shape as dispatch-consult.test.sh's
# MY_EP row: a non-restricted registry row whose model_patterns names "fixture", handed over through
# the documented AUTOPILOT_CLOUD_OPERATORS_PATH override both gates read. The gate itself is not
# weakened; this suite is about the idle timeout, not about supplier registration.
OPS_FIXTURE="$TEST_TMP/cloud-operators-fixture.json"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({operators:[{operator:"fixture_ep",restricted:false,endpoints:[],host_suffixes:[],model_patterns:["^fixture$"]}]}))' "$OPS_FIXTURE"
export AUTOPILOT_CLOUD_OPERATORS_PATH="$OPS_FIXTURE"
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0
unset AUTOPILOT_REVIEW_IDLE_TIMEOUT AUTOPILOT_IDLE_WATCH_SCRIPT

GC_PID_FILE="$TEST_TMP/gc.pid"; DONE_FILE="$TEST_TMP/done"; export GC_PID_FILE DONE_FILE
STUB="$TEST_TMP/grok-idle"
cat > "$STUB" <<'SEOF'
#!/usr/bin/env bash
case " $* " in *" --prompt-file "*) ;; *) exit 0 ;; esac
case "$STUB_MODE" in
  stall)
    echo "thinking..."
    sleep 301 > /dev/null 2>&1 < /dev/null &
    _gc_pid=$!
    echo "$_gc_pid" > "$GC_PID_FILE"
    wait ;;
  slow) for i in 1 2 3 4 5 6 7 8; do echo "step $i"; sleep 1; done; : > "$DONE_FILE" ;;
esac
exit 0
SEOF
chmod +x "$STUB"

run_seat() { # <mode> <extra args...>; sets OUT RC ELAPSED
  local mode="$1"; shift
  rm -f "$GC_PID_FILE" "$DONE_FILE"
  local t0=$SECONDS
  OUT="$(STUB_MODE="$mode" env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID timeout 90 "$SCRIPT" --runner grok --model fixture --diff-file "$DIFF" --bin "$STUB" "$@" 2>/dev/null < /dev/null)"
  RC=$?; ELAPSED=$((SECONDS - t0))
}
alive() { local p; p="$(cat "$GC_PID_FILE" 2>/dev/null)"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
reap() { local p; p="$(cat "$GC_PID_FILE" 2>/dev/null)"; [ -n "$p" ] && kill -KILL "$p" 2>/dev/null; return 0; }

GNU_TIMEOUT=/usr/bin/gnutimeout   # real GNU coreutils timeout (setpgid(0,0), no --foreground): the uutils one on this host is not the reference
GNU_BIN="$TEST_TMP/gnu-bin"; mkdir -p "$GNU_BIN"
[ -x "$GNU_TIMEOUT" ] && ln -sf "$GNU_TIMEOUT" "$GNU_BIN/timeout"
W="$REPO_ROOT/scripts/lib/idle-watch.sh"

run_suite() { # <label>  (PATH decides which timeout the rail and the watcher run under)
L="$1"
# (1) stall after some output: killed at the idle window, correct code, well before the wall cap.
# psfix4 (9970b3eb0b, Fleet-Task 01MA4B4HHMDXSX763M3ZHN8RHD) made the idle kill LEADER-ONLY to stop
# the 2026-12-18 mis-kill shape: the group kill and the descendant walk were removed, so a stalled
# grandchild SURVIVES the kill. The stub grandchild is reaped by `reap` below; the leader itself is gone.
run_seat stall --timeout 60s --idle-timeout 2s
assert_contains "$OUT" '"status": "no_verdict"' "$L: stalled seat is no_verdict"
assert_contains "$OUT" 'seat_idle_timeout' "reason code is seat_idle_timeout"
assert_eq "1" "$RC" "no_verdict exit code"
[ "$ELAPSED" -lt 30 ]; assert_eq "0" "$?" "killed near the idle window, not the 60s wall cap (took ${ELAPSED}s)"
sleep 0.5
alive; assert_eq "0" "$?" "$L: the leader-only idle kill leaves the stub grandchild (psfix4 semantics)"; reap

# (2) steady slow output (8s total, 1s gaps) under a 3s idle window: never killed.
run_seat slow --timeout 60s --idle-timeout 3s
assert_not_contains "$OUT" 'seat_idle_timeout' "slow but steady seat is not idle-killed"
assert_file_exists "$DONE_FILE" "slow seat ran to completion"

# (3) knob unset: same stall is NOT idle-killed; it runs to the wall cap.
run_seat stall --timeout 4s
assert_not_contains "$OUT" 'seat_idle_timeout' "unset knob: no idle verdict"
assert_contains "$OUT" '"status": "no_verdict"' "unset knob: wall cap still fails closed"
[ "$ELAPSED" -ge 4 ]; assert_eq "0" "$?" "unset knob: waited for the wall cap (took ${ELAPSED}s)"
sleep 0.3; reap

# (4) env spelling is the same knob; a bad value is a precondition failure.
AUTOPILOT_REVIEW_IDLE_TIMEOUT=2 run_seat stall --timeout 60s
assert_contains "$OUT" 'seat_idle_timeout' "env AUTOPILOT_REVIEW_IDLE_TIMEOUT works"
sleep 0.3; reap
run_seat stall --timeout 10s --idle-timeout bogus
assert_contains "$OUT" 'precondition_failed' "bad --idle-timeout is a precondition failure"

# (5) NEGATIVE CONTROL: a watcher that never kills loses the idle verdict, so (1) depends on the check.
NOOP="$TEST_TMP/noop-watch.sh"
printf '#!/usr/bin/env bash\nshift 3\nexec "$@"\n' > "$NOOP"; chmod +x "$NOOP"
AUTOPILOT_IDLE_WATCH_SCRIPT="$NOOP" run_seat stall --timeout 4s --idle-timeout 1s
assert_not_contains "$OUT" 'seat_idle_timeout' "negative control: without the real watcher the stall is not reported idle"
sleep 0.3; reap


# (7) wall clock first with the knob set: timeout's own 124 survives (reason carries rc=124, not 137).
# psfix4 (9970b3eb0b): the leader-only kill leaves the stub grandchild behind; reap cleans it.
run_seat stall --timeout 3s --idle-timeout 600s
assert_contains "$OUT" 'rc=124' "$L: wall-cap TERM path keeps exit 124"
assert_not_contains "$OUT" 'seat_idle_timeout' "$L: wall cap first is not an idle verdict"
sleep 0.5; alive; assert_eq "0" "$?" "$L: wall-cap path leaves the stub grandchild (psfix4 semantics)"; reap

# (8) watcher under this timeout: exits 125 itself (the marker hides the code from the rail output).
# psfix4 (9970b3eb0b): the idle kill is leader-only, so the seat's grandchild survives; reap cleans it.
M="$TEST_TMP/w.marker"; : > "$M"; rm -f "$GC_PID_FILE"
timeout 30 bash "$W" 1 "$M" -- bash -c 'echo hi; sleep 302 > /dev/null 2>&1 < /dev/null & echo $! > "$0"; wait' "$GC_PID_FILE" > "$TEST_TMP/w.out" 2>&1 < /dev/null
assert_eq "125" "$?" "$L: watcher itself exits 125 on idle"
sleep 0.5; alive; assert_eq "0" "$?" "$L: leader-only idle kill leaves the seat grandchild (psfix4 semantics)"; reap

# (9) the seat's parent exits normally but leaves a stalled grandchild. psfix4 (9970b3eb0b) removed
# the post-exit group reap: the grandchild is NOT killed, the parent's own exit code is kept.
rm -f "$GC_PID_FILE"
timeout 30 bash "$W" 30 "$TEST_TMP/w9.marker" -- bash -c 'echo hi; sleep 304 > /dev/null 2>&1 < /dev/null & echo $! > "$0"' "$GC_PID_FILE" > "$TEST_TMP/w9.out" 2>&1 < /dev/null
assert_eq "0" "$?" "$L: parent exit keeps its own exit code"
sleep 0.5; alive; assert_eq "0" "$?" "$L: grandchild left behind by an exited seat survives (psfix4 semantics)"; reap

# (10) boundary: output every 2.75s under a 3s window must never be killed (whole-second timing killed it early).
timeout 60 bash "$W" 3 "$TEST_TMP/w10.marker" -- bash -c 'for i in 1 2 3 4 5; do echo s$i; sleep 2.75; done' > "$TEST_TMP/w10.out" 2>&1 < /dev/null
assert_eq "0" "$?" "$L: 2.75s gaps under a 3s window are not killed"
assert_contains "$(cat "$TEST_TMP/w10.out")" 's5' "$L: boundary seat reached its last line"

# (12) whole-second clock (old bash path, forced by the seam): 2.75s gaps under a 3s window survive, and
# an idle seat still dies, between the window and window + 2s.
AUTOPILOT_IDLE_WATCH_WHOLE_SECONDS=1 timeout 60 bash "$W" 3 "$TEST_TMP/w12.marker" -- bash -c 'for i in 1 2 3 4 5 6; do echo s$i; sleep 2.75; done' > "$TEST_TMP/w12.out" 2>&1 < /dev/null
assert_eq "0" "$?" "$L: whole-second clock never kills a 2.75s-gap seat under a 3s window"
t0=$SECONDS
AUTOPILOT_IDLE_WATCH_WHOLE_SECONDS=1 timeout 60 bash "$W" 2 "$TEST_TMP/w12b.marker" -- bash -c 'echo a; sleep 30' > "$TEST_TMP/w12b.out" 2>&1 < /dev/null
assert_eq "125" "$?" "$L: whole-second clock still kills an idle seat"
[ $((SECONDS - t0)) -le 6 ]; assert_eq "0" "$?" "$L: ... within window + 2s plus slack (took $((SECONDS - t0))s)"

# (11) no bash job-control text in the shared output, on success and when the seat dies by signal.
timeout 30 bash "$W" 30 "$TEST_TMP/w11.marker" -- bash -c 'echo ok; echo err >&2' > "$TEST_TMP/w11.out" 2>&1 < /dev/null
assert_eq "ok
err" "$(cat "$TEST_TMP/w11.out")" "$L: watched success output is exactly the seat's own output"
timeout 30 bash "$W" 30 "$TEST_TMP/w11.marker" -- bash -c 'echo ok; kill -KILL $$' > "$TEST_TMP/w11b.out" 2>&1 < /dev/null
assert_eq "ok" "$(cat "$TEST_TMP/w11b.out")" "$L: a signalled seat adds no Killed/Done text"
}

# Decision table for the idle verdict (pure function, no clock, no phase). elapsed_us idle whole -> kill?
kills() { ( . "${3:-$W}"; idle_exceeded "$1" "$2" "$4" ) && echo kill || echo keep; }
tbl() { # <watcher file> <label>
  assert_eq "keep" "$(kills 3000000 3 "$1" 1)" "$2 whole clock: elapsed = window is kept"
  assert_eq "keep" "$(kills 4000000 3 "$1" 1)" "$2 whole clock: elapsed = window + 1s is kept"
  assert_eq "kill" "$(kills 5000000 3 "$1" 1)" "$2 whole clock: elapsed = window + 2s is killed"
  assert_eq "keep" "$(kills 2999999 3 "$1" 0)" "$2 precise clock: just under the window is kept"
  assert_eq "kill" "$(kills 3000000 3 "$1" 0)" "$2 precise clock: the window is killed"
}
tbl "$W" "real"
# NEGATIVE CONTROL: mutate the whole-second limit to drop the +1 (the old rule); the table must turn red.
sed 's/(\$2 + 1) \* 1000000/$2 * 1000000/' "$W" > "$TEST_TMP/no-plus1-watch.sh"
cmp -s "$W" "$TEST_TMP/no-plus1-watch.sh"; assert_neq "0" "$?" "negative control: the +1 expression exists to be removed"
assert_eq "kill" "$(kills 4000000 3 "$TEST_TMP/no-plus1-watch.sh" 1)" "negative control: without the +1, window + 1s is killed (healthy seat lost)"

run_suite uutils
if [ -x "$GNU_BIN/timeout" ]; then
  _P="$PATH"; PATH="$GNU_BIN:$PATH"
  "$GNU_BIN/timeout" --version | head -1 | grep -q GNU; assert_eq "0" "$?" "GNU timeout really is GNU"
  run_suite gnu
  # NEGATIVE CONTROL for the group fix: the previous watcher body (kills its OWN group, timeout included) is inlined
  # here so the control cannot go hollow when history is squashed.
  cat > "$TEST_TMP/old-watch.sh" <<'OLDEOF'
#!/usr/bin/env bash
idle="$1"; marker="$2"; shift 3
"$@" <&0 &
CHILD=$!
sleep 0.5
while kill -0 "$CHILD" 2>/dev/null; do
  sleep 0.25; n=$((n + 1))
  if [ "$n" -ge $((idle * 4)) ]; then
    printf 'idle\n' > "$marker"
    mypg="$(ps -o pgid= -p "$$" | tr -d ' ')"
    kill -KILL -- "-$mypg" 2>/dev/null
    exit 125
  fi
done
wait "$CHILD"
OLDEOF
  M="$TEST_TMP/old.marker"; : > "$M"; rm -f "$GC_PID_FILE"
  timeout 30 bash "$TEST_TMP/old-watch.sh" 1 "$M" -- bash -c 'echo hi; sleep 303 > /dev/null 2>&1 < /dev/null & echo $! > "$0"; wait' "$GC_PID_FILE" > /dev/null 2>&1 < /dev/null
  OLD_RC=$?
  assert_eq "1" "$([ -s "$M" ] && echo 1 || echo 0)" "negative control fixture really reached its idle branch"
  assert_neq "125" "$OLD_RC" "negative control: the group-killing watcher loses its own exit code under GNU timeout"
  sleep 0.3; reap
  PATH="$_P"
else
  echo "SKIP gnu: $GNU_TIMEOUT not present"
fi
finalize_test
