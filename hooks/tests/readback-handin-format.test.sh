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
# (3b) malformed / duplicate row — all_met false, handin_text null (the fail-closed fix: a row
#                    parseItems cannot carry is never silently skipped over a certified subset);
#   (3c) incomplete card — two criteria, the second carrying NO usable items array (omitted, [],
#                    null, or a single object instead of a list) — all_met false, handin_text null
#                    (a criterion whose items never arrive is a dropped criterion: never a handin
#                    over a partial card);
#   (4) prompt       — the non-converge prompt asks for the per-item row shape.
#
# Negative control (N1): mutate allMet() to ignore the per-item verdict — case (2) must go red.
# Shown red BEFORE the pristine module is restored (red-before-green, evidence-discipline §58).
# Negative control (N2): strip deriveHandin's fail-closed guard — the (3c) cases then certify
# all_met over an incomplete card; that mutant must be shown red in the same run, with the
# pristine module green on the same fixtures. This is the regression pin for the M3A2 fix.
. "$(dirname "$0")/lib.sh"

LIB_SRC="$REPO_ROOT/scripts/lib/readback-loop.js"
LIB_MUT="$TEST_TMP/readback-loop-mutant.js"
LIB_MUT_N2="$TEST_TMP/readback-loop-mutant-n2.js"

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
# the derivation never renumbers), all_met must be FALSE over the incomplete card (a surviving
# subset is not a pass), and a no_verdict status must never fabricate a handin.
OUT3="$(run_case "$LIB_SRC" "$MISSING_ITEM" verdict)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.items.length !== 2 || out.items[0].n !== 1 || out.items[1].n !== 3) { console.error("missing item must stay visible (n 1,3), got " + JSON.stringify(out.items.map((x) => x.n))); process.exit(1); }
if (out.all_met !== false) { console.error("all_met must be false when a card item is absent"); process.exit(1); }
if (out.handin_text !== null) { console.error("handin_text must be null when a card item is absent"); process.exit(1); }
' "$OUT3"
assert_eq 0 $? "missing-item: the n gap stays visible, all_met false, no handin over the gap"
OUT3B="$(run_case "$LIB_SRC" "$MISSING_ITEM" no_verdict)"
node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false || out.handin_text !== null || out.items.length !== 0) { console.error("no_verdict must not fabricate a handin"); process.exit(1); }
' "$OUT3B"
assert_eq 0 $? "missing-item: no_verdict fabricates nothing"

# ---- (3b) malformed and duplicate rows fail closed ------------------------------------------------------
# Two cards, both of which parseItems cannot carry whole:
#   dup          — n=1 appears twice (met then unmet): a duplicate row is a dropped row, and
#                  certifying the surviving subset would say all_met over a contradicted item;
#   bad-verdict  — one item with verdict "fail" (not in the vocabulary): the row is dropped, so
#                  the card has zero surviving rows and must not certify.
DUP_ITEM="$TEST_TMP/dup-item.json"
BAD_VERDICT="$TEST_TMP/bad-verdict.json"
cat > "$DUP_ITEM" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""},
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"unmet","evidence":""}]}]}}
EOF
cat > "$BAD_VERDICT" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"fail","evidence":""}]}]}}
EOF
for F in "$DUP_ITEM" "$BAD_VERDICT"; do
  OUTD="$(run_case "$LIB_SRC" "$F" verdict)"
  node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false) { console.error("all_met must be false over a dropped/malformed/duplicate row, got " + out.all_met); process.exit(1); }
if (out.handin_text !== null) { console.error("handin_text must be null over a dropped/malformed/duplicate row"); process.exit(1); }
' "$OUTD"
  assert_eq 0 $? "malformed/duplicate rows: all_met false, no handin_text ($(basename "$F"))"
done

# ---- (3c) incomplete card: a criterion whose items never arrive fails closed --------------------------
# The M3A2 fail-open: a multi-criterion verdict where a trailing criterion omits items, carries
# items:[], items:null or a single item object ({"n":2,"verdict":"unmet"}) instead of a list. The
# first criterion alone is a complete met card, so countRawItems===items.length and allMet() both
# pass over the SURVIVING subset — before the fix this certified all_met true and emitted handin_text
# over a dropped/unmet second criterion. Each fixture must answer all_met false, handin_text null.
# The first fixture carries a real second criterion with an UNMET item (items omitted entirely):
# the unmet verdict is what was dropped, so the fix must not merely keep allMet's verdict check.
OMIT_ITEMS="$TEST_TMP/omit-items.json"
EMPTY_ITEMS="$TEST_TMP/empty-items.json"
NULL_ITEMS="$TEST_TMP/null-items.json"
OBJ_ITEMS="$TEST_TMP/obj-items.json"
SPLIT_ITEMS="$TEST_TMP/split-items.json"
cat > "$SPLIT_ITEMS" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""},
  {"n":2,"text":"suites green","reading":"rc 0","verdict":"met","evidence":""}]},
  {"n":2,"items":[]}]}}
