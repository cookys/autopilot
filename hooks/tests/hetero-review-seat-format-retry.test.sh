# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# hetero-review-seat-format-retry.test.sh — BL-0197: a seat whose answer breaks an output rule
# is re-asked ONCE on its own; the round is not voided for it. Rules are unchanged: only the
# re-ask is new. Covers (1) dispatch-review.sh marking format rejects, (2) the retry notice in
# the prompt, (3) hetero-review-loop collect retrying only the format-rejected seat.
. "$(dirname "$0")/lib.sh"

DR="$REPO_ROOT/scripts/dispatch-review.sh"
LOOP="$REPO_ROOT/scripts/hetero-review-loop.js"

# ─── (1)+(2) dispatch-review.sh: format_reject marker and retry notice ───
cat > "$TEST_TMP/diff.txt" <<'EOF'
diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1 +1 @@
-const a = 1
+const a = 2
EOF

# Fake runner: reads the prompt, answers according to $FAKE_MODE, records the prompt.
cat > "$TEST_TMP/fake-runner.sh" <<'EOF'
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
# The proof example text comes from dispatch-review.sh itself, never a copy that could drift.
pe() { sed -n "s/^PROOF_EXAMPLE_$1=\"\(.*\)\"\$/\1/p" "$DR_SRC"; }
PE_C="$(pe CHECKED)"; PE_E="$(pe EVIDENCE)"; PE_K="$(pe CONCLUSION)"
case "${FAKE_MODE:-ok}" in
  missing_evidence)
    printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=the diff and its contract; conclusion=nothing blocking remains\n%s\n' "$begin" "$end" ;;
  ok)
    printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=the diff and its contract; evidence=assignment changed in the captured diff; conclusion=nothing blocking remains\n%s\n' "$begin" "$end" ;;
  empty) : ;;
  chrome_vocab)
    # Leading chrome carrying framing vocabulary (a truncated frame) before a complete valid block.
    printf '<<AUTOPILOT-REVIEW-oops\n%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=the diff and its contract; evidence=assignment changed in the captured diff; conclusion=nothing blocking remains\n%s\n' "$begin" "$end" ;;
  example_ship_one_*)
    f="${FAKE_MODE#example_ship_one_}"
    c='my own surfaces'; e='my own observations'; k='my own conclusion'
    case "$f" in
      checked) c="$PE_C" ;;
      evidence) e="$PE_E" ;;
      conclusion) k="$PE_K" ;;
      checked_upper) c="$(printf '  %s  ' "$PE_C" | tr '[:lower:]' '[:upper:]')" ;;
    esac
    printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=%s; evidence=%s; conclusion=%s\n%s\n' "$begin" "$c" "$e" "$k" "$end" ;;
  example_ship|example_fix)
    # Copy the prompt's own worked example, swapping the placeholders for the real markers.
    hdr='Nothing to fix:'; [ "$FAKE_MODE" = example_fix ] && hdr='Something to fix:'
    printf '%s\n' "$prompt" | awk -v h="$hdr" '$0==h{c=1;next} c&&/^$/{exit} c{sub(/^    /,"");print}' \
      | sed "s|^(opening marker line)\$|$begin|; s|^(closing marker line)\$|$end|" ;;
esac
EOF
chmod +x "$TEST_TMP/fake-runner.sh"

export DR_SRC="$DR"
run_dr() { FAKE_MODE="$1" PROMPT_CAPTURE_FILE="${2:-$TEST_TMP/p.txt}" bash "$DR" --runner codex --model gpt-test --diff-file "$TEST_TMP/diff.txt" --bin "$TEST_TMP/fake-runner.sh" 2>/dev/null; }

OUT=$(run_dr missing_evidence); RC=$?
assert_eq "$RC" "1" "dr: missing evidence= is a no_verdict"
assert_contains "$OUT" '"format_reject": true' "dr: a missing proof field is marked format_reject"
OUT=$(run_dr empty); RC=$?
assert_eq "$RC" "1" "dr: empty answer is a no_verdict"
assert_not_contains "$OUT" 'format_reject' "dr: an empty answer is not a format reject (no retry)"
OUT=$(run_dr chrome_vocab); RC=$?
assert_eq "$RC" "1" "dr: leading chrome with framing vocabulary is a no_verdict"
assert_contains "$OUT" 'framing vocabulary' "dr: chrome-vocabulary reject names the vocabulary rule"
assert_contains "$OUT" '"format_reject": true' "dr: a framing-vocabulary rejection is marked format_reject (re-ask)"
OUT=$(run_dr ok); RC=$?
assert_eq "$RC" "0" "dr: well-formed answer is reviewed"
assert_not_contains "$OUT" 'format_reject' "dr: a reviewed result carries no format_reject"

