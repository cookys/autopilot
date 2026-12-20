# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# suite-timeout-secs: 900
# Split: sections from "finalize & opt-out" on live in hetero-review-loop-part2..5.test.sh (parallel; shared fixtures lib/hetero-review-loop-prelude.sh).
. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"

# Case 1: --help exits 0 and contains Usage:
HELP_OUT=$(node "$SCRIPT" --help 2>&1); HELP_RC=$?
assert_exit_code "$HELP_RC" "0" "case 1: --help exits 0"
assert_contains "$HELP_OUT" "Usage:" "case 1: --help outputs usage instructions"
assert_contains "$HELP_OUT" "--exclude" "case 1: --help documents --exclude flag"

# Case 2: generation 1 without --phase-base exits 2
C2_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p1 --generation 1 --branch work 2>&1); C2_RC=$?
assert_exit_code "$C2_RC" "2" "case 2: gen 1 without --phase-base exits 2"

# Case 3: generation 1 with three seats all reviewed exits 0, writes range.json, diff.txt, findings.json, chain.json
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
C3_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p1 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy,glm-m3/high@grok" 2>&1); C3_RC=$?
assert_exit_code "$C3_RC" "0" "case 3: exits 0 on 3 reviewed seats"
assert_file_exists "$LEDGER/review-p1/g1/range.json" "case 3: range.json exists"
assert_file_exists "$LEDGER/review-p1/g1/diff.txt" "case 3: diff.txt exists"
assert_file_exists "$LEDGER/review-p1/g1/findings.json" "case 3: findings.json exists"
assert_file_exists "$LEDGER/review-p1/chain.json" "case 3: chain.json exists"
assert_contains "$(cat "$LEDGER/review-p1/chain.json")" '"status": "pending"' "case 3: chain entry status is pending"
assert_contains "$(cat "$LEDGER/review-p1/g1/findings.json")" '"findings": []' "case 3: findings array is empty"
assert_file_exists "$LEDGER/phase-p1.base" "case 3: phase base persisted at the documented ledger-root path"
assert_eq "$(cat "$LEDGER/phase-p1.base")" "$PHASE_BASE" "case 3: ledger-root phase base file content matches --phase-base"
assert_file_absent "$LEDGER/review-p1/phase-p1.base" "case 3: phase base is NOT written under review-p1/ (that was the doc-path-mismatch defect)"

# Case 3b (P7d): a completed round publishes a small summary to the live dir, keyed by the repo's project_key; ledger untouched
R_KEY=$(node -e 'const {scopeFromCwd}=require(process.argv[1]); process.stdout.write(scopeFromCwd(process.argv[2]).project_key||"")' "$REPO_ROOT/src/status/project-key.js" "$SCRATCH_REPO")
R_FILE="$AUTOPILOT_LIVE_DIR/review-rounds/$R_KEY.json"
assert_file_exists "$R_FILE" "case 3b: round summary written under <live>/review-rounds/<project_key>.json"
R_JSON=$(cat "$R_FILE" 2>/dev/null)
assert_eq "$(node -e 'const j=JSON.parse(process.argv[1]); console.log([j.schema,j.project_key===process.argv[2],j.phase,j.generation,j.base===process.argv[3],j.seats.length,j.seats[0].status,j.seats[0].verdict,j.converged,typeof j.at].join("|"))' "$R_JSON" "$R_KEY" "$PHASE_BASE")" "autopilot.review-round/1|true|p1|1|true|3|reviewed|SHIP-AS-IS|true|string" "case 3b: summary shape (phase, generation, base, seats, converged, at)"

