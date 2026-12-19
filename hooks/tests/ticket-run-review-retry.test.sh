#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# ---- 4h. depth0-E (2): review status=no_verdict -> the SAME review is re-sent once ----
make_repo nv_resend
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'no_verdict_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
STATE="$TEST_TMP/state-nv-resend.json"
run_ticket "$WORK" "$TEST_TMP/state-nv-resend.json"
NV_RC=$?
assert_eq "0" "$NV_RC" "a no_verdict that ships on the re-send merges (exit 0)"
# TICKET_OUT is the script's stdout JSON (terminal, rounds...); the STEPS live in the state file.
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the review re-send"
REVIEW_CALLS_NV="$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)"
assert_eq "2" "$REVIEW_CALLS_NV" "the review was sent exactly twice"
# astra review-first-status: the FIRST attempt answered no_verdict (rc=1) and the re-send
# shipped. The first attempt's step must carry ITS OWN status (rc=1), never the re-send's
# ok — one shared REVIEW_STEP_STATUS used to record the unsuccessful attempt as successful.
# step_field <state-json> ... parses its first argument: pass the state FILE CONTENTS,
# never the filename, or JSON.parse fails and every field reads as "".
NV_STATE_JSON="$(cat "$STATE")"
assert_neq "$(step_field "$NV_STATE_JSON" review status)" "$(step_field "$NV_STATE_JSON" review_resend status)" "the first attempt and the re-send record DISTINCT statuses (no_verdict attempt is not recorded as ok)"
assert_eq "rc=1" "$(step_field "$NV_STATE_JSON" review status)" "the no_verdict first attempt records rc=1"
assert_eq "ok" "$(step_field "$NV_STATE_JSON" review_resend status)" "the shipping re-send records ok"
# astra review-resend-log: the re-send must get its OWN log file, never the first attempt's
# (run_review reassigns REVIEW_LOG, so passing the original in pointed both entries at one
# log). Each recorded path preserves its own attempt.
REVIEW_LOG_FIRST="$(step_field "$NV_STATE_JSON" review log)"
REVIEW_LOG_RESEND="$(step_field "$NV_STATE_JSON" review_resend log)"
assert_neq "$REVIEW_LOG_FIRST" "$REVIEW_LOG_RESEND" "the first attempt and the re-send record DISTINCT log paths"
# the re-send's log is its own file: it holds the re-send's evidence, not the first attempt's
assert_file_exists "$REVIEW_LOG_RESEND" "the re-send log file exists"
if [ -n "$REVIEW_LOG_FIRST" ] && [ -n "$REVIEW_LOG_RESEND" ] && [ "$REVIEW_LOG_FIRST" != "$REVIEW_LOG_RESEND" ]; then
  grep -q -- 'no_verdict' "$REVIEW_LOG_FIRST" && grep -q -- 'SHIP-AS-IS' "$REVIEW_LOG_FIRST" \
    && fail "4h: the first attempt's log must not also carry the re-send's evidence"
fi
# the implementer was NOT re-dispatched: a missing verdict is not a finding
IMPL_CALLS_NV="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${IMPL_CALLS_NV:-0}" "a no_verdict re-send never starts the implementer ladder"

# ---- 4i. depth0-E (2) negative control: two no_verdicts stay fail-closed needs_fix ----
make_repo nv_twice
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'no_verdict\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
run_ticket "$WORK" "$TEST_TMP/state-nv-twice.json"
assert_eq "1" "$TICKET_RC" "two no_verdicts exit 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "two no_verdicts stay fail-closed needs_fix"
REVIEW_CALLS_NV2="$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)"
assert_eq "2" "$REVIEW_CALLS_NV2" "the re-send cap is one: the review ran exactly twice"
IMPL_CALLS_NV2="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${IMPL_CALLS_NV2:-0}" "a no_verdict never reaches the implementer ladder"

# ---- 4i2. review rc=2 (precondition_failed): the failure exit leaves ONE step=review line
#      on the ticket carrying review_rc=2 — never a silent terminal with no [intake] line ----
# dispatch-review exits 2 when a precondition refuses before any reviewer runs. The task
# must still carry the review line (step=review, next=ticket, review_rc=2), or the ticket
# shows nothing about a run that ended needs_fix on the review itself.
make_repo review_rc2
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'precondition_rc2\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-review-rc2.json"
assert_eq "1" "$TICKET_RC" "review rc=2 exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "review rc=2 stays terminal needs_fix"
REVIEW_LINES_R2="$(fleet_log | grep -c -- 'step=review ' || true)"
assert_eq "1" "${REVIEW_LINES_R2:-0}" "review rc=2 leaves exactly one step=review line on the ticket"
REVIEW_R2_LINE="$(fleet_log | grep -- 'step=review ' || true)"
assert_contains "$REVIEW_R2_LINE" "next=ticket" "the review-failure line routes next=ticket"
assert_contains "$REVIEW_R2_LINE" "review_rc=2" "the review-failure line carries review_rc=2"
IMPL_CALLS_R2="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${IMPL_CALLS_R2:-0}" "review rc=2 never reaches the implementer ladder"

