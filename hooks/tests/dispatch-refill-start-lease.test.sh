#!/usr/bin/env bash
# dispatch-refill-start-lease.test.sh — the AUTOPILOT_REFILL_START_LEASE wiring in
# scripts/dispatch-refill.sh (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N): the switch gates
# scripts/refill-start-supervise.js, which holds `fleet task exec-lease` around ticket-run.
# Cases (each pins the ticket with --task "$ID_B"):
#   1. unset (the fixture repo is not named fleet) and =0: no exec-lease call at all.
#   2. =1 --foreground: one acquire + one release for the ticket; ticket-run gets the SAME
#      arguments as when the switch is off.
#   3. =1 detached: after `settle`, acquire and release are both logged.
#   4. =1 never started: the fake ticket-run fails its first call (impl_failed); the resolver
#      answers a different runner/model for --engine; the SECOND ticket-run call uses that
#      runner/model and a branch ending -t1.
#   5. =1 and the chain only resolves to the SAME runner/model as the first: no second call.
# Sandbox HOME, fake fleet (with an exec-lease wrapper in front), fake ticket-run, fake resolver.
# No real fleet, no real engine, no network. Failures go to stderr; the last line is
# "<name>: passed=N failed=M"; the exit code is non-zero on any failure.
#
# The iso97 seam below is the one fleet-hook-run-compile-cache.test.sh and
# dispatch-qoderclicn.test.sh use: scripts/isolated-run.sh refuses a .git gitfile that is not a
# worktree pointer with exit 2 before ever trying bwrap, which bypasses isolate-entry's designed
# exit-97 -> isolation-fallback path. Only when pid 1 is bwrap (already inside an engine sandbox)
# AND the gitfile is not a worktree pointer do we present a 97 runner, so the fallback itself
# decides (pid-1 bwrap + no tmux socket + no session bus); on a real host neither condition
# holds and isolation runs unchanged. A caller-set AUTOPILOT_TEST_ISO_RUNNER is always respected.
if [ -z "${AUTOPILOT_TEST_ISO_RUNNER:-}" ] && [ "$(cat /proc/1/comm 2>/dev/null)" = "bwrap" ]; then
  __drl_root="$(cd "$(dirname "$0")/../.." 2>/dev/null && pwd)"
  if [ -f "$__drl_root/.git" ] && [ ! -L "$__drl_root/.git" ]; then
    __drl_gitdir="$(sed -n 's/^gitdir: //p' "$__drl_root/.git" | head -n 1)"
    case "$__drl_gitdir" in /*) ;; *) __drl_gitdir="$__drl_root/$__drl_gitdir" ;; esac
    case "${__drl_gitdir%/*}" in
      */worktrees) ;;
      *)
        __drl_iso97="$(mktemp /tmp/autopilot-iso97.XXXXXX 2>/dev/null || true)"
        if [ -n "$__drl_iso97" ]; then
          printf '#!/bin/sh\nexit 97\n' > "$__drl_iso97" && chmod +x "$__drl_iso97" \
            && { export AUTOPILOT_TEST_ISO_RUNNER="$__drl_iso97"; __drl_created_iso97=1; }
        fi
        ;;
    esac
  fi
  unset __drl_root __drl_gitdir __drl_iso97
fi
. "$(dirname "$0")/lib.sh"
# The 97 runner was only needed for isolate-entry's re-exec attempt above;
# lib.sh overwrites any EXIT trap, so remove it now rather than leak it in /tmp.
if [ -n "${__drl_created_iso97:-}" ]; then rm -f "${AUTOPILOT_TEST_ISO_RUNNER:-}"; unset __drl_created_iso97 AUTOPILOT_TEST_ISO_RUNNER; fi
. "$(dirname "$0")/dispatch-refill-fixture.sh"

# ---- the exec-lease wrapper in front of the fixture's fake fleet ------------------------------------
# The fixture's fake answers only the shipped lock surface; `task exec-lease` would be refused.
# This wrapper answers those calls itself (logs every argv, mints an incrementing fencing token
# on stdout) and execs the fixture's fake for everything else, so the lock/queue surface is
# unchanged. Every exec-lease call the supervisor makes lands in $EXEC_LEASE_LOG.
EXEC_LEASE_LOG="$TEST_TMP/exec-lease-args.txt"
EXEC_LEASE_TOKEN_FILE="$TEST_TMP/exec-lease-token"
: > "$EXEC_LEASE_LOG"
export EXEC_LEASE_LOG EXEC_LEASE_TOKEN_FILE
export REAL_FLEET_BIN="$FLEET_STUB_DIR/fleet"
WRAP_DIR="$TEST_TMP/fakebin-exec-lease"
mkdir -p "$WRAP_DIR"
cat > "$WRAP_DIR/fleet" <<'EOF'
#!/usr/bin/env bash
# exec-lease wrapper: answers `task exec-lease <op>` (log argv, fencing token JSON);
# everything else goes to the fixture's fake fleet.
case "$1 ${2:-}" in
  "task exec-lease")
    printf '%s\n' "$*" >> "$EXEC_LEASE_LOG"
    op="${3:-}"
    case "$op" in
      acquire)
        n=$(( $(cat "$EXEC_LEASE_TOKEN_FILE" 2>/dev/null || echo 0) + 1 ))
        printf '%s\n' "$n" > "$EXEC_LEASE_TOKEN_FILE"
        printf '{"ok":true,"fencing_token":%s}\n' "$n" ;;
      heartbeat|release)
        printf '{"ok":true}\n' ;;
      *)
        printf 'fleet exec-lease: usage\n' >&2; exit 1 ;;
    esac
    exit 0 ;;
  *)
    exec "$REAL_FLEET_BIN" "$@" ;;