# Case 4: a seat with findings text containing one Critical and one Major produces two entries with distinct ids
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "Critical: SQL injection vulnerability\nDetailed description here.\n\nMajor: Unhandled promise rejection\nMore details."}'
C4_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p4 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); C4_RC=$?
assert_exit_code "$C4_RC" "0" "case 4: exits 0"
FINDINGS_C4=$(cat "$LEDGER/review-p4/g1/findings.json")
assert_contains "$FINDINGS_C4" '"severity": "Critical"' "case 4: has Critical finding"
assert_contains "$FINDINGS_C4" '"severity": "Major"' "case 4: has Major finding"
# Verify distinct IDs
ID1=$(node -e 'const f = JSON.parse(fs.readFileSync(process.argv[1])).findings; console.log(f[0].id);' "$LEDGER/review-p4/g1/findings.json")
ID2=$(node -e 'const f = JSON.parse(fs.readFileSync(process.argv[1])).findings; console.log(f[1].id);' "$LEDGER/review-p4/g1/findings.json")
[ "$ID1" != "$ID2" ]; ID_DIFF_RC=$?
assert_exit_code "$ID_DIFF_RC" "0" "case 4: finding IDs are distinct"

# Case 4b (P7d): a round with findings is not converged and replaces the latest summary of the repo
assert_eq "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log([j.phase,j.converged,j.seats[0].verdict].join("|"))' "$R_FILE")" "p4|false|FIX-THEN-SHIP" "case 4b: latest round wins; findings => converged false"

# Case 5: a seat returning {status: "no_verdict"} without --allow-seat-gap exits 1 and chain.json is not updated
export STUB_RESPONSE_s0='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
export STUB_RESPONSE_s1='{"status": "no_verdict"}'
unset STUB_SEAT_RESPONSE
C5_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p5 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" 2>&1); C5_RC=$?
assert_exit_code "$C5_RC" "1" "case 5: exits 1 on gap without --allow-seat-gap"
assert_file_exists "$LEDGER/review-p5/g1/range.json" "case 5: range.json written before exit"
assert_file_exists "$LEDGER/review-p5/g1/seat-s1.json" "case 5: seat-s1.json written"
assert_contains "$(cat "$LEDGER/review-p5/chain.json")" '"reason": "seat_gap"' "case 5: gap recorded as an aborted chain entry (was: no chain.json, generation stranded)"
assert_file_absent "$LEDGER/review-p5/g1/findings.json" "case 5: findings.json not written"

# Case 5i (BL-0293): an idle-killed seat (dispatch-review: no_verdict, error seat_idle_timeout) is an ordinary
# seat gap: generation aborted as seat_gap, the swap-the-seat re-collect path, and the code survives in the artifact.
export STUB_RESPONSE_s1='{"status": "no_verdict", "verdict": null, "findings": "", "error": "seat_idle_timeout: no output growth for 600s — seat killed, partial output not parsed"}'
C5I_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p5i --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" 2>&1); C5I_RC=$?
assert_exit_code "$C5I_RC" "1" "case 5i: idle-killed seat fails the generation without --allow-seat-gap"
assert_contains "$(cat "$LEDGER/review-p5i/chain.json")" '"reason": "seat_gap"' "case 5i: recorded as seat_gap"
assert_contains "$(cat "$LEDGER/review-p5i/g1/seat-s1.json")" 'seat_idle_timeout' "case 5i: idle reason kept in the seat artifact"

