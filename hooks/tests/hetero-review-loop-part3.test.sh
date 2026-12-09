#!/usr/bin/env bash
# suite-timeout-secs: 900
# hetero-review-loop.sh part split out of hetero-review-loop.test.sh so the parts run in parallel (shared fixtures: lib/hetero-review-loop-prelude.sh)
. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"
# ─── New verification tests ───

# Test 1: all four line shapes for all four severity words
# Shapes:
# 1) Severity glyph alone at the start of the line
# 2) Severity glyph followed by the plain severity word
# 3) Plain severity word alone with no glyph
# 4) Severity glyph immediately followed by a bracketed id (glyph then whitespace then open bracket)
T1_FINDINGS_TEXT=$(cat << 'EOF'
🔴
SQL injection reported via glyph alone
class: glyph-alone
class_sites: a.js:1
🟠 Major
Unhandled promise reported via glyph plus word
class: glyph-word
class_sites: b.js:2
Minor
Unused import reported via plain word alone
class: plain-word
class_sites: c.js:3
🔵 [sugg-101]
Naming nit reported via glyph followed by bracket
class: glyph-bracket
class_sites: d.js:4
EOF
)
export STUB_SEAT_RESPONSE="$(node -e 'console.log(JSON.stringify({status: "reviewed", verdict: "FIX-THEN-SHIP", findings: process.argv[1]}));' "$T1_FINDINGS_TEXT")"
T1_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test1 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T1_RC=$?
assert_exit_code "$T1_RC" "0" "test 1: exits 0 when parsing all four line shapes"
T1_FINDINGS_FILE="$LEDGER/review-p_test1/g1/findings.json"
assert_file_exists "$T1_FINDINGS_FILE" "test 1: findings.json exists"
T1_SEVS=$(node -e '
  const f = JSON.parse(fs.readFileSync(process.argv[1])).findings;
  console.log(f.map(x => x.severity).join(","));
' "$T1_FINDINGS_FILE")
assert_eq "$T1_SEVS" "Critical,Major,Minor,Suggestion" "test 1: extracted severities match Critical,Major,Minor,Suggestion"

# Test 2: non-empty unparseable findings text must fail closed (status 1, aborted with parse_failed, no findings.json)
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "Some unparseable free text that does not match any severity pattern at all."}'
T2_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T2_RC=$?
assert_exit_code "$T2_RC" "1" "test 2: exits 1 when findings text is unparseable"
assert_file_absent "$LEDGER/review-p_test2/g1/findings.json" "test 2: findings.json must not be written"
assert_file_exists "$LEDGER/review-p_test2/chain.json" "test 2: chain.json exists"
T2_CHAIN=$(cat "$LEDGER/review-p_test2/chain.json")
assert_contains "$T2_CHAIN" '"status": "aborted"' "test 2: chain entry status is aborted"
assert_contains "$T2_CHAIN" '"reason": "parse_failed"' "test 2: chain entry reason is parse_failed"

