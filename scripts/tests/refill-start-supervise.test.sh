#!/usr/bin/env bash
# refill-start-supervise.test.sh — behaviours of scripts/refill-start-supervise.js
# (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N): the start-evidence + execution-lease supervisor.
#
# Self-contained (no hooks/tests lib.sh): sandbox HOME, every temp file under ONE `mktemp -d`
# (removed by the EXIT trap), a fake fleet that answers `task exec-lease` with a fencing token,
# and a fake ticket-run whose per-invocation behaviour each case picks. No real fleet, no real
# engine, no network. Every supervisor call is wrapped in `timeout 60`. Failures go to stderr;
# the last line is "<name>: passed=N failed=M"; the exit code is non-zero on any failure.
set -uo pipefail

TEST_NAME="$(basename "$0")"
SUP="$(cd "$(dirname "$0")/../.." && pwd)/scripts/refill-start-supervise.js"

SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-refill-start-supervise.XXXXXX")" || { echo "$TEST_NAME: mktemp failed" >&2; exit 1; }
trap 'rm -rf "$SANDBOX"' EXIT
export HOME="$SANDBOX/home"
export TMPDIR="$SANDBOX/tmp"
mkdir -p "$HOME" "$TMPDIR" "$SANDBOX/runs" "$SANDBOX/bin"

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); }
bad() { echo "FAIL [$TEST_NAME] $*" >&2; FAIL=$((FAIL + 1)); }
assert_eq() { # <actual> <expected> <msg>
  if [ "$1" = "$2" ]; then ok; else bad "$3: expected '$2', got '$1'"; fi
}
assert_ge() { # <actual> <min> <msg>
  if [ "$1" -ge "$2" ] 2>/dev/null; then ok; else bad "$3: expected >= $2, got '$1'"; fi
}
assert_contains() { # <haystack> <needle> <msg>
  case "$1" in *"$2"*) ok ;; *) bad "$3: '$2' not found in: $(printf '%s' "$1" | head -c 200)" ;; esac
}
assert_not_contains() {
  case "$1" in *"$2"*) bad "$3: unexpected '$2' in: $(printf '%s' "$1" | head -c 200)" ;; *) ok ;; esac
}
assert_file() {
  if [ -e "$1" ]; then ok; else bad "$2: $1 does not exist"; fi
}
assert_nofile() {
  if [ ! -e "$1" ]; then ok; else bad "$2: $1 exists but should not"; fi
}
settle() { # <tries> <cmd...> — poll until cmd succeeds, 0.1s apart
  local n=0
  while [ "$n" -lt "$1" ]; do
    if "${@:2}" >/dev/null 2>&1; then return 0; fi
    n=$((n + 1)); sleep 0.1
  done
  return 1
}
pid_gone() { ! kill -0 "$1" 2>/dev/null; }
wait_gone() { # <pid> <tries>
  local n=0
  while [ "$n" -lt "$2" ]; do
    pid_gone "$1" && return 0
    n=$((n + 1)); sleep 0.1
  done
  return 1
}

# ---- fixed identities -------------------------------------------------------------------------------
TASK_ID="T1"
SEAT="seat-test"
BRANCH="B"
REPO_DIR="$SANDBOX/repo-main"
RUNS_DIR="$SANDBOX/runs"
OUT_FILE="$SANDBOX/out.json"
FLEET_BIN="$SANDBOX/bin/fleet"
FAKE_CMD="$SANDBOX/bin/fake-cmd.sh"
CALL_LOG="$SANDBOX/calls.log"
SUP_OUT="$SANDBOX/sup.out"
SUP_ERR="$SANDBOX/sup.err"
export CALL_LOG SANDBOX

git init -q -b main "$REPO_DIR" 2>/dev/null || git init -q "$REPO_DIR"

# ---- fake fleet: logs every argv; answers `task exec-lease` with a fencing token -------------------
# Mode files (per case): $SANDBOX/acquire_fail  -> acquire answers capacity: lease_conflict, exit 1
#                        $SANDBOX/expire_once   -> ONE heartbeat answers capacity: lease_expired
cat > "$FLEET_BIN" <<'EOF'
#!/usr/bin/env bash
# Fake fleet for refill-start-supervise.test.sh. Logs every argv to $CALL_LOG, then answers
# `task exec-lease <op>`: acquire mints an incrementing fencing token on stdout; heartbeat and
# release answer ok. The mode files redirect one call into the failure shapes the supervisor must
# survive (lease_conflict on acquire, lease_expired on a single heartbeat).
printf 'fleet %s\n' "$*" >> "$CALL_LOG"
case "$1 ${2:-}" in
  "task exec-lease") ;;
  *) printf 'fake-fleet: unexpected call: %s\n' "$*" >&2; exit 1 ;;