# The prompt's own worked examples must satisfy the unchanged battery (an example that teaches a
# rejected format would defeat its purpose).
# Anti-copy: the proof example, copied verbatim, is itself a format reject (it triggers the one re-ask).
OUT=$(run_dr example_ship "$TEST_TMP/p-ex1.txt"); RC=$?
assert_eq "$RC" "1" "dr: copying the prompt's NO-FINDING-PROOF example verbatim is rejected"
assert_contains "$OUT" '"format_reject": true' "dr: a copied example is a format reject (re-ask)"
assert_contains "$OUT" 'do not copy the example' "dr: the reject reason says not to copy the example"
# the rendered prompt carries the expanded example, not the unexpanded variable names
assert_not_contains "$(cat "$TEST_TMP/p-ex1.txt")" '${PROOF_EXAMPLE_' "dr: the prompt has no literal \${PROOF_EXAMPLE_ placeholder"
assert_contains "$(cat "$TEST_TMP/p-ex1.txt")" "NO-FINDING-PROOF: checked=$(sed -n 's/^PROOF_EXAMPLE_CHECKED="\(.*\)"$/\1/p' "$DR");" "dr: the prompt shows the expanded NO-FINDING-PROOF example"
OUT=$(run_dr example_ship_one_checked_upper); RC=$?
assert_eq "$RC" "1" "dr: the example checked field with changed case and padding is still rejected"
for fld in checked evidence conclusion; do
  OUT=$(run_dr "example_ship_one_$fld"); RC=$?
  assert_eq "$RC" "1" "dr: repeating only the example $fld field verbatim is rejected"
done
OUT=$(run_dr ok); RC=$?
assert_eq "$RC" "0" "dr: a proof with its own wording is still accepted"
# FORMAT_REJECT inherited from the environment must not mark a non-format failure.
OUT=$(FORMAT_REJECT=1 run_dr empty); RC=$?
assert_eq "$RC" "1" "dr: empty answer with inherited FORMAT_REJECT=1 is still a no_verdict"
assert_not_contains "$OUT" 'format_reject' "dr: an inherited FORMAT_REJECT does not mark a transport-class failure"
OUT=$(run_dr example_fix "$TEST_TMP/p-ex2.txt"); RC=$?
assert_eq "$RC" "0" "dr: the prompt's FINDINGS example is accepted by the battery"
assert_contains "$OUT" '"verdict": "FIX-THEN-SHIP"' "dr: the findings example parses to FIX-THEN-SHIP"
assert_contains "$OUT" 'retry-unbounded' "dr: the findings example keeps its finding lines"

AUTOPILOT_REVIEW_RETRY_NOTE="NO-FINDING-PROOF must contain non-empty checked, evidence, and conclusion fields" run_dr ok "$TEST_TMP/p-note.txt" > /dev/null
assert_contains "$(cat "$TEST_TMP/p-note.txt")" "Retry notice: your previous answer to this same review was discarded because: NO-FINDING-PROOF must contain" "dr: retry note appears in the prompt"
run_dr ok "$TEST_TMP/p-plain.txt" > /dev/null
assert_not_contains "$(cat "$TEST_TMP/p-plain.txt")" "Retry notice" "dr: no retry note without the env"

# ─── (3) hetero-review-loop collect ───
SCRATCH_REPO="$TEST_TMP/repo"
mkdir -p "$SCRATCH_REPO/scripts"
(
  cd "$SCRATCH_REPO"
  git init -q; git config user.email t@example.com; git config user.name T
  echo a > file.txt; git add file.txt; git commit -q -m c1
  echo b > file.txt; git add file.txt; git commit -q -m c2
)
BASE=$(git -C "$SCRATCH_REPO" rev-parse HEAD)
(cd "$SCRATCH_REPO" && git checkout -q -b work && echo w >> file.txt && git commit -q -am c3)
cp "$REPO_ROOT/scripts/check-redispatch-prompt.sh" "$SCRATCH_REPO/scripts/"