# Test 2g: a seat heading a finding with a symbol outside the four-level vocabulary (green circle) must not
# abort the round: the finding is kept (never dropped), filed at Major, and flagged severity_unrecognised.
T2G_FINDINGS_TEXT=$(cat << 'EOF2'
🟢 [glm-1] looks fine but check the retry path
detail line that must stay with the finding
🔴
Real critical from the same seat
EOF2
)
export STUB_SEAT_RESPONSE="$(node -e 'console.log(JSON.stringify({status: "reviewed", verdict: "FIX-THEN-SHIP", findings: process.argv[1]}));' "$T2G_FINDINGS_TEXT")"
T2G_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2g --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T2G_RC=$?
assert_exit_code "$T2G_RC" "0" "test 2g: unrecognised severity symbol does not abort the round"
T2G_FILE="$LEDGER/review-p_test2g/g1/findings.json"
assert_file_exists "$T2G_FILE" "test 2g: findings.json written"
T2G_SUMMARY=$(node -e '
  const f = JSON.parse(fs.readFileSync(process.argv[1])).findings;
  console.log(f.length + "|" + f.map(x => x.severity + ":" + (x.severity_unrecognised ? "flag" : "noflag") + ":" + (x.text.includes("detail line that must stay") ? "kept" : "lost")).join(","));
' "$T2G_FILE")
assert_eq "$T2G_SUMMARY" "2|Major:flag:kept,Critical:noflag:lost" "test 2g: both findings kept, the unrecognised one flagged at Major with its body intact"
assert_contains "$T2G_OUT" "outside the four-level vocabulary" "test 2g: stderr names the unrecognised symbol"

# Test 2h: the reported incident shape: the seat's ONLY finding is headed by the green circle. Before the
# fix this aborted the whole round (rc=1, parse_failed, no findings.json); now the round succeeds.
export STUB_SEAT_RESPONSE="$(node -e 'console.log(JSON.stringify({status: "reviewed", verdict: "FIX-THEN-SHIP", findings: "\u{1F7E2} [glm-9] only finding, green circle\nbody line"}));')"
T2H_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2h --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T2H_RC=$?
assert_exit_code "$T2H_RC" "0" "test 2h: a seat whose only finding uses an unrecognised symbol does not abort the round"
T2H_SUMMARY=$(node -e '
  const f = JSON.parse(fs.readFileSync(process.argv[1])).findings;
  console.log(f.length + "|" + f[0].severity + "|" + f[0].severity_unrecognised + "|" + f[0].original_severity_symbol + "|" + f[0].text.includes("body line"));
' "$LEDGER/review-p_test2h/g1/findings.json")
assert_eq "$T2H_SUMMARY" "1|Major|true|$(node -e 'process.stdout.write("\u{1F7E2}")')|true" "test 2h: the finding is kept at Major, flagged, original symbol recorded, body intact"

# Test 2d (negative control): the aborted generation left real evidence on disk (range.json, diff.txt);
# collecting the SAME generation number again must be refused (generation numbers are never
# reused, including aborted ones) and must NOT delete/recreate that directory.
assert_file_exists "$LEDGER/review-p_test2/g1/range.json" "test 2d: aborted generation's range.json exists before re-collect"
T2D_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T2D_RC=$?
assert_exit_code "$T2D_RC" "1" "test 2d: re-collecting the same generation after an abort is refused"
assert_file_exists "$LEDGER/review-p_test2/g1/range.json" "test 2d: aborted generation's range.json still present after refused re-collect (not deleted)"

# Test 2e (negative control, continued): collecting the NEXT generation number after an abort is
# accepted, continues from the aborted generation's base, and leaves the aborted generation's
# evidence directory (g1) completely untouched — never renamed, moved, or deleted — while the
# aborted chain.json entry itself stays in place, referenced alongside the new generation's entry.
T2E_G1_RANGE_BEFORE=$(cat "$LEDGER/review-p_test2/g1/range.json")
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
T2E_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2 --generation 2 --branch work --seats "gpt-m1/low@codex" 2>&1); T2E_RC=$?
assert_exit_code "$T2E_RC" "0" "test 2e: collecting the next generation number after an abort is accepted"
assert_file_exists "$LEDGER/review-p_test2/g2/findings.json" "test 2e: fresh g2 directory has findings.json"
T2E_G1_RANGE_AFTER=$(cat "$LEDGER/review-p_test2/g1/range.json")
assert_eq "$T2E_G1_RANGE_BEFORE" "$T2E_G1_RANGE_AFTER" "test 2e: aborted g1 evidence directory is byte-for-byte untouched by the g2 collect"
T2E_CHAIN_LEN=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1])).length);' "$LEDGER/review-p_test2/chain.json")
assert_eq "$T2E_CHAIN_LEN" "2" "test 2e: chain.json has both the aborted g1 entry and the new g2 entry"
T2E_G1_STATUS=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1])).find((c) => c.generation === 1).status);' "$LEDGER/review-p_test2/chain.json")
assert_eq "$T2E_G1_STATUS" "aborted" "test 2e: g1 entry in chain.json is still status aborted, unmodified (referenced, not overwritten)"

