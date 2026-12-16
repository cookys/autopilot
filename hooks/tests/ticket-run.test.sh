#!/usr/bin/env bash
# ticket-run.test.sh — unit tests for scripts/ticket-run.sh.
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

SCRIPT="$REPO_ROOT/scripts/ticket-run.sh"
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
   || [ "$MODE" = timeout_r2_then_commit ] || [ "$MODE" = timeout_both_rounds ]; then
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
# the SAME ticket still holds the ticket lane lock — status lane_busy + holder_pid, exit 0.
case "$MODE" in
  lane_busy_always)
    # The lane never frees: every dispatch answers lane_busy. The run must time out its
    # wait (TICKET_RUN_LANE_BUSY_TIMEOUT, short in the case) and stay terminal impl_failed
    # with the reason naming lane_busy.
    printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\n' "$TICKET_RUN_FLEET"
    exit 0 ;;
  lane_busy_then_committed)
    # First dispatch: lane still held (lane_busy, exit 0). Second: lane freed, commit.
    # The fake counts its OWN impl invocations.
    _lc="$TICKET_RUN_FAKE_MODE_DIR/hetero-lane-calls"
    _n="$(cat "$_lc" 2>/dev/null || echo 0)"
    _n="$((_n + 1))"
    printf '%s' "$_n" > "$_lc"
    if [ "$_n" -eq 1 ]; then
      printf '{"status":"lane_busy","task":"%s","holder_pid":4242}\n' "$TICKET_RUN_FLEET"
      exit 0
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
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS"}\n'
    exit 0 ;;
  ship_usage)
    # Same SHIP-AS-IS verdict, but the result JSON carries a usage object: the state
    # file must copy it verbatim into tokens.review.
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","usage":{"input_tokens":7}}\n'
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
      printf '{"status":"reviewed","verdict":"SHIP-AS-IS"}\n'
      exit 0
    fi
    _q_raw="$(mktemp -t ticket-run-fake-drain-XXXXXX.log)"
    printf 'HTTP 402 usage balance exhausted\n' > "$_q_raw"
    printf '{"status":"no_verdict","verdict":null,"raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  quota_large_log)
    if [ "$REVIEW_CALLS" -ge 2 ]; then
      printf '{"status":"reviewed","verdict":"SHIP-AS-IS"}\n'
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
      printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS"}\n'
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
      printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS"}\n'
      exit 0
    fi
    _q_raw="$(mktemp -t ticket-run-fake-quota-XXXXXX.log)"
    printf 'grok: HTTP 402 {"error":{"message":"Grok Build usage balance exhausted"}}\n' > "$_q_raw"
    printf '{"runner":"grok","model":"grok-4.7","status":"no_verdict","verdict":null,"error":"exited non-zero (rc=1)","raw_log":"%s"}\n' "$_q_raw"
    exit 1 ;;
  stderr_verdict)
    # Poison stderr with a verdict JSON and no trailing newline. stdout is authoritative.
    printf '{"verdict":"FIX-THEN-SHIP"}' >&2
    printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS"}\n'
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
FAKE_FLEET="$TEST_TMP/fake-fleet.sh"
cat > "$FAKE_FLEET" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "${FAKE_FLEET_FAIL:-0}" = 1 ]; then exit 1; fi
exit 0
EOF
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

# ---- 1. usage errors ----
bash "$SCRIPT" >/dev/null 2>&1
assert_eq "2" "$?" "no args exits 2"

bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$SHORT_ID" --branch feat/ticket --repo-root "$TEST_TMP" >/dev/null 2>&1
assert_eq "2" "$?" "25-char fleet-task exits 2"

bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket >/dev/null 2>&1
assert_eq "2" "$?" "missing --repo-root exits 2"

bash "$SCRIPT" --fleet-task "$FLEET_ID" --branch feat/ticket --repo-root "$TEST_TMP" >/dev/null 2>&1
assert_eq "2" "$?" "missing --brief exits 2"

bash "$SCRIPT" --brief "$BRIEF" --fleet-task "not-a-ulid-at-all-xx" --branch feat/ticket --repo-root "$TEST_TMP" >/dev/null 2>&1
assert_eq "2" "$?" "non-ULID fleet-task exits 2"

# ---- 2. merged ----
make_repo merged
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-merged.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "merged exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged"
assert_eq "$FLEET_ID" "$(jfield "$TICKET_OUT" task)" "state records the fleet task"
assert_eq "4" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.steps.length))' "$TICKET_OUT")" "four step records (impl/review/tests/merge)"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl status)" "impl step ok"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "review step ok"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "tests step ok"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "merge step ok"
MERGE_SHA="$(jfield "$TICKET_OUT" merge_sha)"
assert_neq "" "$MERGE_SHA" "merge_sha present"
# S8: the merged terminal parks the ticket on the typed release wait through the stage event
# (scripts/lib/stage-event.js), so the rollout readback has something to act on.
assert_contains "$(fleet_log)" "task update $FLEET_ID [stage:merged] $MERGE_SHA" "merged writes the stage line"
assert_contains "$(fleet_log)" "task progress $FLEET_ID waiting --waiting-on release:" "merged writes the typed release wait"
assert_contains "$(fleet_log)" "@${MERGE_SHA:0:10}" "release wait names repo at the first 10 sha chars"
assert_contains "$(fleet_log)" "換版上線後在原單讀回交件 by $(node -e 'process.stdout.write(new Date(Date.now()+24*60*60*1000).toISOString().slice(0,10))')" "merged next step carries the readback date (UTC tomorrow)"
# the merge commit exists, has two parents, and carries the QC-Verdict + Fleet-Task lines
assert_eq "2" "$(git -C "$WORK" rev-list --parents -n 1 "$MERGE_SHA" | wc -w | awk '{print $1-1}')" "merge commit has two parents"
MERGE_MSG="$(git -C "$WORK" log -1 --format=%B "$MERGE_SHA")"
assert_contains "$MERGE_MSG" "QC-Verdict: PASS (reviewer agy gemini-4-neon-high," "merge message carries QC-Verdict with the reviewer seat (reviewer <runner> <model>, <date>)"
assert_contains "$MERGE_MSG" "Fleet-Task: $FLEET_ID" "merge message carries Fleet-Task trailer"
assert_contains "$MERGE_MSG" "Merge feat/ticket" "merge message has a title line"
# the state file on disk matches stdout
assert_eq "merged" "$(jfield "$(cat "$STATE")" terminal)" "--out file holds the same terminal state"
# the fake rails saw the flags we promised them (captured right after the run; later
# cases overwrite the file, so read it here)
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS" "--fleet-task" "impl rail received --fleet-task"
assert_contains "$FAKE_ARGS" "--no-campaign" "impl rail received --no-campaign"
assert_contains "$FAKE_ARGS" "--timeout 25m" "review rail gets a per-runner timeout under the outer cap"
assert_contains "$FAKE_ARGS" "--prompt-file" "impl rail received --prompt-file"
assert_contains "$FAKE_ARGS" "--repo-root" "impl rail received --repo-root"
# every step record carries the six contract fields
FIELDS_OK="$(node -e '
  const j = JSON.parse(process.argv[1]);
  const need = ["step","status","sha","log","started_at","ended_at"];
  const ok = (j.steps || []).every((s) => need.every((k) => k in s));
  process.stdout.write(ok ? "yes" : "no");
' "$TICKET_OUT")"
assert_eq "yes" "$FIELDS_OK" "every step record has step/status/sha/log/started_at/ended_at"
# the tokens object is on every write_state, not only the terminal one
assert_eq "null" "$(tfield "$(cat "$STATE")" main)" "tokens.main is null on the terminal write"

# ---- 2b. tokens: rail usage objects are copied verbatim into the state file ----
# The fake hetero result carries "usage":{"input_tokens":5,"output_tokens":2}; the fake
# review carries "usage":{"input_tokens":7}. tokens.local / tokens.review must hold the
# objects as-is; tokens.main stays null (the main line makes no model call here).
make_repo tokens_usage
printf 'committed_usage\n' > "$MODE_DIR/hetero"
printf 'ship_usage\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-tokens-usage.json"
SNAP="$TEST_TMP/out-during-review-tokens.json"
export TICKET_RUN_OUT_SNAPSHOT="$SNAP"
run_ticket "$WORK" "$STATE"
unset TICKET_RUN_OUT_SNAPSHOT
assert_eq "$TICKET_RC" "0" "tokens-usage run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "tokens-usage run merges"
assert_eq "5" "$(tfield "$TICKET_OUT" local | tfkey input_tokens)" "tokens.local copies the impl usage object (input_tokens 5)"
assert_eq "2" "$(tfield "$TICKET_OUT" local | tfkey output_tokens)" "tokens.local keeps output_tokens 2"
assert_eq "7" "$(tfield "$TICKET_OUT" review | tfkey input_tokens)" "tokens.review copies the review usage object (input_tokens 7)"
assert_eq "null" "$(tfield "$TICKET_OUT" main)" "tokens.main is null on the terminal write"
# --out on disk carries the same tokens as stdout
assert_eq "5" "$(tfield "$(cat "$STATE")" local | tfkey input_tokens)" "--out file tokens.local carries the impl usage"
assert_eq "7" "$(tfield "$(cat "$STATE")" review | tfkey input_tokens)" "--out file tokens.review carries the review usage"
# mid-run write (record_step "impl" flushes while review is still running): tokens.local
# is already filled, tokens.review and tokens.main are still null.
assert_file_exists "$SNAP" "review stub copied --out while review was running (tokens case)"
assert_eq "5" "$(tfield "$(cat "$SNAP")" local | tfkey input_tokens)" "mid-run --out already carries tokens.local"
assert_eq "null" "$(tfield "$(cat "$SNAP")" review)" "mid-run --out tokens.review is still null"
assert_eq "null" "$(tfield "$(cat "$SNAP")" main)" "mid-run --out tokens.main is null"

# ---- 2c. tokens: usage absent from both rails leaves both fields null (negative control) ----
# The default fakes emit no "usage" key at all: tokens.local and tokens.review must be
# JSON null (not 0, not absent), tokens.main null.
make_repo tokens_absent
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-tokens-absent.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "tokens-absent run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "tokens-absent run merges"
assert_eq "null" "$(tfield "$TICKET_OUT" local)" "missing usage leaves tokens.local null (not 0)"
assert_eq "null" "$(tfield "$TICKET_OUT" review)" "missing usage leaves tokens.review null (not 0)"
assert_eq "null" "$(tfield "$TICKET_OUT" main)" "tokens.main is null on the terminal write"
assert_eq "null" "$(tfield "$(cat "$STATE")" local)" "--out file tokens.local null without usage"
assert_eq "null" "$(tfield "$(cat "$STATE")" review)" "--out file tokens.review null without usage"

# ---- 3. impl_failed (dirty tree: status not committed) ----
make_repo comment_failure
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
export FAKE_FLEET_FAIL=1
run_ticket "$WORK" "$TEST_TMP/state-comment-failure.json"
unset FAKE_FLEET_FAIL
assert_eq "$TICKET_RC" "0" "failed comments do not stop the run"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "failed comments still merge"
assert_contains "$TICKET_ERR" "ticket-run: [intake] comment failed (" "failed comment emits stderr diagnostic"

make_repo impl_failed
printf 'dirty\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-impl-failed.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "impl_failed exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "terminal impl_failed"
assert_eq "skipped" "$(step_field "$TICKET_OUT" review status)" "review skipped after impl_failed"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped after impl_failed"
# negative control: committed WITHOUT tip_verify pass must also fail closed
make_repo impl_no_tip
printf 'no_tip_verify\n' > "$MODE_DIR/hetero"
run_ticket "$WORK" "$TEST_TMP/state-no-tip.json"
assert_eq "$TICKET_RC" "1" "tip_verify missing exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "tip_verify not pass -> impl_failed"

# ---- 3b. impl_failed detail names the commit and the worktree ----
# The implementer committed but the verify gate failed: the operator has to know
# where the commit lives to salvage the work by hand.
make_repo impl_detail
printf 'verify_failed\n' > "$MODE_DIR/hetero"
STATE="$TEST_TMP/state-impl-detail.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "verify_failed exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "verify_failed -> impl_failed"
assert_eq "3" "$(detail_field "$TICKET_OUT" impl_rc)" "detail keeps the impl rc"
assert_eq "verify_failed" "$(detail_field "$TICKET_OUT" impl_status)" "detail keeps the impl status"
assert_eq "fail" "$(detail_field "$TICKET_OUT" tip_verify)" "detail keeps the tip_verify status"
SHA40="$(node -e 'process.stdout.write("a".repeat(40))')"
assert_eq "$SHA40" "$(detail_field "$TICKET_OUT" commit)" "detail.commit names the implementer's commit"
assert_eq "/x/wt" "$(detail_field "$TICKET_OUT" worktree)" "detail.worktree names the implementer's worktree"
# the same detail lands in the --out file on disk, not only on stdout
assert_eq "$SHA40" "$(detail_field "$(cat "$STATE")" commit)" "--out file carries detail.commit"
assert_eq "/x/wt" "$(detail_field "$(cat "$STATE")" worktree)" "--out file carries detail.worktree"
# negative control: no commit field in the rail JSON -> detail.commit is null, not ""
make_repo impl_detail_no_commit
printf 'verify_failed_no_commit\n' > "$MODE_DIR/hetero"
run_ticket "$WORK" "$TEST_TMP/state-impl-detail-no-commit.json"
assert_eq "$TICKET_RC" "1" "verify_failed without a commit field exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "verify_failed without a commit field -> impl_failed"
assert_eq "null" "$(detail_field "$TICKET_OUT" commit)" "missing commit field -> detail.commit is null"
assert_eq "/x/wt" "$(detail_field "$TICKET_OUT" worktree)" "worktree is still reported when commit is missing"