esac
EOF
chmod +x "$WRAP_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$WRAP_DIR/fleet"

LEASE_HOLDER="ns/courier/test--claude"
ok() { __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
bad() { fail "$*"; }
OUT_FILE_ID_B="$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json"
reset_lease_log() { : > "$EXEC_LEASE_LOG"; rm -f "$EXEC_LEASE_TOKEN_FILE"; }
lease_log_lines() { wc -l < "$EXEC_LEASE_LOG" | tr -d ' '; }
ticket_call_lines() { wc -l < "$TICKET_RUN_ARGS_FILE" | tr -d ' '; }
brief_normalized() { sed -E 's#--brief [^ ]+#--brief <BRIEF>#' "$TICKET_RUN_ARGS_FILE"; }

# ---- case 1: unset (fixture repo is not named fleet) and =0 — no exec-lease call at all ----------
reset_lease_log
( unset AUTOPILOT_REFILL_START_LEASE
  setup_fleet
  run_refill --task "$ID_B" --foreground ) >"$TEST_TMP/c1-unset.out" 2>&1
assert_eq "$?" "0" "case1 unset: the foreground dispatch exits 0"
assert_eq "$(lease_log_lines)" "0" "case1 unset: no exec-lease call at all"
assert_eq "$(ticket_call_lines)" "1" "case1 unset: ticket-run still called once"

reset_lease_log
( export AUTOPILOT_REFILL_START_LEASE=0
  setup_fleet
  run_refill --task "$ID_B" --foreground ) >"$TEST_TMP/c1-zero.out" 2>&1
assert_eq "$?" "0" "case1 =0: the foreground dispatch exits 0"
assert_eq "$(lease_log_lines)" "0" "case1 =0: no exec-lease call at all"
assert_eq "$(ticket_call_lines)" "1" "case1 =0: ticket-run still called once"

# ---- case 2: =1 --foreground — one acquire + one release for the ticket; ticket-run gets the
# SAME arguments as when the switch is off. -----------------------------------------------------------
( unset AUTOPILOT_REFILL_START_LEASE
  setup_fleet
  run_refill --task "$ID_B" --foreground ) >"$TEST_TMP/c2-off.out" 2>&1
off_args="$(brief_normalized)"

reset_lease_log
( export AUTOPILOT_REFILL_START_LEASE=1
  setup_fleet
  run_refill --task "$ID_B" --foreground ) >"$TEST_TMP/c2-on.out" 2>&1
assert_eq "$?" "0" "case2: the foreground dispatch exits 0"
assert_eq "$(lease_log_lines)" "2" "case2: exactly one acquire and one release"
assert_eq "$(sed -n 1p "$EXEC_LEASE_LOG")" \
  "task exec-lease acquire --task $ID_B --holder $LEASE_HOLDER --epoch 0 --ttl-s 600" \
  "case2: acquire argv (--holder, --epoch 0, --ttl-s 600)"
assert_eq "$(sed -n 2p "$EXEC_LEASE_LOG")" \
  "task exec-lease release --task $ID_B --epoch 0 --fencing-token 1" \
  "case2: release argv"
assert_eq "$(ticket_call_lines)" "1" "case2: ticket-run called once"
assert_eq "$(brief_normalized)" "$off_args" "case2: ticket-run arguments identical to the off run"

# ---- case 3: =1 detached (no --foreground) — after `settle`, acquire and release are both
# logged. ------------------------------------------------------------------------------------------------
reset_lease_log
( export AUTOPILOT_REFILL_START_LEASE=1
  setup_fleet
  run_refill --task "$ID_B" ) >"$TEST_TMP/c3.out" 2>&1
assert_eq "$?" "0" "case3: the detached dispatch exits 0"
if settle 'grep -q "exec-lease release" "$EXEC_LEASE_LOG"'; then
  ok
else
  bad "case3: the release was never logged after settle"
fi
assert_eq "$(lease_log_lines)" "2" "case3: acquire and release both logged"
assert_contains "$(cat "$EXEC_LEASE_LOG")" "task exec-lease acquire --task $ID_B --holder $LEASE_HOLDER" "case3: the acquire is for the ticket"

# ---- case 4: =1 never started — the fake ticket-run writes {"terminal":"impl_failed"} and exits
# 1 on its FIRST call only; the resolver answers a different runner/model when its arguments
# contain --engine; the second ticket-run call uses that runner/model and a branch ending -t1.
cat > "$FAKE_TICKET_RUN" <<'EOF'
#!/usr/bin/env bash
# Fail-first stub: call 1 answers impl_failed + exit 1; later calls answer merged + exit 0.
printf '%s\n' "$*" >> "$TICKET_RUN_ARGS_FILE"
out=""
prev=""
for a in "$@"; do
  [ "$prev" = "--out" ] && out="$a"
  prev="$a"
done
n=$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null)
n=${n:-0}
if [ "$n" -eq 1 ]; then
  [ -n "$out" ] && printf '{"terminal":"impl_failed"}\n' > "$out"
  exit 1
