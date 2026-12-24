#!/usr/bin/env bash
# Hooks test to capture the actual assembled prompt of scripts/dispatch-review.sh
# and assert required elements are present, then byte-diff the captured prompt
# (with volatile tokens normalized) against a committed golden skeleton.

. "$(dirname "$0")/lib.sh"

# 1. Write the capture stub to $TEST_TMP/capture-stub.sh and chmod +x it.
cat <<'EOF' > "$TEST_TMP/capture-stub.sh"
#!/usr/bin/env bash
prompt=""
i=1
while [ "$i" -le "$#" ]; do
  arg="${!i}"
  if [ "$arg" = "--prompt-file" ] || [ "$arg" = "-p" ]; then
    ni=$((i+1)); na="${!ni}"
    if [ -n "$na" ] && [ -f "$na" ]; then prompt="$(cat "$na")"; else prompt="$na"; fi
    break
  fi
  i=$((i+1))
done
[ -z "$prompt" ] && prompt="$(cat)"
[ -n "${PROMPT_CAPTURE_FILE:-}" ] && printf '%s' "$prompt" > "$PROMPT_CAPTURE_FILE"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ -z "$begin" ] || [ -z "$end" ]; then exit 0; fi
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance contract; evidence=changed assignment is present in captured diff; conclusion=specified assignment change has no blocking failure\n%s\n' "$begin" "$end"
EOF
chmod +x "$TEST_TMP/capture-stub.sh"

# 2. Write a small fixture diff to $TEST_TMP/fixture.diff
cat <<'EOF' > "$TEST_TMP/fixture.diff"
diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1 +1 @@
-const a = 1
+const a = 2
EOF

# 3. Run dispatch-review.sh and capture exit code
PROMPT_CAPTURE_FILE="$TEST_TMP/captured-prompt.txt" \
  bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner codex --model gpt-test \
  --diff-file "$TEST_TMP/fixture.diff" --bin "$TEST_TMP/capture-stub.sh" \
  > "$TEST_TMP/dr-out.json" 2> "$TEST_TMP/dr-err.txt"
rc=$?

# 4. Assert the dispatch-review exit code is 0 (reviewed)
assert_eq "$rc" "0" "dispatch-review exit code must be 0"

# 5. Assert the prompt was captured
assert_file_exists "$TEST_TMP/captured-prompt.txt" "captured prompt file must exist"

# 6. Read the captured prompt
CAPTURED="$(cat "$TEST_TMP/captured-prompt.txt")"

# 7. Assert structural elements
assert_contains "$CAPTURED" "You are a code reviewer." "prompt must contain reviewer instruction"
assert_contains "$CAPTURED" "<<<AUTOPILOT-REVIEW-" "prompt must contain BEGIN marker prefix"
assert_contains "$CAPTURED" "<<<AUTOPILOT-END-" "prompt must contain END marker prefix"
assert_contains "$CAPTURED" "VERDICT: SHIP-AS-IS or FIX-THEN-SHIP" "prompt must contain verdict contract"
# The parser anchors on `^VERDICT: <token>$`, so a decorated verdict (bold, backticks,
# a bullet) is silently unparseable and costs a whole review round as no_verdict. The
# prompt must therefore SAY the line is literal — vendors differ in how much they
# format by default, so it cannot be assumed (v2.36.18).
assert_contains "$CAPTURED" "no bold markers, no backticks, no code fence" "prompt forbids decorating the VERDICT line"
assert_contains "$CAPTURED" "discarded as no_verdict" "prompt states the cost of a decorated verdict"
assert_contains "$CAPTURED" "FINDINGS: one finding per line" "prompt must contain findings contract"
assert_contains "$CAPTURED" "NO-FINDING-PROOF: checked=" \
  "prompt must require a machine-parseable no-finding proof"
assert_contains "$CAPTURED" "Bounded convergence contract:" \
  "prompt must bound review convergence"
assert_contains "$CAPTURED" "bounded keep/cut list and a minimum shippable version" \
  "prompt must replace unbounded defect hunting with a bounded deliverable"
assert_contains "$CAPTURED" "MUST-FIX" \
  "prompt must distinguish current blockers"
assert_contains "$CAPTURED" "CUT/FOLLOW-UP" \
  "prompt must explicitly remove nonblocking work from the current version"
assert_contains "$CAPTURED" "normalizer-compatible severity" \
  "prompt must require normalizer-compatible severity on every finding"
assert_contains "$CAPTURED" "stable ID" \
  "prompt must require a stable finding ID"
assert_contains "$CAPTURED" $'🟠 [stable-id] MUST-FIX' \
  "prompt must show severity + stable-id + MUST-FIX example"
