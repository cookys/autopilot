# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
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
TRBR_R1_SHA="$(git -C "$WORK" rev-list --reverse develop --grep="^re-dispatch: $FLEET_ID\$" 2>/dev/null | sed -n '1p')"
TRBR_R2_SHA="$(git -C "$WORK" rev-list --reverse develop --grep="^re-dispatch: $FLEET_ID\$" 2>/dev/null | sed -n '2p')"
assert_eq "0" "$(git -C "$WORK" merge-base --is-ancestor "$TRBR_R1_SHA" "$TRBR_R2_SHA" 2>/dev/null; echo $?)" "round 2's commit descends from round 1's reviewed commit"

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
TR2C_R1_SHA="$(git -C "$WORK" log develop --format=%H --grep="^r1: $FLEET_ID\$" -1 2>/dev/null)"
TR2C_REDISPATCH_SHA="$(git -C "$WORK" log develop --format=%H --grep="^re-dispatch: $FLEET_ID\$" -1 2>/dev/null)"
assert_eq "0" "$(git -C "$WORK" merge-base --is-ancestor "$TR2C_R1_SHA" "$TR2C_REDISPATCH_SHA" 2>/dev/null; echo $?)" "round 2's commit descends from round 1's reviewed commit"
assert_eq "0" "$(git -C "$WORK" merge-base --is-ancestor "$TR2C_REDISPATCH_SHA" develop 2>/dev/null; echo $?)" "develop contains the re-dispatch commit after the merge"

# ---- 4f2. round-2 timeout retry keeps the resolved endpoint --------------------------------
# Fleet-Task 01MAF6D83B0C5EY5V68E21HYD1: round 2's first dispatch resolves a non-empty
# endpoint. The first attempt is killed by the watchdog (timed_out:true, rc=1); the timeout
# retry re-dispatches on the SAME branch. Both calls must carry exactly one --endpoint with
# the same value — the retry used to lose the endpoint (it rode IMPL_ARGS_R2 only to the
# first run_impl), so a local engine was refused as an unknown cloud endpoint.
R2_EP_RESOLVE="$TEST_TMP/fake-resolve-r2-endpoint.sh"
cat > "$R2_EP_RESOLVE" <<'R2EP'
#!/usr/bin/env bash
_role=""
_prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = trio ]; then
  printf '%s\n' 'claude-native:claude-fable-5-2 available:true' 'codex:gpt-6.3-astra available:true' 'agy:gemini-4-neon-high available:true'
  exit 0
fi
printf '%s\n' '{"runner":"grok","model":"grok-4.7","endpoint":"qwen4_35b_local"}'
exit 0
R2EP
chmod +x "$R2_EP_RESOLVE"

make_repo timeout_r2_endpoint
printf 'timeout_r2_then_commit\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
: > "$FAKE_FLEET_LOG"
: > "$TEST_TMP/resolve-calls.log"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$R2_EP_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_OUT="$TEST_TMP/state-timeout-r2-endpoint.json" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-timeout-r2-endpoint.json" --no-push \
    --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
R2EP_RC=$?
R2EP_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "0" "$R2EP_RC" "round-2 endpoint case exits 0 after the timeout retry succeeds"
assert_eq "merged" "$(jfield "$R2EP_OUT" terminal)" "round-2 endpoint case merges after the timeout retry commits"
assert_eq "3" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)" "round 1 + killed round 2 + successful round-2 retry = three dispatches"
R2EP_CALL1="$(grep -- '--prompt-file' "$TEST_TMP/fake-args.txt" | sed -n '2p')"
R2EP_CALL2="$(grep -- '--prompt-file' "$TEST_TMP/fake-args.txt" | sed -n '3p')"
assert_eq "1" "$(printf '%s\n' "$R2EP_CALL1" | grep -o -- '--endpoint' | wc -l | tr -d ' ')" "killed round-2 dispatch carries exactly one --endpoint"
assert_eq "1" "$(printf '%s\n' "$R2EP_CALL2" | grep -o -- '--endpoint' | wc -l | tr -d ' ')" "round-2 timeout retry carries exactly one --endpoint"
R2EP_EP1="$(printf '%s\n' "$R2EP_CALL1" | sed -n 's/.*--endpoint \([^ ]*\).*/\1/p')"
R2EP_EP2="$(printf '%s\n' "$R2EP_CALL2" | sed -n 's/.*--endpoint \([^ ]*\).*/\1/p')"
assert_neq "" "$R2EP_EP1" "killed round-2 dispatch carries the resolved endpoint value"
assert_eq "$R2EP_EP1" "$R2EP_EP2" "the round-2 timeout retry carries the same endpoint as the first dispatch"
assert_eq "qwen4_35b_local" "$R2EP_EP2" "the round-2 timeout retry keeps the resolved endpoint"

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