# ---- 4i3. Fleet-Task 01M9ZKE4F65CJRJ83ABDV3AXX4: a QUOTA no_verdict swaps the reviewer seat ----
# The live incident (2026-12-16, 01M9ZJR3RA): the reviewer seat answered HTTP 402
# "Grok Build usage balance exhausted" — the SAME seat re-sent once stayed exhausted and
# the run died needs_fix. A no_verdict whose evidence classifies as quota/billing must
# instead re-review ONCE on the NEXT resolve-dispatch reviewer seat (recorded as
# review_fallback), never re-send the exhausted seat. The fallback ships -> merge.
make_repo quota_fallback
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
STATE="$TEST_TMP/state-quota-fallback.json"
run_ticket "$WORK" "$TEST_TMP/state-quota-fallback.json"
assert_eq "$TICKET_RC" "0" "a quota no_verdict that ships on the fallback seat merges (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the seat swap"
REVIEW_CALLS_Q="$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)"
assert_eq "$REVIEW_CALLS_Q" "2" "the review ran exactly twice: the exhausted seat, then the fallback"
# The exhausted seat must NOT be re-sent: the second call is the fallback seat's. The
# fake review logs its --runner argv to review-runners.log (appended in seat order).
assert_eq "codex" "$(sed -n '2p' "$MODE_DIR/review-runners.log" 2>/dev/null)" "the first fallback uses astra"
# The seat swap asked resolve-dispatch for the reviewer seat a second time.
assert_eq "$(grep -c '^trio$' "$TEST_TMP/resolve-calls.log" 2>/dev/null)" "2" "the quota swap resolves the reviewer seat once more"
Q_STATE_JSON="$(cat "$STATE")"
assert_eq "rc=1" "$(step_field "$Q_STATE_JSON" review status)" "the quota-exhausted first attempt records rc=1"
assert_eq "ok" "$(step_field "$Q_STATE_JSON" review_fallback status)" "the shipping fallback seat records ok"
# No same-seat re-send on a quota failure: the resend step must be absent.
assert_eq "" "$(step_field "$Q_STATE_JSON" review_resend status)" "a quota no_verdict never re-sends the same seat"
# The fallback record keeps its OWN log, distinct from the first attempt's.
Q_LOG_FIRST="$(step_field "$Q_STATE_JSON" review log)"
Q_LOG_FB="$(step_field "$Q_STATE_JSON" review_fallback log)"
assert_neq "$Q_LOG_FIRST" "$Q_LOG_FB" "the quota attempt and the fallback record DISTINCT log paths"
assert_file_exists "$Q_LOG_FB" "the fallback log file exists"
# The implementer was NOT re-dispatched: a missing verdict is not a finding.
IMPL_CALLS_Q="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "${IMPL_CALLS_Q:-0}" "1" "a quota seat swap never starts the implementer ladder"

# An explicitly selected runner has no model, but is still the exhausted pool seat.
make_repo quota_explicit_runner
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'quota_402_then_ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-quota-explicit-runner.json" --review-runner agy
assert_eq "0" "$TICKET_RC" "explicit exhausted runner falls back successfully"
assert_eq "agy" "$(sed -n '1p' "$MODE_DIR/review-runners.log")" "explicit runner is tried first"
assert_eq "codex" "$(sed -n '2p' "$MODE_DIR/review-runners.log")" "fallback skips exhausted runner despite empty model"

# ---- 4i4. negative control: the quota seat swap is capped at ONE fallback ----
# Both calls answer the 402 shape: the fallback seat is exhausted too, so the run stays
# fail-closed needs_fix and never dispatches a third review.
make_repo quota_twice
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'quota_402_twice\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-quota-twice.json"
assert_eq "$TICKET_RC" "1" "quota on both seats exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "quota on both seats stays fail-closed needs_fix"
REVIEW_CALLS_Q2="$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)"
assert_eq "$REVIEW_CALLS_Q2" "3" "all three seats are tried when each is exhausted"
assert_eq "claude-native" "$(sed -n '3p' "$MODE_DIR/review-runners.log")" "the third seat follows astra"
QT_STATE_JSON="$(cat "$TEST_TMP/state-quota-twice.json")"
assert_eq "rc=1" "$(step_field "$QT_STATE_JSON" review_fallback status)" "the exhausted fallback records its own rc=1"
assert_eq "" "$(step_field "$QT_STATE_JSON" review_resend status)" "the quota path never falls back to a same-seat re-send"
IMPL_CALLS_Q2="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "${IMPL_CALLS_Q2:-0}" "1" "a quota double failure never reaches the implementer ladder"

# ---- 4i5. negative control: a GENERAL no_verdict keeps the same-seat re-send ----
# The quota branch must not swallow ordinary no_verdict: with no quota evidence in the
# result JSON the base behavior stands — the SAME seat is re-sent once (review_resend),
# and no review_fallback step exists. This is the 4h behavior pinned as a negative
# control against the quota branch.
make_repo general_nv
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'no_verdict\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-general-nv.json"
assert_eq "$TICKET_RC" "1" "a general no_verdict twice exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "a general no_verdict stays needs_fix (unchanged behavior)"
GN_STATE_JSON="$(cat "$TEST_TMP/state-general-nv.json")"
assert_eq "" "$(step_field "$GN_STATE_JSON" review_fallback status)" "a general no_verdict never records review_fallback"
assert_neq "" "$(step_field "$GN_STATE_JSON" review_resend status)" "a general no_verdict still re-sends the SAME seat (review_resend recorded)"
REVIEW_CALLS_GN="$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)"
assert_eq "$REVIEW_CALLS_GN" "2" "the general re-send cap is one: the review ran exactly twice"

# A diff line number and ordinary quota/billing prose are not exhaustion evidence.
make_repo quota_diff_402
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'diff_402\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-quota-diff-402.json"
QD_STATE_JSON="$(cat "$TEST_TMP/state-quota-diff-402.json")"
assert_eq "" "$(step_field "$QD_STATE_JSON" review_fallback status)" "diff 402 does not trigger seat swap"
assert_neq "" "$(step_field "$QD_STATE_JSON" review_resend status)" "diff 402 retains same-seat resend"
assert_eq "$(sed -n '1p' "$MODE_DIR/review-runners.log")" "$(sed -n '2p' "$MODE_DIR/review-runners.log")" "diff 402 retries the same runner"