# ---- 4. needs_fix (Q2b: round 1 needs_fix starts the ladder; with review still fixing
#      in round 2 — no review_r2 override — the run ends escalated, never merged) ----
make_repo needs_fix
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-needs-fix.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "3" "needs_fix-with-findings escalates when round 2 also fails"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "terminal escalated (round 2 still short)"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl status)" "impl ok before the ladder"
assert_eq "needs_fix" "$(step_field "$TICKET_OUT" review status)" "round-1 review needs_fix"
assert_eq "skipped" "$(step_field "$TICKET_OUT" tests status)" "tests skipped after escalation"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped after escalation"
RLOG="$(step_field "$TICKET_OUT" review log)"
assert_contains "$(cat "$RLOG" 2>/dev/null)" "\"status\":\"reviewed\"" "review step log keeps the rail stdout (verdict line)"
REVIEW_LOG_FIELD="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.review_log)||"")' "$TICKET_OUT")"
assert_file_exists "$REVIEW_LOG_FIELD" "escalated attaches the review record path"
# the ladder ran: implementer dispatched exactly twice, review twice, handin says why
IMPL_CALLS_NF="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS_NF:-0}" "ladder dispatched the implementer exactly twice"
assert_contains "$(fleet_log)" "step=handin" "escalation writes a handin comment"
assert_contains "$(fleet_log)" "退回重寫 brief 或換引擎" "the escalated handin line carries the rewrite/switch note"
# negative control: no_verdict (fail-closed) is also needs_fix, never SHIP-AS-IS
printf 'no_verdict\n' > "$MODE_DIR/review"
run_ticket "$WORK" "$TEST_TMP/state-no-verdict.json"
assert_eq "$TICKET_RC" "1" "no_verdict exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "no_verdict -> needs_fix (fail closed)"
# Q2b: a findings-less FIX-THEN-SHIP has nothing to hand back — the ladder cannot run,
# so this stays terminal needs_fix (never a third dispatch, never escalated).
printf 'fix_nofindings\n' > "$MODE_DIR/review"
run_ticket "$WORK" "$TEST_TMP/state-fix-nofindings.json"
assert_eq "$TICKET_RC" "1" "fix_nofindings exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "fix without findings stays needs_fix (ladder cannot run)"
HETERO_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${HETERO_CALLS:-0}" "fix without findings dispatches the implementer exactly once"
rm -f "$TEST_TMP/fake-args.txt"

# Findings exist, but no different implementer seat is available: escalate immediately.
# The reviewer seat must STILL resolve for this case to reach the ladder: FAKE_RESOLVE answers
# --role reviewer normally and only the implementer lookup fails (FAKE_RESOLVE_IMPL_EMPTY).
make_repo no_next_engine
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
export FAKE_RESOLVE_IMPL_EMPTY=1
run_ticket "$WORK" "$TEST_TMP/state-no-next-engine.json"
unset FAKE_RESOLVE_IMPL_EMPTY
assert_eq "$TICKET_RC" "3" "missing next engine exits 3"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "findings without next engine escalate"
assert_eq "no next implementer engine from resolve-dispatch" "$(detail_field "$TICKET_OUT" reason)" "escalation records the missing engine"
assert_eq "1" "$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt")" "missing next engine dispatches only once"
assert_contains "$(fleet_log)" "step=handin" "missing next engine reports handin"

# ---- 4b. Q2b second-round ladder: round 1 needs_fix -> re-dispatch on the next engine ----
make_repo ladder
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"          # round 1: FIX-THEN-SHIP with findings
printf 'ship\n' > "$MODE_DIR/review_r2"      # round 2: SHIP-AS-IS -> proceeds to merge
printf 'pass\n' > "$MODE_DIR/suites"
# $FAKE_RESOLVE (fixtures section) answers with the next implementer seat after round 1's
# (cc-shim/qwen4-a3b); run_ticket already passes it as TICKET_RUN_RESOLVE_DISPATCH.
: > "$TEST_TMP/fake-args.txt"
: > "$TEST_TMP/fake-args.txt.reuse"
rm -f "$MODE_DIR/review-calls"
: > "$FAKE_FLEET_LOG"
STATE="$TEST_TMP/state-ladder.json"
(
  cd "$WORK" || exit 99
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$STATE" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
LADDER_RC=$?
LADDER_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$LADDER_RC" "0" "ladder run exits 0 (round 2 ships)"
assert_eq "merged" "$(jfield "$LADDER_OUT" terminal)" "ladder run merges after round 2"
assert_eq "2" "$(jfield "$LADDER_OUT" rounds)" "state records rounds=2"
assert_eq "ok" "$(step_field "$LADDER_OUT" impl status)" "round-1 impl ok"
assert_eq "needs_fix" "$(step_field "$LADDER_OUT" review status)" "round-1 review needs_fix"
assert_eq "ok" "$(step_field "$LADDER_OUT" impl_r2 status)" "round-2 impl ok"
assert_eq "ok_r2" "$(step_field "$LADDER_OUT" review_r2 status)" "round-2 review ok"
# the implementer ran exactly twice, and the second time on the next engine
IMPL_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS:-0}" "implementer dispatched exactly twice (two-round cap)"
FAKE_ARGS_LADDER="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS_LADDER" "--runner grok --model grok-4.7" "round 2 runs on the resolved next engine"
assert_eq "1" "$(sed -n '2p' "$TEST_TMP/fake-args.txt.reuse")" "round 2 enables branch reuse"
# the round-2 brief carries the round-1 findings
BRIEF_R2="$(awk '/--prompt-file/ { n++; if (n == 2) { for (i = 1; i < NF; i++) if ($i == "--prompt-file") { print $(i+1); exit } } }' "$TEST_TMP/fake-args.txt")"
assert_file_exists "$BRIEF_R2" "the second dispatch received an existing brief"
assert_contains "$(cat "$BRIEF_R2" 2>/dev/null)" "## findings (round 1) — fix these" "round-2 brief carries the findings header"
assert_contains "$(cat "$BRIEF_R2" 2>/dev/null)" "missing edge case in the parser" "round-2 brief carries the round-1 findings text"
# [intake] lines: review (twice), gate, merge, handin — every step of the ladder
FLEET_LOG="$(fleet_log)"
assert_contains "$FLEET_LOG" "task comment $FLEET_ID [intake] step=review" "ladder writes a review comment"
REVIEW_COMMENTS="$(printf '%s\n' "$FLEET_LOG" | grep -c -- 'step=review ' || true)"
assert_eq "2" "${REVIEW_COMMENTS:-0}" "ladder writes one review comment per round"
assert_contains "$FLEET_LOG" "step=gate" "ladder writes a gate comment"
assert_contains "$FLEET_LOG" "step=merge" "ladder writes a merge comment"
assert_contains "$FLEET_LOG" "step=handin" "ladder writes a handin comment"
assert_contains "$FLEET_LOG" "next=finish-triage" "the merged handin line names finish-triage as next"
# the fixed grammar: every [intake] line carries all twelve fields in order. The fake fleet
# logs "task comment <id> <line>"; strip that prefix before matching the line grammar.
GRAMMAR_OK="$(printf '%s\n' "$FLEET_LOG" | grep -- '\[intake\] ' | node -e '
  let s = ""; process.stdin.on("data", (d) => s += d);
  process.stdin.on("end", () => {
    const lines = s.split("\n").filter(Boolean);
    const re = /^\[intake\] step=(review|gate|merge|live|readback|handin) task=\S+ branch=\S+ head=\S+ hot=[01] review=\S+ gate_run=\S+ load=\S+ train=\S+ readback=\S+ next=\S+( .+)?$/;
    const bad = lines.filter((l) => {
      const m = l.match(/^task comment \S+ (.*)$/);
      return m ? !re.test(m[1]) : true;
    });
    process.stdout.write(bad.length === 0 && lines.length > 0 ? "yes" : "no:" + bad.join("|"));
  });
' "$FLEET_LOG")"
assert_eq "yes" "$GRAMMAR_OK" "every [intake] line matches the plan §4 grammar"

# ---- 4c. Q2b two-round cap negative control: round 2 also fails -> escalated, no third dispatch ----
make_repo ladder2
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'fix\n' > "$MODE_DIR/review_r2"       # round 2 still FIX-THEN-SHIP
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
STATE="$TEST_TMP/state-ladder2.json"
(
  cd "$WORK" || exit 99
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$STATE" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
LADDER2_RC=$?
LADDER2_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$LADDER2_RC" "3" "escalated exits 3"
assert_eq "escalated" "$(jfield "$LADDER2_OUT" terminal)" "terminal escalated after two rounds"
assert_eq "2" "$(jfield "$LADDER2_OUT" rounds)" "state records rounds=2"
assert_eq "needs_fix_r2" "$(step_field "$LADDER2_OUT" review_r2 status)" "round-2 review needs_fix_r2"
# THE cap: exactly two implementer dispatches, never a third
IMPL_CALLS2="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS2:-0}" "two-round cap: implementer dispatched exactly twice"
# the escalated handin line says 退回重寫 brief 或換引擎
FLEET_LOG2="$(fleet_log)"
assert_contains "$FLEET_LOG2" "step=handin" "escalated writes a handin comment"
assert_contains "$FLEET_LOG2" "退回重寫 brief 或換引擎" "the escalated handin line carries the rewrite/switch note"

# ---- 4d. negative control: removing the cap dispatches a third time (mutant is RED) ----
# Mutate the script: MAX_ROUNDS=3 — the two-round bound lifted. With review still answering
# fix, the mutant must dispatch the implementer a THIRD time; the real script refuses to.
# If the mutation did not apply, this control proves nothing.
MUT_DIR="$TEST_TMP/mutant-scripts"; mkdir -p "$MUT_DIR"
sed 's|^MAX_ROUNDS=2$|MAX_ROUNDS=3|' "$SCRIPT" > "$MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_DIR/ticket-run.sh"; then
  fail "case4d: mutant identical to the real script (cap anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_DIR/lib"
  : > "$TEST_TMP/fake-args.txt"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$WORK" || exit 99
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mutant.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run.out" 2>/dev/null
  MUT_RC=$?
  IMPL_CALLS_MUT="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
  # Cap removed: the mutant dispatches a THIRD time (exactly three — round 3 is the last
  # bound now, so it escalates after round 3). What matters: the REAL script stopped at two.
  assert_eq "3" "${IMPL_CALLS_MUT:-0}" "case4d: GREEN — cap removed, mutant dispatches a third time"
  assert_eq "escalated" "$(jfield "$(cat "$TEST_TMP/ticket-run.out" 2>/dev/null)" terminal)" "case4d: mutant escalates after the (now three-round) cap"
  assert_eq "2" "${IMPL_CALLS2:-0}" "case4d: the real script still stopped at exactly two dispatches"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 4e. depth0-E (1): impl status=no_op -> one line on the task, re-dispatch on terra ----
make_repo noop_retry
printf 'no_op_then_committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
STATE="$TEST_TMP/state-noop-retry.json"
run_ticket "$WORK" "$STATE" --impl-runner cc-shim --impl-model qwen4-a3b
NOOP_RC=$?
assert_eq "0" "$NOOP_RC" "no_op re-dispatch that commits merges (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the no_op re-dispatch"
# the implementer ran exactly twice: the no_op seat, then the terra partner
IMPL_CALLS_NOOP="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS_NOOP:-0}" "no_op re-dispatched the implementer exactly twice"
FAKE_ARGS_NOOP="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS_NOOP" "--runner codex --model gpt-6.1-terra" "the re-dispatch ran on the terra seat"
# one line on the task naming the rail's own no_op_kind, verbatim
assert_contains "$(fleet_log)" "no_op kind=already_equivalent" "the no_op line carries the rail's no_op_kind"
assert_contains "$(fleet_log)" "換引擎重派一次" "the no_op line says the engine was switched and re-dispatched"
# the re-dispatch reuses the branch (the no_op run may have created it)
assert_eq "1" "$(sed -n '2p' "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null)" "the no_op re-dispatch enables branch reuse"
# the step record keeps both dispatches. The no_op round exits 1 (the rail's own code for
# "not a failure, just nothing to do"), so the round is recorded as rc=1, never impl_failed.
assert_eq "rc=1" "$(step_field "$TICKET_OUT" impl status)" "the no_op round is recorded, not hidden"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl_noop_retry status)" "the re-dispatch round is recorded as ok"

# ---- 4f. depth0-E (1) negative control: a SECOND no_op stays terminal (cap is one) ----
make_repo noop_cap
printf 'no_op_twice\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
run_ticket "$WORK" "$TEST_TMP/state-noop-cap.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "1" "$TICKET_RC" "a second no_op exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "a second no_op stays terminal impl_failed"
IMPL_CALLS_NOOP2="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS_NOOP2:-0}" "the no_op cap is one: exactly two dispatches, never a third"
# the kind is recorded even when unclassified
assert_contains "$(fleet_log)" "no_op kind=unclassified" "an unclassified no_op still writes its kind line"