# Test 2f: base inheritance is explicit, not implied — g2 starts from the aborted g1's base.
T2F_G1_BASE=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1])).find((c) => c.generation === 1).base);' "$LEDGER/review-p_test2/chain.json")
T2F_G2_BASE=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1])).find((c) => c.generation === 2).base);' "$LEDGER/review-p_test2/chain.json")
assert_eq "$T2F_G2_BASE" "$T2F_G1_BASE" "test 2f: g2.base equals the aborted g1's base (nothing advanced)"
assert_eq "$T2F_G2_BASE" "$PHASE_BASE" "test 2f: and that base is the phase base"

# Test 2g (reader side): a chain that PASSES THROUGH an aborted generation is a valid receipt.
# Found live on fleet-comms Phase 6 (2026-09-11): g1 aborted because the branch moved during
# collection, g2 finalized SHIP-AS-IS, and the checker refused the receipt with
# "Chain entry generation 1 status is 'aborted' (expected 'finalized')" — contradicting the
# writer's own documented semantics (tests 2d/2e/4 above). The aborted entry must be
# contiguity-neutral: it sits where a base was expected, contributes nothing, and the next
# finalized entry inherits its base.
cat << 'EOF' > "$TEST_TMP/disp_test2_g2.json"
{ "schema_version": 1, "phase": "p_test2", "generation": 2, "findings": [] }
EOF
T2G_FIN_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2 --generation 2 --branch work --dispositions "$TEST_TMP/disp_test2_g2.json" 2>&1); T2G_FIN_RC=$?
assert_exit_code "$T2G_FIN_RC" "0" "test 2g: finalizing g2 after an aborted g1 exits 0"
assert_file_exists "$LEDGER/receipt-p_test2.json" "test 2g: receipt written"
T2G_CHK_OUT=$(node "$REPO_ROOT/scripts/check-phase-review-receipt.js" --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2 --branch work --phase-base "$PHASE_BASE" 2>&1); T2G_CHK_RC=$?
assert_exit_code "$T2G_CHK_RC" "0" "test 2g: receipt checker accepts a chain that passes through an aborted generation (was: exit 1, 'expected finalized')"

# Test 2h (negative control): a chain that ENDS on an aborted generation is not a receipt.
# The g1 directory is NOT dead scaffold: the checker requires each chain entry's
# evidence directory to exist before it classifies the entry, so without it the
# refusal is "missing directory", not the "aborted last entry" this test is for.
mkdir -p "$LEDGER/review-p_test2h/g1"
cat << 'EOF' > "$LEDGER/review-p_test2h/chain.json"
[ { "generation": 1, "base": "PHASE_BASE_PLACEHOLDER", "status": "aborted", "reason": "parse_failed" } ]
EOF
sed -i "s/PHASE_BASE_PLACEHOLDER/$PHASE_BASE/" "$LEDGER/review-p_test2h/chain.json"
cp "$LEDGER/receipt-p_test2.json" "$LEDGER/receipt-p_test2h.json"
node -e '
const fs=require("fs"); const r=JSON.parse(fs.readFileSync(process.argv[1])); r.phase="p_test2h";
r.chain=JSON.parse(fs.readFileSync(process.argv[2])); fs.writeFileSync(process.argv[1], JSON.stringify(r,null,2));
' "$LEDGER/receipt-p_test2h.json" "$LEDGER/review-p_test2h/chain.json"
T2H_OUT=$(node "$REPO_ROOT/scripts/check-phase-review-receipt.js" --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2h --branch work --phase-base "$PHASE_BASE" 2>&1); T2H_RC=$?
assert_exit_code "$T2H_RC" "1" "test 2h: a chain ending on an aborted generation is refused"
assert_contains "$T2H_OUT" "aborted" "test 2h: the refusal names the aborted generation"