# A large log still classifies the exhaustion message at its tail.
make_repo quota_large_log
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'quota_large_log\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-quota-large-log.json"
assert_eq "0" "$TICKET_RC" "large quota log reaches fallback"
assert_eq "codex" "$(sed -n '2p' "$MODE_DIR/review-runners.log")" "large quota log swaps seats"

# A fallback reviewer draining stdin must not consume the remaining pool.
make_repo quota_stdin
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'quota_drain_stdin\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-quota-stdin.json" < /dev/null
assert_eq "0" "$TICKET_RC" "stdin-draining fallback reaches the next seat"
assert_eq "claude-native" "$(sed -n '3p' "$MODE_DIR/review-runners.log")" "third seat survives stdin drain"

# ---- 4j. timeout re-dispatch: a watchdog-killed attempt re-dispatches ONCE on the SAME branch ----
# 逾時前保留候選提交並自動續派同分支 (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR): the rail
# killed the worker after it committed (timed_out:true, candidate_ref preserved); ticket-run
# must re-dispatch on the SAME seat and SAME branch (AUTOPILOT_HETERO_REUSE_BRANCH=1) once,
# record the step, and merge when the re-dispatch commits. The fake answers timeout on the
# first call and commits on the re-dispatch call (timeout_retry mode).
make_repo timeout_retry
printf 'timeout_retry\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-timeout-retry.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "0" "$TICKET_RC" "timeout re-dispatch that commits merges (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the timeout re-dispatch"
# the implementer ran exactly twice: the killed attempt, then the re-dispatch
IMPL_CALLS_TO="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS_TO:-0}" "the timeout re-dispatch ran the implementer exactly twice"
# the re-dispatch reuses the branch (the killed attempt already committed onto it)
assert_eq "1" "$(sed -n '2p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "the timeout re-dispatch enables branch reuse"
# same seat, same brief: no engine swap
FAKE_ARGS_TO="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS_TO" "--runner cc-shim --model qwen4-a3b" "the timeout re-dispatch keeps the same seat"
# one line on the task naming the kill and the preserved candidate
assert_contains "$(fleet_log)" "timeout rc=1" "the timeout line names the rail's exit code"
assert_contains "$(fleet_log)" "同分支續派一次" "the timeout line says the branch is reused"
# the step record keeps both dispatches: the killed round as rc=1, the re-dispatch as ok
assert_eq "rc=1" "$(step_field "$TICKET_OUT" impl status)" "the killed round is recorded, not hidden"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl_timeout_retry status)" "the re-dispatch round is recorded as ok"

# ---- 4j-neg. timeout re-dispatch: the killed attempt re-dispatches exactly once ----
# timeout_always kills EVERY dispatch. The round-1 retry_timeout call site re-dispatches the
# killed attempt once (call 2); that retry is itself killed and nothing retries it again —
# the run ends terminal impl_failed after exactly two dispatches, never a third.
# (timeout-retry-coverage: every eligible dispatch gets its own retry, but the cap is one:
# a timed-out retry is terminal and TIMEOUT_IMPL is the outer cut. The TIMEOUT_RETRIED guard
# is pinned by 4j-neg-mut below, which invokes retry_timeout_once twice on the SAME
# timed-out dispatch.)
make_repo timeout_cap
printf 'timeout_always\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-timeout-cap.json" --impl-runner cc-shim --impl-model qwen4-a3b
TO_CAP_RC=$?
assert_eq "1" "$TO_CAP_RC" "a run of timeout kills exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "a run of timeout kills stays terminal impl_failed"
TO_CAP_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${TO_CAP_CALLS:-0}" "the timeout cap is one: exactly two dispatches, never a third"

# ---- 4j-neg-mut. negative control for the consecutive-timeout cap: the guard is invoked ----
# ---- TWICE on the SAME timed-out dispatch, in temporary copies of the real script. The
# partner-seat mutant above checks retry EXISTENCE; it cannot detect an INEFFECTIVE cap
# guard. Here retry_timeout_once is invoked twice on one timed-out dispatch and the fake
# counts the dispatches: the intact TIMEOUT_RETRIED guard allows TWO (the second entry is
# a no-op); a copy with the guard LIFTED re-enters the timeout branch and allows THREE
# (the harness-cut fake bounds the mutant at three so a lifted cap cannot loop forever).
# The anchor miss fails loudly via sed_mutant, so the control never passes for the wrong
# reason. The probe sources the script's function half with its args block neutered (set
# -- args: the top-level `while [ $# -gt 0 ]` loop reads the probe's own argv otherwise).
MUT_DIR2="$TEST_TMP/mutant-scripts2"; mkdir -p "$MUT_DIR2"
sed_mutant "$SCRIPT" "$MUT_DIR2/ticket-run.sh" \
  's/if \[ "\$IMPL_PROCEEDS" -ne 1 \] && \[ "\$TIMEOUT_RETRIED" -eq 0 \]; then/if [ "$IMPL_PROCEEDS" -ne 1 ]; then/'
ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_DIR2/lib"
# The cap probe sources the mutant's function half; the claim helper is resolved as
# "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393), and the probe's sourced copy must find
# it next to the mutant script — same SELF_DIR convention as the sibling suites' mutant copies.
cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_DIR2/refill-claim.sh"
# Harness cut: from dispatch #3 on the fake answers a kill WITHOUT committing, so the
# mutant's unbounded retry chain terminates at the cut instead of looping forever. The
# real script never reaches call 3 (the cap is one), so the cut changes nothing for it.
cat > "$TEST_TMP/fake-hetero-cap.sh" <<'EOF'
#!/usr/bin/env bash
_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null)" || _n=0
if [ "$_n" -ge 3 ]; then
  printf '{"status":"failure","timed_out":true,"timeout_kind":"idle","candidate_ref":null,"commit":null,"worktree":"/x/wt","error":"harness cut at call %s"}\n' "$_n"
  exit 1
