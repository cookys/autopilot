# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# RED at 6d00e2687ebfad4e80fe10ebe8c9793621edbf1f: TERM-ignoring sleeper ran out the 30s outer wrapper (elapsed=30s exit=124) with no transport_status timeout — agy branch had no outer timeout.
# RED at ab0876bdbc3572ae989ec289d5ac33e985f055c7: early self-SIGKILL is not transport_status timeout: unexpected '"transport_status": "timeout"' in output (runner exited 124). Grace 0 stayed green on uutils timeout 0.8.0.
# Outer timeout + kill grace for the agy branch of dispatch-author.sh.
# agy ignores SIGTERM; the outer `timeout -k` must still reap a sleeper that traps TERM.
. "$(dirname "$0")/lib.sh"

export HOME="$HOOK_HOME"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session_isolation"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
# bwrap --tmpfs needs the leaf's parents to exist on the read-only root.
mkdir -p "$HOME/.gemini/antigravity-cli/log" "$HOME/.gemini/antigravity-cli/crashes"
export AUTOPILOT_STRIKE_WRITER=off
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
mkdir -p "$ENGINE_CAPABILITY_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s' "Write a verification plan for the change and include exactly three bullet items." > "$PROMPT"

# Per-invocation sleeper lengths. Process names are host-wide, so a fixed length
# would be shared by two concurrent runs of this suite (two worktrees, a pool):
# one run's EXIT trap would kill the other's sleeper, and a surviving sleeper
# would fail the other run. Each length derives from this shell's own PID, so
# concurrent runs never collide (pid_max ~4.2M keeps it 8 digits). The runner is
# wrapped in bwrap (read-only root, --unshare-pid), so the stub cannot record a
# host-visible PID; the unique length is the only handle on its sleeper. The
# last digit sits in a character class so `pgrep -f` never matches its own
# command line, and the trailing anchor stops a longer number matching.
SLEEP_BASE=$(( 10000000 + $$ * 3 ))
sleep_pat() { printf 'sleep %s[%s]$' "${1%?}" "${1: -1}"; }
AGY_SLEEP_SECS=$SLEEP_BASE
AGY_SLEEP_PAT="$(sleep_pat "$AGY_SLEEP_SECS")"
BOTH_SLEEP_SECS=$(( SLEEP_BASE + 1 ))
BOTH_SLEEP_PAT="$(sleep_pat "$BOTH_SLEEP_SECS")"
GRACE0_SLEEP_SECS=$(( SLEEP_BASE + 2 ))
GRACE0_SLEEP_PAT="$(sleep_pat "$GRACE0_SLEEP_SECS")"

cleanup_agy_sleeper() {
  local pids pat
  for pat in "${AGY_SLEEP_PAT:-}" "${BOTH_SLEEP_PAT:-}" "${GRACE0_SLEEP_PAT:-}"; do
    [ -n "$pat" ] || continue
    pids="$(pgrep -f "$pat" || true)"
    if [ -n "${pids// /}" ]; then
      # shellcheck disable=SC2086
      kill -9 $pids 2>/dev/null || true
    fi
  done
}
trap 'cleanup_agy_sleeper; cleanup_test_tmp' EXIT

if ! command -v script >/dev/null 2>&1 || ! command -v bwrap >/dev/null 2>&1; then
  echo "SKIP [$TEST_NAME] script or bwrap missing"
  # Whole-suite skip must not read as a pass: fail loudly.
  exit 1
fi
# Capability, not presence: every case below launches agy through
# bwrap --unshare-pid (the RUN_SH wrapper in dispatch-author.sh) and the
# non-Claude home-deny bwrap probe, so a bwrap that cannot create a
# namespace (blocked unprivileged user namespaces on this host) makes the
# product correctly fail closed as precondition_failed (exit 2) before the
# runner ever starts — no case can exercise the timeout logic. Skip
# explicitly (not a pass) instead of reporting those preconditions as
# timeout failures.
if ! timeout 10 bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm --tmpfs /run/user --unshare-pid true >/dev/null 2>&1; then
  echo "SKIP [$TEST_NAME] bwrap cannot create a namespace on this host (not a pass): every case launches agy via bwrap --unshare-pid"
  # Whole-suite skip must not read as a pass: fail loudly.
  exit 1
fi