esac
op="${3:-}"
case "$op" in
  acquire)
    if [ -f "$SANDBOX/acquire_fail" ]; then
      printf 'capacity: lease_conflict\n' >&2; exit 1
    fi
    n=$(( $(cat "$SANDBOX/token-counter" 2>/dev/null || echo 0) + 1 ))
    printf '%s\n' "$n" > "$SANDBOX/token-counter"
    printf '{"ok":true,"fencing_token":%s}\n' "$n"
    exit 0 ;;
  heartbeat)
    if [ -f "$SANDBOX/expire_once" ]; then
      rm -f "$SANDBOX/expire_once"
      printf 'capacity: lease_expired\n' >&2; exit 1
    fi
    printf '{"ok":true}\n'
    exit 0 ;;
  release)
    printf '{"ok":true}\n'
    exit 0 ;;
  *) printf 'fake-fleet: bad op: %s\n' "$op" >&2; exit 1 ;;
esac
EOF
chmod +x "$FLEET_BIN"

# ---- fake command: records its argv; behaviour per invocation from FAKE_CMD_MODE / FAKE_CMD_MODE2 --
# The first call runs FAKE_CMD_MODE; every later call (the hand-over attempt) runs FAKE_CMD_MODE2.
# Manifests carry the keys dispatch-status.js reads: run_id, branch, started_epoch, pid, log_path,
# log_format, lock_path (null), scope_unit (null).
cat > "$FAKE_CMD" <<'EOF'
#!/usr/bin/env bash
# Fake ticket-run for refill-start-supervise.test.sh.
printf 'cmd %s %s\n' "$0" "$*" >> "$CALL_LOG"
n=$(grep -c '^cmd ' "$CALL_LOG" 2>/dev/null)
n=${n:-0}
mode="$FAKE_CMD_MODE"
if [ "$n" -gt 1 ] && [ -n "$FAKE_CMD_MODE2" ]; then mode="$FAKE_CMD_MODE2"; fi
out=""
fb_branch=""
prev=""
for a in "$@"; do
  case "$prev" in
    --out) out="$a" ;;
    --branch) fb_branch="$a" ;;
  esac
  prev="$a"
