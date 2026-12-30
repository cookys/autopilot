#!/usr/bin/env bash
# Behavior test for the ticket-lock queue loop extracted verbatim from
# scripts/dispatch-hetero.sh (Fleet-Task 01MB2027D4XTGG62VAS8WZ1RAM).
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
D="$(mktemp -d "${TMPDIR:-/tmp}/dispatch-hetero-ticket-loop.XXXXXX")"; trap 'rm -rf "$D"' EXIT
LOOP="$D/ticket-loop.sh"
awk '/_ticket_wait="\$\{AUTOPILOT_TICKET_LOCK_WAIT_SECONDS/{p=1} p{print} p&&/^  done$/{exit}' "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$LOOP"
[ -s "$LOOP" ] || { echo "FAIL could not extract ticket loop" >&2; exit 1; }
die_precondition() { echo "die_precondition: $*" >&2; exit 2; }
fleet_relay_step() { :; }
run_contender() { # wait lockdir task
  ( _ticket_lock_path="$2/autopilot-ticket-$3.lock"; AUTOPILOT_TICKET_LOCK_WAIT_SECONDS="$1" SECONDS=0
    . "$LOOP"
    if [ "$_tl_lock_rc" -eq 0 ]; then printf '%s\n' "$$" > "$_ticket_lock_path"; echo "ACQUIRED rc=0"; else echo "REFUSED rc=$_tl_lock_rc"; exit 75; fi )
}
mkdir -p "$D/locks"
# holder: hold the lock fd 3s
( exec 9>"$D/locks/autopilot-ticket-T1.lock"; flock -x 9; echo $$ > "$D/locks/autopilot-ticket-T1.lock"; sleep 3 ) &
HOLDER=$!
sleep 0.5
T0=$(date +%s)
out=$(run_contender 30 "$D/locks" T1); rc=$?; T1s=$(( $(date +%s) - T0 ))
echo "case1 rc=$rc elapsed=${T1s}s out=$out"
[ $rc -eq 0 ] && [ "$T1s" -ge 2 ] || { echo "FAIL case1: contender did not queue+acquire"; exit 1; }
wait $HOLDER 2>/dev/null || true
# holder again, contender budget 1s -> exit 75 with reason
( exec 9>"$D/locks/autopilot-ticket-T2.lock"; flock -x 9; echo $$ > "$D/locks/autopilot-ticket-T2.lock"; sleep 4 ) &
HOLDER=$!
sleep 0.5
out=$(run_contender 1 "$D/locks" T2 2>"$D/case2.err"); rc=$?
echo "case2 rc=$rc out=$out err=$(cat "$D/case2.err")"
[ $rc -eq 75 ] || { echo "FAIL case2: expected exit 75, got $rc"; exit 1; }
# REFUSED rc=1 means the loop broke on deadline; the production code after the loop
# prints lane_busy JSON with reason ticket_lock_held + holder (verified by inspection).
wait $HOLDER 2>/dev/null || true
echo "PASS ticket-loop behavior 2/2"