# Stateful stub dispatcher. Per-seat mode: STUB_MODE_<seat>; calls counted in $STUB_COUNT_DIR.
cat > "$SCRATCH_REPO/scripts/dispatch-review.sh" <<'EOF'
#!/usr/bin/env bash
n_file="$STUB_COUNT_DIR/$STUB_SEAT_ID"
n=$(( $(cat "$n_file" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$n_file"
[ -n "${AUTOPILOT_REVIEW_RETRY_NOTE:-}" ] && echo "$AUTOPILOT_REVIEW_RETRY_NOTE" > "$STUB_COUNT_DIR/$STUB_SEAT_ID.note"
[ -n "${AUTOPILOT_REVIEW_SELF_RETRY:-}" ] && echo "$AUTOPILOT_REVIEW_SELF_RETRY" > "$STUB_COUNT_DIR/$STUB_SEAT_ID.self_retry"
# Seat-gap substitution reuses the same seat id. Fail those substitute models so a
# format/transport gap stays a gap; otherwise grok would inherit STUB_MODE_s1.
MODEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$MODEL" = "grok-4.7" ] || [ "$MODEL" = "gpt-6.1-terra" ]; then
  echo '{"status": "no_verdict", "verdict": null, "findings": "", "no_finding_proof": null, "error": "runner timed out"}'
  exit 1
fi
VAR="STUB_MODE_${STUB_SEAT_ID}"
mode="${!VAR:-ok}"
good='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
fmt='{"status": "no_verdict", "verdict": null, "findings": "", "no_finding_proof": null, "error": "NO-FINDING-PROOF must contain non-empty checked, evidence, and conclusion fields", "format_reject": true, "usage": {"input_tokens": 7}}'
tr='{"status": "no_verdict", "verdict": null, "findings": "", "no_finding_proof": null, "error": "runner timed out"}'
case "$mode" in
  ok) echo "$good" ;;
  fmt_then_ok) if [ "$n" -eq 1 ]; then echo "$fmt"; exit 1; else echo "$good"; fi ;;
  fmt_always) echo "$fmt"; exit 1 ;;
  transport) echo "$tr"; exit 1 ;;
esac
EOF
chmod +x "$SCRATCH_REPO/scripts/dispatch-review.sh"
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$SCRATCH_REPO/scripts/dispatch-review.sh"
unset STUB_SEAT_RESPONSE STUB_RESPONSE_s0 STUB_RESPONSE_s1

collect() { # <phase> <loop script>
  rm -rf "$TEST_TMP/counts-$1"; mkdir -p "$TEST_TMP/counts-$1"
  STUB_COUNT_DIR="$TEST_TMP/counts-$1" node "${2:-$LOOP}" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$TEST_TMP/ledger" \
    --phase "$1" --generation 1 --branch work --phase-base "$BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" 2>&1
}

# T1: s1 breaks format once, then answers properly -> round survives, only s1 re-asked.
export STUB_MODE_s0=ok STUB_MODE_s1=fmt_then_ok
T1=$(collect t1); T1_RC=$?
assert_exit_code "$T1_RC" "0" "retry: format-rejected seat re-asked once and the round is not seat_gap"
assert_eq "$(cat "$TEST_TMP/counts-t1/s1")" "2" "retry: failing seat dispatched twice"
assert_eq "$(cat "$TEST_TMP/counts-t1/s0")" "1" "retry: healthy seat dispatched once (not re-run)"
assert_contains "$(cat "$TEST_TMP/counts-t1/s1.note")" "evidence" "retry: second ask carries the previous failure reason"
assert_file_absent "$TEST_TMP/counts-t1/s0.note" "retry: healthy seat got no retry note"
# hetero-review-loop owns the only format re-ask; it disables dispatch-review.sh's outer
# self-retry so the layers never stack into two rounds (2 asks, not 3 or 4).
assert_eq "$(cat "$TEST_TMP/counts-t1/s1.self_retry")" "0" "retry: loop disables dispatch-review self-retry (AUTOPILOT_REVIEW_SELF_RETRY=0)"
assert_eq "$(cat "$TEST_TMP/counts-t1/s0.self_retry")" "0" "retry: healthy seat also sees self-retry disabled"
assert_contains "$(cat "$TEST_TMP/ledger/review-t1/g1/seat-s1.json")" '"format_retry"' "retry: ledger seat artifact records the retry"
assert_contains "$(cat "$TEST_TMP/ledger/review-t1/g1/seat-s1.json")" '"outcome": "reviewed"' "retry: ledger records the outcome"
assert_contains "$T1" "format retry 1/1" "retry: log line names the seat attempt"