# ---- 4g. depth0-E (1): the no_op kind is the rail's, never re-classified here ----
make_repo noop_refused
printf 'no_op_refused\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
run_ticket "$WORK" "$TEST_TMP/state-noop-refused.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_contains "$(fleet_log)" "no_op kind=refused" "the refused kind reaches the ticket verbatim"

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
printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS"}\n'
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

# ---- 5. red ----
make_repo red
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-red.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "red exits 1"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "terminal red"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "review ok before red"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped after red"
# the suites fake ran inside the repo on the right base
SUITES_ARGS="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.tests_log)||"")' "$TICKET_OUT")"
assert_file_exists "$SUITES_ARGS" "red attaches the tests log path"

# ---- 6. dry_run ----
make_repo dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-dry.json"
BEFORE_FEAT="$(git -C "$WORK" rev-parse feat/ticket)"
BEFORE_DEVELOP="$(git -C "$WORK" rev-parse develop)"
run_ticket "$WORK" "$STATE" --dry-run
assert_eq "$TICKET_RC" "0" "dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "terminal dry_run"
# nothing executed: branch tips and fake-mode reads untouched
assert_eq "$BEFORE_FEAT" "$(git -C "$WORK" rev-parse feat/ticket)" "dry-run did not move feat/ticket"
assert_eq "$BEFORE_DEVELOP" "$(git -C "$WORK" rev-parse develop)" "dry-run did not move develop"
assert_file_absent "$WORK/impl.txt" "dry-run ran no implementer"
assert_contains "$TICKET_OUT" '"dry_run"' "state json says dry_run"

# ---- 7. suites run at the $BRANCH tip in the run worktree (lev-trgap2 gap 3) ----
make_repo suites_branch
printf 'committed_on_develop\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-suites-branch.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "checkout-before-suites exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "checkout-before-suites still merges"
# The stub records where it actually ran: a detached worktree at the branch tip, so the
# branch name is empty but HEAD == the branch tip. Repo-root stays on develop (the
# checkout it used to need is gone).
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt")"
assert_contains "$FAKE_ARGS" "SHOW_HEAD=$(git -C "$WORK" rev-parse feat/ticket)" "suites ran at the branch tip in the run worktree"
# The suites script lives in the plugin checkout, not in --repo-root: without --root it
# diffs the plugin checkout and selects nothing (01M9KDZ5R4 merged after "selected 0 of 1355").
assert_contains "$FAKE_ARGS" "--root
" "suites get an explicit --root (the run worktree)"
assert_eq "develop" "$(git -C "$WORK" branch --show-current)" "repo-root was never checked out — it still sits on develop"
TESTS_LOG_PATH="$(step_field "$TICKET_OUT" tests log)"
assert_file_exists "$TESTS_LOG_PATH" "tests step records its log"
assert_eq "0" "$(git -C "$WORK" worktree list --porcelain 2>/dev/null | grep -c "ticket-run-wt" || true)" "the run worktree is removed on exit"

# ---- 7b. a pretty-printed (multi-line) rail result is still read (01M9KVHA1C misread it as impl_failed) ----
make_repo pretty_json
printf 'committed_pretty\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-pretty.json"
run_ticket "$WORK" "$STATE"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "multi-line rail JSON is parsed, run merges"

# ---- 7c. lev-trgap2 gap 1 (01M9YRR4CV): a committed dispatch whose result JSON never
# reached stdout is still read from the log — not judged impl_failed on an empty capture.
# The fake commits for real but prints the rail JSON to stderr only (stdout empty).
make_repo stderr_json
printf 'committed_stderr_only\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-stderr-json.json"
run_ticket "$WORK" "$STATE"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "a committed dispatch with empty stdout still merges (log fallback)"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl status)" "impl step is ok when the log carries the result JSON"
IMPL_LOG_PATH="$(step_field "$TICKET_OUT" impl log)"
assert_file_exists "$IMPL_LOG_PATH" "impl step records its log"
assert_contains "$(cat "$IMPL_LOG_PATH" 2>/dev/null)" '"status":"committed"' "the impl log carries the rail result the gate read"

# ---- 7d. lev-trgap2 gap 3 (01M9YRR4CV): an untracked file at repo-root that the branch
# ALSO carries no longer kills the run. RED pre-fix: `git checkout feat/ticket` at
# repo-root fails (checkout_rc=1, terminal red) because the untracked b.txt would be
# overwritten by the branch's tracked b.txt. Post-fix the suites and the merge run in a
# detached run worktree; repo-root is never checked out and the untracked file stays.
make_repo wt_clash
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
# The branch already carries b.txt (make_repo commits it on feat/ticket); repo-root sits
# on develop, where an untracked b.txt collides with the checkout.
printf 'untracked operator file\n' > "$WORK/b.txt"
STATE="$TEST_TMP/state-wt-clash.json"
run_ticket "$WORK" "$STATE" --from-branch feat/ticket
assert_eq "$TICKET_RC" "0" "wt-clash: the run exits 0 despite the repo-root collision"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "wt-clash: terminal merged — the checkout never ran at repo-root"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "wt-clash: tests step ok in the run worktree"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "wt-clash: merge step ok"
assert_eq "untracked operator file" "$(cat "$WORK/b.txt" 2>/dev/null)" "wt-clash: the repo-root untracked file is untouched"
assert_eq "develop" "$(git -C "$WORK" branch --show-current)" "wt-clash: repo-root still sits on develop"
assert_contains "$(git -C "$WORK" log --format=%s develop | head -1)" "Merge feat/ticket" "wt-clash: the merge landed on develop"

# Filesystem failures in the fast-root fallback and collision backup stay nonfatal.
make_repo fs_fallback
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$TEST_TMP/fast-fallback" "$TEST_TMP/fs-fake-bin"
printf 'not a directory\n' > "$TEST_TMP/fast-fallback/tmp"
printf 'operator file\n' > "$WORK/b.txt"
FS_REAL_MKDIR="$(command -v mkdir)"
cat > "$TEST_TMP/fs-fake-bin/mkdir" <<EOF
#!/usr/bin/env bash
case "\$*" in *ticket-run-develop-backup-*/files/*) exit 1 ;; esac
exec "$FS_REAL_MKDIR" "\$@"
EOF
chmod +x "$TEST_TMP/fs-fake-bin/mkdir"
AUTOPILOT_FAST_ROOT="$TEST_TMP/fast-fallback" PATH="$TEST_TMP/fs-fake-bin:$PATH" \
  run_ticket "$WORK" "$TEST_TMP/state-fs-fallback.json" --from-branch feat/ticket
assert_eq "0" "$TICKET_RC" "filesystem failures do not abort the run"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "fallback and backup failure write terminal state"
assert_eq "operator file" "$(cat "$WORK/b.txt")" "failed backup leaves operator file intact"
assert_contains "$(cat "$(step_field "$TICKET_OUT" merge log)")" "could not back up b.txt" "backup failure is logged"

# A failed worktree listing must never move develop under an existing checkout, and
# must abort BEFORE the push: a listing that fails after origin/develop already moved
# would split-brain the remote against the reported state (terminal merge_failed while
# the remote carries the merge). The run below pushes (--no-push is NOT passed), so the
# $BARE remote is the split-brain witness: its develop must stay at the pre-run sha.
make_repo wt_list_failure
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
WT_LIST_BEFORE="$(git -C "$WORK" rev-parse develop)"
BARE_BEFORE="$(git -C "$BARE" rev-parse develop)"
mkdir -p "$TEST_TMP/wt-list-fake-bin"
WT_LIST_REAL_GIT="$(command -v git)"
cat > "$TEST_TMP/wt-list-fake-bin/git" <<EOF
#!/usr/bin/env bash
case "\$*" in *'worktree list --porcelain'*) exit 1 ;; esac
exec "$WT_LIST_REAL_GIT" "\$@"
EOF
chmod +x "$TEST_TMP/wt-list-fake-bin/git"
(
  cd "$WORK" || exit 99
  PATH="$TEST_TMP/wt-list-fake-bin:$PATH" \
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
  TICKET_RUN_OUT="$TEST_TMP/state-wt-list-failure.json" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wt-list-failure.json" --from-branch feat/ticket
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
TICKET_RC=$?
TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "1" "$TICKET_RC" "worktree detection failure exits nonzero"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "worktree detection failure writes terminal state"
assert_eq "$WT_LIST_BEFORE" "$(git -C "$WORK" rev-parse develop)" "worktree detection failure leaves develop untouched"
assert_eq "$BARE_BEFORE" "$(git -C "$BARE" rev-parse develop)" "worktree detection failure leaves the remote develop untouched (no split-brain: detection runs before the push)"
assert_contains "$(cat "$(step_field "$TICKET_OUT" merge log)")" "worktree detection failed" "worktree detection failure is logged"

# ---- 8. --out already holds step 1 while step 2 (review) is still running ----
make_repo mid_out
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-mid-out.json"
SNAP="$TEST_TMP/out-during-review.json"
export TICKET_RUN_OUT_SNAPSHOT="$SNAP"
run_ticket "$WORK" "$STATE"
unset TICKET_RUN_OUT_SNAPSHOT
assert_eq "$TICKET_RC" "0" "mid-out run exits 0"
assert_file_exists "$SNAP" "review stub copied --out while review was running"
assert_eq "ok" "$(step_field "$(cat "$SNAP")" impl status)" "--out during review already records impl ok"
assert_eq "" "$(step_field "$(cat "$SNAP")" review status)" "--out during review does not yet record review"

# ---- 9. a failing git call still writes the terminal JSON (no silent abort) ----
make_repo git_fail
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-git-fail.json"
run_ticket "$WORK" "$STATE" --base refs/does-not-exist
assert_eq "$TICKET_RC" "1" "unresolvable base exits 1"
assert_file_exists "$STATE" "unresolvable base writes --out JSON"
assert_eq "needs_fix" "$(jfield "$(cat "$STATE")" terminal)" "--out terminal is needs_fix"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "stdout terminal matches --out"
assert_eq "failed" "$(step_field "$TICKET_OUT" review status)" "review step status failed on git error"

# ---- 10. stderr JSON must not override the stdout verdict ----
make_repo stderr_json
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'stderr_verdict\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-stderr-verdict.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "stderr verdict poison still exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "stdout SHIP-AS-IS wins over stderr verdict JSON"
assert_eq "ok" "$(step_field "$(cat "$STATE")" review status)" "--out review step stays ok when stderr carries another verdict"

# ---- 11. review diff is three-dot: commits only on base are not reversed ----
make_repo threedot
# develop gains an unrelated commit the feature branch does not contain.
git -C "$WORK" checkout -q develop
printf 'unrelated\n' > "$WORK/c.txt"
git -C "$WORK" add c.txt
git -C "$WORK" commit -qm 'unrelated on develop'
git -C "$WORK" push -q origin develop
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-threedot.json"
DIFF_SNAP="$TEST_TMP/review-diff.snap"
export TICKET_RUN_DIFF_SNAPSHOT="$DIFF_SNAP"
run_ticket "$WORK" "$STATE"
unset TICKET_RUN_DIFF_SNAPSHOT
assert_eq "$TICKET_RC" "0" "three-dot diff run exits 0"
assert_file_exists "$DIFF_SNAP" "review stub saved the diff file"
assert_contains "$(cat "$DIFF_SNAP")" "impl.txt" "three-dot diff includes the branch change"
assert_not_contains "$(cat "$DIFF_SNAP")" "c.txt" "three-dot diff omits the reverse of a base-only commit"
assert_not_contains "$(cat "$DIFF_SNAP")" "unrelated" "three-dot diff omits base-only file content"

# ---- 12. --live readback: verified when every hangar live row matches by prefix ----
make_repo live_ok
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\tabcdef1234\tmain\t0\t\nhangar-b\thangar live\tabcdef12\tmain\t0\t\n' > "$MODE_DIR/verified"
printf 'verified\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-ok.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "live verified exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal stays merged when live verifies"
assert_eq "verified" "$(step_field "$TICKET_OUT" live status)" "step live verified"
assert_eq "verified" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[]).map((x)=>x.status).join(","))' "$TICKET_OUT")" "top-level live array says verified"
assert_eq "hangar" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.name||"")' "$TICKET_OUT")" "live entry names the host group"
assert_eq "abcdef12" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.sha||"")' "$TICKET_OUT")" "live entry keeps the expected sha"
# the readback ran after merge: the live step is the LAST step record
assert_eq "live" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.steps[j.steps.length-1].step)' "$TICKET_OUT")" "live step runs after merge"
assert_contains "$(fleet_log | grep -- 'step=handin ')" "readback=0 next=finish-triage" "verified handin routes to finish-triage"

# ---- 13. --live readback: one unreadable row fails closed (negative control) ----
make_repo live_unreadable
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\t-\tmain\t0\t\nhangar-b\thangar live\tabcdef12\tmain\t0\t\n' > "$MODE_DIR/unreadable"
printf 'unreadable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-unreadable.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "4" "live not_met exits 4"
assert_eq "live_not_met" "$(jfield "$TICKET_OUT" terminal)" "terminal live_not_met"
assert_eq "not_met" "$(step_field "$TICKET_OUT" live status)" "step live not_met"
assert_eq "unreadable host=hangar-a" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.reason||"")' "$TICKET_OUT")" "live reason names the unreadable host"
LIVE_COMMENTS="$(fleet_log)"
assert_contains "$(printf '%s\n' "$LIVE_COMMENTS" | grep -- 'step=handin ')" "readback=4 next=ticket" "failed live handin routes to ticket"
assert_eq "readback handin" "$(printf '%s\n' "$LIVE_COMMENTS" | sed -n 's/.*step=\(readback\|handin\) .*/\1/p' | paste -sd ' ' -)" "handin follows failed live readback"