# Test 2b: SHIP-AS-IS with findings "none" and non-empty no_finding_proof succeeds with 0 findings and pending status
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "none", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
T2B_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2b --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T2B_RC=$?
assert_exit_code "$T2B_RC" "0" "test 2b: exits 0 for SHIP-AS-IS with proof"
assert_file_exists "$LEDGER/review-p_test2b/g1/findings.json" "test 2b: findings.json written"
assert_contains "$(cat "$LEDGER/review-p_test2b/g1/findings.json")" '"findings": []' "test 2b: findings array is empty"
assert_contains "$(cat "$LEDGER/review-p_test2b/chain.json")" '"status": "pending"' "test 2b: chain entry status is pending"
assert_contains "$T2B_OUT" '"proof_present": true' "test 2b: summary records proof_present true"

# Test 2c: SHIP-AS-IS with findings "none" and empty no_finding_proof treated as no_verdict (gap)
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "none", "no_finding_proof": ""}'
T2C_OUT_NOGAP=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2c_nogap --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T2C_RC_NOGAP=$?
assert_exit_code "$T2C_RC_NOGAP" "1" "test 2c: exits 1 when SHIP-AS-IS lacks proof and gap not allowed"
assert_contains "$T2C_OUT_NOGAP" "Review seat gap detected on seat(s): s0" "test 2c: gap detected on unproven seat"
# Backlog: a seat gap without --allow-seat-gap must record the generation aborted, not strand it
# (g1/ on disk, no chain entry => g1 cannot be re-run and g2 fails "Contiguous chain broken").
assert_file_exists "$LEDGER/review-p_test2c_nogap/chain.json" "test 2c: gap without --allow-seat-gap still writes a chain entry"
assert_contains "$(cat "$LEDGER/review-p_test2c_nogap/chain.json")" '"reason": "seat_gap"' "test 2c: chain entry recorded aborted (seat_gap)"
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "none", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
T2C_G2_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2c_nogap --generation 2 --branch work --seats "gpt-m1/low@codex" 2>&1); T2C_G2_RC=$?
assert_exit_code "$T2C_G2_RC" "0" "test 2c: generation 2 collects after the gap-aborted generation 1 (was: Contiguous chain broken)"
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "none", "no_finding_proof": ""}'

T2C_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test2c --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" --allow-seat-gap 2>&1); T2C_RC=$?
# v2.36.5: 0 of 1 seats reviewed is below any floor — the generation is recorded aborted
# (seat_gap_below_min), never a pending entry the checker would refuse forever.
assert_exit_code "$T2C_RC" "1" "test 2c: 0 of 1 reviewed with --allow-seat-gap is below the floor ⇒ exit 1"
assert_contains "$(cat "$LEDGER/review-p_test2c/chain.json")" '"reason": "seat_gap_below_min"' "test 2c: chain entry recorded aborted (seat_gap_below_min)"
assert_file_exists "$LEDGER/review-p_test2c/g1/seat-s0.json" "test 2c: the unproven seat artifact is still on disk (evidence kept, raw dispatch output)"

# Test 3: chain immutability: run collect once (pending), run again for same generation -> exits 1 without modifying entry
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
T3_OUT1=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test3 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T3_RC1=$?
assert_exit_code "$T3_RC1" "0" "test 3: first collect exits 0"
T3_CHAIN_BEFORE=$(cat "$LEDGER/review-p_test3/chain.json")
T3_OUT2=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test3 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T3_RC2=$?
assert_exit_code "$T3_RC2" "1" "test 3: second collect for same generation exits 1"
T3_CHAIN_AFTER=$(cat "$LEDGER/review-p_test3/chain.json")
assert_eq "$T3_CHAIN_BEFORE" "$T3_CHAIN_AFTER" "test 3: chain.json unchanged on refused rerun"

