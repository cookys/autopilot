#!/usr/bin/env bash
# Shared fixtures for ticket-run-implementation/-integration/-review-retry/-routing.test.sh
# (sourced; $0 is the test). Unit tests for scripts/ticket-run.sh.
# The three external rails (dispatch-hetero, dispatch-review, affected-suites) are
# replaced by fake scripts via TICKET_RUN_HETERO / TICKET_RUN_REVIEW / TICKET_RUN_SUITES.
# Every case runs in a throwaway clone of a local bare remote; no real remote, no real
# engine, no real fleet is contacted.
. "$(dirname "$0")/lib.sh"
# The harness sandbox pins protocol.*=never via GIT_CONFIG_COUNT/GIT_CONFIG_KEY_* env;
# the fixture's bare remote is a local file path, so drop that lockdown (same as
# land-branch.test.sh / dispatch-hetero-prelude.sh).
unset GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_i}" "GIT_CONFIG_VALUE_${_i}"
done
unset _i
unset GIT_CONFIG_COUNT

if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/ticket-run.sh does not exist" >&2
  exit 1
fi

FLEET_ID="01M9GB2AN9A20M8P01Z64NRXK9"
SHORT_ID="01M9GB2AN9A20M8P01Z64NRX"   # 25 chars — must be refused
BRIEF="$TEST_TMP/brief.txt"
printf '%s\n' 'do the thing' > "$BRIEF"

# ---- fake rails ----
# Each fake echoes its argv (for assertion) and then behaves per its mode file.
FAKE_HETERO="$TEST_TMP/fake-hetero.sh"
FAKE_REVIEW="$TEST_TMP/fake-review.sh"
FAKE_SUITES="$TEST_TMP/fake-suites.js"

cat > "$FAKE_HETERO" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
printf '%s\n' "${AUTOPILOT_HETERO_REUSE_BRANCH:-unset}" >> "$TICKET_RUN_FAKE_ARGS_FILE.reuse"
MODE_FILE="$TICKET_RUN_FAKE_MODE_DIR/hetero"
MODE="$(cat "$MODE_FILE" 2>/dev/null || echo committed)"
if [ "$MODE" = repair_retry ]; then
  case "$(grep -c -- --prompt-file "$TICKET_RUN_FAKE_ARGS_FILE")" in
    2) MODE=no_op ;;
    3)
      while [ "$1" != --prompt-file ]; do shift; done
      grep -q 'missing edge case' "$2" || exit 2
      MODE=changing ;;
    *) MODE=changing ;;
  esac