# ---- 13b. repeatable --live: two specs, one verified one not (argv parsing + per-name judge) ----
make_repo live_two
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\tabcdef1234\tmain\t0\t\napi-b\tapi live\tdeadbeef\tmain\t0\t\n' > "$MODE_DIR/two"
printf 'two\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-two.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12 --live api=cafe1234
assert_eq "$TICKET_RC" "4" "one of two live specs failing exits 4"
assert_eq "live_not_met" "$(jfield "$TICKET_OUT" terminal)" "terminal live_not_met with two specs"
assert_eq "verified" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[]).find((x)=>x.name==="hangar").status)' "$TICKET_OUT")" "hangar verifies by prefix"
assert_eq "mismatch host=api-b live=deadbeef" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[]).find((x)=>x.name==="api").reason)' "$TICKET_OUT")" "api mismatch names host and live sha"

# ---- 13d. --live with a failed review: the pre-live terminal is kept, live still recorded ----
# Round 1 needs_fix with findings starts the ladder; round 2 (no review_r2 override ->
# still fixing) ends escalated. The point of the case: live_not_met must NOT hide the
# earlier failure — the terminal stays the ladder's, not live's.
make_repo live_needs_fix
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'unreadable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-needs-fix.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "3" "escalated with --live exits 3 (the ladder's terminal, not live's)"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "the earlier failure is not hidden by live_not_met"
assert_eq "not_met" "$(step_field "$TICKET_OUT" live status)" "live step still recorded after escalation"

# ---- 13e. --live readback: not_own_account and non-git rows are not applicable ----
make_repo live_not_applicable
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\t-\tmain\t0\tnot_own_account\nhangar-b\thangar live\t2.1.325\tmain\t0\t\n' > "$MODE_DIR/not_applicable"
printf 'not_applicable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-not-applicable.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "all-not-applicable live exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal stays merged when every row is not applicable"
assert_eq "not_applicable" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.status||"")' "$TICKET_OUT")" "live entry status is not_applicable"
assert_eq "not_applicable rows=2" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.reason||"")' "$TICKET_OUT")" "live reason counts the not-applicable rows"

# ---- 13f. --live readback: judgeable row still judged when not-applicable rows exist ----
make_repo live_na_plus_match
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\t-\tmain\t0\tnot_own_account\nhangar-b\thangar live\t2.1.325\tmain\t0\t\nhangar-c\thangar live\tabcdef1234\tmain\t0\t\n' > "$MODE_DIR/na_plus_match"
printf 'na_plus_match\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-na-plus-match.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "live with one judgeable row exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal stays merged when the judgeable row verifies"
assert_eq "verified" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.status||"")' "$TICKET_OUT")" "the judgeable row still verifies by prefix"

# ---- 13c. --dry-run --live: the readback never runs (pins-json not executed, exit 0) ----
make_repo live_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'unreadable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-dry.json"
run_ticket "$WORK" "$STATE" --dry-run --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "dry-run with --live exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "dry-run with --live stays terminal dry_run"
assert_eq "" "$(step_field "$TICKET_OUT" live status)" "dry-run records no live step"

# ---- 14. --allow-merged is passed through to dispatch-hetero ----
make_repo allow_merged
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-allow-merged.json"
run_ticket "$WORK" "$STATE" --allow-merged
assert_eq "$TICKET_RC" "0" "--allow-merged run still exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "--allow-merged run merges"
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS" "--allow-merged" "impl rail received --allow-merged"

# ---- 15. --from-branch: intake entry skips impl, starts at review ----
# The branch was already delivered (a local implementer's dispatch-hetero run returned
# status committed). The run must NOT dispatch the impl rail, must still review and
# merge, and the state must carry no impl step at all.
make_repo from_branch
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-from-branch.json"
# The branch tip must exist WITHOUT the impl fake committing: pre-commit it by hand.
git -C "$WORK" checkout -q feat/ticket
printf 'pre-committed\n' > "$WORK/pre.txt"
git -C "$WORK" add pre.txt
git -C "$WORK" commit -qm "pre: $FLEET_ID"
git -C "$WORK" checkout -q develop
run_ticket "$WORK" "$STATE" --from-branch feat/ticket
assert_eq "$TICKET_RC" "0" "--from-branch run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "--from-branch run merges"
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_not_contains "$FAKE_ARGS" "--prompt-file" "--from-branch never dispatches the impl rail"
assert_not_contains "$FAKE_ARGS" "--no-campaign" "--from-branch never dispatches the impl rail (no-campaign)"
assert_eq "" "$(step_field "$TICKET_OUT" impl status)" "--from-branch records no impl step"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "--from-branch still reviews"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "--from-branch still runs the gates"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "--from-branch still merges"
# the merge happened: develop moved, and the merge commit exists
assert_contains "$(git -C "$WORK" log --format=%s develop | head -1)" "Merge feat/ticket" "--from-branch merged into develop"
# --from-branch with an impl runner/model is a usage error, not a silent drop
bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
  --repo-root "$WORK" --from-branch feat/ticket --impl-runner local >/dev/null 2>&1
assert_eq "2" "$?" "--from-branch with --impl-runner exits 2"
bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
  --repo-root "$WORK" --from-branch feat/ticket --impl-model some-model >/dev/null 2>&1
assert_eq "2" "$?" "--from-branch with --impl-model exits 2"
# negative control: --from-branch on a branch that does not exist ends needs_fix, not merged
make_repo from_branch_missing
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-from-branch-missing.json"
# run_ticket hardcodes --branch feat/ticket, so invoke the script directly for this case.
(
  cd "$WORK" || exit 99
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/no-such-branch" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/no-such-branch \
    --repo-root "$WORK" --out "$STATE" --no-push --from-branch feat/no-such-branch
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
TICKET_RC=$?
TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$TICKET_RC" "1" "--from-branch on a missing branch exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "--from-branch on a missing branch is needs_fix"
assert_eq "failed" "$(step_field "$TICKET_OUT" review status)" "missing branch surfaces as a failed review step"

# ---- 16. hot path: a branch touching a hot path is never auto-merged ----
# The repo's .autopilot/hot-paths.json lists hub/**; the branch changes hub/x.txt. Review
# and gates pass, but the merge path is refused: exit 5, terminal hot_path, develop unmoved.
# The config is committed on develop AND pushed before the branch is cut: the judgement
# judges against --base, whose default is origin/develop (the remote ref, not the local
# branch), and reads the config from that base ref via git show — never the checked-out
# working tree, so a branch-local or uncommitted config file is not the policy.
make_repo hot_branch
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$WORK/.autopilot"
printf '{"globs":["hub/**"]}\n' > "$WORK/.autopilot/hot-paths.json"
git -C "$WORK" add .autopilot/hot-paths.json
git -C "$WORK" commit -qm "hot config on base: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hub"
printf 'hot change\n' > "$WORK/hub/x.txt"
git -C "$WORK" add hub/x.txt
git -C "$WORK" commit -qm "hot: $FLEET_ID"
git -C "$WORK" checkout -q develop
BEFORE_DEVELOP="$(git -C "$WORK" rev-parse develop)"
STATE="$TEST_TMP/state-hot.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_contains "$(fleet_log | grep -- 'step=readback ')" "hot=1" "hot branch live readback reports hot=1"
assert_eq "$TICKET_RC" "5" "hot branch exits 5"
assert_eq "hot_path" "$(jfield "$TICKET_OUT" terminal)" "terminal hot_path"
assert_eq "$BEFORE_DEVELOP" "$(git -C "$WORK" rev-parse develop)" "hot branch did not move develop"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "hot branch still reviewed ok"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "hot branch still gated ok"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped for a hot branch"
assert_eq "true" "$(jfield "$TICKET_OUT" hot | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).hot?"true":"false"))')" "state records hot=true"
HOT_MATCHED="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.hot&&j.hot.matched||[]).join(","))' "$TICKET_OUT")"
assert_eq "hub/x.txt" "$HOT_MATCHED" "state names the matched hot file"
HOT_LOG_FIELD="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.hot_log)||"")' "$TICKET_OUT")"
assert_file_exists "$HOT_LOG_FIELD" "hot_path attaches the judgement log"
# the same terminal lands in the --out file, not only on stdout
assert_eq "hot_path" "$(jfield "$(cat "$STATE")" terminal)" "--out file carries terminal hot_path"
# negative control (reverse probe): REMOVE the judgement — the same branch would merge.
# With the hot-path lib replaced by a fake that always says hot=false, the run must merge
# (exit 0, develop moved). This proves the exit-5 refusal comes from the judgement, not
# from something else about the fixture.
TICKET_RUN_HOT_PATH_FAKE="$TEST_TMP/fake-hot-path-false.js"
cat > "$TICKET_RUN_HOT_PATH_FAKE" <<'EOF'
#!/usr/bin/env node
process.stdout.write('{"hot":false,"matched":[],"files":[],"config":null,"reason":"fake: judgement disabled"}\n');
EOF
make_repo hot_branch_negctl
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$WORK/.autopilot"
printf '{"globs":["hub/**"]}\n' > "$WORK/.autopilot/hot-paths.json"
git -C "$WORK" add .autopilot/hot-paths.json
git -C "$WORK" commit -qm "hot config on base: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hub"
printf 'hot change\n' > "$WORK/hub/x.txt"
git -C "$WORK" add hub/x.txt
git -C "$WORK" commit -qm "hot negctl: $FLEET_ID"
git -C "$WORK" checkout -q develop
BEFORE_DEVELOP_NEG="$(git -C "$WORK" rev-parse develop)"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_HOT_PATH="$TICKET_RUN_HOT_PATH_FAKE" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-hot-negctl.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
TICKET_RC=$?
TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$TICKET_RC" "0" "negative control: with the judgement disabled the hot-looking branch merges (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "negative control: terminal merged without the judgement"
assert_neq "$BEFORE_DEVELOP_NEG" "$(git -C "$WORK" rev-parse develop)" "negative control: develop moved without the judgement"

# ---- 16b. the judge that runs is a snapshot taken before checkout, not the path itself ----
# ticket-run checks the branch out before judging; when the judge lives in that checkout the
# branch could swap it. The run must execute a copy made at startup, so the judge's own
# path (argv[1]) differs from TICKET_RUN_HOT_PATH.
TICKET_RUN_HOT_PATH_SELF="$TEST_TMP/fake-hot-path-self.js"
cat > "$TICKET_RUN_HOT_PATH_SELF" <<'EOF2'
#!/usr/bin/env node
require('fs').writeFileSync(process.env.JUDGE_PATH_OUT, process.argv[1]);
process.stdout.write('{"hot":false,"matched":[],"files":[],"config":null,"reason":"fake"}\n');
EOF2
make_repo hot_judge_snapshot
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
git -C "$WORK" checkout -q feat/ticket
printf 'x\n' > "$WORK/snap.txt"
git -C "$WORK" add snap.txt
git -C "$WORK" commit -qm "snapshot: $FLEET_ID"
git -C "$WORK" checkout -q develop
rm -f "$TEST_TMP/judge-path.txt"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  JUDGE_PATH_OUT="$TEST_TMP/judge-path.txt" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_HOT_PATH="$TICKET_RUN_HOT_PATH_SELF" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-hot-snapshot.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
JUDGE_RAN="$(cat "$TEST_TMP/judge-path.txt" 2>/dev/null)"
assert_neq "" "$JUDGE_RAN" "judge snapshot: the judge ran"
assert_neq "$TICKET_RUN_HOT_PATH_SELF" "$JUDGE_RAN" "judge snapshot: the judge ran from a startup copy, not the live path"

# ---- 17. hot-path judge failure is terminal hot_judge_failed, exit 3 (fail closed) ----
# An invalid config (globs not a list) makes the judgement exit 3; the run must refuse
# to merge on an unreadable judgement instead of defaulting to "not hot". The invalid
# config is committed on develop and pushed (the base is origin/develop by default): the
# judgement reads the config from the base ref, so a branch-local bad file is not the
# policy — the base's is.
make_repo hot_judge_fail
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$WORK/.autopilot"
printf '{"globs":3}\n' > "$WORK/.autopilot/hot-paths.json"
git -C "$WORK" add .autopilot/hot-paths.json
git -C "$WORK" commit -qm "bad config on base: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
printf 'x\n' > "$WORK/x.txt"
git -C "$WORK" add x.txt
git -C "$WORK" commit -qm "bad config: $FLEET_ID"
git -C "$WORK" checkout -q develop
BEFORE_DEVELOP_JF="$(git -C "$WORK" rev-parse develop)"
STATE="$TEST_TMP/state-hot-judge-fail.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "3" "invalid hot config exits 3"
assert_eq "hot_judge_failed" "$(jfield "$TICKET_OUT" terminal)" "terminal hot_judge_failed"
assert_eq "$BEFORE_DEVELOP_JF" "$(git -C "$WORK" rev-parse develop)" "judge failure did not move develop"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped when the judgement failed"
HOT_LOG_JF="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.hot_log)||"")' "$TICKET_OUT")"
assert_file_exists "$HOT_LOG_JF" "hot_judge_failed attaches the judgement log"
assert_eq "3" "$(detail_field "$TICKET_OUT" hot_rc)" "detail keeps the judge rc"

# ---- 18. no hot-paths config at all: every branch is non-hot and merges (default) ----
make_repo hot_absent
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-hot-absent.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "absent hot config exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "absent hot config merges (all paths non-hot)"
assert_eq "false" "$(jfield "$TICKET_OUT" hot | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).hot?"true":"false"))')" "state records hot=false without a config"
assert_eq "null" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.hot&&j.hot.config===null?"null":"set")' "$TICKET_OUT")" "state records config=null without a config file"

# ---- 18b. delivery receipt: the merged terminal attaches the done_when refs (21) and a
# mutant without the wiring is RED (22). The fake fleet (FLEET_BIN seam) answers `task show`
# from $FAKE_SHOW_JSON: two done_when items — one bare, one already carrying an evidence ref.
# Only the bare one may be attached, with the merge sha, on the merged terminal only. ----
FAKE_SHOW="$TEST_TMP/fake-show.json"
cat > "$FAKE_SHOW" <<EOF
{"task_id":"$FLEET_ID","state":"running","done_when":{"total":2,"checked":0},
 "done_when_items":[{"text":"bare item"},{"text":"has ref","evidence":"aa","evidence_by_assignee":true}]}
EOF
FAKE_FLEET_SHOW="$TEST_TMP/fake-fleet-show.sh"
cat > "$FAKE_FLEET_SHOW" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON"; fi
exit 0
EOF
chmod +x "$FAKE_FLEET_SHOW"
run_ticket_show() { # <repo> <out> — like run_ticket, but FLEET_BIN answers task show
  local repo="$1" out="$2"; shift 2
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$repo" || exit 99
    FLEET_BIN="$FAKE_FLEET_SHOW" \
    FAKE_SHOW_JSON="$FAKE_SHOW" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$out" --no-push "$@"
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
  return "$TICKET_RC"
}

make_repo receipt
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-receipt.json"
run_ticket_show "$WORK" "$STATE"
MERGE_SHA_RECEIPT="$(jfield "$TICKET_OUT" merge_sha)"
assert_eq "$TICKET_RC" "0" "receipt run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "receipt run terminal merged"
assert_contains "$(fleet_log)" "task done-when $FLEET_ID attach 1 $MERGE_SHA_RECEIPT" "merged attaches the bare done_when item with the merge sha"
assert_not_contains "$(fleet_log)" "attach 2" "an item that already has a ref is never attached"
assert_not_contains "$TICKET_ERR" "delivery receipt" "a successful attach prints nothing"

make_repo receipt_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-receipt-dry.json"
run_ticket_show "$WORK" "$STATE" --dry-run
assert_eq "$TICKET_RC" "0" "dry-run receipt exits 0"
assert_not_contains "$(fleet_log)" "done-when" "dry-run attaches nothing"

# ---- 22. negative control: the merged attach is decided by the wiring (mutant is RED) ----
# Mutate the script: finish()'s merged branch no longer calls attach_delivery_receipt. The
# mutant merges fine, and its fleet log must go red on case 21's UNCHANGED acceptance lines
# — the attach call absent for the intended reason. The control asserts the mutant's outcome
# (a normal assertion): with the wiring restored, the acceptance PASSES and these reds
# disappear — the same genuine-red contract as every other case here, without the old shape's
# blind spot (asserting the defective behavior directly stayed green under the mutation).
# If the mutation did not apply, this control proves nothing.
make_repo receipt_mutant
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT_R_DIR="$TEST_TMP/mutant-scripts-r"; mkdir -p "$MUT_R_DIR"
sed 's|^    \[ "\$terminal" = "merged" \] \&\& attach_delivery_receipt "\$STATE_TMP".*$|    : # MUTANT: delivery receipt not wired into the merged terminal|' "$SCRIPT" > "$MUT_R_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_R_DIR/ticket-run.sh"; then
  fail "case22: mutant identical to the real script (merged-branch attach anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_R_DIR/lib"
  cp "$REPO_ROOT/scripts/attach-receipt.js" "$MUT_R_DIR/attach-receipt.js"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET_SHOW" \
    FAKE_SHOW_JSON="$FAKE_SHOW" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_R_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mutant-r.json" --no-push
  ) >"$TEST_TMP/ticket-run-r.out" 2>/dev/null
  MUT_R_RC=$?
  MUT_R_OUT="$(cat "$TEST_TMP/ticket-run-r.out" 2>/dev/null)"
  assert_eq "0" "$MUT_R_RC" "case22: the mutant still merges (exit 0) — the wiring never changed the terminal"
  assert_eq "merged" "$(jfield "$MUT_R_OUT" terminal)" "case22: the mutant terminal stays merged"
  # Case 21's UNCHANGED acceptance, verbatim, against the mutant's own merge sha and fleet log.
  MUT_R_MERGE_SHA="$(jfield "$MUT_R_OUT" merge_sha)"
  assert_not_contains "$(fleet_log)" "task done-when $FLEET_ID attach 1 $MUT_R_MERGE_SHA" \
    "case22: RED (intended) — without the wiring the acceptance's attach line is absent from the fleet log"
  assert_not_contains "$(fleet_log)" "attach 2" \
    "case22: the has-ref guard is untouched — the break is exactly where the wiring was removed"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 19. --from-branch --dry-run: impl line says skipped, nothing executes ----