# Test 4: an existing chain entry for a generation — of ANY status, including 'aborted' — is
# never reused/replaced by a fresh collect on that same generation number. Only the next
# generation number can proceed.
mkdir -p "$LEDGER/review-p_test4"
cat << 'EOF' > "$LEDGER/review-p_test4/chain.json"
[
  {
    "generation": 1,
    "base": "dummy_base",
    "status": "aborted",
    "reason": "parse_failed"
  }
]
EOF
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
T4_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test4 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T4_RC=$?
assert_exit_code "$T4_RC" "1" "test 4: collect refuses to reuse generation 1 while an aborted entry for it exists"
T4_CHAIN_LEN=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1])).length);' "$LEDGER/review-p_test4/chain.json")
assert_eq "$T4_CHAIN_LEN" "1" "test 4: chain still has exactly 1 entry (untouched, not replaced)"
T4_STATUS=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1]))[0].status);' "$LEDGER/review-p_test4/chain.json")
assert_eq "$T4_STATUS" "aborted" "test 4: existing entry status is unchanged (still aborted)"

# Test 5: malformed chain.json (not valid JSON or wrong top-level shape) exits 1 and file left unchanged
mkdir -p "$LEDGER/review-p_test5a"
echo "this is not json {[" > "$LEDGER/review-p_test5a/chain.json"
T5A_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test5a --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T5A_RC=$?
assert_exit_code "$T5A_RC" "1" "test 5a: exits 1 on invalid JSON chain.json"
assert_eq "$(cat "$LEDGER/review-p_test5a/chain.json")" "this is not json {[" "test 5a: malformed file left unchanged"

mkdir -p "$LEDGER/review-p_test5b"
echo '{"not": "an array"}' > "$LEDGER/review-p_test5b/chain.json"
T5B_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test5b --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T5B_RC=$?
assert_exit_code "$T5B_RC" "1" "test 5b: exits 1 on non-array chain.json"
assert_eq "$(cat "$LEDGER/review-p_test5b/chain.json")" '{"not": "an array"}' "test 5b: non-array file left unchanged"

# Test 6: rogue scripts/dispatch-review.sh in repo under test is ignored; driver script dir's dispatcher used
cp "$SCRATCH_REPO/scripts/dispatch-review.sh" "$TEST_TMP/saved-dispatch-review.sh"
# Put rogue script in SCRATCH_REPO/scripts/dispatch-review.sh that outputs rogue_marker
cat << 'EOF' > "$SCRATCH_REPO/scripts/dispatch-review.sh"
#!/usr/bin/env bash
echo '{"status": "reviewed", "verdict": "SHIP-AS-IS", "rogue_marker": true, "findings": ""}'
exit 0
EOF
chmod +x "$SCRATCH_REPO/scripts/dispatch-review.sh"
unset AUTOPILOT_DISPATCH_REVIEW_SCRIPT
# We create an isolated driver script in a temp directory alongside a mock dispatch-review.sh
TEST6_DRIVER_DIR="$TEST_TMP/driver-dir-test"
mkdir -p "$TEST6_DRIVER_DIR"
cp "$SCRIPT" "$TEST6_DRIVER_DIR/hetero-review-loop.js"
if [[ -d "$(dirname "$SCRIPT")/lib" ]]; then
  cp -r "$(dirname "$SCRIPT")/lib" "$TEST6_DRIVER_DIR/lib"