# Case 6: same as (5) but with --allow-seat-gap AND a receipt floor the surviving seat count
# satisfies (AUTOPILOT_MIN_REVIEWED_SEATS=1, the same knob the checker honours) exits 0 and
# chain.json has pending-with-gap; the WARN names the floor for the checker.
C6_OUT=$(AUTOPILOT_MIN_REVIEWED_SEATS=1 node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p6 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" --allow-seat-gap 2>&1); C6_RC=$?
assert_exit_code "$C6_RC" "0" "case 6: exits 0 with --allow-seat-gap at/above the floor"
assert_file_exists "$LEDGER/review-p6/chain.json" "case 6: chain.json written"
assert_contains "$(cat "$LEDGER/review-p6/chain.json")" '"status": "pending-with-gap"' "case 6: status is pending-with-gap"
assert_contains "$C6_OUT" "receipt floor is 1 (AUTOPILOT_MIN_REVIEWED_SEATS)" "case 6: WARN names the floor and its source"

# Case 6b (v2.36.5, <host> plan 066): the SAME gap with the DEFAULT floor (all seats) is not
# written as a pending entry the checker would refuse forever — it is recorded aborted
# (seat_gap_below_min), exit 1, and the message names counts, floor and the remedy.
C6B_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p6b --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" --allow-seat-gap 2>&1); C6B_RC=$?
assert_exit_code "$C6B_RC" "1" "case 6b: gap below the default floor exits 1"
C6B_CHAIN=$(cat "$LEDGER/review-p6b/chain.json")
assert_contains "$C6B_CHAIN" '"status": "aborted"' "case 6b: generation recorded aborted, not pending-with-gap"
assert_contains "$C6B_CHAIN" '"reason": "seat_gap_below_min"' "case 6b: aborted reason names the seat gap"
assert_contains "$C6B_CHAIN" '"min_reviewed_seats": 2' "case 6b: the floor is recorded on the entry"
assert_not_contains "$C6B_CHAIN" '"head"' "case 6b: an aborted entry carries no head"
assert_contains "$C6B_OUT" "only 1 of 2 seats reviewed, below the receipt floor of 2 (default: all seats)" "case 6b: message names counts and floor"
assert_contains "$C6B_OUT" "Collect generation 2 from the same base" "case 6b: message names the remedy"
# 6b': the next generation continues from the aborted base (v2.36.3 chain semantics), and a
# full-seat result then finalizes normally — the abort never blocks the phase.
export STUB_SEAT_RESPONSE_SAVE="${STUB_SEAT_RESPONSE:-}"
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
C6B2_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p6b --generation 2 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); C6B2_RC=$?
assert_exit_code "$C6B2_RC" "0" "case 6b': generation 2 collects from the aborted generation's base"
assert_contains "$(cat "$LEDGER/review-p6b/chain.json")" '"generation": 2' "case 6b': generation 2 entry appended"
export STUB_SEAT_RESPONSE="$STUB_SEAT_RESPONSE_SAVE"
# 6c: a garbage floor is refused BEFORE any generation directory or seat exists (review 🟠: a
# post-dispatch refusal left g1/ populated with no chain entry — a wedged phase).
C6C_OUT=$(AUTOPILOT_MIN_REVIEWED_SEATS=zero node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p6c --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" --allow-seat-gap 2>&1); C6C_RC=$?
assert_exit_code "$C6C_RC" "1" "case 6c: garbage AUTOPILOT_MIN_REVIEWED_SEATS refused"
assert_contains "$C6C_OUT" "canonical positive integer" "case 6c: refusal names the grammar"
assert_file_absent "$LEDGER/review-p6c/g1" "case 6c: no generation directory was created (no seat spent, phase not wedged)"
assert_file_absent "$LEDGER/review-p6c/chain.json" "case 6c: no chain entry written"

# 6d (review 🟠): the floor applies WITHOUT a gap too — every seat reviewed but the configured
# floor exceeds the seat count ⇒ aborted, never a pending entry the checker refuses forever.
C6D_OUT=$(AUTOPILOT_MIN_REVIEWED_SEATS=3 node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p6d --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); C6D_RC=$?
assert_exit_code "$C6D_RC" "1" "case 6d: 1 of 1 reviewed but floor 3 ⇒ exit 1"
assert_contains "$(cat "$LEDGER/review-p6d/chain.json")" '"reason": "seat_gap_below_min"' "case 6d: recorded aborted even with no gap"
assert_contains "$C6D_OUT" "only 1 of 1 seats reviewed, below the receipt floor of 3 (AUTOPILOT_MIN_REVIEWED_SEATS)" "case 6d: message names counts and source"

# 6e (review 🟡): the checker's alias spellings are honoured on collect too
C6E_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p6e --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex,kimi-m2/med@agy" --allow-seat-gap --min-seats 1 2>&1); C6E_RC=$?
assert_exit_code "$C6E_RC" "0" "case 6e: --min-seats 1 (checker alias) accepted on collect"
assert_contains "$(cat "$LEDGER/review-p6e/chain.json")" '"status": "pending-with-gap"' "case 6e: alias floor satisfied ⇒ pending-with-gap"
assert_contains "$C6E_OUT" "receipt floor is 1 (--min-seats)" "case 6e: WARN names the alias as the source"

# Case 7 (negative control): generation 2 attempted over a PENDING (not finalized) generation-1
# predecessor is refused, even under a phase literally named "p7" — the removed legacy carve-out
# ("prevEntry.status === 'pending' && phase === 'p7'") must never resurrect.
mkdir -p "$LEDGER/review-p7"
SEED_BASE="$PHASE_BASE"
# the finalized g1 head must differ from the branch tip: collect refuses an empty g2 range (BL-0269)
SEED_HEAD="$PHASE_BASE"
cat << SEED_EOF > "$LEDGER/review-p7/chain.json"
[
  {
    "generation": 1,
    "base": "$SEED_BASE",
    "head": "$SEED_HEAD",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
SEED_EOF
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
unset STUB_RESPONSE_s0
unset STUB_RESPONSE_s1
C7NEG_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p7 --generation 2 --branch work --seats "gpt-m1/low@codex" 2>&1); C7NEG_RC=$?
assert_exit_code "$C7NEG_RC" "1" "case 7 negative: gen 2 refused when gen 1 is pending (not finalized), even under phase literally named p7"
assert_contains "$C7NEG_OUT" "is not finalized" "case 7 negative: refusal message names the not-finalized predecessor"
assert_file_absent "$LEDGER/review-p7/g2" "case 7 negative: no g2 directory created on refusal"

# Case 7: generation 2 with chain.json seeded with a FINALIZED g1 head X uses X as base
# (fixed: legacy p7 carve-out removed, so the predecessor must actually be finalized)
cat << SEED_EOF > "$LEDGER/review-p7/chain.json"
[
  {
    "generation": 1,
    "base": "$SEED_BASE",
    "head": "$SEED_HEAD",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "finalized"
  }
]
SEED_EOF
C7_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p7 --generation 2 --branch work --seats "gpt-m1/low@codex" 2>&1); C7_RC=$?
assert_exit_code "$C7_RC" "0" "case 7: exits 0 for gen 2"
RANGE_BASE=$(node -e 'console.log(JSON.parse(fs.readFileSync(process.argv[1])).base);' "$LEDGER/review-p7/g2/range.json")
assert_eq "$RANGE_BASE" "$SEED_HEAD" "case 7: range.json base matches seeded head X"

# Case 8: generation 2 with chain.json missing generation-1 entry exits 1
mkdir -p "$LEDGER/review-p8"
echo "[]" > "$LEDGER/review-p8/chain.json"
C8_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p8 --generation 2 --branch work --seats "gpt-m1/low@codex" 2>&1); C8_RC=$?
assert_exit_code "$C8_RC" "1" "case 8: exits 1 when gen 1 entry missing"