make_repo from_dry
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-from-dry.json"
run_ticket "$WORK" "$STATE" --from-branch feat/ticket --dry-run
assert_eq "$TICKET_RC" "0" "--from-branch dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "--from-branch dry-run stays terminal dry_run"
assert_contains "$TICKET_ERR" "impl:    skipped" "--from-branch dry-run prints the impl skip line"
assert_not_contains "$TEST_TMP/fake-args.txt" "--prompt-file" "--from-branch dry-run dispatched no impl rail"

# ---- 20. negative control: the merged release wait is decided by the wiring (mutant is RED) ----
# Mutate the script: finish()'s merged branch no longer calls emit_merged_stage_event. The
# mutant merges fine but writes no [stage:merged] and parks no release wait; case 2's four
# assertions go red without it. If the mutation did not apply, this control proves nothing.
make_repo stage_wired
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT4E_DIR="$TEST_TMP/mutant-scripts-4e"; mkdir -p "$MUT4E_DIR"
sed 's|^    \[ "\$terminal" = "merged" \] \&\& emit_merged_stage_event "\$MERGE_SHA"$|    : # MUTANT: stage event not wired into the merged terminal|' "$SCRIPT" > "$MUT4E_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT4E_DIR/ticket-run.sh"; then
  fail "case20: mutant identical to the real script (merged-branch call anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT4E_DIR/lib"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT4E_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mutant-4e.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-4e.out" 2>/dev/null
  MUT4E_RC=$?
  assert_eq "0" "$MUT4E_RC" "case20: the mutant still merges (exit 0) — the wiring never changed the terminal"
  assert_eq "merged" "$(jfield "$(cat "$TEST_TMP/ticket-run-4e.out" 2>/dev/null)" terminal)" "case20: the mutant terminal stays merged"
  assert_not_contains "$(fleet_log)" "task progress $FLEET_ID waiting --waiting-on release:" "case20: RED — mutant writes no typed release wait"
  assert_not_contains "$(fleet_log)" "[stage:merged]" "case20: RED — mutant writes no [stage:merged] line"
  assert_not_contains "$(fleet_log)" "換版上線後在原單讀回交件 by" "case20: RED — mutant carries no readback next step"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 23. Gap 3: --worktree-parent is passed through to dispatch-hetero only when given ----
make_repo wt_parent
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
WT_PARENT="$TEST_TMP/wt-parent-dir"
mkdir -p "$WT_PARENT"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-wt-parent.json" --worktree-parent "$WT_PARENT"
assert_eq "$TICKET_RC" "0" "gap3: --worktree-parent run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "gap3: --worktree-parent run merges"
assert_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--worktree-parent $WT_PARENT" \
  "gap3: the implementer dispatch carries --worktree-parent"
# negative control: WITHOUT the flag the launch args carry no --worktree-parent at all
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-wt-parent-neg.json"
assert_eq "$TICKET_RC" "0" "gap3 negative control: plain run exits 0"
assert_not_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--worktree-parent" \
  "gap3 negative control: no flag => no --worktree-parent in the dispatch args"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 24. Gap 4: round 2 reviews only the delta since round 1's reviewed head ----
make_repo delta_r2
# Round 2 must deliver a CHANGE: `committed` mode writes impl.txt with identical content in
# both rounds, so round 2's git commit finds nothing to commit and the round-2 delta is empty
# (the assertion below would then fail on a fixture artefact, not on the delta logic).
# `changing` mode appends in every round — the fake implementer genuinely changes content.
printf 'changing\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"          # round 1: FIX-THEN-SHIP with findings
printf 'ship\n' > "$MODE_DIR/review_r2"      # round 2: SHIP-AS-IS -> proceeds to merge
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
R2_DIFF_SNAP="$TEST_TMP/review-r2-diff.snap"
R2_PACK_SNAP="$TEST_TMP/review-r2-pack.snap"
rm -f "$R2_DIFF_SNAP" "$R2_PACK_SNAP"
export TICKET_RUN_R2_DIFF_SNAPSHOT="$R2_DIFF_SNAP" TICKET_RUN_R2_PACK_SNAPSHOT="$R2_PACK_SNAP"
(
  cd "$WORK" || exit 99
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-delta-r2.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
DELTA_RC=$?
unset TICKET_RUN_R2_DIFF_SNAPSHOT TICKET_RUN_R2_PACK_SNAPSHOT
DELTA_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$DELTA_RC" "0" "gap4: delta round-2 run exits 0 (ships after the ladder)"
assert_eq "merged" "$(jfield "$DELTA_OUT" terminal)" "gap4: delta round-2 run merges"
assert_file_exists "$R2_DIFF_SNAP" "gap4: round-2 review received a diff file"
# The fake implementer (committed mode) writes impl.txt in BOTH rounds; round 2's delta is
# only what changed since round 1's reviewed head. The whole-branch diff (base...tip) would
# also carry b.txt (the fixture's feature commit); the delta must NOT.
assert_contains "$(cat "$R2_DIFF_SNAP" 2>/dev/null)" "impl.txt" "gap4: round-2 delta covers the round-2 change"
assert_not_contains "$(cat "$R2_DIFF_SNAP" 2>/dev/null)" "b.txt" \
  "gap4: round-2 delta is NOT the whole base...tip (b.txt belongs to the pre-round-1 history)"
# The convention pack rides --pack-file: the cap and the delta-only scope.
assert_file_exists "$R2_PACK_SNAP" "gap4: round-2 review received a convention pack"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "Review-generation cap" "gap4: pack states the cap"
assert_contains "$(cat "$R2_PACK_SNAP" 2>/dev/null)" "ONLY the delta" "gap4: pack states the delta-only scope"
# negative control: round 1 (no pack) carries no --pack-file at all — the ladder case's
# args carry exactly ONE review call with a pack (round 2); a round-1 pack would mean two.
PACK_CALLS="$(grep -c -- '--pack-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${PACK_CALLS:-0}" "gap4 negative control: only the round-2 review carries a pack"
rm -f "$TEST_TMP/fake-args.txt" "$R2_DIFF_SNAP" "$R2_PACK_SNAP"

# ---- 25. b1319149b6: without --review-runner the review call carries the seat resolve-dispatch
# resolved. dispatch-ticket.sh never passes --review-runner, so the empty case IS the live case:
# the ladder resolves the reviewer seat (the same pattern as the round-2 implementer seat) and
# dispatch-review receives --runner/--model — no precondition_failed, no empty runner.
make_repo review_seat
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-review-seat.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "review-seat: run without --review-runner exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "review-seat: run merges"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "agy" "review-seat: review call carries the default agy runner"
assert_contains "$REVIEW_ARG_LINE" "gemini-4-neon-high" "review-seat: review call carries the default neon model"
# Negative control (red when the fix is reverted): mutate the script back to the pre-fix form —
# ONLY the seat-resolution block removed — and run the same no-flags case against the mutant.
# GNU sed cannot anchor a range to the FIRST match (0,/re/ is rejected as a range start), so
# the mutation is two single-command seds: the first marks the FIRST `if [ -z "$REVIEW_RUNNER"
# ]` occurrence (0,/re/s//MARKER/), the second deletes the marked block (/^MARKER$/,/^fi$/d —
# the range ends at the first column-0 `fi`, which only the outer block's close matches since
# the nested fi is indented). The seat guard further down (a second `if [ -z "$REVIEW_RUNNER"
# ]`) must SURVIVE the mutation — it is the block under test. With only the resolution
# removed REVIEW_RUNNER stays empty, the guard fires and the run stops terminal needs_fix
# BEFORE any review dispatch: rc 1, the --out state carries the guard's terminal reason, and
# the fake-args log carries no review call at all. If the mutation does not apply, this
# control proves nothing (cmp guard, same as cases 20/22).
make_repo review_seat_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT_SEAT_DIR="$TEST_TMP/mutant-scripts-seat"; mkdir -p "$MUT_SEAT_DIR"
sed '0,/^if \[ -z "\$REVIEW_RUNNER" \]; then$/s//MARKER/' \
  "$SCRIPT" > "$MUT_SEAT_DIR/ticket-run-marked.sh"
sed '/^MARKER$/,/^fi$/d' \
  "$MUT_SEAT_DIR/ticket-run-marked.sh" > "$MUT_SEAT_DIR/ticket-run.sh"
rm -f "$MUT_SEAT_DIR/ticket-run-marked.sh"
if cmp -s "$SCRIPT" "$MUT_SEAT_DIR/ticket-run.sh"; then
  fail "review-seat negative control: mutant identical to the real script (seat-resolution anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_SEAT_DIR/lib"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_SEAT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-review-seat-mut.json" --no-push
  ) >"$TEST_TMP/ticket-run-seatmut.out" 2>/dev/null
  MUT_SEAT_RC=$?
  assert_eq "$MUT_SEAT_RC" "1" \
    "review-seat negative control: without the resolution the run stops at the seat guard (rc 1), never reaching review"
  assert_eq "needs_fix" "$(jfield "$(cat "$TEST_TMP/state-review-seat-mut.json" 2>/dev/null)" terminal)" \
    "review-seat negative control: the mutant run ends terminal needs_fix at the guard"
  assert_eq "review seat unresolved: resolve-dispatch gave no reviewer runner/model" \
    "$(detail_field "$(cat "$TEST_TMP/state-review-seat-mut.json" 2>/dev/null)" reason)" \
    "review-seat negative control: the guard's terminal reason is the seat-unresolved reason"
  assert_not_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--runner" \
    "review-seat negative control: RED (intended) — the mutant never reaches review, so no --runner is ever sent"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 26. seat-model-overwrite: --review-model without --review-runner keeps the explicit model ----
