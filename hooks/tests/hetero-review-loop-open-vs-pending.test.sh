# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: seeded finalize cases carry no Size/Role/Scope
# suite-timeout-secs: 900
# BL-0399: finalize splits the summary count in two. open_findings_count now counts only the true
# leftovers -- verified findings of EARLIER generations that the finalized generation did not
# resolve. verified_pending_resolution_count counts the findings verified in THIS generation, which
# stay open by design until a later generation resolves them; a nonzero pending count prints the
# resolve entry shape on stderr, a zero one prints nothing. Fixtures mirror the seeded finalize
# cases (FIN7) in hetero-review-loop-part2.test.sh; stubs come from the shared prelude.
# Chain shape used by every seed: implementer claude-sonnet-5, one reviewed seat of engine gpt-5
# (a family other than the implementer's, so a SHIP-AS-IS verdict passes the cross-family gate).
. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"

# ─── Case 1: only open -- an earlier generation's Major this generation did not resolve ───
# gen 1 verifies a Major (FIX-THEN-SIP); gen 2 collects nothing new and resolves nothing, so the
# Major is still open at gen 2 finalize: open 1, pending 0, and no resolve hint on stderr.
mkdir -p "$LEDGER/review-p_opo/g1"
cat << 'EOF' > "$LEDGER/review-p_opo/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base1",
    "head": "sha_head1",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_opo/g1/range.json"
{
  "base": "sha_base1",
  "head": "sha_head1"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_opo/g1/findings.json"
{
  "findings": [
    { "id": "finding_opo_g1", "severity": "Major", "seat": "s0", "text": "Unhandled promise rejection in the retry path" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_opo_g1.json"
{
  "schema_version": 1,
  "phase": "p_opo",
  "generation": 1,
  "findings": [
    { "id": "finding_opo_g1", "disposition": "verified", "rationale": "reproduced the unhandled rejection" }
  ]
}
EOF
node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opo --generation 1 --dispositions "$TEST_TMP/disp_opo_g1.json" >/dev/null 2>&1
assert_contains "$(cat "$LEDGER/receipt-p_opo.json")" '"verdict": "FIX-THEN-SHIP"' "case 1 setup: the verified Major blocks (FIX-THEN-SHIP)"

# gen 2: same base, new head, NO findings, NO resolutions for finding_opo_g1 (absence closes nothing).
mkdir -p "$LEDGER/review-p_opo/g2"
cat << 'EOF' > "$LEDGER/review-p_opo/g2/range.json"
{
  "base": "sha_head1",
  "head": "sha_head2"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_opo/g2/findings.json"
{
  "findings": []
}
EOF
node -e '
  const fs = require("fs"); const p = process.argv[1];
  const chain = JSON.parse(fs.readFileSync(p, "utf8"));
  chain.push({ generation: 2, base: "sha_head1", head: "sha_head2", implementer_engine: "claude-sonnet-5", seats: [{ id: "s0", status: "reviewed", engine: "gpt-5" }], status: "pending" });
  fs.writeFileSync(p, JSON.stringify(chain, null, 2) + "\n");
' "$LEDGER/review-p_opo/chain.json"
cat << 'EOF' > "$TEST_TMP/disp_opo_g2.json"
{
  "schema_version": 1,
  "phase": "p_opo",
  "generation": 2,
  "findings": []
}
EOF
OPO_ERR="$TEST_TMP/opo_g2_err.txt"
OPO_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opo --generation 2 --dispositions "$TEST_TMP/disp_opo_g2.json" 2>"$OPO_ERR"); OPO_RC=$?
assert_exit_code "$OPO_RC" "0" "case 1: gen 2 finalize exits 0"
assert_contains "$OPO_OUT" '"open_findings_count": 1' "case 1: the unresolved gen-1 Major is the only open finding"
assert_contains "$OPO_OUT" '"verified_pending_resolution_count": 0' "case 1: gen 2 verified nothing, so nothing is pending resolution"
assert_not_contains "$(cat "$OPO_ERR")" "verified_pending_resolution_count" "case 1 negative control: a zero pending count prints no resolve hint"

# ─── Case 2: only verified pending -- gen 1 verifies a Minor: open 0, pending 1, hint on stderr ───
mkdir -p "$LEDGER/review-p_opv/g1"
cat << 'EOF' > "$LEDGER/review-p_opv/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base1",
    "head": "sha_head1",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_opv/g1/range.json"
{
  "base": "sha_base1",
  "head": "sha_head1"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_opv/g1/findings.json"
{
  "findings": [
    { "id": "finding_opv_g1", "severity": "Minor", "seat": "s0", "text": "Typo in a comment" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_opv_g1.json"
{
  "schema_version": 1,
  "phase": "p_opv",
  "generation": 1,
  "findings": [
    { "id": "finding_opv_g1", "disposition": "verified", "rationale": "the typo is real" }
  ]
}
EOF
OPV_ERR="$TEST_TMP/opv_g1_err.txt"
OPV_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opv --generation 1 --dispositions "$TEST_TMP/disp_opv_g1.json" 2>"$OPV_ERR"); OPV_RC=$?
assert_exit_code "$OPV_RC" "0" "case 2: gen 1 finalize of a verified Minor exits 0"
assert_contains "$(cat "$LEDGER/receipt-p_opv.json")" '"verdict": "SHIP-AS-IS"' "case 2: a verified Minor does not block (SHIP-AS-IS)"
assert_contains "$OPV_OUT" '"open_findings_count": 0' "case 2: no earlier-generation leftover is open"
assert_contains "$OPV_OUT" '"verified_pending_resolution_count": 1' "case 2: the gen-1 finding is verified pending resolution"
OPV_HINT=$(cat "$OPV_ERR")
assert_contains "$OPV_HINT" '{ "id": "<finding id>", "rationale": "..." }' "case 2: the stderr hint carries the resolve entry shape"
assert_contains "$OPV_HINT" '"resolutions"' "case 2: the stderr hint names the resolutions array in the next dispositions file"
assert_contains "$OPV_HINT" "refinalize --add-resolutions" "case 2: the stderr hint names refinalize --add-resolutions"

# ─── Case 3: both -- gen 1's Major stays unresolved while gen 2 verifies a new Minor ───
mkdir -p "$LEDGER/review-p_opb/g1"
cat << 'EOF' > "$LEDGER/review-p_opb/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base1",
    "head": "sha_head1",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_opb/g1/range.json"
{
  "base": "sha_base1",
  "head": "sha_head1"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_opb/g1/findings.json"
{
  "findings": [
    { "id": "finding_opb_g1", "severity": "Major", "seat": "s0", "text": "SQL injection in the import path" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_opb_g1.json"
{
  "schema_version": 1,
  "phase": "p_opb",
  "generation": 1,
  "findings": [
    { "id": "finding_opb_g1", "disposition": "verified", "rationale": "reproduced the injection" }
  ]
}
EOF
node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opb --generation 1 --dispositions "$TEST_TMP/disp_opb_g1.json" >/dev/null 2>&1
assert_contains "$(cat "$LEDGER/receipt-p_opb.json")" '"verdict": "FIX-THEN-SHIP"' "case 3 setup: the verified Major blocks (FIX-THEN-SHIP)"

mkdir -p "$LEDGER/review-p_opb/g2"
cat << 'EOF' > "$LEDGER/review-p_opb/g2/range.json"
{
  "base": "sha_head1",
  "head": "sha_head2"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_opb/g2/findings.json"
{
  "findings": [
    { "id": "finding_opb_g2", "severity": "Minor", "seat": "s0", "text": "Log line leaks a session id" }
  ]
}
EOF
node -e '
  const fs = require("fs"); const p = process.argv[1];
  const chain = JSON.parse(fs.readFileSync(p, "utf8"));
  chain.push({ generation: 2, base: "sha_head1", head: "sha_head2", implementer_engine: "claude-sonnet-5", seats: [{ id: "s0", status: "reviewed", engine: "gpt-5" }], status: "pending" });
  fs.writeFileSync(p, JSON.stringify(chain, null, 2) + "\n");
' "$LEDGER/review-p_opb/chain.json"
cat << 'EOF' > "$TEST_TMP/disp_opb_g2.json"
{
  "schema_version": 1,
  "phase": "p_opb",
  "generation": 2,
  "findings": [
    { "id": "finding_opb_g2", "disposition": "verified", "rationale": "the log line does leak" }
  ]
}
EOF
OPB_ERR="$TEST_TMP/opb_g2_err.txt"
OPB_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opb --generation 2 --dispositions "$TEST_TMP/disp_opb_g2.json" 2>"$OPB_ERR"); OPB_RC=$?
assert_exit_code "$OPB_RC" "0" "case 3: gen 2 finalize exits 0"
assert_contains "$OPB_OUT" '"open_findings_count": 1' "case 3: the unresolved gen-1 Major counts as open"
assert_contains "$OPB_OUT" '"verified_pending_resolution_count": 1' "case 3: the gen-2 Minor counts as verified pending resolution"
assert_contains "$(cat "$OPB_ERR")" "refinalize --add-resolutions" "case 3: a nonzero pending count prints the resolve hint"

finalize_test