# Case 9: simulate head moving between snapshot and seat-return
export REPO_FOR_TEST="$SCRATCH_REPO"
export SIMULATE_HEAD_MOVE=1
C9_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p9 --generation 1 --branch work --phase-base "$PHASE_BASE" --seats "gpt-m1/low@codex" 2>&1); C9_RC=$?
assert_exit_code "$C9_RC" "1" "case 9: exits 1 on head change"
assert_file_absent "$LEDGER/review-p9/g1/findings.json" "case 9: no findings.json written"
assert_contains "$(cat "$LEDGER/review-p9/chain.json")" '"status": "aborted"' "case 9: chain.json recorded aborted entry"
unset SIMULATE_HEAD_MOVE
unset REPO_FOR_TEST

# Case 10: seats resolved via resolver stub (no --seats flag)
export AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop.sh"
C10_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p10 --generation 1 --branch work --phase-base "$PHASE_BASE" 2>&1); C10_RC=$?
assert_exit_code "$C10_RC" "0" "case 10: exits 0 with resolver stub"
assert_file_exists "$LEDGER/review-p10/chain.json" "case 10: chain.json exists"
assert_contains "$(cat "$LEDGER/review-p10/chain.json")" '"seats": [' "case 10: chain.json has seats"
assert_file_exists "$LEDGER/review-p10/g1/seat-s0.json" "case 10: seat-s0.json exists"
unset AUTOPILOT_REVIEW_LOOP_RESOLVER