fi
exec "$FAKE_HETERO_REAL" "$@"
EOF
chmod +x "$TEST_TMP/fake-hetero-cap.sh"
# Cap probe: extract the script's function half (up to the round-1 main-flow marker),
# neuter its args block, source it, seed the state of one timed-out dispatch, then invoke
# retry_timeout_once TWICE on that same dispatch. Echoes the dispatch count the fake saw.
cat > "$TEST_TMP/cap-probe.sh" <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
script="$1"
args_file="$2"
sed '/^# One unpredictable identity ties retained worktrees/q' "$script" \
  | awk 'BEGIN{f=0}
    /^while \[ \$# -gt 0 \]; do$/{f=1;next}
    f==1&&/^done$/{f=0;next}
    f==1{next}
    f==0&&/^\[ -n "\$BRIEF" \] \|\| usage$/{f=2}
    f==2&&/^if \[ -z "\$OUT" \]; then/{f=0}
    f!=2{print}
  ' > "$TEST_TMP/cap-funcs.sh"
. "$TEST_TMP/cap-funcs.sh"
TIMEOUT_RETRIED=0
IMPL_PROCEEDS=0
IMPL_RC=1
TIMED_OUT=true
CAND_REF="deadbeefdead"
HEAD_SHA12="deadbeefdead"
IMPL_STEP_STATUS="rc=1"
COMMIT=""
IMPL_LOG=""
IMPL_STARTED=""
IMPL_ENDED=""
FLEET_TASK="$FLEET_ID"
BRANCH="feat/ticket"
run_impl() { timeout 30 bash "$HETERO_SCRIPT" --fleet-task "$FLEET_TASK" --branch "$BRANCH" --prompt-file "$BRIEF"; }
record_step() { :; }
intake_comment() { :; }
# The timed-out dispatch itself is observed first (dispatch #1 — the one the two
# retry_timeout_once entries below then retry): intact guard = 1 retry, mutant = 2 retries,
# so observed dispatches are two versus three.
run_impl "$BRIEF"
retry_timeout_once "$BRIEF"
retry_timeout_once "$BRIEF"
printf '%s\n' "$(grep -c -- '--prompt-file' "$args_file" 2>/dev/null)" || printf '0\n'
EOF
chmod +x "$TEST_TMP/cap-probe.sh"
run_cap_probe() { # <script-under-test> <args-file>
  (
    cd "$WORK" || exit 99
    FAKE_HETERO_REAL="$FAKE_HETERO" \
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_HETERO="$TEST_TMP/fake-hetero-cap.sh" \
    TICKET_RUN_FAKE_ARGS_FILE="$2" \
    TICKET_RUN_FAKE_MODE_DIR="$TEST_TMP/cap-modes" \
    TICKET_RUN_REPO="$WORK" \
    TICKET_RUN_FLEET="$FLEET_ID" \
    TEST_TMP="$TEST_TMP" \
    FLEET_ID="$FLEET_ID" \
    BRIEF="$BRIEF" \
    bash "$TEST_TMP/cap-probe.sh" "$1" "$2"
  )
}
mkdir -p "$TEST_TMP/cap-modes"
printf 'timeout_always\n' > "$TEST_TMP/cap-modes/hetero"
: > "$TEST_TMP/fake-args.txt.capreal"
run_cap_probe "$SCRIPT" "$TEST_TMP/fake-args.txt.capreal" >"$TEST_TMP/cap-probe-real.out" 2>/dev/null
CAP_REAL_CALLS="$(tail -n 1 "$TEST_TMP/cap-probe-real.out" 2>/dev/null)"
assert_eq "2" "${CAP_REAL_CALLS:-0}" "case4j-neg-mut: the intact guard bounds two retry_timeout_once entries to two dispatches"
: > "$TEST_TMP/fake-args.txt.capmut"
run_cap_probe "$MUT_DIR2/ticket-run.sh" "$TEST_TMP/fake-args.txt.capmut" >"$TEST_TMP/cap-probe-mut.out" 2>/dev/null
CAP_MUT_CALLS="$(tail -n 1 "$TEST_TMP/cap-probe-mut.out" 2>/dev/null)"
assert_eq "3" "${CAP_MUT_CALLS:-0}" "case4j-neg-mut: RED — guard lifted, the mutant's second entry dispatches a third time (harness cut)"
rm -f "$TEST_TMP/fake-hetero-cap.sh" "$TEST_TMP/cap-probe.sh" \
  "$TEST_TMP/fake-args.txt.capreal" "$TEST_TMP/fake-args.txt.capmut" \
  "$TEST_TMP/fake-args.txt.capreal.reuse" "$TEST_TMP/fake-args.txt.capmut.reuse" \
  "$TEST_TMP/cap-probe-real.out" "$TEST_TMP/cap-probe-mut.out" "$TEST_TMP/cap-funcs.sh"

# ---- 4j-cov. timeout-retry-coverage: the timeout handler covers EVERY eligible dispatch ----
# (a) the no_op partner round times out -> its timeout retry fires INSIDE retry_noop, on the
#     PARTNER seat (the local seat bindings are still in scope), commits and the run merges;
#     (b) round 2 times out -> its own timeout retry commits and the run merges. Without the
#     in-retry_noop timeout call (a) stays terminal impl_failed; without the round-2 retry
#     (b) stays escalated.
make_repo timeout_noop_cover
printf 'timeout_noop_then_commit\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-timeout-noop-cover.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "0" "$TICKET_RC" "a timed-out no_op partner round recovers via its timeout retry (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the noop-round timeout retry"
assert_eq "3" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)" "round 1 no_op + killed terra partner + its timeout retry = three dispatches"
assert_eq "1" "$(sed -n '2p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "the noop-round timeout retry reuses the branch"
assert_eq "1" "$(sed -n '3p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "the noop-round timeout retry's own re-dispatch reuses the branch too"
FAKE_ARGS_TNOC="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS_TNOC" "--runner codex --model gpt-6.1-terra" "the noop partner round dispatches the terra partner seat"
# Both terra dispatches (partner round + its timeout retry) carry the terra seat; the retry
# must NOT fall back to the original local seat (timeout-partner-seat). Count impl dispatches
# per seat: the fake-args file interleaves review/fleet lines, so adjacency does not hold.
TERRA_IMPL_CALLS="$(grep -c -- '--runner codex --model gpt-6.1-terra' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
LOCAL_IMPL_CALLS="$(grep -c -- '--runner cc-shim --model qwen4-a3b' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "$TERRA_IMPL_CALLS" "the noop-round timeout retry keeps the PARTNER seat, not the original local seat (timeout-partner-seat)"
assert_eq "1" "$LOCAL_IMPL_CALLS" "the local seat dispatched exactly once: the no_op round, never the retry (timeout-partner-seat)"
assert_contains "$(fleet_log)" "timeout rc=1" "the noop-round timeout line names the rail's exit code"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl_timeout_retry status)" "the noop-round timeout retry round is recorded as ok"

