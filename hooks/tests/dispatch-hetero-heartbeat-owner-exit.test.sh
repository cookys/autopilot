#!/usr/bin/env bash
. "$(dirname "$0")/isolate-entry.sh"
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
# Test root (hooks/tests/lib.sh convention): allocate under
# ${TMPDIR:-/tmp}/autopilot-tests-<uid>/ (700), never bare /tmp.
_AP_TEST_ROOT="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$_AP_TEST_ROOT" 2>/dev/null && chmod 700 "$_AP_TEST_ROOT" 2>/dev/null || true
TMP="$(mktemp -d "$_AP_TEST_ROOT/run-XXXXXX" 2>/dev/null || mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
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
#    Each case snapshots the process group first and, inside the case subshell, its own
#    open descriptors before and after the call; the three cases must leave both
#    unchanged, and the live-target case must cost <0.5s CPU.
WAIT_FN="$(awk '/^_wait_pid_no_spin\(\) \{/{f=1} f{print} f&&/^\}/{exit}' "$ROOT/scripts/dispatch-hetero.sh")"
[ -n "$WAIT_FN" ] || { bad "_wait_pid_no_spin not found"; }
printf '%s\n' "$WAIT_FN" > "$TMP/wait-fn.sh"
# One invocation per case, timed, CPU-measured, and descriptor-audited together:
# `time` wraps only the function call inside the subshell (a `time` on the
# subshell itself prints nothing once the EXIT trap calls `exit`), and
# TIMEFORMAT pins exactly two lines: user seconds, sys seconds. A missing line
# fails the case rather than counting as 0 CPU. The subshell counts its own
# descriptors before and after the call via a bash builtin glob array over
# /proc/$self/fd (self captured first, since a command substitution would
# expand BASHPID to the wrong child), and reports the delta from an EXIT trap
# so errexit stays live on the direct call.
run_wait_case() { # pid cap
  case_elapsed=0; case_rc=0; case_cpu=0; case_fds_delta=0
  local t0 t1
  t0=$(date +%s.%N)
  ( set -euo pipefail; . "$TMP/wait-fn.sh"
    self=$BASHPID
    count_fds() { local a; a=(/proc/$self/fd/*); echo "${#a[@]}"; }
    fds_before=$(count_fds)
    trap 'rc=$?; fds_after=$(count_fds); echo "FDS_DELTA=$((fds_after - fds_before))" >&2; exit "$rc"' EXIT
    TIMEFORMAT='%U
%S'; time _wait_pid_no_spin "$1" "$2"
  ) 2>"$TMP/wait-time.err" ; case_rc=$?
  t1=$(date +%s.%N)
  case_elapsed=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.3f", b-a}')
  case_cpu_missing=0
  case_cpu=$(awk 'function secs(x){return x+0}
    /^FDS_DELTA=/{next}
    NF==1 && $1 ~ /^[0-9.]+$/{n++; if (n==1) u=$1; else if (n==2) s=$1}
    END{if (n!=2) exit 1; printf "%.3f", secs(u)+secs(s)}' "$TMP/wait-time.err") || { case_cpu=0; case_cpu_missing=1; }
  case_fds_delta=$(awk '/^FDS_DELTA=/{sub(/^FDS_DELTA=/, "", $0); print $0; exit}' "$TMP/wait-time.err")
  return 0
}
pgid_here() { ps -o pgid= -p "$$" | tr -d ' '; }
# Snapshot the process group once here; each case must leave it unchanged. The
# pgrep output is captured into a variable first, so the pipeline's own processes
# are not counted as members of the group.
pg_before=$(pgrep -g "$(pgid_here)")
pg_before_count=$(printf '%s\n' "$pg_before" | grep -c . || true)
# The three cases spawn and reap targets inside their own subshells, so the group
# membership at this point is the baseline for the post-case comparison below.
# Target exits after 2 s, cap 10: rc 0, 1..5 s, <0.5 s CPU, no leaked descriptors.
sleep 2 & tgt=$!
run_wait_case "$tgt" 10
wait "$tgt" 2>/dev/null
[ "$case_rc" -eq 0 ] && ok || bad "target exiting after 2 s returned $case_rc, want 0"
awk -v e="$case_elapsed" 'BEGIN{exit !(e>=1 && e<=5)}' && ok || bad "target exiting after 2 s took ${case_elapsed}s, want 1..5"
[ "$case_cpu_missing" -eq 0 ] && ok || bad "CPU timing missing for target exiting after 2 s (want both user and sys lines)"
awk -v c="$case_cpu" 'BEGIN{exit !(c<0.5)}' && ok || bad "wait burned ${case_cpu}s CPU, want <0.5"
[ -n "$case_fds_delta" ] && [ "$case_fds_delta" -eq 0 ] && ok || bad "target exiting after 2 s leaked ${case_fds_delta:-missing} descriptors"
# Cap reached: a target that does not exit returns 1 inside the window.
sleep 30 & tgt=$!
run_wait_case "$tgt" 2
kill "$tgt" 2>/dev/null; wait "$tgt" 2>/dev/null
[ "$case_rc" -eq 1 ] && ok || bad "cap 2 s with live target returned $case_rc, want 1"
awk -v e="$case_elapsed" 'BEGIN{exit !(e>=1 && e<=5)}' && ok || bad "cap 2 s with live target took ${case_elapsed}s, want 1..5"
[ "$case_cpu_missing" -eq 0 ] && ok || bad "CPU timing missing for cap 2 s with live target (want both user and sys lines)"
awk -v c="$case_cpu" 'BEGIN{exit !(c<0.5)}' && ok || bad "cap 2 s wait burned ${case_cpu}s CPU, want <0.5"
[ -n "$case_fds_delta" ] && [ "$case_fds_delta" -eq 0 ] && ok || bad "cap 2 s with live target leaked ${case_fds_delta:-missing} descriptors"
# Already-dead target: returns 0 immediately.
sleep 0 & gone=$!; wait "$gone"
run_wait_case "$gone" 10
[ "$case_rc" -eq 0 ] && ok || bad "already-dead target returned $case_rc, want 0"
awk -v e="$case_elapsed" 'BEGIN{exit !(e<1)}' && ok || bad "already-dead target took ${case_elapsed}s, want <1"
[ "$case_cpu_missing" -eq 0 ] && ok || bad "CPU timing missing for already-dead target (want both user and sys lines)"
[ -n "$case_fds_delta" ] && [ "$case_fds_delta" -eq 0 ] && ok || bad "already-dead target leaked ${case_fds_delta:-missing} descriptors"
# No process-group growth after all three cases.
pg_after=$(pgrep -g "$(pgid_here)")
pg_after_count=$(printf '%s\n' "$pg_after" | grep -c . || true)
[ "$pg_after_count" -eq "$pg_before_count" ] && ok || bad "process group grew after _wait_pid_no_spin cases (${pg_before_count} -> ${pg_after_count})"
# 4. Negative controls (fixed cases, in-tree): mutate the extracted function with
#    sed and re-run the same checks; each mutation must turn its check red.
#    A sed that changes nothing proves nothing, so assert the mutation landed first.
cp "$TMP/wait-fn.sh" "$TMP/wait-fn.orig"
# 4a. Drop the `read -t 1` nap: the wait busy-loops and must burn >=0.5s CPU.
sed '/read -t 1/d' "$TMP/wait-fn.orig" > "$TMP/wait-fn.sh"
cmp -s "$TMP/wait-fn.orig" "$TMP/wait-fn.sh" && bad "negative control 4a: sed did not remove the read -t 1 line" || ok
sleep 30 & tgt=$!
run_wait_case "$tgt" 2
kill "$tgt" 2>/dev/null; wait "$tgt" 2>/dev/null
[ "$case_cpu_missing" -eq 0 ] && awk -v c="$case_cpu" 'BEGIN{exit !(c>=0.5)}' \
  && ok || bad "negative control 4a: busy-loop wait burned ${case_cpu}s CPU (missing=$case_cpu_missing), want >=0.5"
# 4b. Drop the descriptor closes: the wait returns without closing its fd and
#     the in-subshell descriptor delta must go positive.
sed 's/exec {fd}>&-; //g' "$TMP/wait-fn.orig" > "$TMP/wait-fn.sh"
cmp -s "$TMP/wait-fn.orig" "$TMP/wait-fn.sh" && bad "negative control 4b: sed did not remove the fd closes" || ok
sleep 0 & gone=$!; wait "$gone"
run_wait_case "$gone" 10
[ -n "$case_fds_delta" ] && [ "$case_fds_delta" -ne 0 ] \
  && ok || bad "negative control 4b: unclosed fd gave descriptor delta ${case_fds_delta:-missing}, want non-zero"
# 4c. Insert a bare, unguarded `false` into the function copy: with errexit live
#     on the direct call the subshell must exit non-zero. A `|| rc=$?` wrapper
#     would swallow it and return 0, so this proves errexit is not masked.
sed '1a false' "$TMP/wait-fn.orig" > "$TMP/wait-fn.sh"
cmp -s "$TMP/wait-fn.orig" "$TMP/wait-fn.sh" && bad "negative control 4c: sed did not insert the false line" || ok
sleep 0 & gone=$!; wait "$gone"
run_wait_case "$gone" 10
[ "$case_rc" -ne 0 ] && ok || bad "negative control 4c: unguarded false returned $case_rc, want non-zero (errexit masked?)"
cp "$TMP/wait-fn.orig" "$TMP/wait-fn.sh"
if [ "$fail" -eq 0 ]; then echo "PASS [heartbeat-owner-exit] $pass assertions"; else echo "FAIL [heartbeat-owner-exit] $pass passed, $fail failed"; exit 1; fi