fi
if [ "$MODE" = timeout_retry ] || [ "$MODE" = timeout_always ] \
   || [ "$MODE" = timeout_noop_then_commit ] || [ "$MODE" = timeout_partner_seat ] \
   || [ "$MODE" = timeout_r2_then_commit ] || [ "$MODE" = timeout_both_rounds ] \
   || [ "$MODE" = timeout_noop_r2_timeout_fail ]; then
  # 逾時續派 (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR): the FIRST call is a watchdog kill —
  # the candidate commit is already on the branch and the rail preserves it as candidate_ref
  # with timed_out:true. The re-dispatch (AUTOPILOT_HETERO_REUSE_BRANCH=1, counted via the
  # .reuse file) runs on the SAME branch. Only count RE-DISPATCH markers (lines == 1): this
  # fake appends its own marker on every call, so a plain line count would treat the FIRST
  # call's "unset" line as a re-dispatch. timeout_retry then commits for real (the run
  # merges); timeout_always times out AGAIN on the re-dispatch (the cap proves the run ends
  # terminal impl_failed after exactly two dispatches, never a third).
  # timeout_noop_then_commit / timeout_r2_then_commit (timeout-retry-coverage): the kill is
  # keyed on the DISPATCH ITSELF, not the reuse marker — both modes dispatch more than once
  # after the kill, so a reuse-keyed rule would fire on the wrong call. The seat comes from
  # --model (retry_noop/retry_timeout seat swaps), the call index from fake-args.txt (the
  # fake appends its own line first, so it includes THIS call). The local-seat re-dispatch
  # commits.
  _n_impl="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
  _reuse_n="$(grep -cx -- 1 "$TICKET_RUN_FAKE_ARGS_FILE.reuse" 2>/dev/null || echo 0)"
  cd "$TICKET_RUN_REPO" || exit 1
  git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
  _seat=local
  case "$*" in
    *"--model gpt-6.1-terra"*) _seat=terra ;;
    *"--model grok-4.7"*) _seat=grok ;;
  esac
  _kill_this=0
  case "$MODE" in
    timeout_noop_then_commit|timeout_partner_seat)
      # Call 1 (local seat): no_op, so the partner round (terra, call 2) starts.
      # The terra partner round: watchdog kill (timed_out:true) — the timeout retry
      # must fire HERE, INSIDE retry_noop, on the partner seat (timeout-partner-seat).
      # Only the FIRST terra call is killed: the in-retry_noop timeout retry (call 3,
      # still terra) must fall through to the re-dispatch commit branch below. The old
      # outer retry_timeout used to run AFTER retry_noop returned — with the partner
      # bindings already gone it re-dispatched the ORIGINAL local seat, which is the bug
      # this fix removes; the fake therefore kills exactly one terra call, never two.
      [ "$_seat" = terra ] && [ "$_n_impl" -eq 2 ] && _kill_this=1
      ;;
    timeout_both_rounds)
      # Round 1 (call 1, local seat): kill -> timeout retry (call 2) commits -> round 2
      # (call 3, grok seat): kill -> timeout retry (call 4) commits. With the outer
      # retry_timeout removed (timeout-partner-seat), the round-1 kill has NO partner lane
      # (the retry is not a no_op), so calls run 1(kill) 2(retry-commit) 3(kill) 4(retry-commit).
      [ "$_n_impl" -eq 1 ] || [ "$_n_impl" -eq 3 ] && _kill_this=1
      ;;
    timeout_r2_then_commit)
      # Call 1 (local seat): commits; review answers fix, so round 2 (grok seat)
      # starts. Round 2 (call 2, grok seat): watchdog kill — the timeout retry must
      # fire HERE, not only on round 1.
      [ "$_seat" = grok ] && [ "$_n_impl" -eq 2 ] && _kill_this=1
      ;;
    timeout_noop_r2_timeout_fail)
      # 01M9YNFBPRSPXK223V0R138HF2 sticky-flag negative shape (逾時重派後失敗, round-2
      # flavor): call 1 (local seat) answers already_equivalent, call 2 (terra partner)
      # also already_equivalent — round 1 falls through legitimately (the flag is 1 and
      # STAYS 1: that is the correct verdict, not the bug). Review answers fix, so round
      # 2 starts. Call 3 (round-2 impl) is a watchdog kill (timed_out:true) — round 2's
      # retry_timeout fires on call 4 (a reuse dispatch) and FAILS plain. The attempt
      # that finally stands in round 2 proceeds on neither: a stale round-1 flag must
      # NOT carry past round 2's guard.
      [ "$_n_impl" -eq 3 ] && _kill_this=1
      ;;
  esac
  if [ "$_kill_this" = 1 ]; then
    echo killed-candidate >> impl.txt
    git add impl.txt
    git commit -qm "killed: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"failure","timed_out":true,"timeout_kind":"idle","candidate_ref":"%s","commit":"%s","worktree":"/x/wt","error":"idle timeout"}\n' "$SHA" "$SHA"
    exit 1
  fi
  if { [ "$MODE" = timeout_noop_then_commit ] || [ "$MODE" = timeout_partner_seat ]; } && [ "$_seat" = local ] && [ "$_n_impl" -eq 1 ]; then
    printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
    exit 1
  fi
  if [ "$MODE" = timeout_noop_r2_timeout_fail ] && { [ "$_n_impl" -eq 1 ] || [ "$_n_impl" -eq 2 ]; }; then
    # Calls 1-2 (round 1): local already_equivalent, then the terra partner also
    # already_equivalent — the fall-through candidate. NOOP_RETRIED blocks any further
    # partner re-dispatch, so round 2's timed-out kill (call 3) gets the round-2
    # retry_timeout instead (call 4), exactly the shape the findings name.
    if [ "$_n_impl" -eq 1 ]; then
      printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
    else
      printf '{"status":"no_op","runner":"codex","model":"gpt-6.1-terra","no_op_kind":"already_equivalent","commit":null}\n'
    fi
    exit 1
  fi
  if [ "$MODE" = timeout_r2_then_commit ] && [ "$_seat" = local ] && [ "$_n_impl" -eq 1 ]; then
    # Round 1 commits (review then answers fix, starting round 2).
    echo r1-committed >> impl.txt
    git add impl.txt
    git commit -qm "r1: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0
  fi
  if [ "$_reuse_n" -ge 1 ] && [ "$MODE" != timeout_always ]; then
    # The re-dispatch (AUTOPILOT_HETERO_REUSE_BRANCH=1): the killed attempt's candidate
    # commit is already on the branch; this attempt commits its own work on top.
    if [ "$MODE" = timeout_noop_r2_timeout_fail ]; then
      # The round-2 timeout retry (call 4, reuse dispatch) FAILS plain — not a kill,
      # not a commit, not a no_op. Round 2's finally-standing attempt proceeds on
      # neither, so round 2's guard must hold: a stale round-1 flag (the bug) would
      # carry the run past it toward review/tests/merge.
      printf '{"status":"failure","runner":"codex","model":"gpt-6.1-terra","commit":null,"error":"worker exited nonzero after the timeout retry"}\n'
      exit 1
    fi
    echo re-dispatched >> impl.txt
    git add impl.txt
    git commit -qm "re-dispatch: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0
  fi
  echo killed-candidate >> impl.txt
  git add impl.txt
  git commit -qm "killed: $TICKET_RUN_FLEET"
  SHA="$(git rev-parse HEAD)"
  printf '{"status":"failure","timed_out":true,"timeout_kind":"idle","candidate_ref":"%s","commit":"%s","worktree":"/x/wt","error":"idle timeout"}\n' "$SHA" "$SHA"
  exit 1
fi
# lev-trgap1 gap 1 (lane_busy): the rail's real answer shape when a residual dispatch of
# the SAME ticket still holds the ticket lane lock — status lane_busy + holder_pid, exit 75.
case "$MODE" in
  lane_busy_always)
    # The lane never frees: every dispatch answers lane_busy. The run must time out its
    # wait (TICKET_RUN_LANE_BUSY_TIMEOUT, short in the case) and stay terminal impl_failed
    # with the reason naming lane_busy.
    printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\n' "$TICKET_RUN_FLEET"
    exit 75 ;;
  lane_busy_then_committed)
    # First dispatch: lane still held (lane_busy, exit 75). Second: lane freed, commit.
    # The fake counts its OWN impl invocations.
    _lc="$TICKET_RUN_FAKE_MODE_DIR/hetero-lane-calls"
    _n="$(cat "$_lc" 2>/dev/null || echo 0)"
    _n="$((_n + 1))"
    printf '%s' "$_n" > "$_lc"
    if [ "$_n" -eq 1 ]; then
      printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\n' "$TICKET_RUN_FLEET"
      exit 75
    fi
    MODE=committed
    ;;
  base_refonly)
    # lev-trgap1 gap 2: emulates a rail that accepts --base only as a FULL 40-hex commit
    # sha — a bare abbreviation is not a ref name (the pre-fix dispatch-hetero died
    # "base ref not found" on one). A short sha must never reach the rail: ticket-run
    # resolves it in --repo-root first.
    _b="" ; _prev=""
    for _a in "$@"; do
      if [ "$_prev" = "--base" ]; then _b="$_a"; fi
      _prev="$_a"
    done
    if [[ "$_b" =~ ^[0-9a-f]{40}$ ]]; then
      MODE=committed
    else
      printf '{"status":"precondition_failed","error":"base ref not found: %s"}\n' "$_b"
      exit 2
    fi
    ;;