# Case 10a: resolver stub prints JSON with qc_panel_seats holding three objects (one with endpoint null, one with endpoint glm)
cat << 'RESOLVE_10A_EOF' > "$TEST_TMP/bin/resolve-review-loop-10a.sh"
#!/usr/bin/env bash
cat << 'EOF'
{
  "qc_panel": ["model-a", "model-b", "model-c"],
  "qc_panel_seats_complete": true,
  "qc_panel_seats": [
    {"role": "r0", "runner": "runner-a", "model": "model-a", "effort": "low", "endpoint": null, "family": "fam-a"},
    {"role": "r1", "runner": "runner-b", "model": "model-b", "effort": "med", "endpoint": "glm", "family": "fam-b"},
    {"role": "r2", "runner": "runner-c", "model": "model-c", "effort": "high", "endpoint": "custom-ep", "family": "fam-c"}
  ]
}
EOF
RESOLVE_10A_EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop-10a.sh"
export AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop-10a.sh"
export AUTOPILOT_ENDPOINT_GLM_URL="https://fake.invalid/glm" AUTOPILOT_ENDPOINT_GLM_TOKEN="fake-not-a-token"
export LOG_DISPATCH_ARGS="$TEST_TMP/dispatch_10a.log"
rm -f "$LOG_DISPATCH_ARGS"
C10A_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p10a --generation 1 --branch work --phase-base "$PHASE_BASE" 2>&1); C10A_RC=$?
assert_exit_code "$C10A_RC" "0" "case 10a: exits 0 with qc_panel_seats"
assert_file_exists "$LEDGER/review-p10a/g1/seat-s0.json" "case 10a: seat-s0.json exists"
assert_file_exists "$LEDGER/review-p10a/g1/seat-s1.json" "case 10a: seat-s1.json exists"
assert_file_exists "$LEDGER/review-p10a/g1/seat-s2.json" "case 10a: seat-s2.json exists"
CHAIN_10A=$(cat "$LEDGER/review-p10a/chain.json")
assert_contains "$CHAIN_10A" '"s0"' "case 10a: chain includes s0"
assert_contains "$CHAIN_10A" '"s1"' "case 10a: chain includes s1"
assert_contains "$CHAIN_10A" '"s2"' "case 10a: chain includes s2"

# Verify seat properties passed to dispatch-review.sh:
# s0: runner runner-a, model model-a, effort low, no --endpoint
S0_LINE=$(grep "^SEAT:s0 " "$LOG_DISPATCH_ARGS")
assert_contains "$S0_LINE" "--runner runner-a --model model-a --effort low" "case 10a: s0 has correct runner, model, effort"
assert_not_contains "$S0_LINE" "--endpoint" "case 10a: s0 with null endpoint has undefined endpoint (no --endpoint flag)"

# s1: runner runner-b, model model-b, effort med, --endpoint glm
S1_LINE=$(grep "^SEAT:s1 " "$LOG_DISPATCH_ARGS")
assert_contains "$S1_LINE" "--runner runner-b --model model-b --effort med" "case 10a: s1 has correct runner, model, effort"
assert_contains "$S1_LINE" "--endpoint glm" "case 10a: s1 has endpoint glm"

# s2: runner runner-c, model model-c, effort high, --endpoint custom-ep
S2_LINE=$(grep "^SEAT:s2 " "$LOG_DISPATCH_ARGS")
assert_contains "$S2_LINE" "--runner runner-c --model model-c --effort high" "case 10a: s2 has correct runner, model, effort"
assert_contains "$S2_LINE" "--endpoint custom-ep" "case 10a: s2 has endpoint custom-ep"