# ---- 4k-sticky. IMPL_NOOP_EQUIVALENT is per attempt, never sticky (grok g1
# FIX-THEN-SHIP, 01M9YNFBPRSPXK223V0R138HF2). The pre-fix shape set the flag on the
# partner's already_equivalent answer BEFORE retry_timeout_once and never cleared it, so
# the stale flag skipped the impl_failed/escalated gate for a LATER attempt that did NOT
# proceed. Both mandated shapes are round-2 flavors: a round-1 fall-through flag is the
# CORRECT verdict and must not carry into round 2's guard.
# (a) 逾時重派後失敗: round 1 falls through on a partner already_equivalent (flag 1, the
#     correct verdict), review answers fix, and round 2's impl is a watchdog kill whose
#     timeout re-dispatch FAILS plain — round 2's finally-standing attempt proceeds on
#     neither, so round 2's guard must read a FRESH flag and stay terminal escalated.
#     Negative control: drop the round-2 entry reset and the stale round-1 flag lets
#     round 2's guard sail on — review_r2=ship + suites=pass then take the DIRECT
#     merge, so the mutant ends terminal merged, exit 0 (the stale flag lets a
#     failed round reach the merge path; it never ends clean escalated).
# (b) 修正輪 impl 被拒: same shape with round 2's impl REFUSED (with a refused partner
#     behind it) instead of a timeout kill.
make_repo noop_eq_sticky_timeout
printf 'timeout_noop_r2_timeout_fail\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
# The round-2 ladder resolves the next engine through resolve-dispatch: the fake must be
# wired here or the real table answers (host-dependent, and hermeticity is the suite's rule).
TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" run_ticket "$WORK" "$TEST_TMP/state-noop-eq-sticky-timeout.json" --impl-runner cc-shim --impl-model qwen4-a3b
ST_RC=$?
assert_eq "3" "$ST_RC" "case4k(a): 逾時重派後失敗 — a failed round-2 timeout retry stays exit 3 (escalated)"
ST_STATE="$(cat "$TEST_TMP/state-noop-eq-sticky-timeout.json" 2>/dev/null)"
assert_eq "escalated" "$(jfield "$ST_STATE" terminal)" "case4k(a): terminal escalated — round 2's guard reads a fresh flag, not round 1's fall-through"
assert_eq "skipped" "$(step_field "$ST_STATE" merge status)" "case4k(a): merge skipped — the stale round-1 flag must not carry round 2 to merge"
assert_eq "rc=1" "$(step_field "$ST_STATE" impl_timeout_retry status)" "case4k(a): the round-2 timeout retry ran and FAILED (the fixture reached it, and its failure stands)"
ST_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "4" "${ST_CALLS:-0}" "case4k(a): the four dispatches are round 1's two no_op rounds plus round 2's kill and its failed retry"
# Negative control (RED before the fix): drop the round-2 entry reset (the while loop's
# IMPL_NOOP_EQUIVALENT=0) and the stale round-1 flag must let round 2's guard sail on —
# review_r2=ship + suites=pass then take the direct merge (no --known-red in this shape),
# so the mutant ends terminal merged, exit 0: the stale flag would wrongly land a failed
# round (never a clean escalated end).
ST_MUT_DIR="$TEST_TMP/mutant-scripts-sticky"; mkdir -p "$ST_MUT_DIR"
sed 's|^  IMPL_NOOP_EQUIVALENT=0$|  : # MUTANT: the round-2 reset is gone|' "$SCRIPT" > "$ST_MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$ST_MUT_DIR/ticket-run.sh"; then
  fail "case4k(a)-neg: mutant identical to the real script (round-2 reset anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$ST_MUT_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$ST_MUT_DIR/refill-claim.sh"
  rm -f "$MODE_DIR/hetero-calls" "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt.st"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.st" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$ST_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-noop-eq-sticky-timeout-mut.json" --no-push \
      --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-sticky-mut.out" 2>/dev/null
  ST_MUT_RC=$?
  assert_eq "0" "$ST_MUT_RC" "case4k(a)-neg: RED — without the round-2 reset the stale flag skips round 2's escalated guard and the run ends exit 0 (merged)"
  assert_eq "merged" "$(jfield "$(cat "$TEST_TMP/state-noop-eq-sticky-timeout-mut.json" 2>/dev/null)" terminal)" "case4k(a)-neg: the stale round-1 flag carries the failed round 2 past the escalated guard to a WRONG direct merge (review_r2=ship, suites=pass)"
fi
rm -f "$TEST_TMP/fake-args.txt.st"
rm -rf "$ST_MUT_DIR"