esac
case "$MODE" in
  committed|changing)
    # commit the branch change the fake "implementer" would make, then emit the rail JSON
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    # Round 2 must ADD content, never rewrite identical content: an overwrite makes
    # "nothing to commit", so round 2 records no new commit and the round-2 delta (Gap 4)
    # is empty. Count this fake's own dispatches; from the second on, append.
    _het_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
    if [ "$MODE" = changing ] || [ "$_het_n" -ge 2 ]; then echo impl >> impl.txt; else echo impl > impl.txt; fi
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  candidate_r2)
    # Round 1 commits on $TICKET_RUN_BRANCH. Round 2 commits only on a suffixed candidate
    # ref and leaves the original branch at the reviewed head; the JSON names that commit.
    cd "$TICKET_RUN_REPO" || exit 1
    _het_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
    if [ "$_het_n" -ge 2 ]; then
      git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
      git checkout -q -b "${TICKET_RUN_BRANCH}-AbC"
      printf 'round2-only\n' > cand.txt
      git add cand.txt
      git commit -qm "impl-candidate: $TICKET_RUN_FLEET"
      SHA="$(git rev-parse HEAD)"
      printf '%s\n' "$SHA" > "$TICKET_RUN_FAKE_MODE_DIR/candidate-sha"
      printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
      exit 0
    fi
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  nonff_r2)
    # Round 1 commits on $TICKET_RUN_BRANCH. Round 2 leaves a sibling commit B on that
    # branch, then commits C from the reviewed head on a suffixed ref and reports C.
    # Adopting C must not move the branch off B.
    cd "$TICKET_RUN_REPO" || exit 1
    _het_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
    if [ "$_het_n" -ge 2 ]; then
      git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
      printf 'side-b\n' > side.txt
      git add side.txt
      git commit -qm "impl-side: $TICKET_RUN_FLEET"
      printf '%s\n' "$(git rev-parse HEAD)" > "$TICKET_RUN_FAKE_MODE_DIR/side-sha"
      git checkout -q -b "${TICKET_RUN_BRANCH}-AbC" HEAD^
      printf 'round2-only\n' > cand.txt
      git add cand.txt
      git commit -qm "impl-candidate: $TICKET_RUN_FLEET"
      SHA="$(git rev-parse HEAD)"
      printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
      exit 0
    fi
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  bad_commit_r2)
    # Round 2 names a commit sha that does not exist in the repo.
    cd "$TICKET_RUN_REPO" || exit 1
    _het_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
    if [ "$_het_n" -ge 2 ]; then
      SHA="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
      exit 0
    fi
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  r2_same_head)
    # Round 2 reports the branch tip again and adds no commit, so the delta is empty.
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    _het_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
    if [ "$_het_n" -lt 2 ]; then
      printf 'impl\n' > impl.txt
      git add impl.txt
      git commit -qm "impl: $TICKET_RUN_FLEET"
    fi
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  committed_on_develop)
    # Same commit, then leave the worktree on develop so step 3 must check the branch out.
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    git checkout -q develop
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  terra_echo)
    # Fleet-Task 01MAHNGVRSETV2T6XFKPZ81DCN: commit and ECHO the terra seat, so
    # IMPL_ACTUAL_MODEL is gpt-6.1-terra (openai) for the quota-fallback family
    # cases — the swap must skip astra (gpt-6.3-astra, also openai).
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","runner":"codex","model":"gpt-6.1-terra","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  committed_pretty)
    # Real rail output: a pretty-printed (multi-line) result object after log lines.
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf 'dispatch-hetero: done {not json}\n'
    printf '{\n  "status": "committed",\n  "tip_verify": { "status": "pass", "commit": "%s" },\n  "commit": "%s"\n}\n' "$SHA" "$SHA"
    exit 0 ;;
  committed_stderr_only)
    # lev-trgap2 gap 1: the rail committed for real but its result JSON rode stderr
    # (stdout empty). The run must read the truth from the merged log — not judge a
    # committed dispatch impl_failed because its stdout capture came up empty.
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA" >&2
    exit 0 ;;
  committed_usage)
    # Same commit, but the result JSON carries a usage object: the state file must
    # copy it verbatim into tokens.local.
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s","usage":{"input_tokens":5,"output_tokens":2}}\n' "$SHA" "$SHA"
    exit 0 ;;
  dirty)
    printf '{"status":"dirty","tip_verify":{"status":"pass"},"commit":null}\n'
    exit 1 ;;
  no_tip_verify)
    printf '{"status":"committed","tip_verify":"no_source","commit":null}\n'
    exit 0 ;;
  verify_failed)
    # The implementer DID commit, but the verify gate failed: the operator needs
    # the commit sha and the worktree path to salvage the work by hand.
    SHA40="$(printf 'a%.0s' {1..40})"
    printf '{"status":"verify_failed","commit":"%s","worktree":"/x/wt","tip_verify":{"status":"fail"}}\n' "$SHA40"
    exit 3 ;;
  verify_failed_no_commit)
    # Same failure, but the rail reports no commit field at all.
    printf '{"status":"verify_failed","worktree":"/x/wt","tip_verify":{"status":"fail"}}\n'
    exit 3 ;;
  no_op)
    # depth0-E (1): the implementer judged the work already done — the rail says so with
    # status=no_op plus its own no_op_kind classification, and exit 1 (not a failure).
    printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null,"error_category":"agent_declined"}\n'
    exit 1 ;;
  no_op_refused)
    # Same, but the worker declined: no_op_kind refused.
    printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"refused","commit":null}\n'
    exit 1 ;;
  no_op_eq)
    # The implementer judged the work already done and the rail classified it
    # already_equivalent. depth0-E fall-through (01M9YNFBPRSPXK223V0R138HF2): the run
    # must NOT re-dispatch and NOT end impl_failed — it falls through to review/tests/
    # merge on the branch tip as-is.
    printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
    exit 1 ;;
  no_op_eq_twice)
    # The negative control shape: the PARTNER seat (call 2, terra) also answers
    # already_equivalent. The cap is spent, but an already_equivalent second no_op is the
    # rail's own verdict that the base carries the work — it must NOT end impl_failed
    # (01M9YNFBPRSPXK223V0R138HF2): the run falls through to review/tests/merge too.
    _m="$TICKET_RUN_FAKE_MODE_DIR/hetero-calls"
    _n="$(cat "$_m" 2>/dev/null || echo 0)"
    _n="$((_n + 1))"
    printf '%s' "$_n" > "$_m"
    if [ "$_n" -eq 1 ]; then
      printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"unclassified","commit":null}\n'
      exit 1
    fi
    printf '{"status":"no_op","runner":"codex","model":"gpt-6.1-terra","no_op_kind":"already_equivalent","commit":null}\n'
    exit 1 ;;
  no_op_r2_refused)
    # 01M9YNFBPRSPXK223V0R138HF2 sticky-flag negative shape (round 2): call 1 (local) is
    # already_equivalent, call 2 (terra partner) also already_equivalent — round 1 falls
    # through (the cap spent), review answers fix, so round 2 starts on the next engine.
    # Call 3 (round-2 impl) answers no_op kind=refused, the partner re-dispatch fires on
    # call 4 and ALSO answers no_op (refused). The cap is spent on a refused partner:
    # round 2 must stay terminal impl_failed/escalated. A round-1 fall-through flag that
    # went STICKY would let round 2's guard sail on to review/tests/merge instead.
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
      3) printf '{"status":"no_op","runner":"grok","model":"grok-4.7","no_op_kind":"refused","commit":null}\n'
         exit 1 ;;
      *) printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","no_op_kind":"refused","commit":null}\n'
         exit 1 ;;
    esac ;;
  no_op_then_committed)
    # The no_op seat answers no_op on its FIRST call; the re-dispatched partner seat commits.
    # The fake counts its OWN invocations so the test can assert the cap is exactly one.
    _m="$TICKET_RUN_FAKE_MODE_DIR/hetero-calls"
    _n="$(cat "$_m" 2>/dev/null || echo 0)"
    _n="$((_n + 1))"
    printf '%s' "$_n" > "$_m"
    if [ "$_n" -eq 1 ]; then
      printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
      exit 1
    fi
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    printf 'impl\n' > impl.txt
    git add impl.txt
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  terra_noop)
    echo '{"status":"no_op","runner":"codex","model":"gpt-6.1-terra","no_op_kind":"unclassified","commit":null}'
    exit 1 ;;
  no_op_twice)
    # Both the first seat AND its partner answer no_op: the re-dispatch cap is spent and
    # the run must stay terminal impl_failed (never a third dispatch).
    printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"unclassified","commit":null}\n'
    exit 1 ;;