# ---- 4j-partner. timeout-partner-seat: the no_op partner's timeout retry runs INSIDE ----
# retry_noop, on the PARTNER seat. The bug: retry_noop bound the partner seat with `local`
# bindings; an OUTER retry_timeout ran after those bindings expired and re-dispatched the
# ORIGINAL seat — a local no_op followed by a terra timeout retried locally. The fix calls
# the timeout core inside retry_noop and removes the outer call in BOTH rounds. Negative
# control: delete the in-retry_noop call in a copy of the script and the same case goes RED
# (the mutant's 3rd dispatch carries --model qwen4-a3b instead of --model gpt-6.1-terra).
make_repo timeout_partner_seat
printf 'timeout_partner_seat\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-timeout-partner.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "0" "$TICKET_RC" "a timed-out no_op partner recovers on the partner seat (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the partner-seat timeout retry"
assert_eq "3" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)" "round 1 no_op + killed terra partner + partner-seat timeout retry = three dispatches"
# Seat counts: two terra dispatches (partner + retry), one local (the no_op round only).
TERRA_IMPL_CALLS_P="$(grep -c -- '--runner codex --model gpt-6.1-terra' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
LOCAL_IMPL_CALLS_P="$(grep -c -- '--runner cc-shim --model qwen4-a3b' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "$TERRA_IMPL_CALLS_P" "the timeout retry after the no_op dispatches the PARTNER seat (timeout-partner-seat)"
assert_eq "1" "$LOCAL_IMPL_CALLS_P" "the retry never falls back to the original local seat (timeout-partner-seat)"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl_timeout_retry status)" "the partner-seat timeout retry round is recorded as ok"
# Negative control (RED before the fix): the same case against a script WITHOUT the
# in-retry_noop timeout call must fail on the partner seat — the outer retry (round 1 /
# round 2) that used to cover the partner timeout is gone, so a killed partner stays
# terminal impl_failed and the merge never happens. Proves the assertion above pins the fix
# and not the fake.
MUT_DIR3="$TEST_TMP/mutant-scripts3"; mkdir -p "$MUT_DIR3"
sed 's|^      retry_timeout_once "\$1"$||' "$SCRIPT" > "$MUT_DIR3/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_DIR3/ticket-run.sh"; then
  fail "case4j-partner: mutant identical to the real script (in-retry_noop timeout call anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_DIR3/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393) and the mutant's
  # SELF_DIR is this dir: without the copy the mutant dies exit 4 before any dispatch.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_DIR3/refill-claim.sh"
  : > "$TEST_TMP/fake-args.txt.mut"
  : > "$TEST_TMP/fake-args.txt.mut.reuse"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" \
    TICKET_RUN_REVIEW="$FAKE_REVIEW" \
    TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
    TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.mut" \
    TICKET_RUN_REPO="$WORK" \
    TICKET_RUN_BRANCH="feat/ticket" \
    TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$TEST_TMP/state-timeout-partner-mut.json" \
    bash "$MUT_DIR3/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-timeout-partner-mut.json" --no-push \
      --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-mut3.out" 2>/dev/null
  MUT3_RC=$?
  MUT3_ARGS="$(cat "$TEST_TMP/fake-args.txt.mut" 2>/dev/null)"
  assert_eq "1" "$MUT3_RC" "case4j-partner: RED — a killed no_op partner stays terminal without the in-retry_noop timeout call"
  assert_eq "impl_failed" "$(jfield "$(cat "$TEST_TMP/state-timeout-partner-mut.json" 2>/dev/null)" terminal)" "case4j-partner: RED — the mutant run ends impl_failed, never merged"
  assert_contains "$MUT3_ARGS" "--runner codex --model gpt-6.1-terra" "case4j-partner: RED — the mutant still dispatched the terra partner (the kill is on terra)"
  assert_eq "2" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt.mut" 2>/dev/null || true)" "case4j-partner: RED — the mutant stops at two dispatches: no third, wrong-seat or otherwise"
  rm -f "$TEST_TMP/fake-args.txt.mut" "$TEST_TMP/fake-args.txt.mut.reuse"
