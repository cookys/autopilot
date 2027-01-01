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

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
rss_root="$(cd "$(dirname "$0")/../.." && pwd)"
[ -r "$rss_root/scripts/lib/fast-tmp.sh" ] && . "$rss_root/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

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
# Mode files (per case): $SANDBOX/acquire_fail        -> acquire answers capacity: lease_conflict, exit 1
#                        $SANDBOX/acquire_garbage    -> acquire prints non-JSON on stdout, exit 0
#                        $SANDBOX/acquire_deny_second-> the SECOND acquire onward is denied
#                        $SANDBOX/expire_once        -> ONE heartbeat answers capacity: lease_expired
cat > "$FLEET_BIN" <<'EOF'
#!/usr/bin/env bash
# Fake fleet for refill-start-supervise.test.sh. Logs every argv to $CALL_LOG, then answers
# `task exec-lease <op>`: acquire mints an incrementing fencing token on stdout; heartbeat and
# release answer ok. The mode files redirect calls into the shapes the supervisor must survive or
# must refuse to start on (lease_conflict / garbage on acquire, lease_expired on a heartbeat).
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
    if [ -f "$SANDBOX/acquire_garbage" ]; then
      printf 'not json at all\n'
      exit 0
    fi
    if [ -f "$SANDBOX/acquire_deny_second" ] && [ -f "$SANDBOX/token-counter" ]; then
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
  implfail-badlog)
    # Failed with an UNREADABLE log — log_path is a directory, so open succeeds and read fails with
    # EISDIR. That is unknown, never "not started", so the hand-over must be refused.
    dp="$(dead_pid)"
    mkdir -p "$SANDBOX/not-a-log"
    manifest "r-$$" "$dp" "$SANDBOX/not-a-log" "${FAKE_LOG_FORMAT:-codex-chrome}"
    write_out '{"terminal":"impl_failed"}'
    exit 1 ;;
  badlog-dir)
    # Live past the window with a streaming manifest whose log_path is a DIRECTORY: unreadable.
    mkdir -p "$SANDBOX/not-a-log"
    manifest "r-$$" "$$" "$SANDBOX/not-a-log" codex-chrome
    sleep "${FAKE_SLEEP:-2}"
    write_out '{"terminal":"merged"}'; exit 0 ;;
  badjson-manifest)
    # A FRESH manifest holding invalid JSON: this attempt's record cannot be read -> unknown.
    printf '{"run_id":"r-%s","branch":"%s", this is not json\n' "$$" "$fb_branch" \
      > "$SANDBOX/runs/r-$$.manifest.json"
    sleep "${FAKE_SLEEP:-2}"
    write_out '{"terminal":"merged"}'; exit 0 ;;
  biglog)
    # More than 64 KiB of preflight noise BEFORE the one engine line: the first 65536 bytes of this
    # log carry no evidence, the whole log does.
    log="$SANDBOX/runs/log-$$.big"
    : > "$log"
    for ((i = 0; i < 2000; i += 1)); do
      printf 'engine-preflight: padding-padding-padding-padding-padding-%s\n' "$i" >> "$log"
    done
    printf 'step 1: reading the repo\n' >> "$log"
    manifest "r-$$" "$$" "$log" codex-chrome
    sleep "${FAKE_SLEEP:-2}"
    write_out '{"terminal":"merged"}'; exit 0 ;;
  term-rescue)
    # Traps TERM, appends engine output to its OWN log, keeps running a short while, then exits 0.
    # The supervisor must re-check the logs during the grace period and withhold the SIGKILL.
    log="$SANDBOX/runs/log-$$.rescue"
    printf 'engine-preflight: all checks nominal\n' > "$log"
    manifest "r-$$" "$$" "$log" codex-chrome
    trap "printf 'step 1: reading the repo\n' >> '$log'; sleep 4" TERM
    sleep "${FAKE_SLEEP:-8}" &
    wait
    exit 0 ;;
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
  rm -f "$SANDBOX/acquire_fail" "$SANDBOX/acquire_garbage" "$SANDBOX/acquire_deny_second" \
    "$SANDBOX/expire_once" "$SANDBOX/token-counter" \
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