done
write_out() { [ -n "$out" ] && printf '%s\n' "$1" > "$out"; }
manifest() { # <run_id> <pid> <log_path> <log_format>
  printf '{"run_id":"%s","branch":"%s","started_epoch":%s,"pid":%s,"log_path":"%s","log_format":"%s","lock_path":null,"scope_unit":null}\n' \
    "$1" "$fb_branch" "$(date +%s)" "$2" "$3" "$4" > "$SANDBOX/runs/$1.manifest.json"
}
dead_pid() { # a pid that is guaranteed dead by the time it is reported: spawn, reap, report
  sleep 0.01 &
  local p=$!
  wait "$p" 2>/dev/null || true
  printf '%s' "$p"
}
case "$mode" in
  ok)
    write_out '{"terminal":"merged"}'; exit 0 ;;
  ok-sleep)
    sleep "${FAKE_SLEEP:-1.2}"; write_out '{"terminal":"merged"}'; exit 0 ;;
  fail)
    exit "${FAKE_RC:-7}" ;;
  rc75)
    exit 75 ;;
  sigterm-child)
    # The command's own children: one sleep in the command's process group. Case 6 TERMs the
    # supervisor; the supervisor's handler must take this group down with it.
    printf '%s\n' "$$" > "$FAKE_CMD_PID_FILE"
    sleep "${FAKE_SLEEP:-20}" &
    printf '%s\n' "$!" > "$FAKE_CHILD_PID_FILE"
    wait ;;
  implfail-manifest)
    # Never started: dead manifest pid, log holds ONLY a preflight line, --out impl_failed.
    dp="$(dead_pid)"
    log="$SANDBOX/runs/log-$$.preflight"
    printf 'engine-preflight: all checks nominal\n' > "$log"
    manifest "r-$$" "$dp" "$log" "${FAKE_LOG_FORMAT:-codex-chrome}"
    write_out '{"terminal":"impl_failed"}'
    exit 1 ;;
  implfail-engine-output)
    # Failed WITH engine output in the log: evidence exists, so no hand-over.
    dp="$(dead_pid)"
    log="$SANDBOX/runs/log-$$.engine"
    printf 'engine-preflight: all checks nominal\nstep 1: reading the repo\n' > "$log"
    manifest "r-$$" "$dp" "$log" "${FAKE_LOG_FORMAT:-codex-chrome}"
    write_out '{"terminal":"impl_failed"}'
    exit 1 ;;
  lanebusy)
    write_out '{"status":"lane_busy"}'; exit 1 ;;
  alive-sleep)
    # Alive with NO manifest at all: the pure "never started" shape.
    exec sleep "${FAKE_SLEEP:-5}" ;;
  alive-manifest)
    # Alive past the window with a codex-chrome manifest whose log holds only a preflight line.
    log="$SANDBOX/runs/log-$$.preflight"
    printf 'engine-preflight: all checks nominal\n' > "$log"
    manifest "r-$$" "$$" "$log" "${FAKE_LOG_FORMAT:-codex-chrome}"
    write_out '{"terminal":"impl_failed"}'
    exec sleep "${FAKE_SLEEP:-5}" ;;
  stuck-term-trap)
    # Traps SIGTERM and answers 0: alive past the window with NO manifest and no --out, so the
    # supervisor stops the group, and the command's own trap says success.
    trap 'exit 0' TERM
    sleep "${FAKE_SLEEP:-5}" &
    wait
    exit 0 ;;
  setsid-child)
    # A manifest pid belonging to a process the command started in its OWN session (setsid):
    # that process must survive the supervisor's group stop, and block the hand-over.
    rm -f "$FAKE_SETSID_PID_FILE"
    setsid bash -c 'printf "%s\n" "$$" > "$1"; exec sleep "$2"' _ "$FAKE_SETSID_PID_FILE" "${FAKE_SETSID_SECS:-8}" &
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      [ -s "$FAKE_SETSID_PID_FILE" ] && break
      sleep 0.05
    done
    sp="$(cat "$FAKE_SETSID_PID_FILE" 2>/dev/null || echo 0)"
    log="$SANDBOX/runs/log-$$.preflight"
    printf 'engine-preflight: all checks nominal\n' > "$log"
    manifest "r-$$" "$sp" "$log" "${FAKE_LOG_FORMAT:-codex-chrome}"
    write_out '{"terminal":"impl_failed"}'
    exec sleep "${FAKE_SLEEP:-5}" ;;
  ignores-term)
    # Traps SIGTERM into a no-op: only a SIGKILL after the grace period can take it down.
    exec node -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)' ;;
  evidence)
    # HAS EVIDENCE: live manifest pid + one engine output line.
    log="$SANDBOX/runs/log-$$.engine"
    printf 'engine-preflight: all checks nominal\nstep 1: reading the repo\n' > "$log"
    manifest "r-$$" "$$" "$log" codex-chrome
    sleep "${FAKE_SLEEP:-2}"
    write_out '{"terminal":"merged"}'; exit 0 ;;
  plain)
    # log_format plain + an EMPTY log: silence proves nothing, never stopped.
    log="$SANDBOX/runs/log-$$.plain"
    : > "$log"
    manifest "r-$$" "$$" "$log" plain
    sleep "${FAKE_SLEEP:-2}"
    write_out '{"terminal":"merged"}'; exit 0 ;;
  lane-wait)
    # Waiting for the ticket lane: one stderr line per second, longer than the evidence window.
    i=0
    while [ "$i" -lt 4 ]; do
      printf 'ticket-run: lane busy (waiting for the implementer seat)\n' >&2
      i=$((i + 1))
      [ "$i" -lt 4 ] && sleep 1
    done
    write_out '{"terminal":"merged"}'; exit 0 ;;
  rotfd)
    printf 'rotated-from-command\n' >&"$FAKE_ROT_FD"
    write_out '{"terminal":"merged"}'; exit 0 ;;
  *)
    printf 'fake-cmd: unknown mode %s\n' "$mode" >&2; exit 2 ;;