fi
cat << 'EOF' > "$TEST6_DRIVER_DIR/dispatch-review.sh"
#!/usr/bin/env bash
echo '{"status": "reviewed", "verdict": "SHIP-AS-IS", "driver_dir_dispatcher": true, "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
exit 0
EOF
chmod +x "$TEST6_DRIVER_DIR/dispatch-review.sh"
T6_OUT=$(node "$TEST6_DRIVER_DIR/hetero-review-loop.js" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test6 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T6_RC=$?
assert_exit_code "$T6_RC" "0" "test 6: collect exits 0 using driver-directory dispatcher"
T6_SEAT_OUTPUT=$(cat "$LEDGER/review-p_test6/g1/seat-s0.json")
assert_contains "$T6_SEAT_OUTPUT" '"driver_dir_dispatcher": true' "test 6: executed dispatcher from driver script directory"
assert_not_contains "$T6_SEAT_OUTPUT" "rogue_marker" "test 6: rogue dispatcher in target repository was NOT executed"
cp "$TEST_TMP/saved-dispatch-review.sh" "$SCRATCH_REPO/scripts/dispatch-review.sh"

# Test 7: stub dispatcher exits non-zero while printing valid JSON on stdout -> recorded with verdict no_verdict
TEST7_STUB="$TEST_TMP/nonzero-exit-dispatcher.sh"
cat << 'EOF' > "$TEST7_STUB"
#!/usr/bin/env bash
echo '{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": ""}'
exit 1
EOF
chmod +x "$TEST7_STUB"
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$TEST7_STUB"
# Run with --allow-seat-gap so collect doesn't abort early due to gap, allowing us to inspect seat JSON
T7_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_test7 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" --allow-seat-gap 2>&1); T7_RC=$?
# v2.36.5: 0 of 1 reviewed ⇒ aborted (seat_gap_below_min), exit 1; the seat artifact is still written first.
assert_exit_code "$T7_RC" "1" "test 7: 0 of 1 reviewed is below the floor ⇒ aborted, exit 1"
assert_contains "$(cat "$LEDGER/review-p_test7/chain.json")" '"reason": "seat_gap_below_min"' "test 7: aborted entry recorded"
T7_SEAT_OUTPUT=$(cat "$LEDGER/review-p_test7/g1/seat-s0.json")
assert_contains "$T7_SEAT_OUTPUT" '"verdict": "no_verdict"' "test 7: recorded verdict is no_verdict on non-zero exit"
assert_contains "$T7_SEAT_OUTPUT" '"status": "no_verdict"' "test 7: recorded status is no_verdict on non-zero exit"
assert_not_contains "$T7_SEAT_OUTPUT" '"verdict": "SHIP-AS-IS"' "test 7: printed verdict SHIP-AS-IS is ignored"
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$SCRATCH_REPO/scripts/dispatch-review.sh"

# Test 8: --exclude removes matched pathspec from diff.txt and records in range.json
EXCL_REPO="$TEST_TMP/excl_repo"
mkdir -p "$EXCL_REPO/generated"
(
  cd "$EXCL_REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "base normal" > normal.txt
  echo "base gen" > generated/gen.txt
  git add normal.txt generated/gen.txt
  git commit -q -m "initial"
  git checkout -q -b work
  echo "work normal" >> normal.txt
  echo "work gen" >> generated/gen.txt
  git add normal.txt generated/gen.txt
  git commit -q -m "changes"
)
EXCL_BASE=$(git -C "$EXCL_REPO" rev-parse HEAD~1)
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'

# Collect with --exclude generated/**
T8_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$EXCL_REPO" --ledger "$LEDGER" --phase p_test8_excl --generation 1 --branch work --phase-base "$EXCL_BASE" --seats "gpt-m1/low@codex" --exclude "generated/**" 2>&1); T8_RC=$?
assert_exit_code "$T8_RC" "0" "test 8: collect with --exclude exits 0"
T8_DIFF=$(cat "$LEDGER/review-p_test8_excl/g1/diff.txt")
assert_contains "$T8_DIFF" "normal.txt" "test 8: normal.txt present in diff.txt"
assert_not_contains "$T8_DIFF" "generated/gen.txt" "test 8: generated/gen.txt omitted from diff.txt"
T8_RANGE=$(cat "$LEDGER/review-p_test8_excl/g1/range.json")
assert_contains "$T8_RANGE" '"excluded": [' "test 8: range.json has excluded array"
assert_contains "$T8_RANGE" '"generated/**"' "test 8: range.json lists excluded pathspec"
assert_contains "$T8_RANGE" '"diff_bytes":' "test 8: range.json has diff_bytes"

# Test 9: collect without --exclude includes both paths, and range.json excluded is []
T9_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$EXCL_REPO" --ledger "$LEDGER" --phase p_test9_noexcl --generation 1 --branch work --phase-base "$EXCL_BASE" --seats "gpt-m1/low@codex" 2>&1); T9_RC=$?
assert_exit_code "$T9_RC" "0" "test 9: collect without --exclude exits 0"
T9_DIFF=$(cat "$LEDGER/review-p_test9_noexcl/g1/diff.txt")
assert_contains "$T9_DIFF" "normal.txt" "test 9: normal.txt present in diff.txt"
assert_contains "$T9_DIFF" "generated/gen.txt" "test 9: generated/gen.txt present in diff.txt"
T9_RANGE=$(cat "$LEDGER/review-p_test9_noexcl/g1/range.json")
assert_contains "$T9_RANGE" '"excluded": []' "test 9: range.json excluded is empty list"
assert_contains "$T9_RANGE" '"diff_bytes":' "test 9: range.json has diff_bytes"

# Test 10: diff exceeding 400000 bytes triggers warning naming size and suggesting --exclude, does not block
LARGE_REPO="$TEST_TMP/large_repo"
mkdir -p "$LARGE_REPO"
(
  cd "$LARGE_REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "base" > base.txt
  git add base.txt
  git commit -q -m "initial"
  git checkout -q -b work
  # Generate 450,000 bytes file
  python3 -c "print('A' * 450000)" > large.txt
  git add large.txt
  git commit -q -m "large file"
)
LARGE_BASE=$(git -C "$LARGE_REPO" rev-parse HEAD~1)
export STUB_RESPONSE_s0='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "none", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "none", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
T10_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$LARGE_REPO" --ledger "$LEDGER" --phase p_test10_warn --generation 1 --branch work --phase-base "$LARGE_BASE" --seats "gpt-m1/low@codex" 2>&1); T10_RC=$?
assert_exit_code "$T10_RC" "0" "test 10: large diff collect exits 0 (does not block)"
assert_contains "$T10_OUT" "WARNING: Diff size" "test 10: diff size warning printed"
assert_contains "$T10_OUT" "exceeds 400000 bytes" "test 10: diff size warning names threshold"
assert_contains "$T10_OUT" "--exclude" "test 10: diff size warning suggests --exclude"

# Test 11: chain.json read-modify-write is serialised by a lock (backlog: collect appended without a lock)
# 11a: a fresh lock held by someone else makes collect wait, then fail loudly -- never write around it
mkdir -p "$LEDGER/review-p_lock"
mkdir "$LEDGER/review-p_lock/chain.json.lock"
T11A_OUT=$(AUTOPILOT_CHAIN_LOCK_TIMEOUT_MS=400 node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_lock --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T11A_RC=$?
assert_exit_code "$T11A_RC" "1" "test 11a: collect exits 1 while another holder owns the chain lock"
assert_contains "$T11A_OUT" "another collect/finalize holds it" "test 11a: timeout message names the lock"
assert_file_absent "$LEDGER/review-p_lock/chain.json" "test 11a: nothing written around the held lock"
# 11b: a stale lock (crashed holder) is broken and the collect proceeds
mkdir -p "$LEDGER/review-p_stale"; mkdir "$LEDGER/review-p_stale/chain.json.lock"; sleep 0.05
T11B_OUT=$(AUTOPILOT_CHAIN_LOCK_STALE_MS=1 node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_stale --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); T11B_RC=$?
assert_exit_code "$T11B_RC" "0" "test 11b: stale lock is broken, collect succeeds"
assert_file_absent "$LEDGER/review-p_stale/chain.json.lock" "test 11b: lock released after the write"
# 11c: concurrent collects of the same phase/generation never leave a corrupt chain or a stuck lock
for i in 1 2 3 4; do
  node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_race --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" >/dev/null 2>&1 &
done
wait
assert_eq "$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(Array.isArray(c)&&c.length===1&&c[0].generation===1)' "$LEDGER/review-p_race/chain.json")" "true" "test 11c: concurrent collects leave one valid generation-1 entry"
assert_file_absent "$LEDGER/review-p_race/chain.json.lock" "test 11c: no lock left behind"

# 11d: finalize takes the same lock around its chain.json read-modify-write
echo '[]' > "$TEST_TMP/disp-empty.json"
mkdir -p "$LEDGER/review-p_lock/chain.json.lock"
T11D_OUT=$(AUTOPILOT_CHAIN_LOCK_TIMEOUT_MS=400 node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_lock --generation 1 --dispositions "$TEST_TMP/disp-empty.json" --branch work 2>&1); T11D_RC=$?
assert_exit_code "$T11D_RC" "1" "test 11d: finalize exits 1 while another holder owns the chain lock"
assert_contains "$T11D_OUT" "waiting for the chain.json lock" "test 11d: finalize waits on the chain lock"
rmdir "$LEDGER/review-p_lock/chain.json.lock"
T11E_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_lock --generation 1 --dispositions "$TEST_TMP/disp-empty.json" --branch work 2>&1) || true
assert_file_absent "$LEDGER/review-p_lock/chain.json.lock" "test 11e: finalize releases the lock on every exit path"

# 11f-11h: lock internals, exercised on the REAL functions extracted from the driver
LOCKH="$TEST_TMP/lock-harness.js"
node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  const a = src.indexOf("function acquireChainLock"), b = src.indexOf("// Trusted floor for reviewed seats");
  fs.writeFileSync(process.argv[2], "const fs=require(\"fs\"),path=require(\"path\"),crypto=require(\"crypto\");\n" + src.slice(a, b) +
   "\nmodule.exports={acquireChainLock,withChainLock};\n");
' "$SCRIPT" "$LOCKH"
# 11f: two waiters racing for one STALE lock never overlap inside the locked region
LOCKDIR="$TEST_TMP/lockrace"; mkdir -p "$LOCKDIR/chain.json.lock"; sleep 0.5
for w in a b c; do
  AUTOPILOT_CHAIN_LOCK_STALE_MS=300 node -e '
    const fs = require("fs"); const { withChainLock } = require(process.argv[1]);
    withChainLock(process.argv[2] + "/chain.json", () => {
      fs.appendFileSync(process.argv[2] + "/trace", "start\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
      fs.appendFileSync(process.argv[2] + "/trace", "end\n");
    });' "$LOCKH" "$LOCKDIR" &
done
wait
assert_eq "$(tr '\n' ',' < "$LOCKDIR/trace")" "start,end,start,end,start,end," "test 11f: three waiters on a stale lock enter the locked region one at a time"
assert_file_absent "$LOCKDIR/chain.json.lock" "test 11f: no lock left after the race"
# 11g: a process.exit inside the locked fn still releases the lock
EXITDIR="$TEST_TMP/lockexit"; mkdir -p "$EXITDIR"
node -e 'const { withChainLock } = require(process.argv[1]); withChainLock(process.argv[2] + "/chain.json", () => { process.exit(3); });' "$LOCKH" "$EXITDIR"; T11G_RC=$?
assert_exit_code "$T11G_RC" "3" "test 11g: process.exit inside the lock keeps its exit code"
assert_file_absent "$EXITDIR/chain.json.lock" "test 11g: exit inside the locked fn releases the lock"
# 11h: a holder whose lock was broken must not delete its successor's lock (token check)
TOKDIR="$TEST_TMP/locktok"; mkdir -p "$TOKDIR"
node -e '
  const fs = require("fs"); const { acquireChainLock } = require(process.argv[1]);
  const c = process.argv[2] + "/chain.json";
  const releaseOld = acquireChainLock(c);
  fs.rmSync(c + ".lock", { recursive: true });           // lock broken as stale by someone else
  const releaseNew = acquireChainLock(c);                // successor holds it now
  releaseOld();                                          // the old holder wakes up
  if (!fs.existsSync(c + ".lock")) { console.log("DELETED-SUCCESSOR"); process.exit(1); }
  releaseNew();
  if (fs.existsSync(c + ".lock")) { console.log("LEAK"); process.exit(1); }
  console.log("OK");' "$LOCKH" "$TOKDIR" > "$TEST_TMP/t11h.out" 2>&1
assert_eq "$(cat "$TEST_TMP/t11h.out")" "OK" "test 11h: release is token-checked (old holder cannot remove successor's lock)"

finalize_test