# --- case 1: TERM-ignoring sleeper is reaped and classified timeout ---
STUB_AGY_HANG="$TEST_TMP/runner-agy-hang"
cat > "$STUB_AGY_HANG" <<EOF
#!/usr/bin/env bash
trap '' TERM
exec sleep $AGY_SLEEP_SECS
EOF
chmod +x "$STUB_AGY_HANG"

HANG_START=$(date +%s)
set +e
HANG_OUT="$(timeout 30s env DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=2 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB_AGY_HANG" --timeout 3s 2>&1)"
HANG_EXIT=$?
set -e
HANG_ELAPSED=$(( $(date +%s) - HANG_START ))

assert_eq "0" "$([[ "$HANG_ELAPSED" -le 20 ]] && echo 0 || echo "$HANG_ELAPSED")" \
  "agy TERM-ignoring sleeper returns within timeout+grace+buffer (elapsed=${HANG_ELAPSED}s exit=${HANG_EXIT})"
assert_eq "3" "$HANG_EXIT" "agy outer timeout exits 3 (runner_failed)"
assert_contains "$HANG_OUT" '"transport_status": "idle_timeout"' "agy outer timeout maps to transport_status idle_timeout"
assert_contains "$HANG_OUT" '"status": "runner_failed"' "agy outer timeout is runner_failed"

sleep 0.5
HANG_LEFT="$(pgrep -f "$AGY_SLEEP_PAT" || true)"
assert_eq "" "$HANG_LEFT" "no fake agy sleeper remains after timeout plus grace"

# --- case 1b: sleeper that ignores both TERM and HUP is still reaped by KILL ---
STUB_AGY_BOTH="$TEST_TMP/runner-agy-term-hup"
cat > "$STUB_AGY_BOTH" <<EOF
#!/usr/bin/env bash
trap '' TERM HUP
exec sleep $BOTH_SLEEP_SECS
EOF
chmod +x "$STUB_AGY_BOTH"

BOTH_START=$(date +%s)
set +e
BOTH_OUT="$(timeout 30s env DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=2 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB_AGY_BOTH" --timeout 3s 2>&1)"
BOTH_EXIT=$?
set -e
BOTH_ELAPSED=$(( $(date +%s) - BOTH_START ))

assert_eq "0" "$([[ "$BOTH_ELAPSED" -le 20 ]] && echo 0 || echo "$BOTH_ELAPSED")" \
  "agy TERM+HUP sleeper returns within timeout+grace+buffer (elapsed=${BOTH_ELAPSED}s exit=${BOTH_EXIT})"
assert_eq "3" "$BOTH_EXIT" "agy TERM+HUP outer timeout exits 3 (runner_failed)"
assert_contains "$BOTH_OUT" '"transport_status": "idle_timeout"' "agy TERM+HUP outer timeout maps to transport_status idle_timeout"
assert_contains "$BOTH_OUT" '"status": "runner_failed"' "agy TERM+HUP outer timeout is runner_failed"

sleep 0.5
BOTH_LEFT="$(pgrep -f "$BOTH_SLEEP_PAT" || true)"
assert_eq "" "$BOTH_LEFT" "no fake agy sleeper remains after TERM+HUP timeout plus grace"

# --- case 2: a normally exiting fake agy is still authored ---
STUB_AGY_OK="$TEST_TMP/runner-agy-ok"
cat > "$STUB_AGY_OK" <<'EOF'
#!/usr/bin/env bash
begin=""; end=""
for a in "$@"; do
  if [ -z "$begin" ]; then
    begin=$(printf '%s\n' "$a" | grep -E '^<<<AUTOPILOT-AUTHOR-[0-9a-f]{32}>>>$' | head -n1)
  fi
  if [ -z "$end" ]; then
    end=$(printf '%s\n' "$a" | grep -E '^<<<AUTOPILOT-END-[0-9a-f]{32}>>>$' | head -n1)
  fi
done
body="ok from agy"
if [ -n "$begin" ] && [ -n "$end" ]; then
  printf '%s\n%s\n%s\n' "$begin" "$body" "$end"
else
  printf '%s\n' "$body"
fi
EOF
chmod +x "$STUB_AGY_OK"
make_agy_stdin_stub "$STUB_AGY_OK"