# ---- 5. acquire DENIED: no confirmed lease, no start — exit 75, the command is never spawned,
#         and there is nothing to release. -----------------------------------------------------------
reset_case
FAKE_CMD_MODE="ok"
: > "$SANDBOX/acquire_fail"
run_sup --heartbeat-secs 10 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first
assert_eq "$?" "75" "acquire-denied: exit 75, nothing started"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "0" "acquire-denied: the command never ran"
assert_eq "$(grep -c 'not starting' "$SUP_ERR")" "1" "acquire-denied: exactly one 'not starting' line"
assert_contains "$(cat "$SUP_ERR")" "lease_conflict" "acquire-denied: the reason is named"
assert_eq "$(grep -c 'exec-lease release' "$CALL_LOG")" "0" "acquire-denied: no release call"

# ---- 5b. acquire answers garbage on stdout with rc 0: not a confirmed lease either — same 75. -------
reset_case
FAKE_CMD_MODE="ok"
: > "$SANDBOX/acquire_garbage"
run_sup --heartbeat-secs 10 -- "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" \
  --impl-runner r-first --impl-model m-first
assert_eq "$?" "75" "acquire-garbage: exit 75, nothing started"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "0" "acquire-garbage: the command never ran"
assert_eq "$(grep -c 'not starting' "$SUP_ERR")" "1" "acquire-garbage: exactly one 'not starting' line"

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
assert_eq "$(grep -c 'exec-lease release' "$CALL_LOG")" "0" "setsid: the engine still runs, so the lease is kept"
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

# ============================ review findings 1-5 ====================================================

# ---- 19 (finding 1a). An UNREADABLE log is unknown, never "not started": a streaming manifest whose
#          log_path is a DIRECTORY (open succeeds, read fails EISDIR), live past the window. -----------
reset_case
FAKE_CMD_MODE="badlog-dir"; FAKE_SLEEP="2"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "badlog-dir: not stopped, the command finished by itself"
assert_eq "$(grep -c 'run records unreadable; not stopping this run' "$SUP_ERR")" "1" \
  "badlog-dir: exactly one line says the records are unreadable"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "badlog-dir: one invocation"
assert_nofile "$OUT_FILE.takeover" "badlog-dir: no takeover"

# ---- 20 (finding 1b). A --runs-dir that is a REGULAR FILE cannot be listed: unknown, so not stopped. -
reset_case
FAKE_CMD_MODE="ok-sleep"; FAKE_SLEEP="2"
run_sup --evidence-secs 0.5 --runs-dir "$FAKE_CMD" --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "runs-dir-is-file: not stopped, the command finished by itself"
assert_eq "$(grep -c 'run records unreadable; not stopping this run' "$SUP_ERR")" "1" \
  "runs-dir-is-file: exactly one line says the records are unreadable"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "runs-dir-is-file: one invocation"

# ---- 21 (finding 1c). A FRESH manifest holding invalid JSON is this attempt's unreadable record. -----
reset_case
FAKE_CMD_MODE="badjson-manifest"; FAKE_SLEEP="2"
run_sup --evidence-secs 0.5 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "badjson-manifest: not stopped, the command finished by itself"
assert_eq "$(grep -c 'run records unreadable; not stopping this run' "$SUP_ERR")" "1" \
  "badjson-manifest: exactly one line says the records are unreadable"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "badjson-manifest: one invocation"
assert_eq "$(grep -c 'exec-lease release' "$CALL_LOG")" "0" "badjson-manifest: cannot tell, so the lease is kept"

reset_case
run_sup -- "$SANDBOX/bin/no-such-command"
assert_eq "$?" "127" "no command: exit 127"
assert_eq "$(grep -c 'exec-lease release' "$CALL_LOG")" "1" "no command: nothing runs, the lease is released"

# ---- 22 (finding 1d). Unreadable records AFTER the exit block the hand-over: one invocation, no
#          takeover, the command's own exit code stands. ------------------------------------------------
reset_case
FAKE_CMD_MODE="implfail-badlog"
run_sup --evidence-secs 60 --heartbeat-secs 60 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "1" "implfail-badlog: the command's own exit 1 stands"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "implfail-badlog: exactly one invocation"
assert_contains "$(cat "$SUP_ERR")" "not handing over: its run records are unreadable" \
  "implfail-badlog: one line says why"
