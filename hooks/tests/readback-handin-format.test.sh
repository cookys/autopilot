#!/usr/bin/env bash
# readback-handin-format.test.sh — M3a (01M9QNQ3X119GC7M5ZQN438VKS): the readback result JSON
# carries the per-item handin derivation over the done_when items.
#
# The test requires scripts/lib/readback-loop.js DIRECTLY (the module's exports: parseItems,
# allMet, buildHandinText, deriveHandin — no model call, no rail, no fleet) and pins three cases
# plus the prompt contract:
#   (1) all met      — items[], all_met true, handin_text renders every reading + the Used: line;
#   (2) one unmet    — all_met false, no handin_text (fail-closed, never a handin over a miss);
#   (3) missing item — the card has 3 items, the model returned 2: the gap stays visible in items
#                     (n runs 1,3) and all_met over what WAS returned is not a pass over the card;
#   (4) prompt       — the non-converge prompt asks for the per-item row shape.
#
# Negative control (N1): mutate allMet() to return true always — case (2) must go red. Shown red
# BEFORE the pristine module is restored (red-before-green, evidence-discipline §58).
. "$(dirname "$0")/lib.sh"

LIB_SRC="$REPO_ROOT/scripts/lib/readback-loop.js"
LIB_MUT="$TEST_TMP/readback-loop-mutant.js"

run_case() {
  # run_case <module-path> <state-json-file> <status> -> one JSON line on stdout
  node -e '
const m = require(process.argv[1]);
const state = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
process.stdout.write(JSON.stringify(m.deriveHandin(state, process.argv[3])) + "\n");
' "$1" "$2" "$3"
}

# ---- fixtures: three verdict shapes over criteria[].items ------------------------------------------
ALL_MET="$TEST_TMP/all-met.json"
ONE_UNMET="$TEST_TMP/one-unmet.json"
MISSING_ITEM="$TEST_TMP/missing-item.json"
cat > "$ALL_MET" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":"e:01M9QNQ3X119GC7M5ZQN438VKS"},
  {"n":2,"text":"suites green","reading":"PASS 42","verdict":"met","evidence":""}]}]}}
EOF
cat > "$ONE_UNMET" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":"e:x"},
  {"n":2,"text":"suites green","reading":"rc 1","verdict":"unmet","evidence":""}]}]}}
EOF
cat > "$MISSING_ITEM" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""},
  {"n":3,"text":"live pinned","reading":"sha16 abc","verdict":"met","evidence":""}]}]}}
EOF

# ---- (1) all met --------------------------------------------------------------------------------------
OUT1="$(run_case "$LIB_SRC" "$ALL_MET" verdict)"; RC1=$?
assert_eq 0 "$RC1" "all-met case runs (rc)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== true) { console.error("all_met must be true, got " + out.all_met); process.exit(1); }
if (out.items.length !== 2 || out.items[0].n !== 1 || out.items[1].n !== 2) { console.error("items shape wrong"); process.exit(1); }
if (!/1\. \[met\] rail ships/.test(out.handin_text)) { console.error("handin_text missing item 1 reading"); process.exit(1); }
if (!/2\. \[met\] suites green/.test(out.handin_text)) { console.error("handin_text missing item 2 reading"); process.exit(1); }
if (!out.handin_text.includes("Used: user <seat> <evidence> <UTC>")) { console.error("Used: template line missing"); process.exit(1); }
' "$OUT1"
assert_eq 0 $? "all-met: items[], all_met true, handin_text with per-item readings + Used: line"

# ---- (2) one unmet ------------------------------------------------------------------------------------
OUT2="$(run_case "$LIB_SRC" "$ONE_UNMET" verdict)"; RC2=$?
assert_eq 0 "$RC2" "one-unmet case runs (rc)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false) { console.error("all_met must be false with an unmet item"); process.exit(1); }
if (out.handin_text !== null) { console.error("handin_text must be null when not all met"); process.exit(1); }
if (out.items.length !== 2) { console.error("items must still carry both rows"); process.exit(1); }
' "$OUT2"
assert_eq 0 $? "one-unmet: all_met false, no handin_text, items kept"

# ---- (3) missing item ---------------------------------------------------------------------------------
# The card has 3 items; the model returned only n=1 and n=3. The gap must stay visible (n runs 1,3 —
# the derivation never renumbers), and a no_verdict status must never fabricate a handin.
OUT3="$(run_case "$LIB_SRC" "$MISSING_ITEM" verdict)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.items.length !== 2 || out.items[0].n !== 1 || out.items[1].n !== 3) { console.error("missing item must stay visible (n 1,3), got " + JSON.stringify(out.items.map((x) => x.n))); process.exit(1); }
' "$OUT3"
assert_eq 0 $? "missing-item: the n gap stays visible, no silent renumbering"
OUT3B="$(run_case "$LIB_SRC" "$MISSING_ITEM" no_verdict)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false || out.handin_text !== null || out.items.length !== 0) { console.error("no_verdict must not fabricate a handin"); process.exit(1); }
' "$OUT3B"
assert_eq 0 $? "missing-item: no_verdict fabricates nothing"

# ---- (4) the prompt asks for the per-item row ----------------------------------------------------------
# prompt writes to --out; seed a state file first so the command never touches the real HOME.
printf '{"commands_run":[],"rejected_requests":[],"verdict":null}' > "$TEST_TMP/state.json"
PROMPT_FILE="$TEST_TMP/prompt.txt"
node "$LIB_SRC" prompt --state-file "$TEST_TMP/state.json" --task 01M9QNQ3X119GC7M5ZQN438VKS \
  --turn 1 --max-turns 6 --out "$PROMPT_FILE" >/dev/null 2>&1
PROMPT="$(cat "$PROMPT_FILE")"
assert_contains "$PROMPT" '"items"' "prompt asks for the items array"
assert_contains "$PROMPT" 'met|unmet|unreadable' "prompt pins the verdict vocabulary"
assert_contains "$PROMPT" 'evidence' "prompt asks for the evidence field"

# ---- (N1) negative control: allMet() always true must turn case (2) red --------------------------------
# Mutant: replace the body of allMet with `return true`. Built from the PRISTINE source; the mutant
# case-2 output must contradict the fixture (all_met true over an unmet item).
#
# Red-before-green, one run, two readings:
#   - the MUTANT module is run against case (2) and must answer all_met true — that is the red
#     case shown; if the mutant still says false the control is vacuous and this test fails;
#   - the PRISTINE module is then run against the SAME case and must answer all_met false — the
#     green the red is compared against, in this same run.
sed_mutant "$LIB_SRC" "$LIB_MUT" 's/items.every((x) => x \&\& x.verdict === .met.)/true/'
OUT_N1="$(run_case "$LIB_MUT" "$ONE_UNMET" verdict)"
if node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== true || out.handin_text === null) { console.error("mutant did not flip case 2"); process.exit(1); }
' "$OUT_N1" 2>/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "negative control is vacuous: the allMet-always-true mutant did not turn the one-unmet case red"
fi
# green in the same run: the pristine module over the same case.
OUT_RESTORE="$(run_case "$LIB_SRC" "$ONE_UNMET" verdict)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false || out.handin_text !== null) { console.error("pristine module wrong on the unmet case"); process.exit(1); }
' "$OUT_RESTORE"
assert_eq 0 $? "negative control: pristine module says all_met false where the mutant said true"

finalize_test