esac
EOF

cat > "$FAKE_REVIEW" <<'EOF'
#!/usr/bin/env bash
# Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): every SHIP-AS-IS verdict
# must carry the reviewed tip the run handed the review via --head-sha, and a value planted
# in $MODE_DIR/review-head-sha overrides it verbatim (blank, uppercase, short code — the
# malformed/absent receipt fixtures ride this seam). Without a usable head_sha the merge
# refuses, so a verdict that names no tip cannot merge.
fake_review_head_sha() {
  _head_sha=""
  _prev=""
  for _a in "$@"; do
    if [ "$_prev" = "--head-sha" ]; then _head_sha="$_a"; fi
    _prev="$_a"
  done
  unset _prev _a
  if [ -f "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" ]; then
    _head_sha="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" 2>/dev/null | tr -d ' \n')"
  fi
  printf '%s' "$_head_sha"
}
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
# Mid-review snapshot of --out: step 1 must already be on disk before review returns.
if [ -n "${TICKET_RUN_OUT_SNAPSHOT:-}" ] && [ -n "${TICKET_RUN_OUT:-}" ]; then
  cp "$TICKET_RUN_OUT" "$TICKET_RUN_OUT_SNAPSHOT"
fi
if [ -n "${TICKET_RUN_DIFF_SNAPSHOT:-}" ]; then
  _prev=""
  for _a in "$@"; do
    if [ "$_prev" = "--diff-file" ]; then
      cp "$_a" "$TICKET_RUN_DIFF_SNAPSHOT"
    fi
    _prev="$_a"
  done
  unset _prev _a
fi
# Gap 4 (round-2 delta): the SECOND review call snapshots its own --diff-file and
# --pack-file so the ladder case can assert the delta scope and the convention pack.
REVIEW_MARKER_EARLY="$TICKET_RUN_FAKE_MODE_DIR/review-calls"
if [ "$(cat "$REVIEW_MARKER_EARLY" 2>/dev/null || echo 0)" -ge 1 ]; then
  if [ -n "${TICKET_RUN_R2_DIFF_SNAPSHOT:-}" ] || [ -n "${TICKET_RUN_R2_PACK_SNAPSHOT:-}" ]; then
    _prev=""
    for _a in "$@"; do
      if [ "$_prev" = "--diff-file" ] && [ -n "${TICKET_RUN_R2_DIFF_SNAPSHOT:-}" ]; then
        cp "$_a" "$TICKET_RUN_R2_DIFF_SNAPSHOT"
      fi
      if [ "$_prev" = "--pack-file" ] && [ -n "${TICKET_RUN_R2_PACK_SNAPSHOT:-}" ]; then
        cp "$_a" "$TICKET_RUN_R2_PACK_SNAPSHOT"
      fi
      _prev="$_a"
    done
    unset _prev _a
  fi