assert_nofile "$OUT_FILE.takeover" "implfail-badlog: no takeover marker"

# ---- 23 (finding 2). The grace period RE-CHECKS: an engine that only writes once it is asked to stop
#          is still evidence — no SIGKILL, its own exit code stands, no hand-over, no 143 override. ----
reset_case
FAKE_CMD_MODE="term-rescue"; FAKE_SLEEP="8"
run_sup --evidence-secs 0.5 --grace-secs 2 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "term-rescue: not killed, the command's own exit 0 stands"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "term-rescue: one invocation, no hand-over"
assert_contains "$(cat "$SANDBOX"/runs/log-*.rescue 2>/dev/null)" "step 1: reading the repo" \
  "term-rescue: the TERM trap did append its engine line"
assert_nofile "$OUT_FILE.takeover" "term-rescue: no takeover"

# ---- 24 (finding 3). The WHOLE log, not just its first 64 KiB: engine output past byte 65536 counts. -
reset_case
FAKE_CMD_MODE="biglog"; FAKE_SLEEP="2"
run_sup --evidence-secs 1 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "0" "biglog: not stopped, the command finished by itself"
assert_not_contains "$(cat "$SUP_ERR")" "stopping this run" "biglog: never stopped"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "biglog: one invocation"
assert_nofile "$OUT_FILE.takeover" "biglog: no takeover"

# ---- 25 (finding 4). Ownership before every signal: a recycled pid is never signalled. A detached
#          `sleep` victim stands in for the run — a wrong start time must not signal it, the right
#          one must. ------------------------------------------------------------------------------------
reset_case
cat > "$SANDBOX/own-test.js" <<'EOF'
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const sup = require(process.argv[2]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const state = (pid) => { // the state field of /proc <pid> stat; null when the entry is gone
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/)[0];
  } catch { return null; }
};

(async () => {
  const victim = spawn('sleep', ['30'], { detached: true });
  victim.unref();
  await wait(300); // let the new group settle in /proc before its start time is recorded

  if (typeof victim.pid !== 'number') { console.log('NO-PID'); process.exit(1); }
  const good = sup.createOwner(victim);
  if (good.start === null) { console.log('NO-PROC-START'); process.exit(1); }
  const bad = sup.createOwner(victim);
  bad.start = String(Number(bad.start) + 1000000); // a start time that belongs to nobody

  // A wrong start time means the pid is someone else's now: no signal may go out, and the victim
  // must still be running afterwards.
  if (sup.signalGroup(bad, 'SIGTERM')) { console.log('BAD-OWNER-SIGNALLED'); process.exit(1); }
  if (sup.ownsGroup(bad)) { console.log('BAD-OWNER-OWNS'); process.exit(1); }
  if (sup.groupGone(good)) { console.log('VICTIM-ALREADY-GONE'); process.exit(1); }
  if (state(victim.pid) !== 'S' && state(victim.pid) !== 'R') {
    console.log(`VICTIM-NOT-RUNNING (${state(victim.pid)})`); process.exit(1);
  }

  // The right owner may signal it. node has to reap the child for its /proc entry to go away, so
  // wait for the exit event, then ask groupGone.
  if (!sup.signalGroup(good, 'SIGTERM')) { console.log('GOOD-OWNER-REFUSED'); process.exit(1); }
  const reaped = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 5000);
    victim.on('exit', () => { clearTimeout(t); resolve(true); });
  });
  const gone = sup.groupGone(good);
  console.log(gone ? 'VICTIM-DIED' : `VICTIM-ALIVE (reaped=${reaped})`);
  process.exit(gone ? 0 : 1);
})();
EOF
timeout 60 node "$SANDBOX/own-test.js" "$SUP" > "$SANDBOX/own.out" 2>"$SANDBOX/own.err"
assert_eq "$?" "0" "ownership: the wrong start was refused and the right owner's signal landed"
assert_contains "$(cat "$SANDBOX/own.out" 2>/dev/null)" "VICTIM-DIED" "ownership: the victim died"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "0" "ownership: no dispatch was started"