# T2: both attempts fail format -> failure recorded exactly as before (seat_gap), only one extra ask.
export STUB_MODE_s1=fmt_always
T2=$(collect t2); T2_RC=$?
assert_exit_code "$T2_RC" "1" "retry: two format failures still void the round"
assert_eq "$(cat "$TEST_TMP/counts-t2/s1")" "3" "retry: at most one re-ask, then one substitute attempt that also fails"
assert_contains "$(cat "$TEST_TMP/ledger/review-t2/chain.json")" '"reason": "seat_gap"' "retry: second failure is a seat_gap as today"
assert_contains "$(cat "$TEST_TMP/ledger/review-t2/g1/seat-s1.json")" '"outcome": "still_rejected"' "retry: ledger records the second failure"
assert_contains "$(cat "$TEST_TMP/ledger/review-t2/g1/seat-s1.json")" '"format_reject": true' "retry: format_reject survives the non-zero-exit branch from the dispatch-review JSON into the seat artifact"
assert_contains "$(cat "$TEST_TMP/ledger/review-t2/g1/seat-s1.json")" '"first_usage": {' "retry: the first attempt's usage is kept on format_retry"

# T3: transport failure -> no re-ask.
export STUB_MODE_s1=transport
T3=$(collect t3); T3_RC=$?
assert_exit_code "$T3_RC" "1" "retry: transport failure still gaps the round"
assert_eq "$(cat "$TEST_TMP/counts-t3/s1")" "2" "retry: transport failure is not re-asked; one substitute attempt also fails"
assert_not_contains "$(cat "$TEST_TMP/ledger/review-t3/g1/seat-s1.json")" 'format_retry' "retry: no retry record for a transport failure"

# Negative control: remove the re-ask branch and T1 must go red.
MUT="$TEST_TMP/mut"; mkdir -p "$MUT"; cp -r "$REPO_ROOT/scripts" "$MUT/scripts"; ln -s "$REPO_ROOT/src" "$MUT/src"
node -e '
  const fs = require("fs"); const f = process.argv[1];
  const o = "while (attempts < FORMAT_RETRY_LIMIT && isFormatReject(result)) {";
  const s = fs.readFileSync(f, "utf8"); if (s.split(o).length !== 2) { console.error("MUTATION TARGET NOT UNIQUE"); process.exit(3); }
  fs.writeFileSync(f, s.replace(o, () => "while (false) {"));' "$MUT/scripts/hetero-review-loop.js" || fail "mutation setup failed"
export STUB_MODE_s1=fmt_then_ok
TM=$(collect tm "$MUT/scripts/hetero-review-loop.js"); TM_RC=$?
assert_exit_code "$TM_RC" "1" "negative control: without the re-ask branch the same input voids the round"
assert_eq "$(cat "$TEST_TMP/counts-tm/s1")" "2" "negative control: without the re-ask branch the seat is asked once, then one substitute attempt fails"

# Negative control for the env propagation: a mutant loop that omits
# AUTOPILOT_REVIEW_SELF_RETRY=0 leaves the marker empty, so the assertion above goes red.
MUT_ENV="$TEST_TMP/mut-env"
mkdir -p "$MUT_ENV/scripts"
for entry in "$REPO_ROOT"/scripts/*; do
  base="$(basename "$entry")"
  [ "$base" = "hetero-review-loop.js" ] && continue
  ln -s "$entry" "$MUT_ENV/scripts/$base"
done
ln -s "$REPO_ROOT/src" "$MUT_ENV/src"
cp "$REPO_ROOT/scripts/hetero-review-loop.js" "$MUT_ENV/scripts/hetero-review-loop.js"
node -e '
  const fs = require("fs"); const f = process.argv[1];
  const s = fs.readFileSync(f, "utf8");
  const line = "    childEnv.AUTOPILOT_REVIEW_SELF_RETRY = \x270\x27;\n";
  if (s.split(line).length !== 2) { console.error("MUTATION TARGET NOT UNIQUE"); process.exit(3); }
  fs.writeFileSync(f, s.replace(line, ""));' "$MUT_ENV/scripts/hetero-review-loop.js" || fail "env mutation setup failed"
export STUB_MODE_s0=ok STUB_MODE_s1=fmt_then_ok
TE=$(collect te "$MUT_ENV/scripts/hetero-review-loop.js"); TE_RC=$?
assert_exit_code "$TE_RC" "0" "negative control: mutant loop still reviews"
assert_eq "$(cat "$TEST_TMP/counts-te/s1")" "2" "negative control: mutant loop still asks twice"
assert_file_absent "$TEST_TMP/counts-te/s1.self_retry" "negative control: without the env line the stub sees no self-retry marker (T1 assertion is red)"

finalize_test