# The seat resolution fills the MISSING runner from the table, but an explicit --review-model
# is the caller's request: the table's model must never overwrite it. Before the fix the
# resolution's `read -r ... REVIEW_MODEL ...` replaced the explicit model with the table's,
# so the review call carried the table model instead of the one asked for. The fix reads the
# seat into temp vars and only falls back to the table model when none was given.
make_repo review_model_keep
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-review-model-keep.json"
run_ticket "$WORK" "$STATE" --review-model explicit-model-9
assert_eq "$TICKET_RC" "0" "review-model-keep: run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "review-model-keep: run merges"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "--runner agy" "review-model-keep: the missing runner resolves to agy"
assert_contains "$REVIEW_ARG_LINE" "--model explicit-model-9" "review-model-keep: the explicit --review-model survives the seat resolution"
assert_not_contains "$REVIEW_ARG_LINE" "gemini-4-neon-high" "review-model-keep: RED (intended) — the table model must not overwrite the explicit one"
rm -f "$TEST_TMP/fake-args.txt"

# The dry-run line must show the same preserved model (the dry-run seat resolution had the
# same overwrite bug; the fix mirrors it there).
make_repo review_model_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-review-model-dry.json"
run_ticket "$WORK" "$STATE" --dry-run --review-model explicit-model-9
assert_eq "$TICKET_RC" "0" "review-model-dry: dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "review-model-dry: terminal dry_run"
DRY_REVIEW_LINE="$(printf '%s\n' "$TICKET_ERR" | grep -m1 -- '\[dry-run\] review:')"
assert_contains "$DRY_REVIEW_LINE" "--model explicit-model-9" "review-model-dry: the dry-run review line keeps the explicit model"
assert_not_contains "$DRY_REVIEW_LINE" "gemini-4-neon-high" "review-model-dry: RED (intended) — the table model must not overwrite the explicit one"

# ---- 27. seat-endpoint-inheritance: an inherited REVIEW_ENDPOINT never reaches the review ----
# An explicit --review-runner skips the seat resolution, so REVIEW_ENDPOINT kept whatever
# the environment had exported — and the review args builder forwarded it with --endpoint,
# even though the requested runner may refuse --endpoint. The fix initialises REVIEW_ENDPOINT
# to empty before resolution (matching the dry-run initialisation), so an inherited value
# cannot leak into the review call.
make_repo review_endpoint_leak
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-review-endpoint-leak.json"
export REVIEW_ENDPOINT=inherited-endpoint-77
run_ticket "$WORK" "$STATE" --review-runner grok --review-model explicit-model-9
unset REVIEW_ENDPOINT
assert_eq "$TICKET_RC" "0" "endpoint-leak: run exits 0"
REVIEW_ARG_LINE="$(grep -m1 -- '--runner' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$REVIEW_ARG_LINE" "--runner grok" "endpoint-leak: the explicit --review-runner is carried"
assert_not_contains "$REVIEW_ARG_LINE" "--endpoint" "endpoint-leak: RED (intended) — the inherited REVIEW_ENDPOINT must not reach the review call"
assert_not_contains "$REVIEW_ARG_LINE" "inherited-endpoint-77" "endpoint-leak: RED (intended) — no inherited endpoint value anywhere in the review args"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 28. lev-trgap1 gap 1: lane_busy waits for the ticket lane to free, then retries the impl ----
# A residual dispatch of the SAME ticket still holds the lane lock: the rail answers
# {"status":"lane_busy"} exit 0. ticket-run must re-run the SAME dispatch until the lane
# frees (never end the ticket on the first lane_busy), and only a wait-timeout stays
# terminal impl_failed with the reason naming lane_busy.
# Case A: the lane frees after one dispatch — the run merges on the retry. RED pre-fix:
# the first lane_busy was terminal impl_failed, so the run could never merge.
make_repo lane_busy_retry
printf 'lane_busy_then_committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/hetero-lane-calls"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-lane-busy-retry.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=60 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "lane-busy: lane freed on retry, run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "lane-busy: run merges after the lane frees"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl status)" "lane-busy: impl step ok after the retry"
LANE_IMPL_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${LANE_IMPL_CALLS:-0}" "lane-busy: the implementer was dispatched exactly twice (busy, then retry)"
assert_contains "$TICKET_ERR" "lane busy" "lane-busy: the wait is announced on stderr"
# Case B: the lane never frees (lane_busy_always) and the wait bound is 2s — the run stays
# terminal impl_failed and the reason names lane_busy. RED pre-gap-1: the run ended after the
# first lane_busy with no wait and an empty impl_reason. (lev-trgap2: the pre-dispatch
# deadline re-check means the run makes exactly one probe, then spends the full bound waiting —
# it no longer launches a second dispatch once the bounded sleep reaches the deadline.)
make_repo lane_busy_timeout
printf 'lane_busy_always\n' > "$MODE_DIR/hetero"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-lane-busy-timeout.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=2 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "lane-busy timeout: exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "lane-busy timeout: terminal impl_failed"
assert_eq "impl_failed" "$(step_field "$TICKET_OUT" impl status)" "lane-busy timeout: impl step impl_failed"
assert_eq "skipped" "$(step_field "$TICKET_OUT" review status)" "lane-busy timeout: review skipped"
assert_contains "$(detail_field "$TICKET_OUT" impl_reason)" "lane_busy" "lane-busy timeout: the impl reason names lane_busy"
LANE_BUSY_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
[ "${LANE_BUSY_CALLS:-0}" -ge 1 ] || fail "lane-busy timeout: at least one probe was made before the bound elapsed (${LANE_BUSY_CALLS:-0} dispatches)"
assert_contains "$TICKET_ERR" "retrying in" "lane-busy timeout: the run waited for the lane (announced a retry) rather than failing on the first probe"
rm -f "$MODE_DIR/hetero-lane-calls"

# ---- 29. lev-trgap1 gap 2: a short-sha --base is resolved in --repo-root before the dispatch ----
# The fake rail (base_refonly) refuses any --base that is not a full 40-hex sha — the
# pre-fix dispatch-hetero shape (a bare abbreviation is not a ref name). ticket-run must
# normalize the 10-char sha to the full commit sha in --repo-root; RED pre-fix: the short
# sha reached the rail, which refused it (rc 2), and the run ended terminal impl_failed.
make_repo base_short_sha
printf 'base_refonly\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
SHORT10="${FEAT_SHA:0:10}"
STATE="$TEST_TMP/state-base-short-sha.json"
run_ticket "$WORK" "$STATE" --base "$SHORT10"
assert_eq "$TICKET_RC" "0" "base short sha: run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "base short sha: run merges"
BASE_ARG_LINE="$(grep -m1 -- '--base' "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$BASE_ARG_LINE" "--base $FEAT_SHA" "base short sha: the impl dispatch carries the FULL commit sha"
assert_not_contains "$BASE_ARG_LINE" "--base $SHORT10 " "base short sha: the bare abbreviation never reaches the rail"

# ---- 30. lev-trgap1 gap 3: the impl rail resolves --base in --repo-root, never the caller's cwd ----
# REAL rail (TICKET_RUN_HETERO -> scripts/dispatch-hetero.sh), two throwaway repos: the
# process cwd is a repo WITHOUT the base branch (trunk only, no origin/HEAD/main/master),
# the --repo-root clone HAS it. Pre-fix the rail resolved --base in the cwd repo and died
# precondition_failed "base ref not found ... the repo has no origin/HEAD, main or master
# either". Post-fix the base gate passes and the run only fails LATER (the cross-repo
# worktree add), so "base ref not found" must be ABSENT from the impl log. The dispatch
# dies before any worker starts (fake grok on PATH satisfies the bin check and is never run).
BASEGAP_TASK="01M9XDF9JGF6HTC6JC67KKWRFQ"
CWDREPO="$TEST_TMP/basegap-cwd"
REPB="$TEST_TMP/basegap-repo"
git init -q -b trunk "$CWDREPO"
git -C "$CWDREPO" -c user.email=t@t -c user.name=t commit -q --allow-empty -m cwd-base
git init -q -b develop "$REPB"
git -C "$REPB" -c user.email=t@t -c user.name=t commit -q --allow-empty -m basegap-root
git -C "$REPB" checkout -q -b feat/basegap-base
git -C "$REPB" -c user.email=t@t -c user.name=t commit -q --allow-empty -m basegap-branch
BASEGAP_BIN="$TEST_TMP/basegap-bin"
mkdir -p "$BASEGAP_BIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$BASEGAP_BIN/grok"
chmod +x "$BASEGAP_BIN/grok"
BASEGAP_LOCKS="$TEST_TMP/basegap-locks"; mkdir -p "$BASEGAP_LOCKS"; chmod 700 "$BASEGAP_LOCKS"
BASEGAP_XDG="$TEST_TMP/basegap-xdg"; mkdir -p "$BASEGAP_XDG"; chmod 700 "$BASEGAP_XDG"
BASEGAP_ORPHANS="$TEST_TMP/basegap-orphans"; mkdir -p "$BASEGAP_ORPHANS"; chmod 700 "$BASEGAP_ORPHANS"
mkdir -p "$TEST_TMP/basegap-cap" "$TEST_TMP/basegap-sess"
: > "$FAKE_FLEET_LOG"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
STATE="$TEST_TMP/state-basegap.json"
(
  cd "$CWDREPO" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  AUTOPILOT_FLEET_BIN="$TEST_TMP/no-such-autopilot-fleet" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$CWDREPO" \
  TICKET_RUN_BRANCH="feat/basegap" \
  TICKET_RUN_FLEET="$BASEGAP_TASK" \
  AUTOPILOT_FLEET_TASK="$BASEGAP_TASK" \
  PATH="$BASEGAP_BIN:$PATH" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_GROK_PROBE=off \
  WORKER_MOUNT_FORCE_MODE=no_root \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_ORPHAN_STATE_DIR="$BASEGAP_ORPHANS" \
  XDG_RUNTIME_DIR="$BASEGAP_XDG" \
  AUTOPILOT_TICKET_LOCK_DIR="$BASEGAP_LOCKS" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/basegap-cap" \
  AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/basegap-sess" \
  TMPDIR="$TEST_TMP" \
  timeout 90 bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$BASEGAP_TASK" --branch feat/basegap \
    --repo-root "$REPB" --base feat/basegap-base --out "$STATE" --no-push \
    --impl-runner grok --impl-model grok-4.5
) >"$TEST_TMP/basegap.out" 2>"$TEST_TMP/basegap.err"
BASEGAP_RC=$?
assert_eq "$BASEGAP_RC" "1" "gap3: cross-repo base run exits 1 (the impl never commits)"
assert_eq "impl_failed" "$(jfield "$(cat "$STATE" 2>/dev/null)" terminal)" "gap3: terminal impl_failed"
BG_IMPL_LOG="$(step_field "$(cat "$STATE" 2>/dev/null)" impl log)"
assert_file_exists "$BG_IMPL_LOG" "gap3: the impl step recorded its log"
BG_LOG_CONTENT="$(cat "$BG_IMPL_LOG" 2>/dev/null)"
assert_not_contains "$BG_LOG_CONTENT" "base ref not found" "gap3: the base gate passed — a --repo-root-only local branch is no longer 'base ref not found'"
assert_contains "$BG_LOG_CONTENT" "worktree add failed" "gap3: the run reached the worktree stage (base resolved in --repo-root, failed only cross-repo)"

