# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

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
# The merged terminal writes ONLY the [stage:merged] stage line through the stage event
# (scripts/lib/stage-event.js) — no typed release wait is parked on merge any more: the
# close judgment decides auto-close vs rollout-readback wait. The sha rides SHORTENED to its
# first 16 hex characters: the shared seat-write entry (scripts/lib/fleet-seat-write.js,
# obsfold-1224 M1) shortens every 32+ hex run in argv text BEFORE the queue decision, because
# fleet refuses a task write carrying a long hex run — the same shortened form the sibling
# suite pins (hooks/tests/stage-events-from-scripts.test.sh). Pinned as the EXACT log line,
# not a contains-check: the 16-char prefix is also a substring of the full 40-char sha, so a
# contains could never tell "shortened at the entry" from "never shortened".
assert_eq "$(fleet_log | grep -F "task update $FLEET_ID [stage:merged]" || true)" \
  "task update $FLEET_ID [stage:merged] ${MERGE_SHA:0:16}" \
  "merged writes the [stage:merged] line with the shortened sha (exact)"
assert_not_contains "$(fleet_log)" "--waiting-on release:" "merged writes no --waiting-on release:"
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
# WHY the ladder stopped at two: this fixture's resolver answers ONE implementer row, so the
# round-3 climb walks from the seat round 2 rode, the resolver answers that same seat, and
# resolve_next_engine refuses it — the walk starves and the run escalates on the resolver,
# not on a round counter (MAX_ROUNDS=3 still leaves the ladder open for two repairs).
assert_eq "$(detail_field "$LADDER2_OUT" reason)" "no next implementer engine from resolve-dispatch" \
  "the escalation names the starved engine walk, not the round bound"

# ---- 4d. negative control: un-recording the repair seat re-dispatches it (mutant is RED) ----
# What stops 4c's ladder is no longer a round counter: MAX_ROUNDS=3 leaves the ladder open
# for TWO repairs (round 1 + at most two repair dispatches, 01MAGKNZE7THCFNBPGSJGBTV01), and
# this fixture's resolver answers one implementer row only. The bound that actually stops the
# third dispatch is the ridden-seat record: every repair round appends its seat to
# IMPL_SEATS_RIDDEN, the next climb walks from the LAST recorded row, and a resolver answer
# identical to the from-seat is refused (resolve_next_engine) — the walk starves and the run
# escalates. Mutate the script: comment out the repair round's record — the climb then still
# walks from round 1's seat, the resolver's grok answer reads as "different" from it, and the
# mutant dispatches the implementer a THIRD time on the very engine round 2 just rode. The
# real script recorded the seat and refuses to. If the mutation did not apply, this control
# proves nothing.
MUT_DIR="$TEST_TMP/mutant-scripts"; mkdir -p "$MUT_DIR"
sed 's@^  IMPL_SEATS_RIDDEN="\${IMPL_SEATS_RIDDEN@  # IMPL_SEATS_RIDDEN="${IMPL_SEATS_RIDDEN@' "$SCRIPT" > "$MUT_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_DIR/ticket-run.sh"; then
  fail "case4d: mutant identical to the real script (ridden-record anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_DIR/lib"
  # The mutant's SELF_DIR is the mutant dir: ticket-run.sh resolves the claim helper as
  # "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393), and without a copy here the mutant
  # dies "claim version failed; nothing started" (exit 4) before any dispatch — the dispatch
  # assertions below would then go red for the wrong reason.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_DIR/refill-claim.sh"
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
  MUT_OUT="$(cat "$TEST_TMP/ticket-run.out" 2>/dev/null)"
  # Record gone: the mutant dispatches a THIRD time (exactly three — round 3 is the MAX_ROUNDS
  # bound, so it escalates after round 3's review fails). What matters: the REAL script
  # recorded the seat and stopped at two.
  assert_eq "3" "${IMPL_CALLS_MUT:-0}" "case4d: GREEN — repair seat un-recorded, mutant re-dispatches the ridden engine a third time"
  assert_eq "3" "$MUT_RC" "case4d: the mutant still escalates cleanly (exit 3) after round 3"
  assert_eq "3" "$(jfield "$MUT_OUT" rounds)" "case4d: the mutant climbed to round 3 (the bound its mutation opened)"
  assert_eq "escalated" "$(jfield "$MUT_OUT" terminal)" "case4d: mutant terminal escalated after the third review failed"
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