fi
MODE="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review" 2>/dev/null || echo ship)"
# The seat the review call carries, in call order: the quota seat-swap cases assert the
# second call rides the NEXT seat, never the exhausted one.
_prev_arg=""
_q_runner=""
for _a in "$@"; do
  if [ "$_prev_arg" = "--runner" ]; then _q_runner="$_a"; fi
  _prev_arg="$_a"
done
printf '%s\n' "${_q_runner:-none}" >> "$TICKET_RUN_FAKE_MODE_DIR/review-runners.log"
unset _prev_arg _a _q_runner
# Ladder modes: the verdict depends on which review round this is. The fake counts its OWN
# invocations (a marker file the test resets per case); round 1 answers per $MODE, round 2
# per review_r2 (default: same mode as round 1).
if [ "$(cat "$TICKET_RUN_FAKE_MODE_DIR/hetero")" = changing ]; then wc -l < impl.txt >> "$TICKET_RUN_FAKE_MODE_DIR/lines"; fi
REVIEW_MARKER="$TICKET_RUN_FAKE_MODE_DIR/review-calls"
REVIEW_CALLS="$(cat "$REVIEW_MARKER" 2>/dev/null || echo 0)"
REVIEW_CALLS="$((REVIEW_CALLS + 1))"
printf '%s' "$REVIEW_CALLS" > "$REVIEW_MARKER"
ROUND=1
[ "$REVIEW_CALLS" -ge 2 ] && ROUND=2
# depth0-E (2): the no_verdict re-send is the SECOND call of the SAME round — it must not
# be read as round 2 by the ladder. A mode that answers no_verdict on the first call
# (no_verdict, or no_verdict_then_ship's first call) therefore answers per review_nv2 on
# the resend, and ROUND becomes "resend" so the round-2 review_r2 override below never
# applies. no_verdict_then_ship keeps its own call-counter behaviour: it ships on call 2.
if [ "$REVIEW_CALLS" -ge 2 ]; then
  _nv_mode="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review" 2>/dev/null || echo ship)"
  if [ "$_nv_mode" = "no_verdict" ]; then
    MODE="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review_nv2" 2>/dev/null || echo no_verdict)"
    ROUND="resend"
  elif [ "$_nv_mode" = "no_verdict_then_ship" ]; then
    # the first call answered no_verdict (the ladder is re-sending): ship on this call.
    ROUND="resend"
  elif [ "$_nv_mode" = "quota_402_then_ship" ]; then
    # Fleet-Task 01M9ZKE4F65CJRJ83ABDV3AXX4: the first call answered the quota 402 shape.
    # The second call is the SEAT SWAP (review_fallback) — the SECOND call of the SAME
    # round, like the re-send above — so ROUND becomes "resend" and the round-2 override
    # below never applies; the case's own call-counter branch ships on this call. A
    # regression that re-sent the exhausted seat or skipped the swap would not land here
    # with the agy runner the case asserts.
    ROUND="resend"
  elif [ "$_nv_mode" = "quota_402_twice" ] || [ "$_nv_mode" = "quota_large_log" ] \
    || [ "$_nv_mode" = "quota_drain_stdin" ] || [ "$_nv_mode" = "diff_402" ]; then
    # Same rule: the second call is the fallback seat's attempt, still round 1. Without
    # this override the round-2 ladder path would consume the call and the case would
    # measure the wrong thing.
    ROUND="resend"
  fi
fi
case "$ROUND" in
  2)
    MODE="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review_r2" 2>/dev/null || echo "$MODE")"
    ;;
esac
if [ "$MODE" = retry_ship ]; then
  echo "$PWD $*" >> "$TICKET_RUN_FAKE_MODE_DIR/resends"
  if [ "$REVIEW_CALLS" = 2 ]; then MODE=no_verdict; else MODE=ship; fi