unset LOG_DISPATCH_ARGS
unset AUTOPILOT_REVIEW_LOOP_RESOLVER AUTOPILOT_ENDPOINT_GLM_URL AUTOPILOT_ENDPOINT_GLM_TOKEN

# Case 10b: resolver stub returning qc_panel_seats_complete false exits 2 and prints stderr
cat << 'RESOLVE_10B_EOF' > "$TEST_TMP/bin/resolve-review-loop-10b.sh"
#!/usr/bin/env bash
cat << 'EOF'
{
  "config_source": "test-stub-config",
  "qc_panel_seats_complete": false,
  "qc_panel": ["legacy-model1", "legacy-model2"],
  "qc_panel_runners": ["legacy-run1", "legacy-run2"],
  "qc_panel_efforts": ["low", "high"],
  "qc_panel_endpoints": ["@none", "legacy-ep"]
}
EOF
RESOLVE_10B_EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop-10b.sh"
export AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop-10b.sh"
C10B_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p10b --generation 1 --branch work --phase-base "$PHASE_BASE" 2>&1); C10B_RC=$?
assert_exit_code "$C10B_RC" "2" "case 10b: exits 2 when qc_panel_seats_complete is false"
assert_contains "$C10B_OUT" "Resolved qc panel is incomplete" "case 10b: stderr mentions resolved qc panel is incomplete"
assert_file_absent "$LEDGER/review-p10b/g1/seat-s0.json" "case 10b: no seat-s0 artifact file created"
assert_file_absent "$LEDGER/review-p10b/chain.json" "case 10b: no chain.json written"
unset AUTOPILOT_REVIEW_LOOP_RESOLVER

# Case 10c: resolver stub whose seats have an empty runner makes collect exit 2 with stderr message and creates no seat artifact files
cat << 'RESOLVE_10C_EOF' > "$TEST_TMP/bin/resolve-review-loop-10c.sh"
#!/usr/bin/env bash
cat << 'EOF'
{
  "qc_panel_seats_complete": true,
  "qc_panel_seats": [
    {"role": "r0", "runner": "valid-runner", "model": "valid-model", "effort": "low", "endpoint": null, "family": "fam-a"},
    {"role": "r1", "runner": "", "model": "model-b", "effort": "med", "endpoint": null, "family": "fam-b"}
  ]
}
EOF
RESOLVE_10C_EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop-10c.sh"
export AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop-10c.sh"
C10C_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p10c --generation 1 --branch work --phase-base "$PHASE_BASE" 2>&1); C10C_RC=$?
assert_exit_code "$C10C_RC" "2" "case 10c: exits 2 when seat has empty runner"
assert_contains "$C10C_OUT" "Seat s1 missing runner" "case 10c: stderr names seat index and missing field"
assert_file_absent "$LEDGER/review-p10c/g1/seat-s0.json" "case 10c: no seat-s0 artifact file created"
assert_file_absent "$LEDGER/review-p10c/g1/seat-s1.json" "case 10c: no seat-s1 artifact file created"
assert_file_absent "$LEDGER/review-p10c/chain.json" "case 10c: no chain.json written"
unset AUTOPILOT_REVIEW_LOOP_RESOLVER

# Case 10d: collect against the REAL resolver with a scratch target repo declaring a three-seat qc panel
SCRATCH_10D="$TEST_TMP/scratch_10d_repo"
mkdir -p "$SCRATCH_10D/.claude"
(
  cd "$SCRATCH_10D"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "initial" > file.txt
  git add file.txt
  git commit -q -m "c1"
  git checkout -q -b work
  echo "changes" >> file.txt
  git add file.txt
  git commit -q -m "c2"
)
cat << 'CFG_10D_EOF' > "$SCRATCH_10D/.claude/review-loop-config.md"
## Settings
- override: qc_panel | until 2099-01-01 | test fixture seats
- qc_panel: gpt-5.5, gemini-flash, MiniMax-M3
- qc_panel_runners: codex, agy, cc-shim
- qc_panel_efforts: high, low, high
- qc_panel_endpoints: @none, custom_ep, minimax
CFG_10D_EOF