esac
EOF
chmod +x "$FAKE_CMD"

# ---- supervisor invocation -------------------------------------------------------------------------
run_sup() { # "$@" = case-specific flags, then -- <cmd> [args...]; rc via $?, out/err captured
  timeout 60 node "$SUP" run --task "$TASK_ID" --seat "$SEAT" --repo-root "$REPO_DIR" \
    --branch "$BRANCH" --out "$OUT_FILE" --runs-dir "$RUNS_DIR" --fleet "$FLEET_BIN" \
    --poll-secs 0.2 --grace-secs 1 "$@" >"$SUP_OUT" 2>"$SUP_ERR"
}
cmd_lines() { sed -n '/^cmd /p' "$CALL_LOG"; }
reset_case() {
  : > "$CALL_LOG"
  rm -f "$SANDBOX/acquire_fail" "$SANDBOX/expire_once" "$SANDBOX/token-counter" \
    "$SANDBOX/setsid-child.pid" "$SANDBOX/cmd-child.pid" "$SANDBOX/cmd.pid" "$SANDBOX/rot.out"
  rm -f "$RUNS_DIR"/*.manifest.json "$RUNS_DIR"/log-* "$OUT_FILE" "$OUT_FILE.takeover"
  FAKE_CMD_MODE="ok"; FAKE_CMD_MODE2=""; FAKE_SLEEP=""; FAKE_RC=""; FAKE_LOG_FORMAT=""; FAKE_SETSID_SECS=""
  export FAKE_CMD_MODE FAKE_CMD_MODE2 FAKE_SLEEP FAKE_RC FAKE_LOG_FORMAT FAKE_SETSID_SECS
}

# ---- 1. switch: =1 forces on, =0 forces off; unset is on ONLY when the origin repo is `fleet` -----
git init -q -b main "$SANDBOX/repo-fleet" 2>/dev/null || git init -q "$SANDBOX/repo-fleet"
git init -q -b main "$SANDBOX/repo-other" 2>/dev/null || git init -q "$SANDBOX/repo-other"
git init -q -b main "$SANDBOX/repo-noorigin" 2>/dev/null || git init -q "$SANDBOX/repo-noorigin"
git -C "$SANDBOX/repo-fleet" remote add origin "https://example.invalid/org/fleet.git"
git -C "$SANDBOX/repo-other" remote add origin "https://example.invalid/org/other.git"
enabled_rc() { # <unset|0|1> <repo-root>
  if [ "$1" = "unset" ]; then
    env -u AUTOPILOT_REFILL_START_LEASE timeout 60 node "$SUP" enabled --repo-root "$2" >/dev/null 2>&1
  else
    env "AUTOPILOT_REFILL_START_LEASE=$1" timeout 60 node "$SUP" enabled --repo-root "$2" >/dev/null 2>&1
  fi
}
enabled_rc unset "$SANDBOX/repo-fleet";    assert_eq "$?" "0" "switch: fleet origin, unset -> on"
enabled_rc unset "$SANDBOX/repo-other";    assert_eq "$?" "1" "switch: other origin, unset -> off"
enabled_rc 1 "$SANDBOX/repo-other";        assert_eq "$?" "0" "switch: =1 forces on anywhere"
enabled_rc 0 "$SANDBOX/repo-fleet";        assert_eq "$?" "1" "switch: =0 forces off anywhere"
enabled_rc unset "$SANDBOX/repo-noorigin"; assert_eq "$?" "1" "switch: no origin, unset -> off"

# ---- 2. lease: acquired before the command (--holder/--epoch 0/--ttl-s 600), released after
#         success AND after failure; the exit code passes through. -----------------------------------
reset_case
run_sup --heartbeat-secs 10 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "0" "lease: success exits 0"
assert_eq "$(wc -l < "$CALL_LOG")" "3" "lease: success = acquire, cmd, release (3 calls)"
assert_eq "$(sed -n 1p "$CALL_LOG")" \
  "fleet task exec-lease acquire --task $TASK_ID --holder $SEAT --epoch 0 --ttl-s 600" \
  "lease: acquire argv"
assert_contains "$(sed -n 2p "$CALL_LOG")" "$FAKE_CMD" "lease: the command ran second"
assert_eq "$(sed -n 3p "$CALL_LOG")" \
  "fleet task exec-lease release --task $TASK_ID --epoch 0 --fencing-token 1" \
  "lease: release argv with token 1"
assert_contains "$(cat "$OUT_FILE" 2>/dev/null)" "merged" "lease: success wrote --out"

reset_case
FAKE_CMD_MODE="fail"; FAKE_RC="7"
run_sup --heartbeat-secs 10 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "7" "lease: the failure exit code passes through"
assert_eq "$(wc -l < "$CALL_LOG")" "3" "lease: failure still acquires then releases"
assert_eq "$(sed -n 3p "$CALL_LOG")" \
  "fleet task exec-lease release --task $TASK_ID --epoch 0 --fencing-token 1" \
  "lease: released after failure"

# ---- 3. heartbeat repeats while the command runs; NO further fleet call after the supervisor
#         exited. --------------------------------------------------------------------------------------
reset_case
FAKE_CMD_MODE="ok-sleep"; FAKE_SLEEP="1.2"
run_sup --heartbeat-secs 0.3 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "heartbeat: success"
assert_ge "$(grep -c 'exec-lease heartbeat' "$CALL_LOG")" "2" "heartbeat: repeated while running"
hb_before="$(wc -l < "$CALL_LOG")"
sleep 1
assert_eq "$(wc -l < "$CALL_LOG")" "$hb_before" "heartbeat: no fleet call after the supervisor exited"

# ---- 4. lease_expired on a heartbeat: acquired again, and the NEW token is the one released. ------
reset_case
FAKE_CMD_MODE="ok-sleep"; FAKE_SLEEP="1.2"
: > "$SANDBOX/expire_once"
run_sup --heartbeat-secs 0.3 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "lease_expired: success"
assert_eq "$(grep -c 'exec-lease acquire' "$CALL_LOG")" "2" "lease_expired: acquired again"
assert_eq "$(cat "$SANDBOX/token-counter" 2>/dev/null)" "2" "lease_expired: token counter at 2"
assert_eq "$(grep 'exec-lease release' "$CALL_LOG" | tail -n 1)" \
  "fleet task exec-lease release --task $TASK_ID --epoch 0 --fencing-token 2" \
  "lease_expired: the NEW token is the one released"
assert_ge "$(grep -c 'exec-lease heartbeat' "$CALL_LOG")" "2" "lease_expired: heartbeats kept going"

# ---- 5. acquire fails: exactly ONE warning line, the command still runs, NO release call. ---------
reset_case
FAKE_CMD_MODE="ok"
: > "$SANDBOX/acquire_fail"
run_sup --heartbeat-secs 10 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "acquire-fail: the command still runs, exit 0"
assert_eq "$(grep -c 'execution lease acquire failed' "$SUP_ERR")" "1" "acquire-fail: exactly one warning line"
assert_contains "$(cat "$SUP_ERR")" "lease_conflict" "acquire-fail: the warning names the capacity"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "acquire-fail: the command ran once"
assert_eq "$(grep -c 'exec-lease release' "$CALL_LOG")" "0" "acquire-fail: no release call"

# ---- 6. SIGTERM to the supervisor: exit 143, the command's child processes are gone, the lease
#         is released. --------------------------------------------------------------------------------
reset_case
FAKE_CMD_MODE="sigterm-child"; FAKE_SLEEP="20"
FAKE_CMD_PID_FILE="$SANDBOX/cmd.pid"
FAKE_CHILD_PID_FILE="$SANDBOX/cmd-child.pid"
export FAKE_CMD_PID_FILE FAKE_CHILD_PID_FILE
timeout 60 node "$SUP" run --task "$TASK_ID" --seat "$SEAT" --repo-root "$REPO_DIR" \
  --branch "$BRANCH" --out "$OUT_FILE" --runs-dir "$RUNS_DIR" --fleet "$FLEET_BIN" \
  --poll-secs 0.2 --grace-secs 1 --evidence-secs 60 --heartbeat-secs 60 -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first \
  >"$SUP_OUT" 2>"$SUP_ERR" &
sup_pid=$!
node_pid=""
n=0
while [ "$n" -lt 50 ]; do
  # timeout forks node as its only child; comm here is "MainThread", not "node", so no -x match.
  node_pid="$(pgrep -P "$sup_pid" 2>/dev/null | head -n 1)"
  if [ -z "$node_pid" ]; then
    sup_comm="$(cat "/proc/$sup_pid/comm" 2>/dev/null || true)"
    if [ -n "$sup_comm" ] && [ "$sup_comm" != "timeout" ]; then node_pid="$sup_pid"; fi
  fi
  [ -n "$node_pid" ] && break
  n=$((n + 1)); sleep 0.1
done
if [ -z "$node_pid" ]; then
  bad "sigterm: never found the supervisor's node pid"
  kill -TERM "$sup_pid" 2>/dev/null || true
  wait "$sup_pid" 2>/dev/null || true
elif ! settle 50 test -s "$FAKE_CHILD_PID_FILE"; then
  bad "sigterm: the command never started (no child pid file)"
  kill -TERM "$node_pid" 2>/dev/null || true
  wait "$sup_pid" 2>/dev/null || true
else
  cmd_pid="$(cat "$FAKE_CMD_PID_FILE" 2>/dev/null || echo 0)"
  child_pid="$(cat "$FAKE_CHILD_PID_FILE" 2>/dev/null || echo 0)"
  kill -TERM "$node_pid" 2>/dev/null
  wait "$sup_pid"
  assert_eq "$?" "143" "sigterm: the supervisor exits 143"
  if wait_gone "$child_pid" 50; then ok; else bad "sigterm: the command's child $child_pid is still alive"; fi
  if wait_gone "$cmd_pid" 50; then ok; else bad "sigterm: the command $cmd_pid is still alive"; fi
  settle 50 grep -q 'exec-lease release' "$CALL_LOG"
  assert_contains "$(cat "$CALL_LOG")" "exec-lease release" "sigterm: the lease is released"
fi

# ---- 7. impl_failed + dead manifest pid + preflight-only log: run exactly once MORE with the alt
#         runner/model, branch B-t1, --impl-endpoint removed, <out>.takeover written; a second
#         failure is final (at most one hand-over). ---------------------------------------------------
reset_case
FAKE_CMD_MODE="implfail-manifest"; FAKE_CMD_MODE2="implfail-manifest"
run_sup --evidence-secs 5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "1" "hand-over: the second failure is final (exit 1)"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "2" "hand-over: exactly two invocations"
line1="$(cmd_lines | sed -n 1p)"
line2="$(cmd_lines | sed -n 2p)"
assert_contains "$line1" "--impl-endpoint ep-first" "hand-over: the first attempt kept the endpoint"
assert_not_contains "$line2" "--impl-endpoint" "hand-over: --impl-endpoint removed"
assert_contains "$line2" "--branch ${BRANCH}-t1" "hand-over: branch B-t1"
assert_contains "$line2" "--impl-runner alt-r" "hand-over: the alternate runner"
assert_contains "$line2" "--impl-model alt-m" "hand-over: the alternate model"
assert_file "$OUT_FILE.takeover" "hand-over: <out>.takeover written"
assert_contains "$(cat "$OUT_FILE.takeover" 2>/dev/null)" '"from_branch":"B"' "hand-over: takeover from_branch"
assert_contains "$(cat "$OUT_FILE.takeover" 2>/dev/null)" '"runner":"alt-r"' "hand-over: takeover runner"
assert_contains "$(cat "$OUT_FILE.takeover" 2>/dev/null)" '"model":"alt-m"' "hand-over: takeover model"
assert_eq "$(grep -c 'exec-lease acquire' "$CALL_LOG")" "2" "hand-over: the lease re-acquired for attempt 2"
assert_eq "$(grep -c 'exec-lease release' "$CALL_LOG")" "2" "hand-over: released once per attempt"
assert_contains "$(cat "$SUP_ERR")" "handing over to alt-r/alt-m on ${BRANCH}-t1" "hand-over: the hand-over was announced"

# ---- 8. no hand-over when: the log has engine output; --out says lane_busy; exit code 75;
#         no alternate given. --------------------------------------------------------------------------
reset_case
FAKE_CMD_MODE="implfail-engine-output"
run_sup --evidence-secs 5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "1" "no-handover engine-output: exit 1"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "no-handover engine-output: one invocation"
assert_nofile "$OUT_FILE.takeover" "no-handover engine-output: no takeover"

reset_case
FAKE_CMD_MODE="lanebusy"
run_sup --evidence-secs 5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "1" "no-handover lane_busy: exit 1"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "no-handover lane_busy: one invocation"
assert_nofile "$OUT_FILE.takeover" "no-handover lane_busy: no takeover"

reset_case
FAKE_CMD_MODE="rc75"
run_sup --evidence-secs 5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "75" "no-handover exit-75: exit 75"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "no-handover exit-75: one invocation"
assert_nofile "$OUT_FILE.takeover" "no-handover exit-75: no takeover"

reset_case
FAKE_CMD_MODE="implfail-manifest"
run_sup --evidence-secs 5 -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first --impl-endpoint ep-first
assert_eq "$?" "1" "no-handover no-alt: exit 1"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "no-handover no-alt: one invocation"
assert_nofile "$OUT_FILE.takeover" "no-handover no-alt: no takeover"

# ---- 9. no hand-over AND the process is NOT killed when a manifest pid belongs to a process the
#         command started in its own separate session (setsid) that is still alive. -------------------
reset_case
FAKE_CMD_MODE="setsid-child"; FAKE_SLEEP="5"; FAKE_SETSID_SECS="8"
export FAKE_SETSID_PID_FILE="$SANDBOX/setsid-child.pid"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "143" "setsid: the command's own group was stopped (143)"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "setsid: no hand-over (one invocation)"
assert_nofile "$OUT_FILE.takeover" "setsid: no takeover"
setsid_pid="$(cat "$FAKE_SETSID_PID_FILE" 2>/dev/null || echo 0)"
if [ "$setsid_pid" -gt 1 ] 2>/dev/null && ! pid_gone "$setsid_pid"; then
  ok
else
  bad "setsid: the setsid'd process $setsid_pid was killed (it must survive)"
fi
assert_contains "$(cat "$SUP_ERR")" "not handing over" "setsid: the refusal was announced"
# Leave no residue: take the setsid'd process down ourselves (it outlives the case by design).
if [ "$setsid_pid" -gt 1 ] 2>/dev/null; then kill -TERM "$setsid_pid" 2>/dev/null || true; fi

# ---- 10. ALIVE WITH NO EVIDENCE: running past --evidence-secs with NO manifest at all — the
#          process group is stopped, then exactly ONE hand-over happens. ------------------------------
reset_case
FAKE_CMD_MODE="alive-sleep"; FAKE_CMD_MODE2="ok"; FAKE_SLEEP="5"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "alive-no-evidence: the hand-over attempt succeeded"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "2" "alive-no-evidence: exactly one hand-over"
assert_contains "$(cmd_lines | sed -n 2p)" "--branch ${BRANCH}-t1" "alive-no-evidence: branch B-t1"
assert_file "$OUT_FILE.takeover" "alive-no-evidence: takeover written"
assert_contains "$(cat "$SUP_ERR")" "stopping this run's own process group" "alive-no-evidence: the group was stopped"
assert_contains "$(cat "$SUP_ERR")" "handing over" "alive-no-evidence: the hand-over was announced"

# ---- 11. same, with a codex-chrome manifest whose log holds only a preflight line: also stopped. ---
reset_case
FAKE_CMD_MODE="alive-manifest"; FAKE_CMD_MODE2="ok"; FAKE_SLEEP="5"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "manifest-no-evidence: the hand-over attempt succeeded"
assert_contains "$(cat "$SUP_ERR")" "stopping this run's own process group" "manifest-no-evidence: the group was stopped"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "2" "manifest-no-evidence: one hand-over"

# ---- 12. a command that ignores SIGTERM is SIGKILLed after --grace-secs and STILL handed over. -----
reset_case
FAKE_CMD_MODE="ignores-term"; FAKE_CMD_MODE2="ok"
t0="$(date +%s%N)"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
rc12=$?
t1="$(date +%s%N)"
elapsed_ms=$(( (t1 - t0) / 1000000 ))
assert_eq "$rc12" "0" "ignores-term: the hand-over attempt succeeded"
assert_ge "$elapsed_ms" "1400" "ignores-term: the grace period elapsed before the KILL"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "2" "ignores-term: still handed over"
assert_file "$OUT_FILE.takeover" "ignores-term: takeover written"

# ---- 13. stuck with NO alternate: stopped, lease released, non-zero exit, only one invocation. -----
reset_case
FAKE_CMD_MODE="alive-sleep"; FAKE_SLEEP="5"
run_sup --evidence-secs 0.5 -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "143" "stuck-no-alt: non-zero exit (143)"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "stuck-no-alt: only one invocation"
assert_nofile "$OUT_FILE.takeover" "stuck-no-alt: no takeover"
assert_contains "$(cat "$SUP_ERR")" "stopping this run's own process group" "stuck-no-alt: the group was stopped"
settle 50 grep -q 'exec-lease release' "$CALL_LOG"
assert_contains "$(cat "$CALL_LOG")" "exec-lease release" "stuck-no-alt: the lease is released"

# ---- 14. HAS EVIDENCE: a live manifest pid plus an engine output line — never killed, even past
#          --evidence-secs. ------------------------------------------------------------------------------
reset_case
FAKE_CMD_MODE="evidence"; FAKE_SLEEP="2"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "has-evidence: finished by itself"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "has-evidence: one invocation"
assert_not_contains "$(cat "$SUP_ERR")" "stopping this run's own process group" "has-evidence: never stopped"
assert_nofile "$OUT_FILE.takeover" "has-evidence: no takeover"
assert_contains "$(cat "$OUT_FILE" 2>/dev/null)" "merged" "has-evidence: --out written"

# ---- 15. a manifest of log_format "plain" with an EMPTY log: never killed (that engine writes
#          its log only at the end). ----------------------------------------------------------------------
reset_case
FAKE_CMD_MODE="plain"; FAKE_SLEEP="2"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "plain-log: finished by itself"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "plain-log: one invocation"
assert_contains "$(cat "$SUP_ERR")" "writes its log only at the end" "plain-log: the reason was announced"
assert_not_contains "$(cat "$SUP_ERR")" "stopping this run's own process group" "plain-log: never stopped"
assert_nofile "$OUT_FILE.takeover" "plain-log: no takeover"

# ---- 16. WAITING FOR A LANE: `ticket-run: lane busy (...)` on stderr every second for longer than
#          --evidence-secs with no manifest — NOT killed, finishes by itself. ----------------------------
reset_case
FAKE_CMD_MODE="lane-wait"
run_sup --evidence-secs 1.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "lane-wait: finished by itself"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "lane-wait: one invocation"
assert_contains "$(cat "$SUP_ERR")" "lane busy" "lane-wait: the stderr passed through"
assert_not_contains "$(cat "$SUP_ERR")" "stopping this run's own process group" "lane-wait: never stopped"
assert_nofile "$OUT_FILE.takeover" "lane-wait: no takeover"

# ---- 17. --rotation-fd n: the command can write to that fd. -------------------------------------------
reset_case
FAKE_CMD_MODE="rotfd"
exec 10>"$SANDBOX/rot.out"
FAKE_ROT_FD="10"
export FAKE_ROT_FD
run_sup --rotation-fd 10 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "rotation-fd: success"
assert_contains "$(cat "$SANDBOX/rot.out" 2>/dev/null)" "rotated-from-command" "rotation-fd: the command wrote to fd 10"
exec 10>&-

# ---- 18. stopped by the supervisor, and the command's OWN TERM trap answers 0: the exit code is
#          still 143 (a run this script stopped is never a success), one invocation, lease released. --
reset_case
FAKE_CMD_MODE="stuck-term-trap"; FAKE_SLEEP="5"
run_sup --evidence-secs 0.5 -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "143" "stopped-term-trap: the exit code is 143, not the command's own 0"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "stopped-term-trap: only one invocation"
assert_nofile "$OUT_FILE" "stopped-term-trap: the command wrote no --out"
assert_nofile "$OUT_FILE.takeover" "stopped-term-trap: no takeover"
settle 50 grep -q 'exec-lease release' "$CALL_LOG"
assert_contains "$(cat "$CALL_LOG")" "exec-lease release" "stopped-term-trap: the lease is released"

echo "$TEST_NAME: passed=$PASS failed=$FAIL"
[ "$FAIL" -eq 0 ]