# (b) the round path: round 1 falls through (partner already_equivalent), review answers
# fix, round 2's impl is refused with a refused partner. Round 2's guard must read a
# fresh flag: terminal escalated, review/tests/merge never reached by round 2.
make_repo noop_eq_sticky_round
printf 'no_op_r2_refused\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
# Same hermeticity rule as (a): the round-2 engine resolution goes through the fake.
TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" run_ticket "$WORK" "$TEST_TMP/state-noop-eq-sticky-round.json" --impl-runner cc-shim --impl-model qwen4-a3b
SR_RC=$?
assert_eq "3" "$SR_RC" "case4k(b): a refused round-2 impl with a refused partner stays exit 3 (escalated)"
SR_STATE="$(cat "$TEST_TMP/state-noop-eq-sticky-round.json" 2>/dev/null)"
assert_eq "escalated" "$(jfield "$SR_STATE" terminal)" "case4k(b): terminal escalated — round 2's impl_failed guard reads a fresh flag"
assert_eq "skipped" "$(step_field "$SR_STATE" merge status)" "case4k(b): merge skipped — the stale round-1 flag must not carry round 2 to merge"
SR_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "3" "${SR_CALLS:-0}" "case4k(b): the cap is spent — round 1's two no_op rounds plus round 2's two, never a fifth"
# Negative control (RED before the fix): drop the round-2 entry reset (the while loop's
# IMPL_NOOP_EQUIVALENT=0) and the stale round-1 flag must let round 2's guard sail on —
# round 2 reviews its own tip and the run merges. The shipped no_op_r2_refused fixture
# cannot expose this: round 2's refused attempts commit nothing, so even a guard-skipping
# mutant dies at the empty-delta escalate (no change over the reviewed head) before any
# review. The local stub below leaves a stray candidate commit before answering refused,
# so the flag reset is the only defense between the stale flag and a wrong merge (the
# same shape as case4k(a)'s watchdog kill, which also commits before failing).
# Local stub for the negative control only (see above): mirrors no_op_r2_refused,
# except round 2's refused attempt leaves a stray candidate commit first.
FAKE_HETERO_R2_STRAY="$TEST_TMP/fake-hetero-r2-stray.sh"
cat > "$FAKE_HETERO_R2_STRAY" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
printf '%s\n' "${AUTOPILOT_HETERO_REUSE_BRANCH:-unset}" >> "$TICKET_RUN_FAKE_ARGS_FILE.reuse"
_m="$TICKET_RUN_FAKE_MODE_DIR/hetero-calls"
_n="$(cat "$_m" 2>/dev/null || echo 0)"
_n="$((_n + 1))"
printf '%s' "$_n" > "$_m"
cd "$TICKET_RUN_REPO" || exit 1
git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
case "$_n" in
  1) printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
     exit 1 ;;
  2) printf '{"status":"no_op","runner":"codex","model":"gpt-6.1-terra","no_op_kind":"already_equivalent","commit":null}\n'
     exit 1 ;;
  3) # Round 2's impl: a stray candidate lands on the branch, then the attempt
     # answers refused — IMPL_PROCEEDS stays 0, but the delta is non-empty.
     echo stray > stray.txt
     git add stray.txt
     git commit -qm "stray: $TICKET_RUN_FLEET"
     printf '{"status":"no_op","runner":"grok","model":"grok-4.7","no_op_kind":"refused","commit":null}\n'
     exit 1 ;;
  *) printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","no_op_kind":"refused","commit":null}\n'
     exit 1 ;;
esac
EOF
chmod +x "$FAKE_HETERO_R2_STRAY"
SR_MUT_DIR="$TEST_TMP/mutant-scripts-sticky-r2"; mkdir -p "$SR_MUT_DIR"
sed 's|^  IMPL_NOOP_EQUIVALENT=0$|  : # MUTANT: the round-2 reset is gone|' "$SCRIPT" > "$SR_MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$SR_MUT_DIR/ticket-run.sh"; then
  fail "case4k(b)-neg: mutant identical to the real script (round-2 reset anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$SR_MUT_DIR/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$SR_MUT_DIR/refill-claim.sh"
  rm -f "$MODE_DIR/hetero-calls" "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt.sr"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO_R2_STRAY" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.sr" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$SR_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-noop-eq-sticky-round-mut.json" --no-push \
      --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-sticky-r2-mut.out" 2>/dev/null
  SR_MUT_RC=$?
  assert_eq "0" "$SR_MUT_RC" "case4k(b)-neg: RED — without the round-2 reset the stale flag skips round 2's escalated guard and the run ends exit 0 (merged)"
  assert_eq "merged" "$(jfield "$(cat "$TEST_TMP/state-noop-eq-sticky-round-mut.json" 2>/dev/null)" terminal)" "case4k(b)-neg: the stale round-1 flag carries the refused round 2 past the escalated guard to a WRONG direct merge (review_r2=ship, suites=pass)"
fi
rm -f "$TEST_TMP/fake-args.txt.sr"
rm -rf "$SR_MUT_DIR"


finalize_test