fi

make_repo timeout_both_rounds
printf 'timeout_both_rounds\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-timeout-both.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "0" "$TICKET_RC" "both rounds recover from their own timeout"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "both timeout retries merge"
assert_eq "4" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)" "each round retries exactly once"

make_repo timeout_r2_cover
printf 'timeout_r2_then_commit\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-timeout-r2-cover.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "0" "$TICKET_RC" "a timed-out round 2 recovers via its timeout retry (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the round-2 timeout retry"
assert_eq "3" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)" "round 1 + killed round 2 + its timeout retry = three dispatches"
FAKE_ARGS_TR2C="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS_TR2C" "--runner grok --model grok-4.7" "the round-2 timeout retry keeps the round-2 seat"
# the retry round runs on the ROUND-2 brief (the active brief), not round 1's
assert_eq "1" "$(sed -n '3p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "the round-2 timeout retry reuses the branch"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl_timeout_retry status)" "the round-2 timeout retry round is recorded as ok"

# ---- 4j. depth0-E (3): an untrusted cwd is placed under a fast root before review ----
make_repo review_cwd
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
# The fake review records the cwd it was run from; the placement helper is pointed at a
# scratch root (AUTOPILOT_FAST_REVIEW_ROOT) so no test ever writes the real fast disk.
# A DIFFERENT path from the mode-driven $FAKE_REVIEW above: this fake always ships and must
# never replace it for the cases that follow.
FAKE_REVIEW_CWD="$TEST_TMP/fake-review-cwd.sh"
cat > "$FAKE_REVIEW_CWD" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
printf 'CWD=%s\n' "$(pwd -P)" >> "$TICKET_RUN_FAKE_ARGS_FILE"
# Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): echo the reviewed tip like
# the real rail — the merge refuses a receipt with no usable head_sha.
_prev=""
_head=""
for _a in "$@"; do
  if [ "$_prev" = "--head-sha" ]; then _head="$_a"; fi
  _prev="$_a"
