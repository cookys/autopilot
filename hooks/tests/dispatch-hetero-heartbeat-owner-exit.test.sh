#!/usr/bin/env bash
# heartbeat_loop exits on its own once DETACH_SELF_PID is dead (01M9KSZG5A: orphaned beats
# reparented to pid 1 ran for days). Extracts the function from dispatch-hetero.sh and runs it
# with a no-op run-ledger; a live owner keeps it beating, a dead owner ends it.
#
# Also covers _wait_pid_no_spin (the non-spinning pid wait in the same file): extracted and
# run under `set -euo pipefail` so an unbound variable or a spinning wait fails here, not on
# a host. The three cases (target exits, cap reached, target already gone) must return the
# right code in the right time window, leak no processes or descriptors, and burn <0.5s CPU.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fail=0; pass=0
ok() { pass=$((pass+1)); }
bad() { echo "FAIL [heartbeat-owner-exit] $1"; fail=$((fail+1)); }
# Same non-spinning nap the production function uses: a read-write anonymous pipe on an
# empty process substitution never carries data, so `read -t 1` blocks for one second
# without spawning a background process. (The old coproc form died on `$COPROC_PID`
# under `set -u` and left its `sleep 86400` orphaned when killed.)
nap1() { local fd; exec {fd}<> <(:) || return 1; read -t 1 -u "$fd" _ || true; exec {fd}>&-; }
FN="$(awk '/^heartbeat_loop\(\) \{/{f=1} f{print} f&&/^\}/{exit}' "$ROOT/scripts/dispatch-hetero.sh")"
[ -n "$FN" ] || { echo "FAIL [heartbeat-owner-exit] heartbeat_loop not found"; exit 1; }
mkdir -p "$TMP/bin"; printf '#!/usr/bin/env bash\necho beat >> "%s/beats"\n' "$TMP" > "$TMP/bin/run-ledger.sh"
run_loop() { # owner_pid timeout_s
  ( SELF_DIR="$TMP/bin" LEDGER=x RUN_ID=x STAGE=x DETACH_GEN=1 DETACH_NONCE=n DETACH_SELF_PID="$1" HEARTBEAT_SECS=1
    eval "$FN"; heartbeat_loop ) &
  local pid=$!
  local rc=0 deadline=$((SECONDS+$2))
  while :; do
    kill -0 "$pid" 2>/dev/null || break
    [ $((deadline - SECONDS)) -gt 0 ] || { rc=1; break; }
    nap1 || return 1
  done
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  return "$rc"
}
# 1. dead owner: the loop ends within a few seconds and never beats.
sleep 0 & dead=$!; wait "$dead"
rm -f "$TMP/beats"
if run_loop "$dead" 5; then ok; else bad "loop with dead owner did not exit within 5 s"; fi
[ ! -s "$TMP/beats" ] && ok || bad "dead owner still produced a beat"
# 2. live owner: the loop keeps running and beats (control: the exit is owner-driven).
sleep 30 & live=$!
rm -f "$TMP/beats"
if run_loop "$live" 3; then bad "loop with live owner exited early"; else ok; fi
[ -s "$TMP/beats" ] && ok || bad "live owner produced no beat"
kill "$live" 2>/dev/null; wait "$live" 2>/dev/null
# 3. _wait_pid_no_spin, extracted from the production file and run under set -euo pipefail.
#    The caller snapshots this shell's process group and open descriptors first; the three
#    cases must leave both unchanged, and the live-target case must cost <0.5s CPU.
WAIT_FN="$(awk '/^_wait_pid_no_spin\(\) \{/{f=1} f{print} f&&/^\}/{exit}' "$ROOT/scripts/dispatch-hetero.sh")"
[ -n "$WAIT_FN" ] || { bad "_wait_pid_no_spin not found"; }
printf '%s\n' "$WAIT_FN" > "$TMP/wait-fn.sh"
# One invocation per case, timed and CPU-measured together: `time` (as a prefix on
# the subshell, so its report lands on the file) gives user+sys, and the elapsed
# comes from `date` around the call.
run_wait_case() { # pid cap
  case_elapsed=0; case_rc=0; case_cpu=0
  local t0 t1
  t0=$(date +%s.%N)
  time ( set -euo pipefail; . "$TMP/wait-fn.sh"; _wait_pid_no_spin "$1" "$2" ) 2>"$TMP/wait-time.err" ; case_rc=$?
  t1=$(date +%s.%N)
  case_elapsed=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.3f", b-a}')
  case_cpu=$(awk 'function secs(x,   p){gsub(/m/," ",x); gsub(/s/,"",x); split(x,p,/ +/); return p[1]*60+(p[2]+0)}
    /^user/{u=$2} /^sys/{s=$2} END{printf "%.3f", secs(u)+secs(s)}' "$TMP/wait-time.err")
  return 0
}
pgid_here() { ps -o pgid= -p "$$" | tr -d ' '; }
# Snapshot before any target is spawned: each case must leave the process group
# and this shell's descriptor set exactly as it found them.
fds_before=$(ls /proc/$$/fd | wc -l); pg_before=$(pgrep -g "$(pgid_here)" | wc -l)
# Target exits after 2 s, cap 10: rc 0, 1..5 s, and <0.5 s CPU.
sleep 2 & tgt=$!
run_wait_case "$tgt" 10
wait "$tgt" 2>/dev/null
[ "$case_rc" -eq 0 ] && ok || bad "target exiting after 2 s returned $case_rc, want 0"
awk -v e="$case_elapsed" 'BEGIN{exit !(e>=1 && e<=5)}' && ok || bad "target exiting after 2 s took ${case_elapsed}s, want 1..5"
awk -v c="$case_cpu" 'BEGIN{exit !(c<0.5)}' && ok || bad "wait burned ${case_cpu}s CPU, want <0.5"
# Cap reached: a target that does not exit returns 1 inside the window.
sleep 30 & tgt=$!
run_wait_case "$tgt" 2
kill "$tgt" 2>/dev/null; wait "$tgt" 2>/dev/null
[ "$case_rc" -eq 1 ] && ok || bad "cap 2 s with live target returned $case_rc, want 1"
awk -v e="$case_elapsed" 'BEGIN{exit !(e>=1 && e<=5)}' && ok || bad "cap 2 s with live target took ${case_elapsed}s, want 1..5"
# Already-dead target: returns 0 immediately.
sleep 0 & gone=$!; wait "$gone"
run_wait_case "$gone" 10
[ "$case_rc" -eq 0 ] && ok || bad "already-dead target returned $case_rc, want 0"
awk -v e="$case_elapsed" 'BEGIN{exit !(e<1)}' && ok || bad "already-dead target took ${case_elapsed}s, want <1"
# No process-group growth and no leaked descriptors after all three cases.
[ "$(ls /proc/$$/fd | wc -l)" -eq "$fds_before" ] && ok || bad "descriptor count changed after _wait_pid_no_spin cases"
[ "$(pgrep -g "$(pgid_here)" | wc -l)" -eq "$pg_before" ] && ok || bad "process group grew after _wait_pid_no_spin cases"
if [ "$fail" -eq 0 ]; then echo "PASS [heartbeat-owner-exit] $pass assertions"; else echo "FAIL [heartbeat-owner-exit] $pass passed, $fail failed"; exit 1; fi