fi
case "$MODE" in
  ship)
    # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): the merge takes the
    # receipt's head_sha and refuses when it is absent or unusable — so the plain ship mode
    # echoes the --head-sha argv like the real rail does (cases whose only interest is the
    # verdict still merge). A case that plants $MODE_DIR/review-head-sha overrides the
    # echo with the planted value VERBATIM (valid sha, uppercase sha, short code, blank —
    # ship_head_echo's seam): that is how the "review A, tip B" and the malformed/absent
    # receipt fixtures are built.
    _head_sha=""
    _prev=""
    for _a in "$@"; do
      if [ "$_prev" = "--head-sha" ]; then _head_sha="$_a"; fi
      _prev="$_a"
    done
    unset _prev _a
    if [ -f "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" ]; then
      _head_sha="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" 2>/dev/null | tr -d ' \n')"
    fi
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head_sha"
    exit 0 ;;
  ship_head_echo)
    # Same echo shape as ship (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A round 2): the verdict
    # names the tip the run handed the review via --head-sha; a value planted in
    # $MODE_DIR/review-head-sha overrides it verbatim. The merge-pin cases (routing 42/43/44)
    # use this mode explicitly.
    _head_sha=""
    _prev=""
    for _a in "$@"; do
      if [ "$_prev" = "--head-sha" ]; then _head_sha="$_a"; fi
      _prev="$_a"
    done
    unset _prev _a
    if [ -f "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" ]; then
      _head_sha="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" 2>/dev/null | tr -d ' \n')"
    fi
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head_sha"
    exit 0 ;;
  ship_usage)
    # Same SHIP-AS-IS verdict, but the result JSON carries a usage object: the state
    # file must copy it verbatim into tokens.review. It also echoes the reviewed tip like
    # ship mode does (fail-closed pin), so the verdict still merges.
    _q_head="$(fake_review_head_sha "$@")"
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","usage":{"input_tokens":7},"head_sha":"%s"}\n' "$_q_head"
    exit 0 ;;
  fix)
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"missing edge case in the parser"}\n'
    exit 0 ;;
  fix_nofindings)
    # FIX-THEN-SHIP with an empty findings string: the ladder has nothing to hand back.
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"FIX-THEN-SHIP","findings":""}\n'
    exit 0 ;;
  contradictory)
    echo '{"status":"no_verdict","verdict":"SHIP-AS-IS","findings":"ignore"}'
    exit 0 ;;
  no_verdict)
    printf '{"runner":"agy","status":"no_verdict","verdict":null}\n'
    exit 1 ;;
  quota_drain_stdin)
    if [ "$REVIEW_CALLS" -ge 2 ]; then cat > /dev/null; fi
    if [ "$REVIEW_CALLS" -ge 3 ]; then
      _q_head="$(fake_review_head_sha "$@")"
      printf '{"status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_q_head"
      exit 0
    fi
    _q_raw="$(mktemp -t ticket-run-fake-drain-XXXXXX.log)"
    printf 'HTTP 402 usage balance exhausted\n' > "$_q_raw"
    printf '{"status":"no_verdict","verdict":null,"raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  quota_large_log)
    if [ "$REVIEW_CALLS" -ge 2 ]; then
      _q_head="$(fake_review_head_sha "$@")"
      printf '{"status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_q_head"
      exit 0
    fi
    _q_raw="$(mktemp -t ticket-run-fake-large-XXXXXX.log)"
    head -c 200000 /dev/zero | tr '\0' x > "$_q_raw"
    printf '\nHTTP 402 usage balance exhausted\n' >> "$_q_raw"
    printf '{"status":"no_verdict","verdict":null,"raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  diff_402)
    _q_raw="$(mktemp -t ticket-run-fake-diff-XXXXXX.log)"
    printf '%s\n' '@@ -402,6 +402,7 @@' 'ordinary quota and billing documentation' > "$_q_raw"
    printf '{"status":"no_verdict","verdict":null,"raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  precondition_rc2)
    # dispatch-review precondition failure (rc=2): the rail refuses BEFORE any reviewer
    # runs — status precondition_failed, no verdict, no findings. The ticket must still
    # carry one [intake] step=review line with review_rc=2 (never a silent needs_fix).
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"precondition_failed","verdict":null,"findings":""}\n'
    exit 2 ;;
  no_verdict_then_ship)
    # depth0-E (2): the FIRST call answers no_verdict, the re-send ships. Keyed on the call
    # counter, not on ROUND: the resend override above has already replaced ROUND.
    if [ "$REVIEW_CALLS" -ge 2 ]; then
      # The ship leg echoes the reviewed tip like ship mode does (fail-closed pin).
      _head_sha=""
      _prev=""
      for _a in "$@"; do
        if [ "$_prev" = "--head-sha" ]; then _head_sha="$_a"; fi
        _prev="$_a"
      done
      unset _prev _a
      if [ -f "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" ]; then
        _head_sha="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" 2>/dev/null | tr -d ' \n')"
      fi
      printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head_sha"
      exit 0
    fi
    printf '{"runner":"agy","status":"no_verdict","verdict":null}\n'
    exit 1 ;;
  quota_402)
    # Fleet-Task 01M9ZKE4F65CJRJ83ABDV3AXX4: the FIRST call answers the live incident's
    # shape — status no_verdict, rc=1, and a raw_log carrying HTTP 402 / "usage balance
    # exhausted" — so the caller can classify the failure as quota/billing and swap seats.
    # The raw_log file is real: dispatch-review's own no_verdict carries raw_log, and the
    # classification reads the log the way the ticket describes (靠 raw log 比對).
    _q_raw="$(mktemp -t ticket-run-fake-quota-XXXXXX.log)"
    printf 'grok: HTTP 402 {"error":{"message":"Grok Build usage balance exhausted"}}\n' > "$_q_raw"
    printf '{"runner":"grok","model":"grok-4.7","status":"no_verdict","verdict":null,"error":"exited non-zero (rc=1)","raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  quota_402_twice)
    # Same 402 shape on BOTH calls: the seat-swap cap must hold at one, so the second
    # attempt (the fallback seat) must also fail and the run stays fail-closed.
    _q_raw="$(mktemp -t ticket-run-fake-quota-XXXXXX.log)"
    printf 'grok: HTTP 402 {"error":{"message":"Grok Build usage balance exhausted"}}\n' > "$_q_raw"
    printf '{"runner":"grok","model":"grok-4.7","status":"no_verdict","verdict":null,"error":"exited non-zero (rc=1)","raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  quota_402_then_ship)
    # The FIRST call answers the 402 shape; the fallback re-review ships. Keyed on the
    # call counter, not on ROUND: the quota branch must not consume the same-seat resend.
    if [ "$REVIEW_CALLS" -ge 2 ]; then
      # The ship leg echoes the reviewed tip like ship mode does (fail-closed pin).
      _head_sha=""
      _prev=""
      for _a in "$@"; do
        if [ "$_prev" = "--head-sha" ]; then _head_sha="$_a"; fi
        _prev="$_a"
      done
      unset _prev _a
      if [ -f "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" ]; then
        _head_sha="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" 2>/dev/null | tr -d ' \n')"
      fi
      printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head_sha"
      exit 0
    fi
    _q_raw="$(mktemp -t ticket-run-fake-quota-XXXXXX.log)"
    printf 'grok: HTTP 402 {"error":{"message":"Grok Build usage balance exhausted"}}\n' > "$_q_raw"
    printf '{"runner":"grok","model":"grok-4.7","status":"no_verdict","verdict":null,"error":"exited non-zero (rc=1)","raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  stderr_verdict)
    # Poison stderr with a verdict JSON and no trailing newline. stdout is authoritative.
    printf '{"verdict":"FIX-THEN-SHIP"}' >&2
    # The stdout ship echoes the reviewed tip like ship mode does (fail-closed pin).
    _head_sha=""
    _prev=""
    for _a in "$@"; do
      if [ "$_prev" = "--head-sha" ]; then _head_sha="$_a"; fi
      _prev="$_a"
    done
    unset _prev _a
    if [ -f "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" ]; then
      _head_sha="$(cat "$TICKET_RUN_FAKE_MODE_DIR/review-head-sha" 2>/dev/null | tr -d ' \n')"
    fi
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head_sha"
    exit 0 ;;