done
printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head"
exit 0
EOF
chmod +x "$FAKE_REVIEW_CWD"
# A cwd that is NOT under /fast: the review must be placed under the scratch fast root.
# TEST_TMP lives under $TMPDIR, which on a fast-data-disk host is already under /fast, and
# some hosts allow no writable non-/fast temp dir at all. The seam AUTOPILOT_FAST_REVIEW_CWD_CHECK
# declares the cwd untrusted without the /fast check, so the placement path is exercised
# deterministically on every host; the cwd itself stays a normal scratch dir under TEST_TMP.
UNTRUSTED_CWD="$TEST_TMP/untrusted-cwd"
mkdir -p "$UNTRUSTED_CWD"
(
  cd "$UNTRUSTED_CWD" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW_CWD" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  AUTOPILOT_FAST_REVIEW_ROOT="$TEST_TMP/fast-root" \
  AUTOPILOT_FAST_REVIEW_CWD_CHECK=1 \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-review-cwd.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
CWD_RC=$?
CWD_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_eq "0" "$CWD_RC" "the untrusted-cwd run still completes"
REVIEW_CWD_SEEN="$(printf '%s\n' "$CWD_ARGS" | sed -n 's/^CWD=//p' | head -1)"
assert_contains "CWD=$REVIEW_CWD_SEEN" "CWD=$TEST_TMP/fast-root/" "the review ran from the fast placement root"
# the placement worktree is gone afterwards (removed on exit, never left as residue)
assert_eq "0" "$(git -C "$WORK" worktree list --porcelain 2>/dev/null | grep -c "ticket-run-review-wt" || true)" "the review placement worktree is removed on exit"
rm -rf -- "$UNTRUSTED_CWD"

# ---- 4k. depth0-E (3) negative control: a cwd already under /fast is NOT re-placed ----
make_repo review_cwd_fast
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW_CWD" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  AUTOPILOT_FAST_REVIEW_CWD_CHECK="trusted" \
  AUTOPILOT_FAST_REVIEW_ROOT="$TEST_TMP/fast-root-2" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-review-cwd-fast.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
FAST_RC=$?
FAST_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
FAST_CWD_SEEN="$(printf '%s\n' "$FAST_ARGS" | sed -n 's/^CWD=//p' | head -1)"
assert_eq "0" "$FAST_RC" "the /fast-cwd run still completes"
# RED if the placement ran anyway: the cwd must stay its own, never a fast-root placement.
assert_eq "$(cd "$WORK" && pwd -P)" "$FAST_CWD_SEEN" "trusted review retains physical cwd"
assert_eq "0" "$(git -C "$WORK" worktree list --porcelain 2>/dev/null | grep -c "ticket-run-review-wt" || true)" "no placement worktree was added for a /fast cwd"
rm -f "$TEST_TMP/fake-args.txt"

# BEGIN off
(
  # Detect fallback lookup without touching the host default.
  source <(sed -n '/^review_cwd_is_fast() {/,/^}/p' "$SCRIPT")
  AUTOPILOT_FAST_REVIEW_CWD_CHECK=1
  AUTOPILOT_FAST_REVIEW_ROOT=""
  AUTOPILOT_FAST_ROOT=off
  id() { touch "$TEST_TMP/fallback-called"; echo missing-$$; }
  review_cwd_is_fast >/dev/null || true
)
assert_file_absent "$TEST_TMP/fallback-called" "off skips default root lookup"
# END off

# BEGIN tip
make_repo fresh_tip
echo changing > "$MODE_DIR/hetero"
echo fix > "$MODE_DIR/review"
echo ship > "$MODE_DIR/review_r2"
echo pass > "$MODE_DIR/suites"
AUTOPILOT_FAST_REVIEW_CWD_CHECK=1 AUTOPILOT_FAST_REVIEW_ROOT="$TEST_TMP/placed" \
  run_ticket "$WORK" "$TEST_TMP/fresh.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq 0 "$TICKET_RC" "repair ships"
assert_eq "1 2" "$(xargs < "$MODE_DIR/lines")" "review reads both successive tips"
rm -f "$MODE_DIR/review_r2"
# END tip

# BEGIN repair
make_repo repair_retry
echo repair_retry > "$MODE_DIR/hetero"
echo fix > "$MODE_DIR/review"
echo retry_ship > "$MODE_DIR/review_r2"
echo pass > "$MODE_DIR/suites"
AUTOPILOT_FAST_REVIEW_CWD_CHECK=1 AUTOPILOT_FAST_REVIEW_ROOT="$TEST_TMP/placed" \
  run_ticket "$WORK" "$TEST_TMP/repair.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq 0 "$TICKET_RC" "both first failures recover during repair"
assert_eq 3 "$(grep -c -- --prompt-file "$TEST_TMP/fake-args.txt")" "repair retried once"
assert_eq 3 "$(cat "$MODE_DIR/review-calls")" "repaired review resent once"
assert_eq 1 "$(sort -u "$MODE_DIR/resends" | wc -l | xargs)" "resend retains checkout and arguments"
# astra review-first-status negative control: round 2 first attempt answered no_verdict
# (rc=1); the first attempt must record ITS OWN status with the round-2 suffix, never the
# re-send status. Reverting the FIRST_R2_STATUS assignment in ticket-run.sh must turn
# these two RED.
REPAIR_STATE_JSON="$(cat "$TEST_TMP/repair.json")"
assert_eq "rc=1" "$(step_field "$REPAIR_STATE_JSON" review_r2 status)" "round-2 first attempt records rc=1, never the re-send status"
assert_eq "ok_r2" "$(step_field "$REPAIR_STATE_JSON" review_r2_resend status)" "round-2 re-send records ok_r2"
rm -f "$MODE_DIR/review_r2"
# END repair

# BEGIN gate
for answer in fix_nofindings contradictory; do
  make_repo "$answer"
  echo committed > "$MODE_DIR/hetero"
  echo no_verdict > "$MODE_DIR/review"
  echo "$answer" > "$MODE_DIR/review_nv2"
  echo pass > "$MODE_DIR/suites"
  run_ticket "$WORK" "$TEST_TMP/$answer.json"
  assert_eq 1 "$TICKET_RC" "$answer cannot ship"
  assert_eq needs_fix "$(step_field "$TICKET_OUT" review_resend status)" "$answer resend status"
  assert_eq 2 "$(cat "$MODE_DIR/review-calls")" "$answer exhausts resend"
done
rm -f "$MODE_DIR/review_nv2"
# END gate

# BEGIN terra
make_repo terra
echo terra_noop > "$MODE_DIR/hetero"
run_ticket "$WORK" "$TEST_TMP/terra.json" --impl-runner codex --impl-model gpt-6.1-terra
assert_eq impl_failed "$(jfield "$TICKET_OUT" terminal)" "second no_op stops"
assert_eq 2 "$(grep -c -- --prompt-file "$TEST_TMP/fake-args.txt")" "Terra retries only once"
assert_contains "$(sed -n '2p' "$TEST_TMP/fake-args.txt")" \
  "--runner cc-shim --model qwen4-a3b --endpoint qwen4_35b_local" "Terra retries locally"
# END terra

# ---- 4l. review spend lane (Fleet-Task 01MA5X66WBNEEXMDNMR2FQRRKZ): the review call ALWAYS
# carries --lane with a value; a valueless/missing --lane is the pre-fix shape supplier-preflight
# refuses (exam lane "(missing)", step=lane — agyeff2/agyeff3 12-19 fell back to manual review).
# The fixture repo's origin is a LOCAL PATH: laneFromRepo infers nothing there, so the default
# lane must come out as "autopilot" — the fleet default (agent-event-emit), never empty.
make_repo lane_default
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-lane-default.json"
assert_eq "$TICKET_RC" "0" "lane: the default-lane run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "lane: the default-lane run merges"
REVIEW_ARG_LINE_LANE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
# A valueless --lane shows up as the flag with nothing after it on the review call line:
# the fake rails log one line per call, so match the --lane token followed by end-of-line.
# (A "--lane <value>" pair never matches: the value is non-empty by construction.)
case "$REVIEW_ARG_LINE_LANE" in
  *"--lane") fail "lane: the review call carries a VALUELESS --lane (the pre-fix shape)" ;;
esac
assert_contains "$REVIEW_ARG_LINE_LANE" "--lane autopilot" \
  "lane: the review call carries the default lane autopilot (repo origin infers nothing here)"
# The env the review child inherits must carry the same lane: dispatch-review's own
# AUTOPILOT_REVIEW_LANE fallback (and any child tooling) reads it, never "(missing)".