EOF
cat > "$OMIT_ITEMS" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""}]},
  {"n":2,"text":"suites green","reading":"rc 1","verdict":"unmet","matches":false,"missing_step":null}]}}
EOF
cat > "$EMPTY_ITEMS" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""}]},
  {"n":2,"items":[]}]}}
EOF
cat > "$NULL_ITEMS" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""}]},
  {"n":2,"items":null}]}}
EOF
cat > "$OBJ_ITEMS" <<'EOF'
{"verdict":{"criteria":[{"n":1,"items":[
  {"n":1,"text":"rail ships","reading":"rc 0","verdict":"met","evidence":""}]},
  {"n":2,"items":{"n":2,"verdict":"unmet"}}]}}
EOF
for F in "$OMIT_ITEMS" "$EMPTY_ITEMS" "$NULL_ITEMS" "$OBJ_ITEMS" "$SPLIT_ITEMS"; do
  OUTC="$(run_case "$LIB_SRC" "$F" verdict)"
  node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false) { console.error("all_met must be false over an incomplete card (trailing criterion carries no items array), got " + out.all_met); process.exit(1); }
if (out.handin_text !== null) { console.error("handin_text must be null over an incomplete card"); process.exit(1); }
' "$OUTC"
  assert_eq 0 $? "incomplete card: all_met false, no handin_text ($(basename "$F"))"
done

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

# ---- (N1) negative control: allMet() ignoring the verdict must turn case (2) red ------------------------
# Mutant: the per-item verdict check inside allMet() replaced by `true` — an "unmet" row then reads
# as met. Built from the PRISTINE source; the mutant case-2 output must contradict the fixture
# (all_met true over an unmet item).
#
# Red-before-green, one run, two readings:
#   - the MUTANT module is run against case (2) and must answer all_met true — that is the red
#     case shown; if the mutant still says false the control is vacuous and this test fails;
#   - the PRISTINE module is then run against the SAME case and must answer all_met false — the
#     green the red is compared against, in this same run.
sed_mutant "$LIB_SRC" "$LIB_MUT" 's/x\.verdict === .met. \&\&/true \&\&/'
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

# ---- (N2) negative control: stripping the M3A2 completeness guard must turn case (3c) red ---------------
# Mutant: incompleteCriteria() returns false unconditionally — the fail-closed guard removed, the
# pre-fix fail-open restored. The mutant must answer all_met TRUE over the incomplete-card
# fixtures (and emit handin_text); if it still says false the control is vacuous and this test
# fails. Red-before-green in one run, then the PRISTINE module answers all_met false, handin_text
# null over the same fixtures.
sed_mutant "$LIB_SRC" "$LIB_MUT_N2" 's/^function incompleteCriteria(criteria, items) {$/function incompleteCriteria(criteria, items) { return false;/'
for F in "$OMIT_ITEMS" "$EMPTY_ITEMS" "$NULL_ITEMS" "$OBJ_ITEMS" "$SPLIT_ITEMS"; do
  OUT_N2="$(run_case "$LIB_MUT_N2" "$F" verdict)"
  if node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== true || out.handin_text === null) { console.error("mutant did not flip 3c"); process.exit(1); }
' "$OUT_N2" 2>/dev/null; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "negative control is vacuous: the guard-stripped mutant did not turn $(basename "$F") red"
  fi
done
# green in the same run: the pristine module over the same fixtures.
for F in "$OMIT_ITEMS" "$EMPTY_ITEMS" "$NULL_ITEMS" "$OBJ_ITEMS" "$SPLIT_ITEMS"; do
  OUT_N2_RESTORE="$(run_case "$LIB_SRC" "$F" verdict)"
  node -e '
const out = JSON.parse(process.argv[1]);
if (out.all_met !== false || out.handin_text !== null) { console.error("pristine module wrong on the incomplete-card case"); process.exit(1); }
' "$OUT_N2_RESTORE"
  assert_eq 0 $? "negative control N2: pristine module says all_met false where the guard-stripped mutant said true ($(basename "$F"))"
done

finalize_test