# ---- 4h. depth0-E fall-through (01M9YNFBPRSPXK223V0R138HF2): the PARTNER seat also answers ----
# no_op with kind=already_equivalent. The live readback gap: the run ended terminal
# impl_failed with review/tests/merge all skipped — the merge step was never reached even
# though the rail's own verdict says the base carries the work and only a red OUTSIDE the
# --known-red list may be terminal red. The first call is unclassified (so the one partner
# re-dispatch still fires, 4e's shape), the partner answers already_equivalent: the cap is
# spent but the run falls through to review -> tests -> merge on the tip as-is.
make_repo noop_eq_fallthrough
printf 'no_op_eq_twice\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
run_ticket "$WORK" "$TEST_TMP/state-noop-eq.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "0" "$TICKET_RC" "partner already_equivalent no_op falls through and merges (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal merged after the partner already_equivalent no_op"
IMPL_CALLS_EQ="$(grep -c -- '--prompt-file' "$TEST_TMP/fake-args.txt" 2>/dev/null || true)"
assert_eq "2" "${IMPL_CALLS_EQ:-0}" "the cap is spent: exactly two dispatches, never a third"
assert_contains "$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)" "--runner codex --model gpt-6.1-terra" "the fall-through kept the one partner re-dispatch on terra"
assert_contains "$(fleet_log)" "no_op kind=unclassified" "the first no_op kind line is still written"
assert_contains "$(fleet_log)" "伙伴席同判基准已含此工作，不判失败" "the fall-through handin line names the partner verdict"
assert_eq "rc=1" "$(step_field "$TICKET_OUT" impl_noop_retry status)" "the partner no_op round is recorded rc=1, never hidden"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "review ran after the fall-through"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "tests ran after the fall-through"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "merge ran after the fall-through"

# Negative control (RED before the fix): the same scenario against a script WITHOUT the
# fall-through assignment must stay terminal impl_failed — the old shape's end state,
# proving the fall-through is what carries the run to merge. The anchor deletes ONLY the
# assignment line (the intake line above it stays, so the mutant's syntax holds).
MUT_DIR_EQ="$TEST_TMP/mutant-scripts-eq"; mkdir -p "$MUT_DIR_EQ"
sed 's|^        IMPL_NOOP_EQUIVALENT=1$|        IMPL_NOOP_EQUIVALENT=0 # MUTANT: the fall-through is gone|' "$SCRIPT" > "$MUT_DIR_EQ/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_DIR_EQ/ticket-run.sh"; then
  fail "case4h-neg: mutant identical to the real script (fall-through anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_DIR_EQ/lib"
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_DIR_EQ/refill-claim.sh"
  cp "$REPO_ROOT/scripts/land-branch.js" "$MUT_DIR_EQ/land-branch.js"
  : > "$TEST_TMP/fake-args.txt"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/hetero-calls"
  (
    cd "$WORK" || exit 99
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_DIR_EQ/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-noop-eq-mut.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-eq-mut.out" 2>"$TEST_TMP/ticket-run-eq-mut.err"
  MUT_EQ_RC=$?
  echo "MUT_EQ_RC=$MUT_EQ_RC"; head -c 300 "$TEST_TMP/ticket-run-eq-mut.out"; echo; echo "--ERR--"; tail -3 "$TEST_TMP/ticket-run-eq-mut.err" 2>/dev/null
  assert_eq "1" "$MUT_EQ_RC" "case4h-neg: RED — without the fall-through check the partner already_equivalent no_op exits 1"
  assert_eq "impl_failed" "$(jfield "$(cat "$TEST_TMP/ticket-run-eq-mut.out" 2>/dev/null)" terminal)" "case4h-neg: without the check the run stays terminal impl_failed"
fi


# ---- 4l. round 2 commit on a suffixed candidate ref is what review and merge see ----
make_repo cand_r2
printf 'candidate_r2\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/review-calls" "$MODE_DIR/candidate-sha"
R2_DIFF_SNAP="$TEST_TMP/review-cand-diff.snap"
export TICKET_RUN_R2_DIFF_SNAPSHOT="$R2_DIFF_SNAP"
run_ticket "$WORK" "$TEST_TMP/state-cand-r2.json" --impl-runner cc-shim --impl-model qwen4-a3b
unset TICKET_RUN_R2_DIFF_SNAPSHOT
CAND_SHA="$(tr -d ' \n' < "$MODE_DIR/candidate-sha")"
assert_eq "$TICKET_RC" "0" "candidate ref: round 2 exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "candidate ref: terminal merged"
assert_eq "2" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "candidate ref: review ran twice"
R2_HEAD="$(grep -- '--diff-file' "$TEST_TMP/fake-args.txt" | tail -n 1 | sed -n 's/.*--head-sha \([^ ]*\).*/\1/p')"
assert_eq "$CAND_SHA" "$R2_HEAD" "candidate ref: round-2 review head is the candidate commit"
assert_file_exists "$R2_DIFF_SNAP" "candidate ref: round-2 diff was captured"
assert_contains "$(cat "$R2_DIFF_SNAP")" "cand.txt" "candidate ref: round-2 diff is not empty"
assert_eq "$CAND_SHA" "$(git -C "$WORK" rev-parse refs/heads/feat/ticket)" "candidate ref: branch fast-forwarded to the candidate commit"
assert_eq "0" "$(git -C "$WORK" merge-base --is-ancestor "$CAND_SHA" develop; echo $?)" "candidate ref: merge contains the candidate commit"
rm -f "$R2_DIFF_SNAP"

# ---- 4l2. a commit already on the branch and absent from the new history is not dropped ----
make_repo nonff_r2
printf 'nonff_r2\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/side-sha"
run_ticket "$WORK" "$TEST_TMP/state-nonff-r2.json" --impl-runner cc-shim --impl-model qwen4-a3b
SIDE_SHA="$(tr -d ' \n' < "$MODE_DIR/side-sha")"
assert_eq "$TICKET_RC" "3" "nonff adopt: exits 3"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "escalated" "nonff adopt: terminal escalated"
assert_eq "$(detail_field "$TICKET_OUT" reason)" "fast-forward of the branch onto the implementer commit failed" "nonff adopt: reason names the fast-forward failure"
assert_eq "$(git -C "$WORK" rev-parse refs/heads/feat/ticket)" "$SIDE_SHA" "nonff adopt: the branch still points at the prior commit"

# ---- 4l3. an adopt escalation records the previous review receipt path ----
make_repo bad_commit_r2
printf 'bad_commit_r2\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
run_ticket "$WORK" "$TEST_TMP/state-bad-commit-r2.json" --impl-runner cc-shim --impl-model qwen4-a3b
R1_REVIEW_LOG="$(step_field "$TICKET_OUT" review log)"
assert_eq "$TICKET_RC" "3" "bad commit adopt: exits 3"
assert_eq "$(jfield "$TICKET_OUT" terminal)" "escalated" "bad commit adopt: terminal escalated"
assert_eq "$(detail_field "$TICKET_OUT" reason)" "implementer commit does not resolve at repo-root" "bad commit adopt: reason names the unresolvable commit"
assert_contains "$(fleet_log)" "step=handin" "bad commit adopt: handin line is written"
assert_contains "$(fleet_log)" "review=${R1_REVIEW_LOG}:FIX-THEN-SHIP" "bad commit adopt: handin carries the round-1 review receipt path"

# ---- 4m. round 2 with no new content does not review again and does not merge ----
make_repo r2_empty
printf 'r2_same_head\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'ship\n' > "$MODE_DIR/review_r2"
printf 'pass\n' > "$MODE_DIR/suites"
rm -f "$MODE_DIR/review-calls"
run_ticket "$WORK" "$TEST_TMP/state-r2-empty.json" --impl-runner cc-shim --impl-model qwen4-a3b
assert_eq "$TICKET_RC" "3" "empty delta: exits 3"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "empty delta: terminal escalated"
assert_eq "round delivered no change over the reviewed head" "$(detail_field "$TICKET_OUT" reason)" "empty delta: reason names no change"
assert_eq "1" "$(cat "$MODE_DIR/review-calls" 2>/dev/null || echo 0)" "empty delta: review was not called a second time"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "empty delta: merge skipped"

finalize_test