# Negative control A (red when the fix is reverted): a mutant that drops the --lane emission
# from review_seat_args — the pre-fix shape — must make the assertion above go red.
make_repo lane_default_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
LANE_MUT_DIR="$TEST_TMP/mutant-scripts-lane"; mkdir -p "$LANE_MUT_DIR"
# Mutant: the WHOLE lane block reverts to the pre-fix shape — resolve_review_lane never runs,
# REVIEW_LANE stays empty, and review_seat_args' [ -n ] guard emits no --lane at all. This is
# exactly the shape the 12-19 runs carried (no --lane on the review call). The anchor is the
# assignment with its column-0 start: the dry-run block's DRY_REVIEW_LANE line is indented and
# must not be touched (the mutant's dry-run path keeps working).
sed_mutant "$SCRIPT" "$LANE_MUT_DIR/ticket-run.sh" 's|^REVIEW_LANE="\$(resolve_review_lane)"$|REVIEW_LANE="" # MUTANT: lane resolution reverted to the pre-fix empty shape|'
if cmp -s "$SCRIPT" "$LANE_MUT_DIR/ticket-run.sh"; then
  fail "lane negative control: mutant identical to the real script (lane-emission anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$LANE_MUT_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$LANE_MUT_DIR/refill-claim.sh" 2>/dev/null || true
  : > "$TEST_TMP/fake-args.txt"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" \
    TICKET_RUN_REVIEW="$FAKE_REVIEW" \
    TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
    TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" \
    TICKET_RUN_BRANCH="feat/ticket" \
    TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$TEST_TMP/state-lane-default-mut.json" \
    bash "$LANE_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-lane-default-mut.json" --no-push
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  LANE_MUT_RC=$?
  # The mutant run itself still succeeds (the empty lane only breaks the PREFLIGHT, which the
  # fake review does not run) — that is exactly why the bug reached production silently. What
  # goes RED on the mutant is the load-bearing assertion above: "--lane autopilot" is absent
  # from its review call, because the pre-fix shape carries no --lane at all.
  assert_eq "0" "$LANE_MUT_RC" "lane negative control: the mutant still merges (the pre-fix shape failed only at the real preflight)"
  # The mutant's review call carries NO --lane at all: the assertion that fails on it is the
  # "--lane autopilot" one above (proving that assertion is load-bearing, not vacuous).
  MUT_REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
  case "$MUT_REVIEW_ARG_LINE" in
    *"--lane"*) fail "lane negative control: the mutant carried --lane — the emission anchor did not remove it" ;;
  esac
fi
rm -rf "$LANE_MUT_DIR"

# Negative control B (red when the fix is reverted): --review-lane is the explicit source; a
# mutant that ignores it must fall back to the default instead of carrying the given lane.
make_repo lane_flag
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-lane-flag.json" --review-lane 308
assert_eq "$TICKET_RC" "0" "lane-flag: the explicit --review-lane run exits 0"
REVIEW_ARG_LINE_FLAG="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE_FLAG" "--lane 308" \
  "lane-flag: --review-lane 308 rides the review call"
LANE_FLAG_MUT_DIR="$TEST_TMP/mutant-scripts-lane-flag"; mkdir -p "$LANE_FLAG_MUT_DIR"
sed_mutant "$SCRIPT" "$LANE_FLAG_MUT_DIR/ticket-run.sh" 's|^  local lane="\${REVIEW_LANE:-}" found=""$|  local lane="" found="" # MUTANT: --review-lane is ignored|'
if cmp -s "$SCRIPT" "$LANE_FLAG_MUT_DIR/ticket-run.sh"; then
  fail "lane-flag negative control: mutant identical to the real script (flag-source anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$LANE_FLAG_MUT_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$LANE_FLAG_MUT_DIR/refill-claim.sh" 2>/dev/null || true
  : > "$TEST_TMP/fake-args.txt"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" \
    TICKET_RUN_REVIEW="$FAKE_REVIEW" \
    TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
    TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" \
    TICKET_RUN_BRANCH="feat/ticket" \
    TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$TEST_TMP/state-lane-flag-mut.json" \
    bash "$LANE_FLAG_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-lane-flag-mut.json" --no-push --review-lane 308
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  LANE_FLAG_MUT_RC=$?
  assert_eq "0" "$LANE_FLAG_MUT_RC" "lane-flag negative control: the mutant still runs (it must fall back to the default, not refuse)"
  MUT_FLAG_REVIEW_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
  case "$MUT_FLAG_REVIEW_LINE" in
    *"--lane 308"*) fail "lane-flag negative control: the mutant carried --review-lane's value — the flag source is load-bearing in the real script" ;;
  esac
  assert_contains "$MUT_FLAG_REVIEW_LINE" "--lane autopilot" \
    "lane-flag negative control: the mutant falls back to the default lane (RED proof the real flag source works)"
fi
rm -rf "$LANE_FLAG_MUT_DIR"

# ---- 4m. a brief `Lane: <slug>` header is the brief's declaration and rides the review ----
make_repo lane_brief
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
LANE_BRIEF="$TEST_TMP/brief-lane-header.txt"
printf 'Lane: 308\ndo the thing\n' > "$LANE_BRIEF"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_OUT="$TEST_TMP/state-lane-brief.json" \
  bash "$SCRIPT" --brief "$LANE_BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-lane-brief.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
LANE_BRIEF_RC=$?
assert_eq "$LANE_BRIEF_RC" "0" "lane-brief: the brief-header run exits 0"
LANE_BRIEF_REVIEW_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$LANE_BRIEF_REVIEW_LINE" "--lane 308" \
  "lane-brief: the brief's Lane header rides the review call"

# ---- 4n. an out-of-charset lane is refused BEFORE any dispatch (exit 2), never carried ----
make_repo lane_bad
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-lane-bad.json" --review-lane "bad lane"
assert_eq "2" "$TICKET_RC" "lane-bad: an out-of-charset --review-lane is refused (exit 2)"
assert_not_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--lane" \
  "lane-bad: nothing was dispatched with a bad lane"
assert_not_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "bad lane" \
  "lane-bad: the bad lane value never reaches a dispatch"

finalize_test