assert_contains "$CAPTURED" $'🔵 [stable-id] CUT/FOLLOW-UP' \
  "prompt must show severity + stable-id + CUT/FOLLOW-UP example"
assert_contains "$CAPTURED" "smallest concrete remediation" \
  "prompt must require attacks to include a bounded fix"
assert_contains "$CAPTURED" "MUST-FIX list is empty" \
  "prompt must define the terminal ship condition"
assert_contains "$CAPTURED" "Bare claims such as" \
  "prompt must reject tautological no-finding claims"
assert_contains "$CAPTURED" "Diff under review:" "prompt must contain diff heading"
assert_contains "$CAPTURED" "+const a = 2" "prompt must contain fixture diff line"

# 7b. The contract literals (VERDICT, FINDINGS, NO-FINDING-PROOF, SHIP-AS-IS, FIX-THEN-SHIP)
# are machine-read. GLM reviewing a Chinese spec translated the verdict line into
# 判斷：按原樣交付 — no VERDICT anchor, whole review discarded as no_verdict. The prompt must
# therefore SAY the literals stay in English exactly as written (Fleet-Task 01MAHB15Z5J0B876MW1Z67MVT2).
assert_contains "$CAPTURED" "Do not translate them" "prompt must forbid translating the machine-read literals"
assert_contains "$CAPTURED" "VERDICT, FINDINGS, NO-FINDING-PROOF, SHIP-AS-IS, FIX-THEN-SHIP" \
  "prompt must name every machine-read literal"
# 7c. The closing format reminder repeats the machine-read contract right at the very end
# (after the END marker): literal English field names/verdicts, the real BEGIN line as the
# first line, and the exact VERDICT line as the second. It stays within 6 lines and adds no
# END standalone line / Diff under review heading / FINDINGS template that prompt_framing_leakage
# would reject, and no NO-FINDING-PROOF example content that could be copied.
REMINDER_TAIL="$(tail -n 6 "$TEST_TMP/captured-prompt.txt")"
REMINDER_ONLY="$(printf '%s\n' "$CAPTURED" | sed -n '/^Format reminder/,$p')"
assert_contains "$REMINDER_TAIL" "Format reminder" "prompt ends with the short format reminder"
assert_contains "$REMINDER_TAIL" "VERDICT: SHIP-AS-IS" "closing reminder names the ship verdict line"
assert_contains "$REMINDER_TAIL" "FIX-THEN-SHIP" "closing reminder names the fix verdict word"
BEGIN_LINE="$(printf '%s\n' "$CAPTURED" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
assert_contains "$REMINDER_TAIL" "$BEGIN_LINE" "closing reminder repeats the actual BEGIN marker line"
assert_contains "$REMINDER_TAIL" "Keep VERDICT, FINDINGS, NO-FINDING-PROOF, SHIP-AS-IS, FIX-THEN-SHIP in English exactly as written." \
  "closing reminder keeps the five literals in English even for Chinese specs"
assert_not_contains "$REMINDER_ONLY" "NO-FINDING-PROOF: checked=" "closing reminder carries no copyable proof example"
assert_not_contains "$REMINDER_ONLY" "FINDINGS: one finding per line, or the single word none" \
  "closing reminder avoids the leakage-scanned FINDINGS template line"
assert_not_contains "$(printf '%s\n' "$REMINDER_ONLY" | grep -E '^<<<AUTOPILOT-END-' || true)" "<<<AUTOPILOT-END-" \
  "closing reminder has no standalone END marker line"
assert_not_contains "$(printf '%s\n' "$REMINDER_ONLY" | grep -E '^Diff under review:[[:space:]]*$' || true)" "Diff under review:" \
  "closing reminder has no standalone Diff under review heading"
REMINDER_LINES="$(printf '%s\n' "$REMINDER_ONLY" | wc -l | tr -d ' ')"
[ "$REMINDER_LINES" -le 6 ] || fail "closing reminder must be at most 6 lines (got $REMINDER_LINES)"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# Each execution mode assembles the same prompt body (one heredoc in dispatch-review.sh), but
# each runner path is verified once: codex was captured above; grok here.
PROMPT_CAPTURE_FILE="$TEST_TMP/captured-prompt-grok.txt" \
  bash "$REPO_ROOT/scripts/dispatch-review.sh" --runner grok --model grok-4.6 \
  --diff-file "$TEST_TMP/fixture.diff" --bin "$TEST_TMP/capture-stub.sh" \
  > "$TEST_TMP/dr-out-grok.json" 2> "$TEST_TMP/dr-err-grok.txt"
assert_eq "0" "$?" "grok capture exit code must be 0"
assert_contains "$(cat "$TEST_TMP/captured-prompt-grok.txt")" "Do not translate them" \
  "grok runner prompt must also carry the keep-literals-in-English sentence"
