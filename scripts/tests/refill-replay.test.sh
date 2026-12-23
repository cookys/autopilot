#!/usr/bin/env bash
# refill-replay.test.sh — the replay's own test: the flood replay must PASS, and the negative
# control (REFILL_REPLAY_NO_PICKED=1, the sweep runs WITHOUT its
# per-round exclude file, plus a test-only claim stub that disables the settled judgment in
# both the sweep and dispatch-refill) must measure duplicate_dispatches > 0 and verdict FAIL.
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
# The fail scenario: the failing version settles on the first confirmed failure — exactly one
# attempt, then a settled skip in every later round.
fail_attempts="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=s.trim().split("\n").pop();console.log(JSON.parse(l).fail_scenario.attempts);})')"
fail_settled="$(printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=s.trim().split("\n").pop();console.log(JSON.parse(l).fail_scenario.settled_rounds);})')"
assert_eq "$fail_attempts" '1' 'case1: the failing ticket is attempted exactly once'
[ "$fail_settled" -ge 3 ] || fail "case1: expected settled skips in >= 3 later rounds, got $fail_settled"


# ---- the negative control: no per-round exclude file AND no settled judgment, duplicates measured ----
# Removing the picked exclusion alone no longer exposes duplicates: a version that already
# completed or failed confirmed stays settled, so the sweep skips it before any re-pick. The
# control therefore also disables the settled judgment, on a test-only copy of the claim
# script only (REFILL_SWEEP_CLAIM_SH / REFILL_CLAIM_SH — the existing replacement mechanism):
# `settled` always answers "not settled", every other claim operation delegates to the real
# script. The stub lives under TEST_TMP, which lib.sh removes on exit.
_neg_stub="$TEST_TMP/refill-claim-no-settled.sh"
cat > "$_neg_stub" <<'NEGSTUB'
#!/usr/bin/env bash
# Negative-control claim stub: `settled` always reports "not settled" (rc 1) so neither the
# sweep nor dispatch-refill can skip a version as settled; all other claim operations
# delegate to the real refill-claim.sh named by REAL_CLAIM_SH.
if [ "${1:-}" = settled ]; then exit 1; fi
exec bash "$REAL_CLAIM_SH" "$@"
NEGSTUB
chmod +x "$_neg_stub"
# The stub resolves the real claim script from the environment so it stays correct wherever
# the test runs; export it before the replay spawns the sweep/dispatch children.
export REAL_CLAIM_SH="$REPO_ROOT/scripts/refill-claim.sh"
out_neg="$(REFILL_REPLAY_NO_PICKED=1 REFILL_SWEEP_CLAIM_SH="$_neg_stub" REFILL_CLAIM_SH="$_neg_stub" timeout 300 bash "$REPLAY" 2>/dev/null)" || { echo "refill-replay.sh (NO_PICKED + no settled) exited nonzero" >&2; fail 'negative control run'; }
[ -n "$out_neg" ] || fail 'case2: negative-control output is empty'
assert_eq "$(verdict_of "$out_neg")" 'FAIL' 'case2: the unexcluded, unsettled control fails'
dup_neg="$(num_of "$out_neg" duplicate_dispatches)"
[ "$dup_neg" -gt 0 ] || fail "case2: expected duplicate_dispatches > 0, got $dup_neg"

finalize_test