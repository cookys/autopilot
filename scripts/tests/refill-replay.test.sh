#!/usr/bin/env bash
# refill-replay.test.sh — the replay's own test: the flood replay must PASS, and the negative
# control (REFILL_REPLAY_NO_PICKED=1, the sweep runs WITHOUT its
# per-round exclude file) must measure duplicate_dispatches > 0 and verdict FAIL.
#
# Runs hermetic: refill-replay.sh builds its own sandbox (temp HOME/state/repos) and never calls
# the real fleet; this test only reads its stdout JSON.
. "$(dirname "$0")/../../hooks/tests/lib.sh"
REPLAY="$REPO_ROOT/scripts/refill-replay.sh"
assert_file_exists "$REPLAY" 'refill-replay.sh ships'

verdict_of() { # <stdout json> -> the verdict field
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=s.trim().split("\n").pop();console.log(JSON.parse(l).verdict);})'
}
num_of() { # <stdout json> <field> -> the field's number
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=s.trim().split("\n").pop();console.log(JSON.parse(l)[process.argv[1]]);})' "$2"
}

# ---- the positive case: the replay of the 12-13 flood passes ------------------------------------------------
out="$(timeout 300 bash "$REPLAY" 2>/dev/null)" || { echo "refill-replay.sh exited nonzero" >&2; fail 'replay run'; }
assert_eq "$(verdict_of "$out")" 'PASS' 'case1: the flood replay passes'
assert_eq "$(num_of "$out" duplicate_dispatches)" '0' 'case1: no ticket dispatched twice'
assert_eq "$(num_of "$out" seats)" '5' 'case1: the fixture'"'"'s five seats replayed'
assert_eq "$(num_of "$out" rounds)" '3' 'case1: three rounds'
# The fail scenario: the stuck ticket was attempted at most twice and marked stuck.
fail_attempts="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=s.trim().split("\n").pop();console.log(JSON.parse(l).fail_scenario.attempts);})')"
fail_stuck="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=s.trim().split("\n").pop();console.log(JSON.parse(l).fail_scenario.stuck_reason);})')"
[ "$fail_attempts" -ge 1 ] || fail "case1: fail-scenario attempts $fail_attempts < 1"
[ "$fail_attempts" -le 2 ] || fail "case1: fail-scenario attempts $fail_attempts > 2"
assert_eq "$fail_stuck" 'stuck_repeat_failure:replay_precondition_failed' 'case1: the failing ticket is marked stuck'

# ---- the negative control: no per-round exclude file, duplicates measured ----
out_neg="$(REFILL_REPLAY_NO_PICKED=1 timeout 300 bash "$REPLAY" 2>/dev/null)" || { echo "refill-replay.sh (NO_PICKED) exited nonzero" >&2; fail 'negative control run'; }
assert_eq "$(verdict_of "$out_neg")" 'FAIL' 'case2: the unexcluded control fails'
dup_neg="$(num_of "$out_neg" duplicate_dispatches)"
[ "$dup_neg" -gt 0 ] || fail "case2: expected duplicate_dispatches > 0, got $dup_neg"

finalize_test