set +e
OK_OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=2 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB_AGY_OK" --timeout 3s 2>&1)"
OK_EXIT=$?
set -e
assert_eq "0" "$OK_EXIT" "normal agy stub exits 0"
assert_contains "$OK_OUT" '"status": "authored"' "normal agy stub returns authored"

# --- case 3: brand-new HOME with no .gemini directory still authors ---
# RED at 89f4a823268a80803f843d18bebc1cd069890445: fresh HOME, exit 3, status runner_failed ("runner exited 1"); raw log `bwrap: Can't mkdir parents for <HOME>/.gemini/antigravity-cli/log: Read-only file system`.
FRESH_HOME="$TEST_TMP/fresh-home-no-gemini"
mkdir -p "$FRESH_HOME"
test ! -e "$FRESH_HOME/.gemini"
set +e
FRESH_OUT="$(HOME="$FRESH_HOME" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=2 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB_AGY_OK" --timeout 3s 2>&1)"
FRESH_EXIT=$?
set -e
assert_eq "0" "$FRESH_EXIT" "fresh HOME with no .gemini exits 0"
assert_contains "$FRESH_OUT" '"status": "authored"' "fresh HOME with no .gemini returns authored"
test -d "$FRESH_HOME/.gemini/antigravity-cli/log"
test -d "$FRESH_HOME/.gemini/antigravity-cli/crashes"

# --- case 4: grace 0 falls back to a positive grace (KILL still escalates) ---
# TIMEOUT is 2s so the 30s fallback grace is what must be bounded. The sleeper
# ignores TERM and would outlast the ~45s outer wrapper if grace 0 disabled KILL.
# The leftover check matches this invocation's own sleeper length (see the top
# of the file), not a fixed `sleep 120` that any unrelated process could carry.
STUB_AGY_GRACE0="$TEST_TMP/runner-agy-grace0"
cat > "$STUB_AGY_GRACE0" <<EOF
#!/usr/bin/env bash
trap '' TERM
exec sleep $GRACE0_SLEEP_SECS
EOF
chmod +x "$STUB_AGY_GRACE0"

GRACE0_START=$(date +%s)
set +e
GRACE0_OUT="$(timeout 45s env DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=0 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB_AGY_GRACE0" --timeout 2s 2>&1)"
GRACE0_EXIT=$?
set -e
GRACE0_ELAPSED=$(( $(date +%s) - GRACE0_START ))

assert_eq "0" "$([[ "$GRACE0_ELAPSED" -lt 45 ]] && echo 0 || echo "$GRACE0_ELAPSED")" \
  "grace 0 falls back to a positive grace and returns within the outer wrapper (elapsed=${GRACE0_ELAPSED}s exit=${GRACE0_EXIT})"
assert_eq "3" "$GRACE0_EXIT" "grace 0 fallback still exits 3 within the outer wrapper (elapsed=${GRACE0_ELAPSED}s)"
assert_contains "$GRACE0_OUT" '"transport_status": "idle_timeout"' "grace 0 fallback maps to transport_status idle_timeout"
assert_contains "$GRACE0_OUT" '"status": "runner_failed"' "grace 0 fallback is runner_failed"

sleep 0.5
GRACE0_LEFT="$(pgrep -f "$GRACE0_SLEEP_PAT" || true)"
assert_eq "" "$GRACE0_LEFT" "no fake agy sleeper (unique length ${GRACE0_SLEEP_SECS}) remains after grace 0 fallback kill"

# --- case 5: early SIGKILL is not a timeout ---
STUB_AGY_KILL="$TEST_TMP/runner-agy-self-kill"
cat > "$STUB_AGY_KILL" <<'EOF'
#!/usr/bin/env bash
kill -9 $$
exit 0
EOF
chmod +x "$STUB_AGY_KILL"

set +e
KILL_OUT="$(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_AUTHOR_KILL_GRACE_SECS=2 \
  "$SCRIPT" --runner agy --model gpt-test --prompt-file "$PROMPT" --bin "$STUB_AGY_KILL" --timeout 30s 2>&1)"
KILL_EXIT=$?
set -e
assert_neq "0" "$KILL_EXIT" "early self-SIGKILL dispatch exit is non-zero (exit=${KILL_EXIT})"
assert_not_contains "$KILL_OUT" '"transport_status": "timeout"' "early self-SIGKILL is not transport_status timeout"

finalize_test