# ---- 26 (finding 5). The hand-over re-acquire is DENIED: one invocation, --out left in place, no
#          marker, and the first attempt's code stands. --------------------------------------------------
reset_case
FAKE_CMD_MODE="implfail-manifest"
: > "$SANDBOX/acquire_deny_second"
run_sup --evidence-secs 60 --heartbeat-secs 60 --alt-runner alt-r --alt-model alt-m -- \
  "$FAKE_CMD" --branch "$BRANCH" --out "$OUT_FILE" --impl-runner r-first --impl-model m-first
assert_eq "$?" "1" "handover-denied: the first attempt's code stands"
assert_eq "$(grep -c '^cmd ' "$CALL_LOG")" "1" "handover-denied: exactly one invocation"
assert_eq "$(grep -c 'not handing over: execution lease not held' "$SUP_ERR")" "1" \
  "handover-denied: exactly one line says so"
assert_file "$OUT_FILE" "handover-denied: --out is left in place"
assert_nofile "$OUT_FILE.takeover" "handover-denied: no takeover marker"

# ---- 27. A line that straddles byte 65536 is neither lost nor cut in half. --------------------------
reset_case
cat > "$SANDBOX/chunk-test.js" <<'EOF'
'use strict';
const fs = require('fs');
const sup = require(process.argv[2]);
const dir = process.argv[3];
const pad = (n) => { // exactly n bytes of complete preflight lines
  const line = `engine-preflight: ${'p'.repeat(45)}\n`;
  let s = line.repeat(Math.floor(n / line.length) - 1);
  return `${s}engine-preflight: ${'q'.repeat(n - s.length - 19)}\n`;
};
const ask = (name, text) => {
  fs.writeFileSync(`${dir}/${name}`, text);
  return sup.logEvidence({ log_path: `${dir}/${name}` });
};
const engine = ask('straddle-engine.log', `${pad(65510)}step 1: reading the repo, one line across the edge\nengine-preflight: tail\n`);
const noise = ask('straddle-noise.log', `${pad(65530)}engine-preflight: only noise\nengine-preflight: tail\n`);
console.log(`engine=${engine} noise=${noise}`);
EOF
assert_eq "$(timeout 60 node "$SANDBOX/chunk-test.js" "$SUP" "$SANDBOX/tmp" 2>&1)" "engine=true noise=false" \
  "chunk edge: a straddling engine line counts, a straddling preflight line does not"

# ---- 28. SIGTERM to the supervisor while a grandchild ignores TERM: it is KILLed before the lease goes.
reset_case
cat > "$SANDBOX/bin/leader" <<'EOF'
#!/usr/bin/env bash
node -e 'process.on("SIGTERM",()=>{});require("fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)' "$1" &
wait
EOF
chmod +x "$SANDBOX/bin/leader"
rm -f "$SANDBOX/stubborn.pid"
node "$SUP" run --task "$TASK_ID" --seat "$SEAT" --repo-root "$REPO_DIR" \
  --branch "$BRANCH" --out "$OUT_FILE" --runs-dir "$RUNS_DIR" --fleet "$FLEET_BIN" \
  --poll-secs 0.2 --grace-secs 1 --evidence-secs 60 --heartbeat-secs 60 -- \
  "$SANDBOX/bin/leader" "$SANDBOX/stubborn.pid" >"$SUP_OUT" 2>"$SUP_ERR" &
sup_pid=$!
settle 100 test -s "$SANDBOX/stubborn.pid" || bad "stubborn grandchild: never started"
sleep 0.5 # one poll, so the group's members are on record
kill -TERM "$sup_pid"
wait "$sup_pid"
assert_eq "$?" "143" "stubborn grandchild: exit 143"
stubborn="$(cat "$SANDBOX/stubborn.pid" 2>/dev/null || true)"
if [ -n "$stubborn" ] && pid_gone "$stubborn"; then ok; else
  bad "stubborn grandchild: still running after the supervisor left"
  [ -n "$stubborn" ] && kill -KILL "$stubborn" 2>/dev/null
fi

echo "$TEST_NAME: passed=$PASS failed=$FAIL"
[ "$FAIL" -eq 0 ]