# ---- 31. lev-trgap2 finding 1: the default-base fetch actually runs (timeout cannot exec a bash function) ----
# Pre-fix the default-base fetch was `timeout 30 base_repo_git fetch -q origin develop` —
# timeout(1) execs an external binary and cannot run the base_repo_git bash function, so the call
# no-opped silently (stderr /dev/null) and the fetch never happened: the default base could start
# from a stale commit. A recording fake `git` on PATH wraps the real git and logs every call; the
# REAL dispatch rail (no --base, so the default-base fetch path is taken) must reach the base gate
# AND record a `fetch ... +refs/heads/develop:refs/remotes/origin/develop` call. RED pre-fix:
# the base gate jumps from
# `remote get-url origin` straight to `rev-parse origin/develop` with no fetch in between.
# (lev-trgap3: the fetch carries the EXPLICIT develop refspec — a bare branch fetch honors
# remote.origin.fetch, so a remote whose fetch config tracks only main would leave
# origin/develop stale; the assertion below pins the refspec.)
make_repo trgap2_fetch
TRG_GITLOG="$TEST_TMP/trgap2-fake-git-calls.log"
: > "$TRG_GITLOG"
TRG_FAKEGIT="$TEST_TMP/trgap2-fakegit-bin"
mkdir -p "$TRG_FAKEGIT"
TRG_REAL_GIT="$(command -v git)"
cat > "$TRG_FAKEGIT/git" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TRG_GITLOG"
exec "$TRG_REAL_GIT" "\$@"
EOF
chmod +x "$TRG_FAKEGIT/git"
TRG_GROK_BIN="$TEST_TMP/trgap2-grok-bin"
mkdir -p "$TRG_GROK_BIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TRG_GROK_BIN/grok"
chmod +x "$TRG_GROK_BIN/grok"
TRG_LOCKS="$TEST_TMP/trgap2-locks"; mkdir -p "$TRG_LOCKS"; chmod 700 "$TRG_LOCKS"
TRG_XDG="$TEST_TMP/trgap2-xdg"; mkdir -p "$TRG_XDG"; chmod 700 "$TRG_XDG"
TRG_ORPHANS="$TEST_TMP/trgap2-orphans"; mkdir -p "$TRG_ORPHANS"; chmod 700 "$TRG_ORPHANS"
mkdir -p "$TEST_TMP/trgap2-cap" "$TEST_TMP/trgap2-sess"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  AUTOPILOT_FLEET_BIN="$FAKE_FLEET" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_GROK_PROBE=off \
  WORKER_MOUNT_FORCE_MODE=no_root \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_DISPATCH_MANIFEST=0 \
  AUTOPILOT_ORPHAN_STATE_DIR="$TRG_ORPHANS" \
  XDG_RUNTIME_DIR="$TRG_XDG" \
  AUTOPILOT_TICKET_LOCK_DIR="$TRG_LOCKS" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/trgap2-cap" \
  AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/trgap2-sess" \
  TMPDIR="$TEST_TMP" \
  PATH="$TRG_FAKEGIT:$TRG_GROK_BIN:$PATH" \
  timeout 90 bash "$REPO_ROOT/scripts/dispatch-hetero.sh" \
    --fleet-task "$FLEET_ID" --branch feat/trgap2-base --repo-root "$WORK" \
    --prompt-file "$BRIEF" --no-campaign --runner grok --model grok-4.5 \
    >"$TEST_TMP/trgap2-fetch.out" 2>"$TEST_TMP/trgap2-fetch.err"
)
assert_contains "$(cat "$TRG_GITLOG" 2>/dev/null)" "remote get-url origin" \
  "trgap2-f1: the run reached the default-base gate (the --repo-root clone has an origin remote)"
assert_contains "$(grep -F 'fetch origin +refs/heads/develop:refs/remotes/origin/develop' "$TRG_GITLOG" 2>/dev/null || true)" "fetch origin +refs/heads/develop:refs/remotes/origin/develop" \
  "trgap2-f1: the default-base fetch uses the explicit develop refspec (a remote whose origin.fetch only tracks main still updates origin/develop)"

# ---- 32. lev-trgap2 finding 2: no full implementation is launched once the lane-busy deadline has passed ----
# The lane frees (lane_busy_then_committed) but ONLY after the deadline: the first probe is
# lane_busy, the bounded sleep runs to the deadline, and the SECOND probe (which would be a full
# implementation on a now-freed lane) must NOT launch. RED pre-fix: the loop only checked the
# deadline before sleeping, so waking past it still launched the second dispatch and the run
# merged. Post-fix: the pre-dispatch re-check sees the deadline passed and fails lane_busy,
# preserving the reason, with exactly one probe.
make_repo trgap2_lanewake
printf 'lane_busy_then_committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/hetero-lane-calls"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-trgap2-lanewake.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=5 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "trgap2-f2: lane frees only after the deadline -> run exits 1"
assert_eq "impl_failed" "$(jfield "$TICKET_OUT" terminal)" "trgap2-f2: terminal impl_failed (the wake crossed the deadline)"
assert_eq "impl_failed" "$(step_field "$TICKET_OUT" impl status)" "trgap2-f2: impl step impl_failed"
assert_eq "skipped" "$(step_field "$TICKET_OUT" review status)" "trgap2-f2: review skipped"
assert_contains "$(detail_field "$TICKET_OUT" impl_reason)" "lane_busy" "trgap2-f2: the failure reason names lane_busy (preserved, not a stale-impl error)"
LANEWAKE_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${LANEWAKE_CALLS:-0}" "trgap2-f2: exactly ONE impl dispatch (the lane-busy probe) — no full implementation launched past the deadline"
rm -f "$MODE_DIR/hetero-lane-calls"

# ---- 33. lev-trgap2 finding 3: a leading-zero TICKET_RUN_LANE_BUSY_TIMEOUT is decimal, not octal ----
# 08 passes the ^[0-9]+$ / -ge 1 validation (the test builtin parses it as decimal 8) but a bare
# `$(( ... + 08 ))` is octal and ABORTS the run ("value too great for base") — even when the lane
# is free (the deadline is computed up front, before the loop). RED pre-fix: the run dies before
# processing the ticket. Post-fix (10#): the deadline math is decimal, the free lane commits, and
# the run merges.
make_repo trgap2_octal
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-trgap2-octal.json"
TICKET_RUN_LANE_BUSY_TIMEOUT=08 run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "trgap2-f3: TICKET_RUN_LANE_BUSY_TIMEOUT=08 (decimal 8) does not abort the run"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "trgap2-f3: free lane + 08 -> the run merges (the deadline math treated 08 as decimal, not octal)"
assert_not_contains "$TICKET_ERR" "value too great for base" "trgap2-f3: no octal arithmetic error leaked to stderr"

# ---- 34. lev-trgap3: the first lane-busy launch is unconditional — the deadline guards retries only ----
# TICKET_RUN_LANE_BUSY_TIMEOUT=1 and the lane is free (the default fake commits on its first
# dispatch). The deadline is computed one second out; a clock that jumps a second between the
# deadline computation and the first pre-dispatch re-check would let a PRE-FIRST-LAUNCH check
# skip the only guaranteed probe. A recording fake `date` on PATH returns the true time on its
# FIRST `+%s` call (the deadline computation) and a fixed time 5s LATER for every subsequent
# one, so the first pre-dispatch check is guaranteed to see the deadline already passed.
# Post-fix: the first launch still runs anyway (exactly one dispatch — the free lane commits)
# and the run merges. RED without the fix: the pre-first-launch check breaks out before any
# launch and the dispatch count is zero. The same jumped-clock case against a sed mutant that
# restores the pre-fix unconditional check (the `lane_retried` guard becomes `true`) must make
# ZERO dispatches — the negative control.
make_repo lane_first_probe
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-lane-calls"
LF_DATE_REAL="$(command -v date)"
LF_DATEBIN="$TEST_TMP/lanefirst-datebin"
mkdir -p "$LF_DATEBIN"
LF_JUMPSTATE="$TEST_TMP/lanefirst-jumpstate"
rm -f "$LF_JUMPSTATE"
cat > "$LF_DATEBIN/date" <<EOF
#!/usr/bin/env bash
if [ "\$#" -eq 1 ] && [ "\$1" = "+%s" ]; then
  if [ -f "$LF_JUMPSTATE" ]; then
    cat "$LF_JUMPSTATE"
    exit 0
  fi
  base="\$("$LF_DATE_REAL" +%s)"
  printf '%s' "\$(( base + 5 ))" > "$LF_JUMPSTATE"
  printf '%s\n' "\$base"
  exit 0
fi
exec "$LF_DATE_REAL" "\$@"
EOF
chmod +x "$LF_DATEBIN/date"
STATE="$TEST_TMP/state-lane-first-probe.json"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_LANE_BUSY_TIMEOUT=1 \
  PATH="$LF_DATEBIN:$PATH" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$STATE" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
LF_RC=$?
LF_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "0" "$LF_RC" "lane-first-probe: free lane with a 1s bound and a jumped clock exits 0"
assert_eq "merged" "$(jfield "$LF_OUT" terminal)" "lane-first-probe: the run merges"
LF_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "1" "${LF_CALLS:-0}" "lane-first-probe: the first launch ALWAYS runs — exactly one dispatch (the deadline may never skip it)"
# Negative control: restore the pre-lev-trgap3 unconditional pre-dispatch deadline check (the
# `lane_retried` guard becomes `true`) and the same jumped-clock case must make ZERO dispatches
# — proving the assertion above pins the guard, not the fake.
LF_MUT_DIR="$TEST_TMP/mutant-scripts-lf"; mkdir -p "$LF_MUT_DIR"
sed 's|^    if \[ "\$lane_retried" -eq 1 \]; then$|    if true; then # MUTANT pre-lev-trgap3: deadline check before EVERY launch|' "$SCRIPT" > "$LF_MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$LF_MUT_DIR/ticket-run.sh"; then
  fail "case34: mutant identical to the real script (lane_retried guard anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$LF_MUT_DIR/lib"
  : > "$TEST_TMP/fake-args.txt.lfmut"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-lane-calls" "$LF_JUMPSTATE"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.lfmut" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    TICKET_RUN_LANE_BUSY_TIMEOUT=1 \
    PATH="$LF_DATEBIN:$PATH" \
    bash "$LF_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-lane-first-probe-mut.json" --no-push
  ) >"$TEST_TMP/ticket-run-lfmut.out" 2>/dev/null
  LF_MUT_RC=$?
  LF_MUT_CALLS="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt.lfmut" 2>/dev/null || true)"
  assert_neq "0" "$LF_MUT_RC" "case34 negative control: RED (intended) — the mutant dies before the ticket is processed"
  assert_eq "0" "${LF_MUT_CALLS:-0}" "case34 negative control: RED (intended) — the pre-first-launch deadline check skips the only probe (zero dispatches)"
fi
rm -f "$TEST_TMP/fake-args.txt.lfmut" "$LF_JUMPSTATE"
rm -rf "$LF_DATEBIN"

# ---- 35. --known-red: a baseline red the list absorbs never stalls the ticket ----
# Fleet-Task 01M9YNFBPRSPXK223V0R138HF2. The suites fake's fail mode prints two red
# contract lines (hooks/tests/base-red.test.sh, hooks/tests/other-red.test.sh) plus a
# matching `summary: 2 run, 2 failed`. Listing BOTH paths must let the run continue
# through the tests step (status ok), record them on the terminal JSON as "known_red",
# and land through land-branch.js: the merge rides land-branch (the --known-red path)
# with --suites-result pointing at THIS run's tests log, so the suites never re-run.
# land-branch merges on a detached HEAD (--no-push, as every case here runs), so the
# merge sha comes from its JSON line and must be a two-parent commit in the object DB.
make_repo knownred_absorb
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_FILE="$TEST_TMP/known-red-absorb.txt"
printf '%s\n' '# baseline red on this branch' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_FILE"
# land-branch's landing checks default to the real repo's heavy gates (leak-guard,
# sync-all, validate, backlog); the fixture clone has none of them. Stub them green.
LAND_BRANCH_CHECK_CMDS='[["true"]]' \
  run_ticket "$WORK" "$TEST_TMP/state-knownred-absorb.json" --known-red "$KNOWN_RED_FILE"
unset LAND_BRANCH_CHECK_CMDS
assert_eq "$TICKET_RC" "0" "known-red absorb: the run exits 0 — an absorbed baseline red does not stall the ticket"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "known-red absorb: terminal merged"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "known-red absorb: tests step ok after the deduction"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "known-red absorb: merge step ok"
assert_eq '["hooks/tests/base-red.test.sh","hooks/tests/other-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "known-red absorb: the absorbed paths ride the terminal JSON as known_red"
MERGE_SHA_KN="$(jfield "$TICKET_OUT" merge_sha)"
assert_neq "" "$MERGE_SHA_KN" "known-red absorb: merge_sha present (land-branch's JSON sha, not rev-parse of the branch)"
assert_eq "2" "$(git -C "$WORK" rev-list --parents -n 1 "$MERGE_SHA_KN" | wc -w | awk '{print $1-1}')" \
  "known-red absorb: the merge commit has two parents (land-branch --no-ff merge)"