esac
EOF

cat > "$FAKE_SUITES" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
const { execSync } = require('child_process');
fs.appendFileSync(process.env.TICKET_RUN_FAKE_ARGS_FILE, process.argv.slice(2).join('\n') + '\n');
let show = 'ERR';
try { show = execSync('git branch --show-current', { encoding: 'utf8' }).trim(); } catch (e) {}
fs.appendFileSync(process.env.TICKET_RUN_FAKE_ARGS_FILE, 'SHOW_CURRENT=' + show + '\n');
let head = 'ERR';
try { head = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(); } catch (e) {}
fs.appendFileSync(process.env.TICKET_RUN_FAKE_ARGS_FILE, 'SHOW_HEAD=' + head + '\n');
const mode = fs.readFileSync(process.env.TICKET_RUN_FAKE_MODE_DIR + '/suites', 'utf8').trim() || 'pass';
if (mode === 'fail') {
  // The affected-suites contract lines the known-red deduction reads: two red suites.
  process.stdout.write('FAIL old problem\nrc=1 hooks/tests/base-red.test.sh\n');
  process.stdout.write('FAIL other problem\nrc=1 hooks/tests/other-red.test.sh\n');
  process.stdout.write('summary: 2 run, 2 failed\n');
}
if (mode === 'extra_fail') {
  process.stdout.write('FAIL old problem\nFAIL new problem\nrc=1 hooks/tests/base-red.test.sh\nsummary: 1 run, 1 failed\n');
}
if (mode === 'timeout_with_red') {
  // A timeout/signal kill shape: ONE named red (which the known-red list may absorb)
  // and then the outer timeout cuts the run — exit 124, NO summary line (the run never
  // finished, so nothing accounts for the suites that never ran).
  process.stdout.write('rc=1 hooks/tests/base-red.test.sh\n');
  process.stdout.write('timeout: hooks/tests/hanging.test.sh 300s\n');
  process.exit(124);
}
process.exit(mode === 'fail' || mode === 'extra_fail' ? 1 : 0);
EOF

# Fake pins-json for the --live readback. Prints the TSV named by $MODE_DIR/pins-tsv,
# or fails when that file says "fail" (a broken readback must fail closed, not pass).
FAKE_PINS_JSON="$TEST_TMP/fake-pins-json.sh"
cat > "$FAKE_PINS_JSON" <<'EOF'
#!/usr/bin/env bash
MODE="$(cat "$TICKET_RUN_FAKE_MODE_DIR/pins-tsv" 2>/dev/null || echo default)"
case "$MODE" in
  fail)
    printf 'fake pins-json: boom\n' >&2
    exit 1 ;;
  *)
    cat "$TICKET_RUN_FAKE_MODE_DIR/$MODE" ;;
esac
EOF

chmod +x "$FAKE_HETERO" "$FAKE_REVIEW" "$FAKE_SUITES" "$FAKE_PINS_JSON"

# ---- fixtures ----
# make_repo <label>: bare remote + clone, develop pushed, feat/ticket one commit ahead,
# clone left on develop (the fake implementer checks the branch out and commits there).
make_repo() {
  local label="$1"
  BARE="$TEST_TMP/$label.git"
  WORK="$TEST_TMP/$label"
  git init -q --bare "$BARE"
  git clone -q "$BARE" "$WORK" 2>/dev/null
  git -C "$WORK" checkout -q -b develop
  printf 'base\n' > "$WORK/a.txt"
  mkdir -p "$WORK/hooks/tests"
  printf '%s\n' '#!/usr/bin/env bash' 'echo "FAIL old problem"' 'exit 1' > "$WORK/hooks/tests/base-red.test.sh"
  printf '%s\n' '#!/usr/bin/env bash' 'echo "FAIL other problem"' 'exit 1' > "$WORK/hooks/tests/other-red.test.sh"
  git -C "$WORK" add a.txt hooks/tests
  git -C "$WORK" commit -qm base
  git -C "$WORK" push -q -u origin develop
  git -C "$WORK" checkout -q -b feat/ticket
  printf 'feature\n' > "$WORK/b.txt"
  git -C "$WORK" add b.txt
  git -C "$WORK" commit -qm feature
  FEAT_SHA="$(git -C "$WORK" rev-parse HEAD)"
  git -C "$WORK" checkout -q develop
}

MODE_DIR="$TEST_TMP/modes"
mkdir -p "$MODE_DIR"
# Fake fleet for the [intake] task comments (Q2b): every call lands one line in
# $FAKE_FLEET_LOG. run_ticket resets the log, so each case reads only its own lines.
# D2 (merge 068833c393) made ticket-run's claim gate read `task show --json` BEFORE
# anything starts and exit 4 on a FAILED or malformed-JSON answer (an empty parsed
# revision falls through to the digest-key version instead), so the fake must
# answer that read with a fixture row carrying a revision (same shape as
# refill-adapter-ticket.test.sh's own D2 adaptation). FAKE_FLEET_FAIL=1 fails ONLY
# the write verbs — a dead courier would trip the gate's "task show failed" exit 4
# and mask the failure these cases mean to exercise (comment/progress failures).
FAKE_FLEET="$TEST_TMP/fake-fleet.sh"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'printf '"'"'%s\n'"'"' "$*" >> "$FAKE_FLEET_LOG"' \
  'if [ "$1 $2" = "task show" ]; then printf '"'"'%s\n'"'"' '"'"'{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[]}'"'"'; exit 0; fi' \
  'if [ "${FAKE_FLEET_FAIL:-0}" = 1 ]; then exit 1; fi' \
  'exit 0' \
  > "$FAKE_FLEET"