BASE_10D=$(git -C "$SCRATCH_10D" rev-parse HEAD~1)
export LOG_DISPATCH_ARGS="$TEST_TMP/dispatch_10d.log"
export AUTOPILOT_ENDPOINT_CUSTOM_EP_URL="https://fake.invalid/c" AUTOPILOT_ENDPOINT_CUSTOM_EP_TOKEN="fake-not-a-token" AUTOPILOT_ENDPOINT_MINIMAX_URL="https://fake.invalid/m" AUTOPILOT_ENDPOINT_MINIMAX_TOKEN="fake-not-a-token"
rm -f "$LOG_DISPATCH_ARGS"
unset AUTOPILOT_REVIEW_LOOP_RESOLVER
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
C10D_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_10D" --ledger "$LEDGER" --phase p10d --generation 1 --branch work --phase-base "$BASE_10D" 2>&1); C10D_RC=$?
assert_exit_code "$C10D_RC" "0" "case 10d: exits 0 with real resolver"
assert_file_exists "$LEDGER/review-p10d/g1/seat-s0.json" "case 10d: seat-s0.json exists"
assert_file_exists "$LEDGER/review-p10d/g1/seat-s1.json" "case 10d: seat-s1.json exists"
assert_file_exists "$LEDGER/review-p10d/g1/seat-s2.json" "case 10d: seat-s2.json exists"

S0_DISP_10D=$(grep "^SEAT:s0 " "$LOG_DISPATCH_ARGS")
assert_contains "$S0_DISP_10D" "--runner codex" "case 10d: s0 dispatched with codex runner"
assert_not_contains "$S0_DISP_10D" "--endpoint" "case 10d: s0 has no endpoint flag"

S1_DISP_10D=$(grep "^SEAT:s1 " "$LOG_DISPATCH_ARGS")
assert_contains "$S1_DISP_10D" "--runner agy" "case 10d: s1 dispatched with agy runner"
assert_contains "$S1_DISP_10D" "--endpoint custom_ep" "case 10d: s1 dispatched with custom_ep"

S2_DISP_10D=$(grep "^SEAT:s2 " "$LOG_DISPATCH_ARGS")
assert_contains "$S2_DISP_10D" "--runner cc-shim" "case 10d: s2 dispatched with cc-shim runner"
assert_contains "$S2_DISP_10D" "--endpoint minimax" "case 10d: s2 dispatched with minimax"
unset AUTOPILOT_ENDPOINT_CUSTOM_EP_URL AUTOPILOT_ENDPOINT_CUSTOM_EP_TOKEN AUTOPILOT_ENDPOINT_MINIMAX_URL AUTOPILOT_ENDPOINT_MINIMAX_TOKEN

unset LOG_DISPATCH_ARGS

# Case 10e: negative case where resolver override points at a stub that exits 2 with a message
cat << 'RESOLVE_10E_EOF' > "$TEST_TMP/bin/resolve-review-loop-10e.sh"
#!/usr/bin/env bash
echo "custom resolver error failure" >&2
exit 2
RESOLVE_10E_EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop-10e.sh"
export AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop-10e.sh"
C10E_OUT=$(node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p10e --generation 1 --branch work --phase-base "$PHASE_BASE" 2>&1); C10E_RC=$?
assert_exit_code "$C10E_RC" "2" "case 10e: collect exits 2 when resolver exits 2"
assert_contains "$C10E_OUT" "custom resolver error failure" "case 10e: stderr prints message from resolver stub"
assert_file_absent "$LEDGER/review-p10e/chain.json" "case 10e: no chain.json written"
unset AUTOPILOT_REVIEW_LOOP_RESOLVER

finalize_test