# Negative control: a mutant with the sentence stripped must lose it from the captured
# prompt — proving the assertions above can go red (evidence-discipline §58).
NEG_SCRIPTS="$TEST_TMP/neg-scripts"
cp -a "$REPO_ROOT/scripts/." "$NEG_SCRIPTS/"
sed_mutant "$REPO_ROOT/scripts/dispatch-review.sh" "$NEG_SCRIPTS/dispatch-review.sh" \
  's/^These literals are machine-read\. Keep them in English exactly as written.*may be in any language\.$/MUTANT-SENTENCE-REMOVED/'
PROMPT_CAPTURE_FILE="$TEST_TMP/captured-prompt-neg.txt" \
  bash "$NEG_SCRIPTS/dispatch-review.sh" --runner codex --model gpt-test \
  --diff-file "$TEST_TMP/fixture.diff" --bin "$TEST_TMP/capture-stub.sh" \
  > "$TEST_TMP/dr-out-neg.json" 2> "$TEST_TMP/dr-err-neg.txt"
assert_eq "0" "$?" "negative-control capture exit code must be 0"
assert_not_contains "$(cat "$TEST_TMP/captured-prompt-neg.txt")" "Do not translate them" \
  "negative control: stripped sentence disappears from the prompt (the 7b assertion is red on the mutant)"
# 7c negative control: a mutant whose reminder loses the BEGIN line entirely (the whole
# template line, marker included, is replaced) makes the tail assertion red. Each side is
# judged against its OWN run's marker: the two runs use different 32-hex nonces, so holding
# the mutant against the first run's marker proves nothing — it would pass on the nonce
# difference alone (Fleet-Task 01MAHB15Z5J0B876MW1Z67MVT2).
NEG_REMINDER="$TEST_TMP/neg-reminder"
cp -a "$REPO_ROOT/scripts/." "$NEG_REMINDER/"
sed_mutant "$REPO_ROOT/scripts/dispatch-review.sh" "$NEG_REMINDER/dispatch-review.sh" \
  's/^First line must be: \${BEGIN}$/REMINDER-BEGIN-LINE-REMOVED/'
PROMPT_CAPTURE_FILE="$TEST_TMP/captured-prompt-neg-reminder.txt" \
  bash "$NEG_REMINDER/dispatch-review.sh" --runner codex --model gpt-test \
  --diff-file "$TEST_TMP/fixture.diff" --bin "$TEST_TMP/capture-stub.sh" \
  > "$TEST_TMP/dr-out-neg-reminder.json" 2> "$TEST_TMP/dr-err-neg-reminder.txt"
assert_eq "0" "$?" "negative-control reminder capture exit code must be 0"
NEG_REMINDER_TAIL="$(tail -n 6 "$TEST_TMP/captured-prompt-neg-reminder.txt")"
assert_contains "$NEG_REMINDER_TAIL" "REMINDER-BEGIN-LINE-REMOVED" \
  "negative control: the mutant really replaced the reminder's BEGIN line in the tail"
NEG_BEGIN_LINE="$(printf '%s\n' "$(cat "$TEST_TMP/captured-prompt-neg-reminder.txt")" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
[ -n "$NEG_BEGIN_LINE" ] || fail "negative control: mutant prompt carries no BEGIN marker to compare against"
assert_not_contains "$NEG_REMINDER_TAIL" "$NEG_BEGIN_LINE" \
  "negative control: mutant reminder drops the mutant run's own BEGIN line from the tail (the 7c assertion is red on the mutant)"

REVIEWER_BODY="$(cat "$REPO_ROOT/agents/reviewer.md")"
assert_contains "$REVIEWER_BODY" "bounded keep/cut list and a minimum shippable version" \
  "methodology reviewer must use the same bounded deliverable"
assert_contains "$REVIEWER_BODY" "MUST-FIX list is empty" \
  "methodology reviewer must use the same terminal condition"
assert_contains "$REVIEWER_BODY" "no-finding proof receipt" \
  "methodology reviewer must require an auditable no-finding trace"

# 8. Normalize volatile tokens and diff against committed golden skeleton
GOLDEN="$REPO_ROOT/evals/reviewer-bench/prompt-skeleton.golden"
NORM_CAPTURED="$(sed -E 's/[0-9a-f]{32}/<NONCE>/g' "$TEST_TMP/captured-prompt.txt")"
assert_file_exists "$GOLDEN" "golden skeleton file must exist"
GOLDEN_CONTENT="$(cat "$GOLDEN")"
assert_eq "$NORM_CAPTURED" "$GOLDEN_CONTENT" \
  "normalized assembled prompt must match committed golden skeleton (evals/reviewer-bench/prompt-skeleton.golden); if the template changed intentionally, regenerate the golden in the same commit"

# 9. Finalize
finalize_test