MERGE_MSG_KN="$(git -C "$WORK" log -1 --format=%B "$MERGE_SHA_KN")"
assert_contains "$MERGE_MSG_KN" "QC-Verdict: PASS (reviewer agy gemini-4-neon-high," "known-red absorb: land-branch's merge message carries the qc-gate PASS form with the review model (01M9YRR4CV gap 2)"
assert_contains "$MERGE_MSG_KN" "Fleet-Task: $FLEET_ID" "known-red absorb: land-branch's merge message carries the Fleet-Task trailer"
assert_contains "$(fleet_log)" "task update $FLEET_ID [stage:merged] $MERGE_SHA_KN" "known-red absorb: the merged stage event fires on land-branch's sha"
# The suites never re-run: the merge step's log carries land-branch's one JSON line; its
# .log field names land-branch's own log, which must contain no affected-suites command.
MERGE_LOG_KN="$(step_field "$TICKET_OUT" merge log)"
assert_file_exists "$MERGE_LOG_KN" "known-red absorb: merge step records its log"
LAND_LOG_KN="$(node -e '
  const fs = require("fs");
  const line = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").pop();
  process.stdout.write(String(JSON.parse(line).log || ""));
' "$MERGE_LOG_KN" 2>/dev/null)"
assert_file_exists "$LAND_LOG_KN" "known-red absorb: land-branch's log path is reachable from the merge log"
assert_not_contains "$(cat "$LAND_LOG_KN" 2>/dev/null)" "affected-suites" \
  "known-red absorb: RED-if-wrong — land-branch read --suites-result and never re-ran the suites"

# A known-red file must not hide a new FAIL within the same test.
make_repo knownred_extra_line
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hooks/tests"
printf '%s\n' '#!/usr/bin/env bash' 'echo "FAIL old problem"' 'echo "FAIL new problem"' 'exit 1' > "$WORK/hooks/tests/base-red.test.sh"
git -C "$WORK" add hooks/tests/base-red.test.sh
git -C "$WORK" commit -qm 'add another failure'
git -C "$WORK" checkout -q develop
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'extra_fail\n' > "$MODE_DIR/suites"
KNOWN_RED_EXTRA="$TEST_TMP/known-red-extra.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_EXTRA"
run_ticket "$WORK" "$TEST_TMP/state-knownred-extra.json" --known-red "$KNOWN_RED_EXTRA"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "known-red: new FAIL in known test is red"
assert_eq '["hooks/tests/base-red.test.sh"]' "$(detail_field "$TICKET_OUT" new_red)" "known-red: new FAIL identifies the test"

# ---- 36. negative control: a red OUTSIDE the list is still terminal red ----
# Same fixture, but the list names only ONE of the two red suites. The unlisted red is
# fresh: the tests step stays rc=1, the run ends terminal red, the detail names the
# unlisted path, and known_red still carries the absorbed one. Merge is skipped.
make_repo knownred_partial
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_PARTIAL="$TEST_TMP/known-red-partial.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_PARTIAL"
run_ticket "$WORK" "$TEST_TMP/state-knownred-partial.json" --known-red "$KNOWN_RED_PARTIAL"
assert_eq "$TICKET_RC" "1" "known-red partial: an unlisted red still exits 1"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "known-red partial: terminal red"
assert_eq '["hooks/tests/other-red.test.sh"]' "$(detail_field "$TICKET_OUT" new_red)" \
  "known-red partial: the detail names the red OUTSIDE the list"
assert_eq '["hooks/tests/base-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "known-red partial: the absorbed path still rides known_red"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "known-red partial: merge skipped after the fresh red"

# ---- 37. usage: an unreadable known-red file is refused before any work ----
# Validation happens up front (before impl dispatch): exit 2, one stderr line naming
# the path. The missing-file form of the same guard.
bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
  --repo-root "$TEST_TMP" --known-red "$TEST_TMP/no-such-known-red.txt" >/dev/null 2>"$TEST_TMP/knownred-missing.err"
KR_MISSING_RC=$?
assert_eq "2" "$KR_MISSING_RC" "known-red missing file exits 2"
assert_contains "$(cat "$TEST_TMP/knownred-missing.err" 2>/dev/null)" "known-red file not readable" \
  "known-red missing file: stderr names the refusal"

# ---- 38. negative control: the absorbed-red reset is the fix, not the fake ----
# Strip the absorbed-red reset from a copy of the script (the TESTS_RC=0/TESTS_STEP_STATUS=ok
# pair after the absorption branch) and re-run case 35's fixture: the terminal generic red
# check must fire on the suites fake's raw rc=1 — red, merge skipped, no known_red key. If
# the mutation does not apply, this control proves nothing (cmp guard, same as cases 20/22).
make_repo knownred_mut
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_MUT="$TEST_TMP/known-red-mut.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_MUT"
KR_MUT_DIR="$TEST_TMP/mutant-scripts-kr"; mkdir -p "$KR_MUT_DIR"
sed_mutant "$SCRIPT" "$KR_MUT_DIR/ticket-run.sh" 's/^    TESTS_RC=0$/    TESTS_RC=1 # MUTANT: the absorbed-red reset is gone/'
sed_mutate "$KR_MUT_DIR/ticket-run.sh" 's/^    TESTS_STEP_STATUS="ok"$/    TESTS_STEP_STATUS="rc=1" # MUTANT/'
if cmp -s "$SCRIPT" "$KR_MUT_DIR/ticket-run.sh"; then
  fail "case38: mutant identical to the real script (absorbed-red reset anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$KR_MUT_DIR/lib"
  : > "$TEST_TMP/fake-args.txt.krm"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt.krm" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    LAND_BRANCH_CHECK_CMDS='[["true"]]' \
    bash "$KR_MUT_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-knownred-mut.json" --no-push --known-red "$KNOWN_RED_MUT"
  ) >"$TEST_TMP/ticket-run-krmut.out" 2>/dev/null
  KR_MUT_RC=$?
  assert_eq "1" "$KR_MUT_RC" "case38 negative control: RED (intended) — without the reset the absorbed exit still reddens the run"
  KR_MUT_STATE="$(cat "$TEST_TMP/state-knownred-mut.json" 2>/dev/null)"
  assert_eq "red" "$(jfield "$KR_MUT_STATE" terminal)" "case38 negative control: terminal red (the generic check fired)"
  assert_eq "skipped" "$(step_field "$KR_MUT_STATE" merge status)" "case38 negative control: merge skipped"
fi
rm -f "$TEST_TMP/fake-args.txt.krm"
rm -rf "$KR_MUT_DIR"

# ---- 39. --known-red with a relative path: the list resolves to an absolute one ----
# Fleet-Task 01M9YNFBPRSPXK223V0R138HF2 review fix. The tests step reads the list in the
# caller's cwd, but land-branch runs inside $REPO_ROOT — a relative --known-red there names
# a different file (or none), so the merge would refuse with a usage error. The upfront
# resolution makes the merge see the SAME list the tests step deducted. RED pre-fix:
# land-branch exits 2 (unreadable known-red file relative to $REPO_ROOT) and the run ends
# red instead of merging. The fixture clone's scripts/ dir does NOT exist, so the fake
# land (TICKET_RUN_LAND) is what the merge rides; it echoes its --known-red value into a
# log and exits 0 with a one-line JSON the run parses as its merge sha.
make_repo knownred_rel
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
KNOWN_RED_REL="$TEST_TMP/known-red-relative.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' 'hooks/tests/other-red.test.sh' > "$KNOWN_RED_REL"
FAKE_LAND="$TEST_TMP/fake-land.js"
FAKE_LAND_LOG="$TEST_TMP/fake-land-knownred.log"
cat > "$FAKE_LAND" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
let known = '';
for (let i = 0; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--known-red') known = process.argv[i + 1] || '';
}
fs.appendFileSync(process.env.FAKE_LAND_LOG, `${known}\n`);
process.stdout.write(JSON.stringify({ status: 'landed', sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) + '\n');
EOF
: > "$FAKE_LAND_LOG"
# run_ticket passes only its own fixed env to the subshell, so export the fake's seams
# (a TICKET_RUN_LAND prefix on the call would NOT reach the script inside the subshell).
export TICKET_RUN_LAND="$FAKE_LAND" FAKE_LAND_LOG
TICKET_RUN_CALLER_DIR="$TEST_TMP" run_ticket "$WORK" "$TEST_TMP/state-knownred-rel.json" --known-red known-red-relative.txt
# Read the fake's log BEFORE unsetting the seams: the harness runs under `set -u`, so a
# bare read of the unset name aborts the suite instead of asserting (pre-existing bug).
KR_LAND_KNOWN="$(head -1 "$FAKE_LAND_LOG" 2>/dev/null)"
unset TICKET_RUN_LAND FAKE_LAND_LOG
assert_eq "$TICKET_RC" "0" "known-red relative: the run exits 0 — a relative list survives the merge handoff"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "known-red relative: terminal merged"
assert_eq '["hooks/tests/base-red.test.sh","hooks/tests/other-red.test.sh"]' "$(jfield "$TICKET_OUT" known_red)" \
  "known-red relative: the absorbed paths still ride known_red"
assert_eq "$KNOWN_RED_REL" "$KR_LAND_KNOWN" \
  "known-red relative: land-branch received the ABSOLUTE path (not the caller-relative one)"

# ---- 40. --known-red on a timeout-killed run: a named red does NOT certify the run ----
# Review fix (incomplete-suites fail-open). The deduction must fail closed when the log
# does not account for the whole run: the fake's timeout_with_red mode prints ONE red
# contract line and then exits 124 (the outer timeout kill) with NO summary line. Listing
# that red must NOT absorb it — the run stays terminal red on the suites' own rc (124,
# preserved, not rewritten to 1). RED pre-fix: red.length > 0 bypassed the guard, the
# absorbed reset waved the unfinished run through and the run merged.
make_repo knownred_timeout
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'timeout_with_red\n' > "$MODE_DIR/suites"
KNOWN_RED_TO="$TEST_TMP/known-red-timeout.txt"
printf '%s\n' 'hooks/tests/base-red.test.sh' > "$KNOWN_RED_TO"
LAND_BRANCH_CHECK_CMDS='[["true"]]' \
  run_ticket "$WORK" "$TEST_TMP/state-knownred-timeout.json" --known-red "$KNOWN_RED_TO"
unset LAND_BRANCH_CHECK_CMDS
assert_eq "124" "$TICKET_RC" "known-red timeout: the run exits on the suites' OWN rc (124, preserved)"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "known-red timeout: terminal red — a named red cannot certify an unfinished run"
assert_eq "rc=124" "$(step_field "$TICKET_OUT" tests status)" "known-red timeout: tests step keeps the raw rc=124"
# On timeout, suites are incomplete, so known-red tests cannot be excluded by matching FAIL lines and remain in new_red.
assert_eq "$(detail_field "$TICKET_OUT" new_red)" '["hooks/tests/base-red.test.sh","(suites exit without a named red)"]' \
  "known-red timeout: the detail identifies incomplete suites evidence"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "known-red timeout: merge skipped"

# ---- 41. land-branch refusals are classified by their own status, never a blanket red ----
# Review fix (land-failure misclassification). When --known-red is set and land-branch
# exits non-zero, the terminal must follow land-branch's status: new_red → red (a suite
# refusal), push_failed → push_failed, conflict/merge_failed → merge_failed. The fake land
# below replays one canned JSON line per run; each case drives one status. RED pre-fix:
# every non-zero land exit finished terminal red regardless of the status.
make_repo land_classify
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
FAKE_LAND_CLASS="$TEST_TMP/fake-land-classify.js"
cat > "$FAKE_LAND_CLASS" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
const status = fs.readFileSync(process.env.FAKE_LAND_STATUS_FILE, 'utf8').trim();
const payloads = {
  new_red: { status: 'new_red', new_red: ['hooks/tests/sneaky.test.sh'] },
  push_failed: { status: 'push_failed' },
  conflict: { status: 'conflict', conflicted: ['a.txt'] },
  merge_failed: { status: 'merge_failed', detail: 'merge blew up' },
  usage: { status: 'usage', detail: 'bad args' },
};
const payload = payloads[status] || { status };
process.stdout.write(JSON.stringify(payload) + '\n');
process.exit(status === 'landed' ? 0 : 1);
EOF
run_land_classify() { # <status> <out> — one run of the known-red merge path with a canned land status
  printf '%s\n' "$1" > "$TEST_TMP/fake-land-status.txt"
  # Exported, not prefixed: run_ticket passes only its own fixed env to the subshell, and
  # a VAR=val prefix on a function call does not survive into it (same seam as case 39).
  export FAKE_LAND_STATUS_FILE="$TEST_TMP/fake-land-status.txt" TICKET_RUN_LAND="$FAKE_LAND_CLASS"
  run_ticket "$WORK" "$2" --known-red "$KNOWN_RED_TO"
  unset FAKE_LAND_STATUS_FILE TICKET_RUN_LAND
}
run_land_classify new_red "$TEST_TMP/state-landclass-newred.json"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "land classify: new_red stays red (a suite refusal IS a test red)"
run_land_classify push_failed "$TEST_TMP/state-landclass-push.json"
assert_eq "push_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: push_failed is push_failed, never red"
assert_eq "push_failed" "$(detail_field "$TICKET_OUT" land_status)" "land classify: the detail keeps land-branch's status"
run_land_classify conflict "$TEST_TMP/state-landclass-conflict.json"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: conflict is merge_failed, never red"
run_land_classify merge_failed "$TEST_TMP/state-landclass-mergefail.json"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: merge_failed is merge_failed, never red"
run_land_classify usage "$TEST_TMP/state-landclass-usage.json"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "land classify: an unknown status is a landing failure"

finalize_test