chmod +x "$FAKE_FLEET"
# Fake resolve-dispatch for the Q2b second-round ladder: answers with the next implementer
# seat after round 1's. Defined once here so EVERY case runs hermetic: ticket-run never
# touches the real resolve-dispatch table in tests. The fake reads --role: the reviewer row
# (reviewer seat, b1319149b6) always answers; FAKE_RESOLVE_EMPTY/FAKE_RESOLVE_IMPL_EMPTY fail
# ONLY the role they name, so a case can starve one lookup without starving the other.
FAKE_RESOLVE="$TEST_TMP/fake-resolve.sh"
cat > "$FAKE_RESOLVE" <<'EOF'
#!/usr/bin/env bash
_role=""
_prev=""
for _a in "$@"; do
  if [ "$_prev" = "--role" ]; then _role="$_a"; fi
  _prev="$_a"
done
if [ "$_role" = implementer ] && [ "${FAKE_RESOLVE_IMPL_EMPTY:-0}" = 1 ]; then exit 1; fi
if [ "$_role" != trio ] && [ "${FAKE_RESOLVE_EMPTY:-0}" = 1 ]; then exit 1; fi
printf '%s\n' "${_role:-none}" >> "$TEST_TMP/resolve-calls.log"
if [ "$_role" = trio ]; then
  printf '%s\n' 'claude-native:claude-fable-5-2 available:true' 'codex:gpt-6.3-astra available:true' 'agy:gemini-4-neon-high available:true'
  exit 0
fi
printf '{"runner":"grok","model":"grok-4.7"}\n'
exit 0
EOF
chmod +x "$FAKE_RESOLVE"
export FAKE_FLEET_LOG="$TEST_TMP/fleet.log"
# The fake resolve-dispatch (single-quoted heredoc) runs inside ticket-run's process tree
# and records its lookup counter under TEST_TMP: TEST_TMP must be in that environment.
export TEST_TMP
run_ticket() { # <repo> <out> [extra args...]
  local repo="$1" out="$2"; shift 2
  # Every case reads only its own lines: reset the fake fleet log, the fake-args rail log
  # and the review-round marker before the run.
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
  (
    cd "${TICKET_RUN_CALLER_DIR:-$repo}" || exit 99
    # The ladder resolves round 2's engine through $TICKET_RUN_RESOLVE_DISPATCH; every case
    # gets the fake (fixtures section) so no run ever touches the real resolve-dispatch
    # table, whose answer would depend on live seat availability.
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" \
    TICKET_RUN_REVIEW="$FAKE_REVIEW" \
    TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
    TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" \
    TICKET_RUN_BRANCH="feat/ticket" \
    TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_OUT="$out" \
    bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$out" --no-push "$@"
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  # Capture BEFORE any further command: $? must be read immediately.
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
  return "$TICKET_RC"
}
fleet_log() { cat "$FAKE_FLEET_LOG" 2>/dev/null; }

jfield() { node -e 'const j=JSON.parse(process.argv[1]);const v=j[process.argv[2]];process.stdout.write(v==null?"":(typeof v==="string"?v:JSON.stringify(v)))' "$1" "$2"; }
step_field() { # <state-json> <step> <field>
  node -e '
    const j = JSON.parse(process.argv[1]);
    const s = (j.steps || []).find((x) => x.step === process.argv[2]);
    const v = s ? s[process.argv[3]] : null;
    process.stdout.write(v == null ? "" : (typeof v === "string" ? v : JSON.stringify(v)));
  ' "$1" "$2" "$3"
}
detail_field() { # <state-json> <field> — JSON null renders as "null", an absent field as "<missing>"
  node -e '
    const j = JSON.parse(process.argv[1]);
    const d = (j && typeof j.detail === "object" && j.detail) ? j.detail : null;
    if (!d || !(process.argv[2] in d)) { process.stdout.write("<missing>"); process.exit(0); }
    const v = d[process.argv[2]];
    process.stdout.write(v === null ? "null" : (typeof v === "string" ? v : JSON.stringify(v)));
  ' "$1" "$2"
}
tfield() { # <state-json> <field: main|local|review> — tokens.<field>; a JSON null renders as "null",
  # an absent tokens object or field as "<missing>" (the two must never be confused).
  node -e '
    const j = JSON.parse(process.argv[1]);
    const t = (j && typeof j.tokens === "object" && j.tokens) ? j.tokens : null;
    if (!t || !(process.argv[2] in t)) { process.stdout.write("<missing>"); process.exit(0); }
    const v = t[process.argv[2]];
    process.stdout.write(v === null ? "null" : (typeof v === "string" ? v : JSON.stringify(v)));
  ' "$1" "$2"
}
# tfkey <key> — reads a tokens.<field> JSON OBJECT from stdin, prints one of its keys as a
# string ("null"/"<missing>" pass through, so a usage-object assertion can never pass by
# accident on a scalar). Piped input: node -e reads program text from argv, not stdin.
tfkey() { # <key: input_tokens|output_tokens>
  node -e '
    let s = ""; process.stdin.on("data", (d) => s += d);
    process.stdin.on("end", () => {
      const t = s.trim();
      if (t === "null") { process.stdout.write("null"); return; }
      if (t === "<missing>") { process.stdout.write("<missing>"); return; }
      let j; try { j = JSON.parse(t); } catch { process.stdout.write("not-object"); return; }
      if (!j || typeof j !== "object") { process.stdout.write("not-object"); return; }
      const v = j[process.argv[1]];
      process.stdout.write(v === undefined ? "<missing>" : String(v));
    });
  ' "$1"
}