fi
[ -n "$out" ] && printf '{"terminal":"merged"}\n' > "$out"
exit 0
EOF
chmod +x "$FAKE_TICKET_RUN"
cat > "$TEST_TMP/resolve-engine-alt.sh" <<'EOF'
#!/usr/bin/env bash
# Resolver stub: any --engine resolve answers a DIFFERENT runner/model than the default seat.
case " $* " in
  *" --engine "*) printf '%s\n' '{"runner":"alt-runner","model":"alt-model","mode":"default","agent":"","source":"test"}' ;;
  *)              printf '%s\n' '{"runner":"local","model":"qwen-local","mode":"default","agent":"","source":"test"}' ;;
esac
EOF
chmod +x "$TEST_TMP/resolve-engine-alt.sh"
id8="$(printf '%s' "$ID_B" | tr 'A-Z' 'a-z' | tail -c 9)"
id8="${id8: -8}"
reset_lease_log
( export AUTOPILOT_REFILL_START_LEASE=1
  export DISPATCH_REFILL_RESOLVE_DISPATCH="$TEST_TMP/resolve-engine-alt.sh"
  setup_fleet
  run_refill --task "$ID_B" --foreground ) >"$TEST_TMP/c4.out" 2>&1
assert_eq "$?" "0" "case4: the hand-over attempt succeeds (exit 0)"
assert_eq "$(ticket_call_lines)" "2" "case4: exactly two ticket-run calls"
line2="$(sed -n 2p "$TICKET_RUN_ARGS_FILE")"
assert_contains "$line2" "--impl-runner alt-runner" "case4: the second call uses the alternate runner"
assert_contains "$line2" "--impl-model alt-model" "case4: the second call uses the alternate model"
assert_contains "$line2" "--branch feat/auto-${id8}-t1" "case4: the second call runs on a branch ending -t1"
assert_eq "$(lease_log_lines)" "4" "case4: acquire+release per attempt (4 exec-lease calls)"
assert_file_exists "$OUT_FILE_ID_B.takeover" "case4: the takeover marker was written"

# ---- case 5: =1 and the chain only resolves to the SAME runner/model as the first — no second
# call. The fixture's default resolver answers local/qwen-local for EVERY call, so the a3b
# chain walk only ever reaches the identity the hand-over must skip. -----------------------------------
reset_lease_log
( export AUTOPILOT_REFILL_START_LEASE=1
  setup_fleet
  run_refill --task "$ID_B" --foreground ) >"$TEST_TMP/c5.out" 2>&1
assert_eq "$?" "1" "case5: the failed run's exit code surfaces"
assert_eq "$(ticket_call_lines)" "1" "case5: no second ticket-run call"
assert_file_absent "$OUT_FILE_ID_B.takeover" "case5: no takeover marker"
assert_eq "$(lease_log_lines)" "2" "case5: the lease lifecycle still ran (acquire + release)"

# ---- finish: the task-required summary line (lib.sh's fail() already printed each failure to
# stderr); the outbound-sentinel check keeps the "no real fleet" promise honest. ----------------------
finish() {
  if [ -s "${FLEET_SENTINEL_DIR:-/nonexistent}/outbound" ]; then
    fail "the real fleet courier would have received: $(head -c 300 "${FLEET_SENTINEL_DIR}/outbound" | tr '\n' ' ')"
  fi
  local pass="$__TEST_PASS_COUNT"
  local nfail="${#__TEST_FAIL_MSGS[@]}"
  if [ "$nfail" -gt 0 ]; then
    printf '%s.test.sh: passed=%s failed=%s\n' "$TEST_NAME" "$pass" "$nfail"
    exit 1
  fi
  printf '%s.test.sh: passed=%s failed=0\n' "$TEST_NAME" "$pass"
  exit 0
}
finish