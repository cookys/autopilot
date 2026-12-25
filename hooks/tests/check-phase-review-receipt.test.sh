# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# check-phase-review-receipt.test.sh — contract test for scripts/check-phase-review-receipt.js
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/check-phase-review-receipt.js"

# 0. --help flag
HELP_OUT=$(node "$SCRIPT" --help 2>&1); HELP_RC=$?
assert_exit_code "$HELP_RC" "0" "case 0: --help exits 0"
assert_contains "$HELP_OUT" "Usage:" "case 0: --help outputs usage"

# Set up scratch test environment
SCRATCH_REPO="$TEST_TMP/repo"
mkdir -p "$SCRATCH_REPO"
(
  cd "$SCRATCH_REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "initial" > file.txt
  git add file.txt
  git commit -q -m "c1"
  echo "base content" > file.txt
  git add file.txt
  git commit -q -m "c2"
)

PHASE_BASE=$(git -C "$SCRATCH_REPO" rev-parse HEAD)

(
  cd "$SCRATCH_REPO"
  git checkout -q -b work
  echo "work changes" >> file.txt
  git add file.txt
  git commit -q -m "c3"
)

GEN1_HEAD=$(git -C "$SCRATCH_REPO" rev-parse HEAD)

LEDGER="$TEST_TMP/ledger"
mkdir -p "$LEDGER"

# Compute real diff and sha256 between PHASE_BASE and GEN1_HEAD
DIFF_SHA=$(git -C "$SCRATCH_REPO" diff "$PHASE_BASE" "$GEN1_HEAD" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')

# Helper to write standard range.json
write_range_json() {
  local p="$1"
  local gen="$2"
  local b="$3"
  local h="$4"
  local dsha="$5"
  mkdir -p "$LEDGER/review-$p/g$gen"
  cat << EOF > "$LEDGER/review-$p/g$gen/range.json"
{
  "base": "$b",
  "head": "$h",
  "diff_sha256": "$dsha"
}
EOF
}

# Helper to write findings and dispositions
write_gen_artifacts() {
  local p="$1"
  local gen="$2"
  mkdir -p "$LEDGER/review-$p/g$gen"
  cat << 'EOF' > "$LEDGER/review-$p/g$gen/findings.json"
{
  "findings": []
}
EOF
  cat << 'EOF' > "$LEDGER/review-$p/g$gen/dispositions.json"
{
  "findings": []
}
EOF
  local dsha
  dsha=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-$p/g$gen/dispositions.json")
  echo "$dsha"
}

# Helper to write a real reviewed seat artifact and print its sha256 (Item 2 / d2-seat-receipt-forgery
# requires the chain entry's seats to have exact, sha-verified coverage — no empty seat_artifact_sha256).
write_seat_artifact() {
  local p="$1"
  local gen="$2"
  local seat_id="$3"
  mkdir -p "$LEDGER/review-$p/g$gen"
  cat << EOF > "$LEDGER/review-$p/g$gen/seat-$seat_id.json"
{
  "status": "reviewed",
  "verdict": "SHIP-AS-IS",
  "findings": "",
  "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"
}
EOF
  node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-$p/g$gen/seat-$seat_id.json"
}

# Helper to write receipt.json
write_receipt_json() {
  local p="$1"
  local content="$2"
  mkdir -p "$LEDGER"
  cat << EOF > "$LEDGER/receipt-$p.json"
$content
EOF
}

# 1. A fully matching, well-formed "review" kind receipt with one finalized generation,
#    correct phase_base_sha, correct range.json whose diff_sha256 is the real sha256 of the real git diff base head output
#    in the scratch repo, and the branch's current head matching the last chain entry's head: expect exit 0.
write_range_json "p1" "1" "$PHASE_BASE" "$GEN1_HEAD" "$DIFF_SHA"
P1_DISP_SHA=$(write_gen_artifacts "p1" "1")
P1_FINDINGS_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-p1/g1/findings.json")
P1_SEAT_S0_SHA=$(write_seat_artifact "p1" "1" "s0")
mkdir -p "$LEDGER/review-p1"
cat << EOF > "$LEDGER/review-p1/chain.json"
[
  {
    "generation": 1,
    "base": "$PHASE_BASE",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "dispositions_sha256": "$P1_DISP_SHA",
    "findings_sha256": "$P1_FINDINGS_SHA",
    "seat_artifact_sha256": { "s0": "$P1_SEAT_S0_SHA" }
  }
]
EOF
write_receipt_json "p1" "{
  \"kind\": \"review\",
  \"phase\": \"p1\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
      \"dispositions_sha256\": \"$P1_DISP_SHA\",
      \"findings_sha256\": \"$P1_FINDINGS_SHA\",
      \"seat_artifact_sha256\": { \"s0\": \"$P1_SEAT_S0_SHA\" }
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"

C1_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p1 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C1_RC=$?
assert_exit_code "$C1_RC" "0" "case 1: valid review receipt exits 0"

# 1n (negative control): same fixture but seat_artifact_sha256 forged empty ({}) on BOTH the
# on-disk chain.json and the receipt (so the seat-coverage gate itself is exercised, not the
# chain-divergence check) -> exit 1 (d2-seat-receipt-forgery: an implementer must not be able to
# fabricate an empty-finding SHIP-AS-IS chain without any reviewer evidence).
cat << EOF > "$LEDGER/review-p1/chain.json"
[
  {
    "generation": 1,
    "base": "$PHASE_BASE",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "dispositions_sha256": "$P1_DISP_SHA",
    "findings_sha256": "$P1_FINDINGS_SHA",
    "seat_artifact_sha256": {}
  }
]
EOF
write_receipt_json "p1" "{
  \"kind\": \"review\",
  \"phase\": \"p1\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
      \"dispositions_sha256\": \"$P1_DISP_SHA\",
      \"findings_sha256\": \"$P1_FINDINGS_SHA\",
      \"seat_artifact_sha256\": {}
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
C1N_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p1 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C1N_RC=$?
assert_exit_code "$C1N_RC" "1" "case 1 negative: forged empty seat_artifact_sha256 ({}) with a non-empty seats array exits 1"

# Restore the valid chain.json and receipt for subsequent tests that reuse phase p1
cat << EOF > "$LEDGER/review-p1/chain.json"
[
  {
    "generation": 1,
    "base": "$PHASE_BASE",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "dispositions_sha256": "$P1_DISP_SHA",
    "findings_sha256": "$P1_FINDINGS_SHA",
    "seat_artifact_sha256": { "s0": "$P1_SEAT_S0_SHA" }
  }
]
EOF
write_receipt_json "p1" "{
  \"kind\": \"review\",
  \"phase\": \"p1\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
      \"dispositions_sha256\": \"$P1_DISP_SHA\",
      \"findings_sha256\": \"$P1_FINDINGS_SHA\",
      \"seat_artifact_sha256\": { \"s0\": \"$P1_SEAT_S0_SHA\" }
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"

# 1p (negative control): d2-open-findings-drift — a numeric open_findings count (instead of the
# canonical array) must fail closed even when the count itself is correct (0): expect exit 1.
write_receipt_json "p1" "{
  \"kind\": \"review\",
  \"phase\": \"p1\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
      \"dispositions_sha256\": \"$P1_DISP_SHA\",
      \"findings_sha256\": \"$P1_FINDINGS_SHA\",
      \"seat_artifact_sha256\": { \"s0\": \"$P1_SEAT_S0_SHA\" }
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": 0,
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
C1P_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p1 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C1P_RC=$?
assert_exit_code "$C1P_RC" "1" "case 1 negative: numeric open_findings (instead of the canonical array) exits 1"

# Restore the valid receipt for case 2, which reuses phase p1
write_receipt_json "p1" "{
  \"kind\": \"review\",
  \"phase\": \"p1\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
      \"dispositions_sha256\": \"$P1_DISP_SHA\",
      \"findings_sha256\": \"$P1_FINDINGS_SHA\",
      \"seat_artifact_sha256\": { \"s0\": \"$P1_SEAT_S0_SHA\" }
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"

# 2. Same as (1) but the branch has since moved (add a new commit after building the fixture)
#    so the recorded head no longer matches: expect exit 1.
(
  cd "$SCRATCH_REPO"
  echo "another commit" >> file.txt
  git add file.txt
  git commit -q -m "c4"
)
C2_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p1 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C2_RC=$?
assert_exit_code "$C2_RC" "1" "case 2: branch moved exits 1"

# Reset branch back to GEN1_HEAD for subsequent tests
(
  cd "$SCRATCH_REPO"
  git reset --hard -q "$GEN1_HEAD"
)

# 3. Same as (1) but verdict is "FIX-THEN-SHIP" instead of "SHIP-AS-IS": expect exit 1.
P3_DISP_SHA=$(write_gen_artifacts "p3" "1")
mkdir -p "$LEDGER/review-p3"
cat << EOF > "$LEDGER/review-p3/chain.json"
[
  {
    "generation": 1,
    "base": "$PHASE_BASE",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "dispositions_sha256": "$P3_DISP_SHA"
  }
]
EOF
write_receipt_json "p3" "{
  \"kind\": \"review\",
  \"phase\": \"p3\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"dispositions_sha256\": \"$P3_DISP_SHA\"
    }
  ],
  \"verdict\": \"FIX-THEN-SHIP\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
write_range_json "p3" "1" "$PHASE_BASE" "$GEN1_HEAD" "$DIFF_SHA"
C3_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p3 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C3_RC=$?
assert_exit_code "$C3_RC" "1" "case 3: verdict FIX-THEN-SHIP exits 1"

# 4. No receipt file present at all: expect exit 1.
C4_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase nonexistent --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C4_RC=$?
assert_exit_code "$C4_RC" "1" "case 4: missing receipt exits 1"

# 5. Same as (1) but hand-edit g1/range.json's diff_sha256 to a wrong value after writing it (simulating tampering or staleness): expect exit 1.
write_range_json "p5" "1" "$PHASE_BASE" "$GEN1_HEAD" "0000000000000000000000000000000000000000000000000000000000000000"
P5_DISP_SHA=$(write_gen_artifacts "p5" "1")
mkdir -p "$LEDGER/review-p5"
cat << EOF > "$LEDGER/review-p5/chain.json"
[
  {
    "generation": 1,
    "base": "$PHASE_BASE",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "dispositions_sha256": "$P5_DISP_SHA"
  }
]
EOF
write_receipt_json "p5" "{
  \"kind\": \"review\",
  \"phase\": \"p5\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"dispositions_sha256\": \"$P5_DISP_SHA\"
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
C5_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p5 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C5_RC=$?
assert_exit_code "$C5_RC" "1" "case 5: tampered diff_sha256 exits 1"

# 6. A two-generation chain where generation 2's base does not equal generation 1's head (broken chain): expect exit 1.
P6_DISP_SHA1=$(write_gen_artifacts "p6" "1")
P6_DISP_SHA2=$(write_gen_artifacts "p6" "2")
mkdir -p "$LEDGER/review-p6"
cat << EOF > "$LEDGER/review-p6/chain.json"
[
  {
    "generation": 1,
    "base": "$PHASE_BASE",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "dispositions_sha256": "$P6_DISP_SHA1"
  },
  {
    "generation": 2,
    "base": "1111111111111111111111111111111111111111",
    "head": "$GEN1_HEAD",
    "status": "finalized",
    "dispositions_sha256": "$P6_DISP_SHA2"
  }
]
EOF
write_receipt_json "p6" "{
  \"kind\": \"review\",
  \"phase\": \"p6\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$PHASE_BASE\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$PHASE_BASE\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"dispositions_sha256\": \"$P6_DISP_SHA1\"
    },
    {
      \"generation\": 2,
      \"base\": \"1111111111111111111111111111111111111111\",
      \"head\": \"$GEN1_HEAD\",
      \"status\": \"finalized\",
      \"dispositions_sha256\": \"$P6_DISP_SHA2\"
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
write_range_json "p6" "1" "$PHASE_BASE" "$GEN1_HEAD" "$DIFF_SHA"
write_range_json "p6" "2" "1111111111111111111111111111111111111111" "$GEN1_HEAD" "$DIFF_SHA"
C6_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p6 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C6_RC=$?
assert_exit_code "$C6_RC" "1" "case 6: broken chain base!=prev_head exits 1"

# 7. An "opt-out" kind receipt with configured_value "off", a config file whose sha256 matches config_source.sha256,
#    and a shimmed resolver stub that prints "off" for both the knob field and the knob_resolved_from field: expect exit 0.
mkdir -p "$TEST_TMP/bin"
RESOLVER_STUB="$TEST_TMP/bin/fake-resolver.sh"
cat << 'RESOLVER_EOF' > "$RESOLVER_STUB"
#!/usr/bin/env bash
if [ "$1" = "--field" ]; then
  case "$2" in
    plan_review|plan_review_resolved_from)
      if [ -n "$RESOLVER_RET_VAL" ]; then
        echo "$RESOLVER_RET_VAL"
      else
        echo "off"
      fi
      ;;
    *) echo "" ;;
  esac
  exit 0
fi
exit 1
RESOLVER_EOF
chmod +x "$RESOLVER_STUB"

CONFIG_FILE="$TEST_TMP/review-loop-config.md"
echo "plan_review: off" > "$CONFIG_FILE"
CONFIG_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$CONFIG_FILE")

write_receipt_json "p7" "{
  \"kind\": \"opt-out\",
  \"phase\": \"p7\",
  \"knob\": \"plan_review\",
  \"configured_value\": \"off\",
  \"config_source\": {
    \"path\": \"$CONFIG_FILE\",
    \"sha256\": \"$CONFIG_SHA\"
  },
  \"resolved_from\": \"off\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"

export AUTOPILOT_REVIEW_LOOP_RESOLVER="$RESOLVER_STUB"
unset RESOLVER_RET_VAL
C7_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p7 --branch work --repo-root "$SCRATCH_REPO" 2>&1); C7_RC=$?
assert_exit_code "$C7_RC" "0" "case 7: valid opt-out receipt exits 0"

# 8. Same as (7) but the shimmed resolver stub prints "auto" for the knob_resolved_from field (while configured_value still claims "off"): expect exit 1.
cat << 'RESOLVER8_EOF' > "$RESOLVER_STUB"
#!/usr/bin/env bash
if [ "$1" = "--field" ]; then
  case "$2" in
    plan_review) echo "off" ;;
    plan_review_resolved_from) echo "auto" ;;
    *) echo "" ;;
  esac
  exit 0
fi
exit 1
RESOLVER8_EOF
chmod +x "$RESOLVER_STUB"

C8_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p7 --branch work --repo-root "$SCRATCH_REPO" 2>&1); C8_RC=$?
assert_exit_code "$C8_RC" "1" "case 8: resolver resolved_from!=off exits 1"

# 9. Same as (7) but the config file's actual bytes are changed after the receipt was written,
#    so its sha256 no longer matches config_source.sha256: expect exit 1.
# Restore resolver to return off
cat << 'RESOLVER7_EOF' > "$RESOLVER_STUB"
#!/usr/bin/env bash
if [ "$1" = "--field" ]; then
  case "$2" in
    plan_review|plan_review_resolved_from) echo "off" ;;
    *) echo "" ;;
  esac
  exit 0
fi
exit 1
RESOLVER7_EOF
chmod +x "$RESOLVER_STUB"

echo "plan_review: on" > "$CONFIG_FILE"
C9_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase p7 --branch work --repo-root "$SCRATCH_REPO" 2>&1); C9_RC=$?
assert_exit_code "$C9_RC" "1" "case 9: config sha256 mismatch exits 1"

# 10. Mode B: a plan-artifact with one candidate_blocker:true finding and a dispositions file giving it disposition "deferred": expect exit 1.
PLAN_ARTIFACT_10="$TEST_TMP/plan10.json"
DISPOSITIONS_10="$TEST_TMP/disp10.json"
cat << 'EOF' > "$PLAN_ARTIFACT_10"
{
  "findings": [
    { "id": "f1", "candidate_blocker": true, "disposition": "deferred" },
    { "id": "f2", "candidate_blocker": false, "disposition": "rejected" }
  ]
}
EOF
cat << 'EOF' > "$DISPOSITIONS_10"
{
  "findings": [
    { "id": "f1", "candidate_blocker": true, "disposition": "deferred", "rationale": "Will fix later" },
    { "id": "f2", "candidate_blocker": false, "disposition": "rejected", "rationale": "Not an issue" }
  ]
}
EOF
C10_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_10" --dispositions "$DISPOSITIONS_10" 2>&1); C10_RC=$?
assert_exit_code "$C10_RC" "1" "case 10: deferred disposition for candidate_blocker exits 1"

# 11. Mode B: a plan-artifact with two candidate_blocker:true findings, both given
#     "accepted_blocker"/"rejected" dispositions with non-empty rationale: expect exit 0.
echo "# Test Plan 11" > "$TEST_TMP/plan11.md"
echo "# Test Rubric 11" > "$TEST_TMP/plan11.rubric.md"
PLAN11_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$TEST_TMP/plan11.md")
RUBRIC11_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$TEST_TMP/plan11.rubric.md")

PLAN_ARTIFACT_11="$TEST_TMP/plan11.json"
DISPOSITIONS_11="$TEST_TMP/disp11.json"
cat << EOF > "$PLAN_ARTIFACT_11"
{
  "artifact_type": "plan_review_artifact",
  "reviewer_verdicts": [ { "seat_id": "architect", "runner": "codex", "model": "gpt-fixture", "family": "openai", "verdict": "READY" } ],
  "logical_plan_id": "test-plan-11",
  "generation": 1,
  "plan_sha256": "$PLAN11_SHA",
  "rubric_sha256": "$RUBRIC11_SHA",
  "findings": [
    { "id": "f1", "candidate_blocker": true, "disposition": "accepted_blocker" },
    { "id": "f2", "candidate_blocker": true, "disposition": "rejected" }
  ]
}
EOF
cat << EOF > "$DISPOSITIONS_11"
{
  "logical_plan_id": "test-plan-11",
  "generation": 1,
  "findings": [
    { "id": "f1", "candidate_blocker": true, "disposition": "accepted_blocker", "rationale": "Confirmed blocking flaw" },
    { "id": "f2", "candidate_blocker": true, "disposition": "rejected", "rationale": "False positive due to X" }
  ]
}
EOF
C11_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11" --dispositions "$DISPOSITIONS_11" 2>&1); C11_RC=$?
assert_exit_code "$C11_RC" "0" "case 11: valid dispositions exit 0"

# 11p: the artifact shape the controller ACTUALLY writes — `disposition: null` on every
#      finding (depth-0's adjudication is the separate dispositions file) — with a complete
#      dispositions file: expect exit 0. Before this case, no real plan receipt had ever
#      validated (fleet-comms pane-final-mile r2 g2, 2026-09-11: three non-blocking findings,
#      all null in the artifact, all dispositioned in the file, checker exit 1).
PLAN_ARTIFACT_11P="$TEST_TMP/plan11p.json"
DISPOSITIONS_11P="$TEST_TMP/disp11p.json"
cat << EOF > "$PLAN_ARTIFACT_11P"
{
  "artifact_type": "plan_review_artifact",
  "reviewer_verdicts": [ { "seat_id": "architect", "runner": "codex", "model": "gpt-fixture", "family": "openai", "verdict": "READY" } ],
  "logical_plan_id": "test-plan-11",
  "generation": 2,
  "plan_sha256": "$PLAN11_SHA",
  "rubric_sha256": "$RUBRIC11_SHA",
  "findings": [
    { "fingerprint": "aa11", "candidate_blocker": false, "disposition": null },
    { "fingerprint": "bb22", "candidate_blocker": true, "disposition": null }
  ]
}
EOF
cat << EOF > "$DISPOSITIONS_11P"
{
  "logical_plan_id": "test-plan-11",
  "generation": 2,
  "findings": [
    { "fingerprint": "aa11", "candidate_blocker": false, "disposition": "accepted_nonblocking", "rationale": "applied at implementation" },
    { "fingerprint": "bb22", "candidate_blocker": true, "disposition": "rejected", "rationale": "the variant already exists" }
  ]
}
EOF
C11P_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11P" --dispositions "$DISPOSITIONS_11P" 2>&1); C11P_RC=$?
assert_exit_code "$C11P_RC" "0" "case 11p: controller-shaped artifact (null dispositions) + complete dispositions file exits 0"
# 11p negative: null on the DISPOSITIONS side is still refused — that file is where the decision must be.
cat << EOF > "$TEST_TMP/disp11pn.json"
{ "logical_plan_id": "test-plan-11", "generation": 2, "findings": [
    { "fingerprint": "aa11", "candidate_blocker": false, "disposition": null, "rationale": "x" },
    { "fingerprint": "bb22", "candidate_blocker": true, "disposition": "rejected", "rationale": "y" } ] }
EOF
C11PN_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11P" --dispositions "$TEST_TMP/disp11pn.json" 2>&1); C11PN_RC=$?
assert_exit_code "$C11PN_RC" "1" "case 11p negative: null disposition in the dispositions file still exits 1"

# 11n (negative control): d2-plan-candidate-blocker-fail-open — a plan-artifact finding that
# omits candidate_blocker entirely must fail closed (it must not silently evade the
# blocker-specific disposition checks by being treated as an implicit non-blocker): expect exit 1.
PLAN_ARTIFACT_11N="$TEST_TMP/plan11n.json"
DISPOSITIONS_11N="$TEST_TMP/disp11n.json"
cat << 'EOF' > "$PLAN_ARTIFACT_11N"
{
  "findings": [
    { "id": "f1", "disposition": "accepted_blocker" }
  ]
}
EOF
cat << 'EOF' > "$DISPOSITIONS_11N"
{
  "findings": [
    { "id": "f1", "disposition": "accepted_blocker", "rationale": "Confirmed blocking flaw" }
  ]
}
EOF
C11N_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11N" --dispositions "$DISPOSITIONS_11N" 2>&1); C11N_RC=$?
assert_exit_code "$C11N_RC" "1" "case 11 negative: missing candidate_blocker on a plan-artifact finding exits 1"

# 11o (negative control): candidate_blocker=false disposed with a blocker-exclusive disposition
# class ('accepted_blocker') must fail closed: expect exit 1.
PLAN_ARTIFACT_11O="$TEST_TMP/plan11o.json"
DISPOSITIONS_11O="$TEST_TMP/disp11o.json"
cat << 'EOF' > "$PLAN_ARTIFACT_11O"
{
  "findings": [
    { "id": "f1", "candidate_blocker": false, "disposition": "accepted_blocker" }
  ]
}
EOF
cat << 'EOF' > "$DISPOSITIONS_11O"
{
  "findings": [
    { "id": "f1", "candidate_blocker": false, "disposition": "accepted_blocker", "rationale": "mislabelled" }
  ]
}
EOF
C11O_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11O" --dispositions "$DISPOSITIONS_11O" 2>&1); C11O_RC=$?
assert_exit_code "$C11O_RC" "1" "case 11 negative: candidate_blocker=false disposed as accepted_blocker (class mismatch) exits 1"

# 11p (positive control): candidate_blocker=false disposed as 'rejected' with a non-empty
# rationale must succeed — 'rejected' is a valid disposition for non-blocker findings; only
# 'accepted_blocker' is exclusive to candidate_blocker=true findings: expect exit 0.
echo "# Test Plan 11p" > "$TEST_TMP/plan11p.md"
echo "# Test Rubric 11p" > "$TEST_TMP/plan11p.rubric.md"
PLAN11P_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$TEST_TMP/plan11p.md")
RUBRIC11P_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$TEST_TMP/plan11p.rubric.md")

PLAN_ARTIFACT_11P="$TEST_TMP/plan11p.json"
DISPOSITIONS_11P="$TEST_TMP/disp11p.json"
cat << EOF > "$PLAN_ARTIFACT_11P"
{
  "artifact_type": "plan_review_artifact",
  "reviewer_verdicts": [ { "seat_id": "architect", "runner": "codex", "model": "gpt-fixture", "family": "openai", "verdict": "READY" } ],
  "logical_plan_id": "test-plan-11p",
  "generation": 1,
  "plan_sha256": "$PLAN11P_SHA",
  "rubric_sha256": "$RUBRIC11P_SHA",
  "findings": [
    { "id": "f1", "candidate_blocker": false, "disposition": "rejected" }
  ]
}
EOF
cat << EOF > "$DISPOSITIONS_11P"
{
  "logical_plan_id": "test-plan-11p",
  "generation": 1,
  "findings": [
    { "id": "f1", "candidate_blocker": false, "disposition": "rejected", "rationale": "Not applicable to this diff" }
  ]
}
EOF
C11P_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11P" --dispositions "$DISPOSITIONS_11P" 2>&1); C11P_RC=$?
assert_exit_code "$C11P_RC" "0" "case 11p: candidate_blocker=false disposed as rejected with rationale exits 0"

# 11q (negative control): candidate_blocker=false disposed as 'rejected' but with an empty
# rationale must fail closed — the rejection rationale is required regardless of blocker class:
# expect exit 1.
PLAN_ARTIFACT_11Q="$TEST_TMP/plan11q.json"
DISPOSITIONS_11Q="$TEST_TMP/disp11q.json"
cat << EOF > "$PLAN_ARTIFACT_11Q"
{
  "artifact_type": "plan_review_artifact",
  "reviewer_verdicts": [ { "seat_id": "architect", "runner": "codex", "model": "gpt-fixture", "family": "openai", "verdict": "READY" } ],
  "logical_plan_id": "test-plan-11q",
  "generation": 1,
  "plan_sha256": "$PLAN11P_SHA",
  "rubric_sha256": "$RUBRIC11P_SHA",
  "findings": [
    { "id": "f1", "candidate_blocker": false, "disposition": "rejected" }
  ]
}
EOF
cat << EOF > "$DISPOSITIONS_11Q"
{
  "logical_plan_id": "test-plan-11q",
  "generation": 1,
  "findings": [
    { "id": "f1", "candidate_blocker": false, "disposition": "rejected", "rationale": "   " }
  ]
}
EOF
C11Q_OUT=$(node "$SCRIPT" --plan-artifact "$PLAN_ARTIFACT_11Q" --dispositions "$DISPOSITIONS_11Q" 2>&1); C11Q_RC=$?
assert_exit_code "$C11Q_RC" "1" "case 11q negative: candidate_blocker=false disposed as rejected with blank rationale exits 1"

# ─────────────────────────────────────────────────────────────────────────────
# 12. End-to-end case using hetero-review-loop.js collect --implementer-engine claude-sonnet-5 and finalize
# ─────────────────────────────────────────────────────────────────────────────
HETERO_SCRIPT="$REPO_ROOT/scripts/hetero-review-loop.js"
mkdir -p "$SCRATCH_REPO/scripts"
DISPATCH_STUB="$SCRATCH_REPO/scripts/dispatch-review.sh"
cat << 'STUB_EOF' > "$DISPATCH_STUB"
#!/usr/bin/env bash
if [ -n "$STUB_SEAT_ID" ]; then
  VAR="STUB_RESPONSE_${STUB_SEAT_ID}"
  if [ -n "${!VAR}" ]; then
    echo "${!VAR}"
    exit 0
  fi
fi
if [ -n "$STUB_SEAT_RESPONSE" ]; then
  echo "$STUB_SEAT_RESPONSE"
  exit 0
fi
echo '{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
STUB_EOF
chmod +x "$DISPATCH_STUB"

# Ensure check-redispatch-prompt.sh is available in SCRATCH_REPO
if [ ! -f "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh" ]; then
  cp "$REPO_ROOT/scripts/check-redispatch-prompt.sh" "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh"
  chmod +x "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh"
fi

export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$DISPATCH_STUB"

# Seat s0 reports a Critical finding; Seat s1 reports empty findings with verdict SHIP-AS-IS
export STUB_RESPONSE_s0='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "🔴 Critical: Critical security bug found in validation logic"}'
export STUB_RESPONSE_s1='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
unset STUB_SEAT_RESPONSE

E2E_PHASE="p_e2e"
mkdir -p "$LEDGER"

COLLECT_OUT=$(node "$HETERO_SCRIPT" collect --implementer-engine claude-sonnet-5 \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER" \
  --phase "$E2E_PHASE" \
  --generation 1 \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --seats "gpt-m1/low@codex,kimi-m2/med@agy" 2>&1); COLLECT_RC=$?
assert_exit_code "$COLLECT_RC" "0" "e2e: collect exits 0"

# Inspect findings.json to get finding id
FINDINGS_FILE="$LEDGER/review-$E2E_PHASE/g1/findings.json"
assert_file_exists "$FINDINGS_FILE" "e2e: findings.json exists"
FINDING_ID=$(node -e "const f = JSON.parse(fs.readFileSync(process.argv[1])).findings; console.log(f[0].id);" "$FINDINGS_FILE")

# Hand-write a dispositions file disposing every finding (disposing f as verified)
E2E_DISP_FILE="$TEST_TMP/disp_e2e.json"
cat << EOF > "$E2E_DISP_FILE"
{
  "schema_version": 1,
  "phase": "$E2E_PHASE",
  "generation": 1,
  "findings": [
    { "id": "$FINDING_ID", "disposition": "verified", "rationale": "True positive critical defect" }
  ]
}
EOF

FINALIZE_OUT=$(node "$HETERO_SCRIPT" finalize \
  --repo-root "$SCRATCH_REPO" \
  --ledger "$LEDGER" \
  --phase "$E2E_PHASE" \
  --generation 1 \
  --branch work \
  --dispositions "$E2E_DISP_FILE" 2>&1); FINALIZE_RC=$?
assert_exit_code "$FINALIZE_RC" "0" "e2e: finalize exits 0"

E2E_RECEIPT="$LEDGER/receipt-$E2E_PHASE.json"
assert_file_exists "$E2E_RECEIPT" "e2e: receipt exists"

# Run checker in review mode against resulting receipt and confirm it exits 1 (checker correctly refuses to advance the phase on a re-derived FIX-THEN-SHIP verdict)
CHECK_E2E_OUT=$(node "$SCRIPT" \
  --ledger "$LEDGER" \
  --phase "$E2E_PHASE" \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --repo-root "$SCRATCH_REPO" 2>&1); CHECK_E2E_RC=$?
assert_exit_code "$CHECK_E2E_RC" "1" "e2e: checker correctly refuses to advance the phase on a re-derived FIX-THEN-SHIP verdict"

# Negative control 1: Hand-edit receipt so verdict says SHIP-AS-IS while finding is Critical & verified -> exit 1
FORGED_RECEIPT_CONTENT=$(node -e "
  const fs = require('fs');
  const r = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  r.verdict = 'SHIP-AS-IS';
  fs.writeFileSync(process.argv[1], JSON.stringify(r, null, 2));
" "$E2E_RECEIPT")
NEG1_OUT=$(node "$SCRIPT" \
  --ledger "$LEDGER" \
  --phase "$E2E_PHASE" \
  --branch work \
  --phase-base "$PHASE_BASE" \
  --repo-root "$SCRATCH_REPO" 2>&1); NEG1_RC=$?
assert_exit_code "$NEG1_RC" "1" "e2e: checker exits 1 on forged verdict"

# Restore genuine verdict for negative control 2
node -e "
  const fs = require('fs');
  const r = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  r.verdict = 'FIX-THEN-SHIP';
  fs.writeFileSync(process.argv[1], JSON.stringify(r, null, 2));
" "$E2E_RECEIPT"

# Negative control 2: Run checker with a phase-base flag value that differs from chain's actual first-entry base sha -> exit 1
NEG2_OUT=$(node "$SCRIPT" \
  --ledger "$LEDGER" \
  --phase "$E2E_PHASE" \
  --branch work \
  --phase-base "0000000000000000000000000000000000000000" \
  --repo-root "$SCRATCH_REPO" 2>&1); NEG2_RC=$?
assert_exit_code "$NEG2_RC" "1" "e2e: checker exits 1 on mismatched phase-base sha"

# Case 13: Receipt where range.json carries an exclusion list
EXCL_PHASE="p_excl_case"
(
  cd "$SCRATCH_REPO"
  echo "normal line" > excl_norm.txt
  mkdir -p docs/projects
  echo "generated line" > docs/projects/proj.txt
  git add excl_norm.txt docs/projects/proj.txt
  git commit -q -m "commit with generated"
)
EXCL_TEST_HEAD=$(git -C "$SCRATCH_REPO" rev-parse HEAD)
EXCL_TEST_DIFF_SHA=$(git -C "$SCRATCH_REPO" diff "$GEN1_HEAD..$EXCL_TEST_HEAD" -- ':!docs/projects/**' | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')
EXCL_TEST_FULL_DIFF_SHA=$(git -C "$SCRATCH_REPO" diff "$GEN1_HEAD..$EXCL_TEST_HEAD" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')
EXCL_DIFF_BYTES=$(git -C "$SCRATCH_REPO" diff "$GEN1_HEAD..$EXCL_TEST_HEAD" -- ':!docs/projects/**' | wc -c | awk '{print $1}')

mkdir -p "$LEDGER/review-$EXCL_PHASE/g1"
cat << EOF > "$LEDGER/review-$EXCL_PHASE/g1/range.json"
{
  "base": "$GEN1_HEAD",
  "head": "$EXCL_TEST_HEAD",
  "diff_sha256": "$EXCL_TEST_DIFF_SHA",
  "full_range_sha256": "$EXCL_TEST_FULL_DIFF_SHA",
  "excluded": ["docs/projects/**"],
  "diff_bytes": $EXCL_DIFF_BYTES
}
EOF
EXCL_DISP_SHA=$(write_gen_artifacts "$EXCL_PHASE" "1")
EXCL_FINDINGS_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-$EXCL_PHASE/g1/findings.json")
EXCL_SEAT_S0_SHA=$(write_seat_artifact "$EXCL_PHASE" "1" "s0")
cat << EOF > "$LEDGER/review-$EXCL_PHASE/chain.json"
[
  {
    "generation": 1,
    "base": "$GEN1_HEAD",
    "head": "$EXCL_TEST_HEAD",
    "status": "finalized",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "dispositions_sha256": "$EXCL_DISP_SHA",
    "findings_sha256": "$EXCL_FINDINGS_SHA",
    "seat_artifact_sha256": { "s0": "$EXCL_SEAT_S0_SHA" }
  }
]
EOF
write_receipt_json "$EXCL_PHASE" "{
  \"kind\": \"review\",
  \"phase\": \"$EXCL_PHASE\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$GEN1_HEAD\",
  \"chain\": [
    {
      \"generation\": 1,
      \"base\": \"$GEN1_HEAD\",
      \"head\": \"$EXCL_TEST_HEAD\",
      \"status\": \"finalized\",
      \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
      \"dispositions_sha256\": \"$EXCL_DISP_SHA\",
      \"findings_sha256\": \"$EXCL_FINDINGS_SHA\",
      \"seat_artifact_sha256\": { \"s0\": \"$EXCL_SEAT_S0_SHA\" }
    }
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
CHECK_EXCL_OUT=$(node "$SCRIPT" \
  --ledger "$LEDGER" \
  --phase "$EXCL_PHASE" \
  --branch work \
  --phase-base "$GEN1_HEAD" \
  --repo-root "$SCRATCH_REPO" 2>&1); CHECK_EXCL_RC=$?
assert_exit_code "$CHECK_EXCL_RC" "0" "case 13: checker exits 0 when range.json carries an exclusion"

# ─────────────────────────────────────────────────────────────────────────────
# 14. --min-reviewed-seats / --min-seats / --min_reviewed_seats / AUTOPILOT_MIN_REVIEWED_SEATS
# must be a canonical positive integer (/^[1-9][0-9]*$/); non-canonical values are refused with
# exit 1 BEFORE any generation/chain validation runs (proven by refusing even with no --ledger/
# --phase/--branch chain to validate at all).
# ─────────────────────────────────────────────────────────────────────────────
for BAD_VAL in "0" "-1" "3x" "" "01" "1.5" "+1" " 1"; do
  BAD_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase "$EXCL_PHASE" --branch work --min-reviewed-seats "$BAD_VAL" 2>&1); BAD_RC=$?
  assert_exit_code "$BAD_RC" "1" "case 14: --min-reviewed-seats '$BAD_VAL' is refused"
  assert_contains "$BAD_OUT" "canonical positive integer" "case 14: refusal message for --min-reviewed-seats '$BAD_VAL' names the canonical-positive-integer rule"
done

# Same bad values via the --min-seats alias
BADALIAS_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase "$EXCL_PHASE" --branch work --min-seats "3x" 2>&1); BADALIAS_RC=$?
assert_exit_code "$BADALIAS_RC" "1" "case 14: --min-seats '3x' is refused"

# Same bad value via the AUTOPILOT_MIN_REVIEWED_SEATS env var
BADENV_OUT=$(AUTOPILOT_MIN_REVIEWED_SEATS="-1" node "$SCRIPT" --ledger "$LEDGER" --phase "$EXCL_PHASE" --branch work 2>&1); BADENV_RC=$?
assert_exit_code "$BADENV_RC" "1" "case 14: AUTOPILOT_MIN_REVIEWED_SEATS='-1' is refused"
assert_contains "$BADENV_OUT" "canonical positive integer" "case 14: refusal message for bad AUTOPILOT_MIN_REVIEWED_SEATS names the canonical-positive-integer rule"

# Negative control (ordering): an invalid --min-reviewed-seats is refused even with --ledger/
# --phase/--branch all missing (only --branch present so main() still routes into Mode A),
# proving the check runs before Mode A's own "requires --ledger, --phase, and --branch" gate and
# before any generation/chain validation.
ORDER_OUT=$(node "$SCRIPT" --branch work --min-reviewed-seats "not-a-number" 2>&1); ORDER_RC=$?
assert_exit_code "$ORDER_RC" "1" "case 14 negative: bad --min-reviewed-seats refused even with --ledger/--phase missing"
assert_contains "$ORDER_OUT" "canonical positive integer" "case 14 negative: refusal names the canonical-positive-integer rule, not the missing-ledger/phase error"

# Positive control: a canonical value ('1') is accepted and, on this single-seat fixture, does
# not block the otherwise-valid case 13 run.
GOOD_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase "$EXCL_PHASE" --branch work --phase-base "$GEN1_HEAD" --repo-root "$SCRATCH_REPO" --min-reviewed-seats "1" 2>&1); GOOD_RC=$?
assert_exit_code "$GOOD_RC" "0" "case 14: canonical --min-reviewed-seats '1' is accepted and the otherwise-valid run still succeeds"

# ─────────────────────────────────────────────────────────────────────────────
# 16. Multi-seat ledger: --min-reviewed-seats equal to the reviewed-seat count is
# accepted; a minimum above that count is refused with the script's real message.
# GREEN-ON-BASE (coverage gap, no defect): both outcomes already hold at 2871a3c3a.
# mutation check: flipped `reviewedCount < requiredMinSeats` to `>`; re-run went red:
# case 16 above-count expected exit 1, got 0. Restored `<`.
# ─────────────────────────────────────────────────────────────────────────────
MS_PHASE="mseats"
# Case 13 already advanced `work`; the checker requires the last chain head to be that tip.
MS_HEAD=$(git -C "$SCRATCH_REPO" rev-parse work)
MS_DIFF=$(git -C "$SCRATCH_REPO" diff "$GEN1_HEAD" "$MS_HEAD" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')
write_range_json "$MS_PHASE" "1" "$GEN1_HEAD" "$MS_HEAD" "$MS_DIFF"
MS_DISP_SHA=$(write_gen_artifacts "$MS_PHASE" "1")
MS_FINDINGS_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-$MS_PHASE/g1/findings.json")
MS_SEAT_S0_SHA=$(write_seat_artifact "$MS_PHASE" "1" "s0")
MS_SEAT_S1_SHA=$(write_seat_artifact "$MS_PHASE" "1" "s1")
MS_CHAIN="[
  {
    \"generation\": 1,
    \"base\": \"$GEN1_HEAD\",
    \"head\": \"$MS_HEAD\",
    \"status\": \"finalized\",
    \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }, { \"id\": \"s1\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }],
    \"dispositions_sha256\": \"$MS_DISP_SHA\",
    \"findings_sha256\": \"$MS_FINDINGS_SHA\",
    \"seat_artifact_sha256\": { \"s0\": \"$MS_SEAT_S0_SHA\", \"s1\": \"$MS_SEAT_S1_SHA\" }
  }
]"
mkdir -p "$LEDGER/review-$MS_PHASE"
printf '%s\n' "$MS_CHAIN" > "$LEDGER/review-$MS_PHASE/chain.json"
write_receipt_json "$MS_PHASE" "{
  \"kind\": \"review\",
  \"phase\": \"$MS_PHASE\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$GEN1_HEAD\",
  \"chain\": $MS_CHAIN,
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
MS_EQ_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase "$MS_PHASE" --branch work --phase-base "$GEN1_HEAD" --repo-root "$SCRATCH_REPO" --min-reviewed-seats "2" 2>&1); MS_EQ_RC=$?
assert_exit_code "$MS_EQ_RC" "0" "case 16: --min-reviewed-seats equal to the reviewed seat count (2) is accepted"
MS_HI_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase "$MS_PHASE" --branch work --phase-base "$GEN1_HEAD" --repo-root "$SCRATCH_REPO" --min-reviewed-seats "3" 2>&1); MS_HI_RC=$?
assert_exit_code "$MS_HI_RC" "1" "case 16: --min-reviewed-seats above the reviewed seat count is refused"
assert_contains "$MS_HI_OUT" "Generation 1 reviewed seats (2) below minimum required (3)" "case 16: refusal is the script's reviewed-seats minimum message"

# ─────────────────────────────────────────────────────────────────────────────
# Case 15 (v2.36.3, <host> report): an ABORTED generation followed by a finalized one is a valid
# chain. Before the fix `status !== 'finalized'` rejected every aborted entry, so a branch that
# moved during collection (the loop's own --help example) left the phase permanently
# un-receiptable. An aborted entry has no head; the next generation continues from its base.
# ─────────────────────────────────────────────────────────────────────────────
# Earlier cases advanced the work branch; anchor this block on its CURRENT head.
PAB_HEAD=$(git -C "$SCRATCH_REPO" rev-parse work)
PAB_DIFF=$(git -C "$SCRATCH_REPO" diff "$PHASE_BASE" "$PAB_HEAD" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')
write_range_json "pab" "1" "$PHASE_BASE" "$PAB_HEAD" "$PAB_DIFF"   # the aborted attempt's evidence (kept on disk)
write_range_json "pab" "2" "$PHASE_BASE" "$PAB_HEAD" "$PAB_DIFF"
PAB_DISP_SHA=$(write_gen_artifacts "pab" "2")
PAB_FINDINGS_SHA=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-pab/g2/findings.json")
PAB_SEAT_SHA=$(write_seat_artifact "pab" "2" "s0")
PAB_G1_ABORTED="{ \"generation\": 1, \"base\": \"$PHASE_BASE\", \"status\": \"aborted\" }"
PAB_G2_FINAL="{ \"generation\": 2, \"base\": \"$PHASE_BASE\", \"head\": \"$PAB_HEAD\", \"status\": \"finalized\", \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }], \"dispositions_sha256\": \"$PAB_DISP_SHA\", \"findings_sha256\": \"$PAB_FINDINGS_SHA\", \"seat_artifact_sha256\": { \"s0\": \"$PAB_SEAT_SHA\" } }"
write_pab() { # <chain-json-array>
  printf '%s\n' "$1" > "$LEDGER/review-pab/chain.json"
  write_receipt_json "pab" "{ \"kind\": \"review\", \"phase\": \"pab\", \"branch\": \"work\", \"phase_base_sha\": \"$PHASE_BASE\", \"chain\": $1, \"verdict\": \"SHIP-AS-IS\", \"open_findings\": [], \"resolved_from\": \"test\", \"written_at\": \"2026-09-05T00:00:00Z\" }"
}
write_pab "[ $PAB_G1_ABORTED, $PAB_G2_FINAL ]"
C15_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15_RC=$?
assert_exit_code "$C15_RC" "0" "case 15: aborted g1 + finalized g2 (same base) exits 0"

# 15a negative: the aborted generation is the LAST entry — an abort never stands in for a review.
PAB_G1_FINAL="{ \"generation\": 1, \"base\": \"$PHASE_BASE\", \"head\": \"$PAB_HEAD\", \"status\": \"finalized\", \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }], \"dispositions_sha256\": \"$PAB_DISP_SHA\", \"findings_sha256\": \"$PAB_FINDINGS_SHA\", \"seat_artifact_sha256\": { \"s0\": \"$PAB_SEAT_SHA\" } }"
cp "$LEDGER/review-pab/g2/findings.json" "$LEDGER/review-pab/g2/dispositions.json" "$LEDGER/review-pab/g2/seat-s0.json" "$LEDGER/review-pab/g1/"
write_pab "[ $PAB_G1_FINAL, { \"generation\": 2, \"base\": \"$PAB_HEAD\", \"status\": \"aborted\" } ]"
C15A_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15A_RC=$?
assert_exit_code "$C15A_RC" "1" "case 15a: aborted generation as the LAST entry exits 1"
assert_contains "$C15A_OUT" "is the last entry" "case 15a: refusal names the missing finalized review after the abort"
rm -f "$LEDGER/review-pab/g1/findings.json" "$LEDGER/review-pab/g1/dispositions.json" "$LEDGER/review-pab/g1/seat-s0.json"

# 15b negative: an aborted entry that claims a head (an abort advances nothing).
write_pab "[ { \"generation\": 1, \"base\": \"$PHASE_BASE\", \"head\": \"$PAB_HEAD\", \"status\": \"aborted\" }, $PAB_G2_FINAL ]"
C15B_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15B_RC=$?
assert_exit_code "$C15B_RC" "1" "case 15b: aborted entry carrying a head exits 1"
assert_contains "$C15B_OUT" "advances nothing" "case 15b: refusal names the rule"

# 15b' negative: an empty-string head on an aborted entry is still a head property.
write_pab "[ { \"generation\": 1, \"base\": \"$PHASE_BASE\", \"head\": \"\", \"status\": \"aborted\" }, $PAB_G2_FINAL ]"
C15B2_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15B2_RC=$?
assert_exit_code "$C15B2_RC" "1" "case 15b': aborted entry with an empty-string head exits 1"

# 15c negative: the generation after the abort does not continue from the aborted base
# (an abort must not be usable to skip the diff between the phase base and a moved head).
write_pab "[ $PAB_G1_ABORTED, { \"generation\": 2, \"base\": \"$PAB_HEAD\", \"head\": \"$PAB_HEAD\", \"status\": \"finalized\", \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }], \"dispositions_sha256\": \"$PAB_DISP_SHA\", \"findings_sha256\": \"$PAB_FINDINGS_SHA\", \"seat_artifact_sha256\": { \"s0\": \"$PAB_SEAT_SHA\" } } ]"
C15C_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15C_RC=$?
assert_exit_code "$C15C_RC" "1" "case 15c: successor not continuing from the aborted base exits 1"
assert_contains "$C15C_OUT" "Chain broken at generation 2" "case 15c: refusal is the continuity check"

# 15d negative: the aborted attempt's range.json names a different base than the chain entry.
write_pab "[ $PAB_G1_ABORTED, $PAB_G2_FINAL ]"
write_range_json "pab" "1" "$PAB_HEAD" "$PAB_HEAD" "$PAB_DIFF"
C15D_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15D_RC=$?
assert_exit_code "$C15D_RC" "1" "case 15d: aborted range.json base mismatch exits 1"
assert_contains "$C15D_OUT" "range.json base mismatch for aborted generation 1" "case 15d: refusal names the aborted range"

# 15e positive control: aborted generation with NO range.json at all is still accepted
# (the abort at the parse-failure path may leave less evidence; the chain entry is the record).
rm -rf "$LEDGER/review-pab/g1"
C15E_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15E_RC=$?
assert_exit_code "$C15E_RC" "0" "case 15e: aborted generation without an evidence dir still exits 0"

# 15g negative (the <host> field case): a receipt whose closed_findings attributes a closure to
# the ABORTED generation is refused by name, before the generic mismatch comparison.
write_pab "[ $PAB_G1_ABORTED, $PAB_G2_FINAL ]"
write_receipt_json "pab" "{ \"kind\": \"review\", \"phase\": \"pab\", \"branch\": \"work\", \"phase_base_sha\": \"$PHASE_BASE\", \"chain\": [ $PAB_G1_ABORTED, $PAB_G2_FINAL ], \"verdict\": \"SHIP-AS-IS\", \"open_findings\": [], \"closed_findings\": [ { \"id\": \"F-stale\", \"closed_by_generation\": 1 } ], \"resolved_from\": \"test\", \"written_at\": \"2026-09-05T00:00:00Z\" }"
C15G_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15G_RC=$?
assert_exit_code "$C15G_RC" "1" "case 15g: receipt closure attributed to the aborted generation exits 1"
assert_contains "$C15G_OUT" "which is aborted" "case 15g: refusal names the aborted attribution and the remedy"
assert_contains "$C15G_OUT" "refinalize" "case 15g: refusal states the remedy"

# 15g' negative (the loop's real shape): the stamp sits on a CHAIN ENTRY, not on the receipt.
PAB_G1_ABORTED_STAMPED="{ \"generation\": 1, \"base\": \"$PHASE_BASE\", \"status\": \"aborted\", \"closed_findings\": [ { \"id\": \"F-stale\", \"closed_by_generation\": 1 } ] }"
write_pab "[ $PAB_G1_ABORTED_STAMPED, $PAB_G2_FINAL ]"
C15G2_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15G2_RC=$?
assert_exit_code "$C15G2_RC" "1" "case 15g': chain-entry stamp attributed to the aborted generation exits 1"
assert_contains "$C15G2_OUT" "which is aborted" "case 15g': refusal is the named one, not a generic mismatch"
write_pab "[ $PAB_G1_ABORTED, $PAB_G2_FINAL ]"

# 15r (BL-0092 repair, real git repo): the field shape — a receipt whose TOP-LEVEL closed_findings
# carries a stamp attributed to the aborted generation. The checker refuses it; refinalize
# re-derives from the on-disk evidence; the checker then accepts. Negative control: a refinalize
# that does not rewrite receipt.closed_findings leaves the checker refusing.
PAB_G2_FINAL_R=$(node -e 'const e=JSON.parse(process.argv[1]); e.dispositions_path="review-pab/g2/dispositions.json"; process.stdout.write(JSON.stringify(e))' "$PAB_G2_FINAL")
write_pab "[ $PAB_G1_ABORTED, $PAB_G2_FINAL_R ]"
write_receipt_json "pab" "{ \"kind\": \"review\", \"phase\": \"pab\", \"branch\": \"work\", \"phase_base_sha\": \"$PHASE_BASE\", \"chain\": [ $PAB_G1_ABORTED, $PAB_G2_FINAL_R ], \"verdict\": \"SHIP-AS-IS\", \"open_findings\": [], \"closed_findings\": [ { \"id\": \"F-stale\", \"closed_by_generation\": 1 } ], \"resolved_from\": \"test\", \"written_at\": \"2026-09-05T00:00:00Z\" }"
cp "$LEDGER/receipt-pab.json" "$TEST_TMP/receipt-pab.stale.json"
cp "$LEDGER/review-pab/chain.json" "$TEST_TMP/chain-pab.stale.json"
C15R1_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15R1_RC=$?
assert_exit_code "$C15R1_RC" "1" "case 15r: stale top-level closed_findings (aborted-generation stamp) is refused before repair"
# negative control: refinalize minus the closed_findings rewrite -> checker still refuses
sed 's/^  if (receipt.closed_findings !== undefined) receipt.closed_findings = derived.closed_findings;$//' "$REPO_ROOT/scripts/hetero-review-loop.js" > "$REPO_ROOT/scripts/hetero-review-loop.neg15r.js"
cmp -s "$REPO_ROOT/scripts/hetero-review-loop.js" "$REPO_ROOT/scripts/hetero-review-loop.neg15r.js" && fail "neg15r mutation did not apply (anchor drifted)"
node "$REPO_ROOT/scripts/hetero-review-loop.neg15r.js" refinalize --ledger "$LEDGER" --phase pab --generation 2 >/dev/null 2>&1
rm -f "$REPO_ROOT/scripts/hetero-review-loop.neg15r.js"
C15R2_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15R2_RC=$?
assert_exit_code "$C15R2_RC" "1" "case 15r (negative control): refinalize without rewriting receipt.closed_findings still fails the checker"
# restore the stale pair, run the real refinalize
cp "$TEST_TMP/receipt-pab.stale.json" "$LEDGER/receipt-pab.json"
cp "$TEST_TMP/chain-pab.stale.json" "$LEDGER/review-pab/chain.json"
node "$REPO_ROOT/scripts/hetero-review-loop.js" refinalize --ledger "$LEDGER" --phase pab --generation 2 >/dev/null 2>&1; C15R3_RC=$?
assert_exit_code "$C15R3_RC" "0" "case 15r: refinalize on intact evidence exits 0"
C15R4_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15R4_RC=$?
assert_exit_code "$C15R4_RC" "0" "case 15r: the checker accepts the receipt after refinalize"
write_pab "[ $PAB_G1_ABORTED, $PAB_G2_FINAL ]"

# 15f (chain of three, mirrors the field case gen3 aborted between finalized gens): g1 finalized
# base→head, g2 aborted at head, g3 finalized head→head2 (branch moved on after the abort).
(
  cd "$SCRATCH_REPO"
  git checkout -q work
  echo "more work" >> file.txt
  git add file.txt
  git commit -q -m "c4"
)
GEN3_HEAD=$(git -C "$SCRATCH_REPO" rev-parse HEAD)
DIFF_SHA_23=$(git -C "$SCRATCH_REPO" diff "$PAB_HEAD" "$GEN3_HEAD" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}')
write_range_json "pab3" "1" "$PHASE_BASE" "$PAB_HEAD" "$PAB_DIFF"
write_range_json "pab3" "2" "$PAB_HEAD" "$GEN3_HEAD" "$DIFF_SHA_23"
write_range_json "pab3" "3" "$PAB_HEAD" "$GEN3_HEAD" "$DIFF_SHA_23"
P3_D1=$(write_gen_artifacts "pab3" "1"); P3_F1=$(node -e "const c=require('crypto'),f=require('fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-pab3/g1/findings.json"); P3_S1=$(write_seat_artifact "pab3" "1" "s0")
P3_D3=$(write_gen_artifacts "pab3" "3"); P3_F3=$(node -e "const c=require('crypto'),f=require('fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-pab3/g3/findings.json"); P3_S3=$(write_seat_artifact "pab3" "3" "s0")
PAB3_CHAIN="[ { \"generation\": 1, \"base\": \"$PHASE_BASE\", \"head\": \"$PAB_HEAD\", \"status\": \"finalized\", \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }], \"dispositions_sha256\": \"$P3_D1\", \"findings_sha256\": \"$P3_F1\", \"seat_artifact_sha256\": { \"s0\": \"$P3_S1\" } }, { \"generation\": 2, \"base\": \"$PAB_HEAD\", \"status\": \"aborted\", \"reason\": \"parse_failed\" }, { \"generation\": 3, \"base\": \"$PAB_HEAD\", \"head\": \"$GEN3_HEAD\", \"status\": \"finalized\", \"implementer_engine\": \"claude-sonnet-5\", \"seats\": [{ \"id\": \"s0\", \"status\": \"reviewed\", \"engine\": \"gpt-5\" }], \"dispositions_sha256\": \"$P3_D3\", \"findings_sha256\": \"$P3_F3\", \"seat_artifact_sha256\": { \"s0\": \"$P3_S3\" } } ]"
printf '%s\n' "$PAB3_CHAIN" > "$LEDGER/review-pab3/chain.json"
write_receipt_json "pab3" "{ \"kind\": \"review\", \"phase\": \"pab3\", \"branch\": \"work\", \"phase_base_sha\": \"$PHASE_BASE\", \"chain\": $PAB3_CHAIN, \"verdict\": \"SHIP-AS-IS\", \"open_findings\": [], \"resolved_from\": \"test\", \"written_at\": \"2026-09-05T00:00:00Z\" }"
C15F_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase pab3 --branch work --phase-base "$PHASE_BASE" --repo-root "$SCRATCH_REPO" 2>&1); C15F_RC=$?
assert_exit_code "$C15F_RC" "0" "case 15f: finalized / aborted (parse_failed) / finalized chain exits 0"

# ─── BL-0384 (b) resolutions addendum + BL-0389 range_mode (stage 2): the checker re-derives, never trusts ───
unset STUB_RESPONSE_s0 STUB_RESPONSE_s1
RR2_REPO="$TEST_TMP/rr2repo"; mkdir -p "$RR2_REPO"
(
  cd "$RR2_REPO"
  git init -q; git config user.email "test@example.com"; git config user.name "Test User"
  echo "zero" > base.txt; git add base.txt; git commit -q -m "r0"
  echo "one" > base.txt; git add base.txt; git commit -q -m "r1"
)
RR2_B=$(git -C "$RR2_REPO" rev-parse HEAD); RR2_ROOT0=$(git -C "$RR2_REPO" rev-parse HEAD~1)
(cd "$RR2_REPO"; echo "bug" > a.txt; git add a.txt; git commit -q -m "r2a inside g1"; echo "g1 only" > g1only.txt; git add g1only.txt; git commit -q -m "r2 g1 head")
RR2_H1=$(git -C "$RR2_REPO" rev-parse HEAD); RR2_MID=$(git -C "$RR2_REPO" rev-parse HEAD~1)
(cd "$RR2_REPO" && echo "fixed" > a.txt && git commit -q -am "r3 the fix")
RR2_FIX=$(git -C "$RR2_REPO" rev-parse HEAD)
(cd "$RR2_REPO" && echo "later" > later.txt && git add later.txt && git commit -q -m "r4 g2 head")
RR2_H2=$(git -C "$RR2_REPO" rev-parse HEAD)
(cd "$RR2_REPO" && git checkout -q -b side "$RR2_B" && echo "side" > side.txt && git add side.txt && git commit -q -m "side" && git checkout -q -)
RR2_SIDE=$(git -C "$RR2_REPO" rev-parse side)
# a commit that descends from the raised head H1 but is not in the reviewed history of H2
(cd "$RR2_REPO"; git checkout -q -b side2 "$RR2_H1"; echo "side2" > side2.txt; git add side2.txt; git commit -q -m "side2"; git checkout -q -)
RR2_SIDE2=$(git -C "$RR2_REPO" rev-parse side2)
RR2_G1RESP='{"status": "reviewed", "verdict": "FIX-THEN-SHIP", "findings": "Minor: Missing bounds check in a.txt\nDetails here."}'
RR2_CLEAN='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
rr2_collect() { # <ledger> <phase> <gen> [extra flags]
  local l="$1" ph="$2" g="$3"; shift 3
  if [ "$g" = 1 ]; then git -C "$RR2_REPO" branch -q -f w2 "$RR2_H1"; export STUB_SEAT_RESPONSE="$RR2_G1RESP"; else git -C "$RR2_REPO" branch -q -f w2 "$RR2_H2"; export STUB_SEAT_RESPONSE="$RR2_CLEAN"; fi
  node "$HETERO_SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$RR2_REPO" --ledger "$l" --phase "$ph" --generation "$g" --branch w2 --phase-base "$RR2_B" --seats "gpt-m1/low@codex" "$@" 2>&1
}
rr2_finalize() { # <ledger> <phase> <gen>
  local l="$1" ph="$2" g="$3" disp="$TEST_TMP/rr2_disp_${2}_${3}.json"
  if [ "$g" = 1 ]; then
    local fid; fid=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).findings[0].id)' "$l/review-$ph/g1/findings.json")
    echo "{ \"schema_version\": 1, \"phase\": \"$ph\", \"generation\": 1, \"findings\": [ { \"id\": \"$fid\", \"disposition\": \"verified\", \"rationale\": \"reproduced\" } ] }" > "$disp"
  else
    echo "{ \"schema_version\": 1, \"phase\": \"$ph\", \"generation\": $g, \"findings\": [] }" > "$disp"
  fi
  # these fixtures leave the generation-1 Minor open on purpose, so generation >= 2 passes the explicit opt-out
  local optout=(); [ "$g" -ge 2 ] && optout=(--allow-unresolved --reason "fixture: earlier Minor left open on purpose")
  node "$HETERO_SCRIPT" finalize --repo-root "$RR2_REPO" --ledger "$l" --phase "$ph" --generation "$g" --branch w2 --dispositions "$disp" "${optout[@]}" >/dev/null 2>&1
}
rr2_build() { # <phase> [g2 collect flags] -> RR2_L, RR2_FID
  local ph="$1"; shift
  RR2_L="$TEST_TMP/rr2_ledger_$ph"; mkdir -p "$RR2_L"
  rr2_collect "$RR2_L" "$ph" 1 >/dev/null; rr2_finalize "$RR2_L" "$ph" 1
  RR2_FID=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).findings[0].id)' "$RR2_L/review-$ph/g1/findings.json")
  rr2_collect "$RR2_L" "$ph" 2 "$@" >/dev/null; rr2_finalize "$RR2_L" "$ph" 2
}
rr2_check() { # <checker> <ledger> <phase>
  git -C "$RR2_REPO" branch -q -f w2 "$RR2_H2"
  node "$1" --ledger "$2" --phase "$3" --branch w2 --phase-base "$RR2_B" --repo-root "$RR2_REPO" 2>&1
}
# craft <ledger> <phase> <addendum json> [sha override]: hand-write the addendum and the receipt pin, independent of refinalize
rr2_craft() {
  printf '%s\n' "$3" > "$1/review-$2/resolutions-addendum.json"
  node -e '
    const fs = require("fs"), c = require("crypto"); const [rp, ap, ph, shaOv] = process.argv.slice(1);
    const r = JSON.parse(fs.readFileSync(rp, "utf8"));
    r.resolutions_addendum = { path: "review-" + ph + "/resolutions-addendum.json", sha256: shaOv || c.createHash("sha256").update(fs.readFileSync(ap)).digest("hex") };
    r.open_findings = [];
    delete r.unresolved_allowed; // a hand-written addendum closes the findings the field lists; the field is not part of that fixture
    fs.writeFileSync(rp, JSON.stringify(r, null, 2) + "\n");
  ' "$1/receipt-$2.json" "$1/review-$2/resolutions-addendum.json" "$2" "${4:-}"
}
rr2_item() { echo "[ { \"id\": \"$1\", \"rationale\": \"fixed and re-reviewed\", \"fix_sha\": \"$2\", \"reviewed_head\": \"$3\" } ]"; }
cm_mutant() { # <name> <file> <old> <new>
  local m="$TEST_TMP/mut-$1"
  if [ ! -d "$m" ]; then mkdir -p "$m"; cp -r "$REPO_ROOT/scripts" "$m/scripts"; ln -s "$REPO_ROOT/src" "$m/src"; fi
  node -e '
    const fs = require("fs"); const f = process.argv[1], o = process.argv[2], n = process.argv[3];
    const s = fs.readFileSync(f, "utf8"); if (s.split(o).length !== 2) { console.error("MUTATION TARGET NOT UNIQUE: " + o); process.exit(3); }
    fs.writeFileSync(f, s.replace(o, () => n));' "$m/scripts/$2" "$3" "$4" || return 1
  echo "$m"
}

rr2_build rrc; RRC_L="$RR2_L"; RRC_FID="$RR2_FID"
cp "$RRC_L/receipt-rrc.json" "$TEST_TMP/rrc.receipt.orig"
rr2_reset() { cp "$TEST_TMP/rrc.receipt.orig" "$RRC_L/receipt-rrc.json"; rm -f "$RRC_L/review-rrc/resolutions-addendum.json"; }
# a receipt that drops the open Minor with no addendum is still refused
node -e 'const fs=require("fs"),p=process.argv[1];const r=JSON.parse(fs.readFileSync(p,"utf8"));r.open_findings=[];fs.writeFileSync(p,JSON.stringify(r,null,2)+"\n")' "$RRC_L/receipt-rrc.json"
RRC0_OUT=$(rr2_check "$SCRIPT" "$RRC_L" rrc); RRC0_RC=$?
assert_exit_code "$RRC0_RC" "1" "addendum: an emptied open_findings with no addendum is refused"
assert_contains "$RRC0_OUT" "open_findings length mismatch" "addendum: ... as a length mismatch"
# positive: a hand-crafted valid addendum is accepted by the checker alone
rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_H2")"
RRC1_OUT=$(rr2_check "$SCRIPT" "$RRC_L" rrc); RRC1_RC=$?
assert_exit_code "$RRC1_RC" "0" "addendum: a valid hand-crafted addendum is accepted by the checker"
# R4 forged, checker only (no refinalize involved)
rr2_forged_c() { # <label> <id> <fix> <head> <expected text>
  rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$2" "$3" "$4")"
  local out rc; out=$(rr2_check "$SCRIPT" "$RRC_L" rrc); rc=$?
  assert_exit_code "$rc" "1" "R4 checker ($1): exits 1"
  assert_contains "$out" "$5" "R4 checker ($1): names the rule"
}
rr2_forged_c head "$RRC_FID" "$RR2_FIX" "$RR2_FIX" "is not the head of a finalized generation"
rr2_forged_c anc "$RRC_FID" "$RR2_SIDE" "$RR2_H2" "is not an ancestor of reviewed_head"
rr2_forged_c anc2 "$RRC_FID" "$RR2_SIDE2" "$RR2_H2" "is not an ancestor of reviewed_head"
rr2_forged_c early "$RRC_FID" "$RR2_FIX" "$RR2_H1" "is not an ancestor of reviewed_head"
rr2_forged_c rhead "$RRC_FID" "$RR2_H1" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged_c rmid "$RRC_FID" "$RR2_MID" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged_c pre "$RRC_FID" "$RR2_ROOT0" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged_c eqbase "$RRC_FID" "$RR2_B" "$RR2_H2" "is not a strict descendant of the head"
rr2_forged_c open "no_such_finding_id" "$RR2_FIX" "$RR2_H2" "names no open verified finding"
# sha pin
rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_H2")" "0000000000000000000000000000000000000000000000000000000000000000"
RRC2_OUT=$(rr2_check "$SCRIPT" "$RRC_L" rrc); RRC2_RC=$?
assert_exit_code "$RRC2_RC" "1" "R4 checker (sha): a pin that does not match the addendum file is refused"
assert_contains "$RRC2_OUT" "does not match the sha256 pinned" "R4 checker (sha): names the pin"
rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_H2")"
printf '%s\n' "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_H2") " >> "$RRC_L/review-rrc/resolutions-addendum.json"
RRC3_OUT=$(rr2_check "$SCRIPT" "$RRC_L" rrc); RRC3_RC=$?
assert_exit_code "$RRC3_RC" "1" "R4 checker (sha): an addendum edited after pinning is refused"
# a path other than the phase's own addendum is refused
rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_H2")"
node -e 'const fs=require("fs"),p=process.argv[1];const r=JSON.parse(fs.readFileSync(p,"utf8"));r.resolutions_addendum.path="../elsewhere.json";fs.writeFileSync(p,JSON.stringify(r,null,2)+"\n")' "$RRC_L/receipt-rrc.json"
RRC4_OUT=$(rr2_check "$SCRIPT" "$RRC_L" rrc); RRC4_RC=$?
assert_exit_code "$RRC4_RC" "1" "R4 checker: an addendum path outside review-<phase>/ is refused"

# negative controls: ONE checker check removed -> the matching forged case slips through
rr2_slip_c() { # <name> <old> <new> <label> <id> <fix> <head> [derive sed]
  local m; m=$(cm_mutant "rr2c_$1" check-phase-review-receipt.js "$2" "$3") || fail "mutation setup failed (rr2c $1)"
  [ -n "${8:-}" ] && sed_mutate "$m/scripts/lib/review-chain-derive.js" "$8"
  rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$5" "$6" "$7")"
  local out rc; out=$(rr2_check "$m/scripts/check-phase-review-receipt.js" "$RRC_L" rrc); rc=$?
  assert_exit_code "$rc" "0" "R4 checker (mutation): without the $4 check the forged addendum is accepted"
}
rr2_slip_c anc "if (gitQ(['merge-base', '--is-ancestor', '--end-of-options', fixFull, it.reviewed_head]).status !== 0) {" "if (false) {" "fix-ancestor" "$RRC_FID" "$RR2_SIDE2" "$RR2_H2"
rr2_slip_c base "if (fixFull === raisedEntry.head || gitQ(" "if (false && gitQ(" "descendant-of-base" "$RRC_FID" "$RR2_ROOT0" "$RR2_H2"
rr2_slip_c eqbase "if (fixFull === raisedEntry.head || gitQ(" "if (false && gitQ(" "descendant-of-base (fix == base)" "$RRC_FID" "$RR2_B" "$RR2_H2"
rr2_slip_c rhead "if (fixFull === raisedEntry.head || gitQ(" "if (false && gitQ(" "strict-descendant-of-head (fix == raised head)" "$RRC_FID" "$RR2_H1" "$RR2_H2"
rr2_slip_c rmid "if (fixFull === raisedEntry.head || gitQ(" "if (false && gitQ(" "strict-descendant-of-head (fix inside the raised range)" "$RRC_FID" "$RR2_MID" "$RR2_H2"
# reviewed_head chain-head: even with the explicit check AND derive's unmatched push removed, a head that no
# finalized generation owns closes nothing, so the emptied open_findings no longer matches (defence in depth)
M_HD=$(cm_mutant rr2c_head check-phase-review-receipt.js "if (!chain.some((e) => e && e.status === 'finalized' && e.head === it.reviewed_head)) {" "if (false) {") || fail "mutation setup failed (rr2c head)"
sed_mutate "$M_HD/scripts/lib/review-chain-derive.js" "s/unmatchedResolutions.push({ id: a.id, generation: 0 });//"
rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_FIX")"
RRHD_OUT=$(rr2_check "$M_HD/scripts/check-phase-review-receipt.js" "$RRC_L" rrc); RRHD_RC=$?
assert_exit_code "$RRHD_RC" "1" "R4 checker (defence in depth): with both head checks removed a non-head reviewed_head still cannot close the finding"
assert_contains "$RRHD_OUT" "open_findings length mismatch" "R4 checker (defence in depth): ... it fails on the open_findings comparison"
rr2_slip_c sha "if (crypto.createHash('sha256').update(addBytes).digest('hex') !== ra.sha256) {" "if (false) {" "sha pin" "$RRC_FID" "$RR2_FIX" "$RR2_H2"
# the sha mutant must be shown against a TAMPERED file (the loop above used a valid one): redo it properly
M_SHA=$(cm_mutant rr2c_sha2 check-phase-review-receipt.js "if (crypto.createHash('sha256').update(addBytes).digest('hex') !== ra.sha256) {" "if (false) {") || fail "mutation setup failed (rr2c sha2)"
rr2_reset; rr2_craft "$RRC_L" rrc "$(rr2_item "$RRC_FID" "$RR2_FIX" "$RR2_H2")" "0000000000000000000000000000000000000000000000000000000000000000"
RRC5_OUT=$(rr2_check "$M_SHA/scripts/check-phase-review-receipt.js" "$RRC_L" rrc); RRC5_RC=$?
assert_exit_code "$RRC5_RC" "0" "R4 checker (mutation): without the sha pin check a wrong pin is accepted"
rr2_reset

# R9: range_mode in the chain
rr2_build rrf --full-range; RRF_L="$RR2_L"
RRF_OUT=$(rr2_check "$SCRIPT" "$RRF_L" rrf); RRF_RC=$?
assert_exit_code "$RRF_RC" "0" "R8 checker: a genuine --full-range ledger is accepted"
# edit chain.json and the receipt's chain copy together (the receipt must equal the disk chain)
rr2_chain_edit() { # <ledger> <phase> <node statement on chain array 'c'>
  node -e '
    const fs = require("fs"); const [dir, ph, stmt] = process.argv.slice(1);
    const cp = dir + "/review-" + ph + "/chain.json", rp = dir + "/receipt-" + ph + ".json";
    const c = JSON.parse(fs.readFileSync(cp, "utf8")); eval(stmt);
    fs.writeFileSync(cp, JSON.stringify(c, null, 2) + "\n");
    const r = JSON.parse(fs.readFileSync(rp, "utf8")); r.chain = c; fs.writeFileSync(rp, JSON.stringify(r, null, 2) + "\n");
  ' "$1" "$2" "$3"
}
cp -r "$RRF_L" "$TEST_TMP/rrf_pristine"
rr2_chain_edit "$RRF_L" rrf 'delete c[1].range_mode'
RR9A_OUT=$(rr2_check "$SCRIPT" "$RRF_L" rrf); RR9A_RC=$?
assert_exit_code "$RR9A_RC" "1" "R9: a base that skips the previous head without range_mode is still refused"
assert_contains "$RR9A_OUT" "Chain broken at generation 2" "R9: ... as Chain broken"
# delta ledger with a forged range_mode full: base is the previous head, not the phase base
rr2_build rrd; RRD_L="$RR2_L"
rr2_chain_edit "$RRD_L" rrd 'c[1].range_mode = "full"'
RR9B_OUT=$(rr2_check "$SCRIPT" "$RRD_L" rrd); RR9B_RC=$?
assert_exit_code "$RR9B_RC" "1" "R9: range_mode full with a base other than the phase base is refused"
assert_contains "$RR9B_OUT" "is not the phase base" "R9: ... naming the phase base rule"
rr2_chain_edit "$RRD_L" rrd 'c[1].range_mode = "weird"'
RR9C_OUT=$(rr2_check "$SCRIPT" "$RRD_L" rrd); RR9C_RC=$?
assert_exit_code "$RR9C_RC" "1" "R9: an unknown range_mode is refused"
# negative controls
M_RM=$(cm_mutant rr2c_rm check-phase-review-receipt.js "(entry.range_mode === 'full' && i > 0) ? expectedBaseSha : expectedEntryBase" "expectedEntryBase") || fail "mutation setup failed (rr2c range_mode)"
rm -rf "$RRF_L"; cp -r "$TEST_TMP/rrf_pristine" "$RRF_L"
RR9M1_OUT=$(rr2_check "$M_RM/scripts/check-phase-review-receipt.js" "$RRF_L" rrf); RR9M1_RC=$?
assert_exit_code "$RR9M1_RC" "1" "R9 (mutation): without the range_mode branch a genuine full-range ledger is refused"
M_G1=$(cm_mutant rr2c_g1 check-phase-review-receipt.js "(entry.range_mode === 'full' && i > 0) ? expectedBaseSha : expectedEntryBase" "(entry.range_mode === 'full' && i > 0) ? entry.base : expectedEntryBase") || fail "mutation setup failed (rr2c g1 base)"
rr2_chain_edit "$RRD_L" rrd 'c[1].range_mode = "full"'
RR9M2_OUT=$(rr2_check "$M_G1/scripts/check-phase-review-receipt.js" "$RRD_L" rrd); RR9M2_RC=$?
assert_exit_code "$RR9M2_RC" "0" "R9 (mutation): without the base == phase base requirement a forged range_mode full is accepted"


# unresolved_allowed (finalize --allow-unresolved --reason): the checker re-derives it, never trusts it
rr2_build rua; RUA_L="$RR2_L"; RUA_FID="$RR2_FID"
cp "$RUA_L/receipt-rua.json" "$TEST_TMP/rua.receipt.orig"
rua_edit() { # <js body over r>
  cp "$TEST_TMP/rua.receipt.orig" "$RUA_L/receipt-rua.json"
  node -e 'const fs=require("fs"),p=process.argv[1];const r=JSON.parse(fs.readFileSync(p,"utf8"));'"$1"';fs.writeFileSync(p,JSON.stringify(r,null,2)+"\n")' "$RUA_L/receipt-rua.json"
}
assert_contains "$(cat "$TEST_TMP/rua.receipt.orig")" "\"unresolved_allowed\"" "UA: finalize --allow-unresolved wrote the field"
RUA0_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA0_RC=$?
assert_exit_code "$RUA0_RC" "0" "UA: a genuine receipt with unresolved_allowed is accepted"
rua_edit "r.unresolved_allowed.ids=[...r.unresolved_allowed.ids,'zzz_extra']"
RUA1_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA1_RC=$?
assert_exit_code "$RUA1_RC" "1" "UA: an extra id is red"
assert_contains "$RUA1_OUT" "unresolved_allowed.ids mismatch" "UA: ... named as an ids mismatch"
rua_edit "r.unresolved_allowed.ids=[]"
RUA2_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA2_RC=$?
assert_exit_code "$RUA2_RC" "1" "UA: a missing id is red"
rua_edit "r.unresolved_allowed.ids=['zzz_other']"
RUA3_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA3_RC=$?
assert_exit_code "$RUA3_RC" "1" "UA: a wrong id is red"
rua_edit "r.unresolved_allowed.reason='  '"
RUA4_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA4_RC=$?
assert_exit_code "$RUA4_RC" "1" "UA: a blank reason is red"
assert_contains "$RUA4_OUT" "unresolved_allowed is malformed" "UA: ... named as malformed"
rua_edit "delete r.unresolved_allowed.reason"
RUA5_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA5_RC=$?
assert_exit_code "$RUA5_RC" "1" "UA: a missing reason is red"
# the field is not required by the checker (part B is separate): a receipt without it still passes
rua_edit "delete r.unresolved_allowed"
RUA6_OUT=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUA6_RC=$?
assert_exit_code "$RUA6_RC" "0" "UA: a receipt without the field is not made red by this change"
# negative control: without the id comparison a forged id list is accepted
M_UA=$(cm_mutant ua_ids check-phase-review-receipt.js "if (expectIds.length === 0 || ua.ids.length !== expectIds.length || ua.ids.some((id, i) => id !== expectIds[i])) {" "if (false) {") || fail "mutation setup failed (UA ids)"
rua_edit "r.unresolved_allowed.ids=['zzz_other']"
RUAM_OUT=$(rr2_check "$M_UA/scripts/check-phase-review-receipt.js" "$RUA_L" rua); RUAM_RC=$?
assert_exit_code "$RUAM_RC" "0" "UA (mutation): without the ids re-derivation a forged id list is accepted"
# refinalize keeps the field in step with an addendum: closing the only left-open finding drops it
cp "$TEST_TMP/rua.receipt.orig" "$RUA_L/receipt-rua.json"
printf '%s\n' "$(rr2_item "$RUA_FID" "$RR2_FIX" "$RR2_H2")" > "$TEST_TMP/rua_add.json"
RUAR_OUT=$(node "$HETERO_SCRIPT" refinalize --repo-root "$RR2_REPO" --ledger "$RUA_L" --phase rua --generation 2 --add-resolutions "$TEST_TMP/rua_add.json" 2>&1); RUAR_RC=$?
assert_exit_code "$RUAR_RC" "0" "UA: refinalize with an addendum that closes the left-open finding succeeds"
assert_not_contains "$(cat "$RUA_L/receipt-rua.json")" "unresolved_allowed" "UA: ... and drops the now-empty field"
RUAR_CHK=$(rr2_check "$SCRIPT" "$RUA_L" rua); RUAR_RC2=$?
assert_exit_code "$RUAR_RC2" "0" "UA: ... and the checker accepts the refinalized receipt"

# ─── Symbolic --phase-base with moving origin/develop (negative control) ───
SB_REPO="$TEST_TMP/symbase_repo"; mkdir -p "$SB_REPO"
(
  cd "$SB_REPO"
  git init -q; git config user.email "test@example.com"; git config user.name "Test User"
  echo "base" > base.txt; git add base.txt; git commit -q -m "dev0"
)
SB_OLD=$(git -C "$SB_REPO" rev-parse HEAD)
git -C "$SB_REPO" update-ref refs/remotes/origin/develop "$SB_OLD"
(
  cd "$SB_REPO"
  git checkout -q -b fix/test-sandbox-cleanup "$SB_OLD"
  echo "fix" > feature.txt; git add feature.txt; git commit -q -m "feature work"
)
SB_LEDGER="$TEST_TMP/symbase_ledger"; mkdir -p "$SB_LEDGER"
export STUB_SEAT_RESPONSE="$RR2_CLEAN"
SB_COL_OUT=$(node "$HETERO_SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$SB_REPO" --ledger "$SB_LEDGER" --phase bigtmp --generation 1 --branch fix/test-sandbox-cleanup --phase-base origin/develop --seats "gpt-m1/low@codex" 2>&1); SB_COL_RC=$?
assert_exit_code "$SB_COL_RC" "0" "symbase: collect with symbolic --phase-base origin/develop exits 0"
assert_eq "$(cat "$SB_LEDGER/phase-bigtmp.base")" "$SB_OLD" "symbase: collect resolves symbolic --phase-base to sha in phase-bigtmp.base"
echo '{"schema_version": 1, "phase": "bigtmp", "generation": 1, "findings": []}' > "$TEST_TMP/sb_disp.json"
SB_FIN_OUT=$(node "$HETERO_SCRIPT" finalize --repo-root "$SB_REPO" --ledger "$SB_LEDGER" --phase bigtmp --generation 1 --branch fix/test-sandbox-cleanup --dispositions "$TEST_TMP/sb_disp.json" 2>&1); SB_FIN_RC=$?
assert_exit_code "$SB_FIN_RC" "0" "symbase: finalize exits 0"
# Before origin/develop moves: Mode A accepts symbolic ref when it resolves to stored sha
SB_PRE_OUT=$(node "$SCRIPT" --ledger "$SB_LEDGER" --phase bigtmp --branch fix/test-sandbox-cleanup --phase-base origin/develop --repo-root "$SB_REPO" 2>&1); SB_PRE_RC=$?
assert_exit_code "$SB_PRE_RC" "0" "symbase: Mode A passes when symbolic --phase-base still resolves to stored sha"
# Advance origin/develop while feature branch stays unchanged
(
  cd "$SB_REPO"
  git checkout -q --detach "$SB_OLD"
  echo "upstream move" > upstream.txt; git add upstream.txt; git commit -q -m "develop moved"
  git update-ref refs/remotes/origin/develop HEAD
  git checkout -q fix/test-sandbox-cleanup
)
SB_NEW=$(git -C "$SB_REPO" rev-parse origin/develop)
# Using the stored phase-bigtmp.base sha passes even after origin/develop moved
SB_STORED_OUT=$(node "$SCRIPT" --ledger "$SB_LEDGER" --phase bigtmp --branch fix/test-sandbox-cleanup --phase-base "$(cat "$SB_LEDGER/phase-bigtmp.base")" --repo-root "$SB_REPO" 2>&1); SB_STORED_RC=$?
assert_exit_code "$SB_STORED_RC" "0" "symbase: Mode A passes with stored phase-bigtmp.base sha after origin/develop moved"
# Passing symbolic origin/develop after it moved fails clearly and names both shas
SB_MOVED_OUT=$(node "$SCRIPT" --ledger "$SB_LEDGER" --phase bigtmp --branch fix/test-sandbox-cleanup --phase-base origin/develop --repo-root "$SB_REPO" 2>&1); SB_MOVED_RC=$?
assert_exit_code "$SB_MOVED_RC" "1" "symbase: Mode A rejects moved symbolic --phase-base origin/develop"
assert_contains "$SB_MOVED_OUT" "$SB_NEW" "symbase: error names resolved sha of moved symbolic --phase-base"
assert_contains "$SB_MOVED_OUT" "$SB_OLD" "symbase: error names stored phase base sha"

# Index-line abbrev: old receipts hashed `git diff` at core.abbrev 7..12; new receipts pin --full-index.
# diff_bytes is the byte length of the same stdout the hash came from.
fp_sha() {
  git -C "$1" "${@:2}" | node -e 'const c=require("crypto"); const b=[]; process.stdin.on("data",d=>b.push(d)); process.stdin.on("end",()=>{process.stdout.write(c.createHash("sha256").update(Buffer.concat(b)).digest("hex"))})'
}
fp_bytes() {
  git -C "$1" "${@:2}" | node -e 'const b=[]; process.stdin.on("data",d=>b.push(d)); process.stdin.on("end",()=>{process.stdout.write(String(Buffer.concat(b).length))})'
}
fp_one_char() { # sha256 of the abbrev-9 diff with one body character changed
  git -C "$1" -c core.abbrev=9 diff "$2..$3" | node -e 'const c=require("crypto"); const b=[]; process.stdin.on("data",d=>b.push(d)); process.stdin.on("end",()=>{let s=Buffer.concat(b).toString("utf8"); if (!s.includes("ABBREV_BODY")) { console.error("marker missing"); process.exit(2); } s=s.replace("ABBREV_BODY","ABBREV_BODX"); process.stdout.write(c.createHash("sha256").update(s,"utf8").digest("hex"))})'
}
write_fp_phase() { # <phase> <repo> <base> <head> <gens-json-array-of-base,head,abbrev or full>
  local phase="$1" repo="$2"
  shift 2
  local chain_disk="" chain_receipt="" gen=0
  while [ $# -gt 0 ]; do
    gen=$((gen + 1))
    local b="$1" h="$2" kind="$3"
    shift 3
    local dsha bytes
    if [ "$kind" = "full" ]; then
      dsha=$(fp_sha "$repo" diff --full-index "$b..$h")
      bytes=$(fp_bytes "$repo" diff --full-index "$b..$h")
    elif [ "$kind" = "tamper" ]; then
      dsha=$(fp_one_char "$repo" "$b" "$h")
      bytes=$(fp_bytes "$repo" -c core.abbrev=9 diff "$b..$h")
    else
      dsha=$(fp_sha "$repo" -c core.abbrev="$kind" diff "$b..$h")
      bytes=$(fp_bytes "$repo" -c core.abbrev="$kind" diff "$b..$h")
    fi
    mkdir -p "$LEDGER/review-$phase/g$gen"
    cat > "$LEDGER/review-$phase/g$gen/range.json" << EOF
{
  "base": "$b",
  "head": "$h",
  "diff_sha256": "$dsha",
  "diff_bytes": $bytes
}
EOF
    local disp findings seat
    disp=$(write_gen_artifacts "$phase" "$gen")
    findings=$(node -e "const crypto=require('crypto'), fs=require('fs'); process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$LEDGER/review-$phase/g$gen/findings.json")
    seat=$(write_seat_artifact "$phase" "$gen" "s0")
    local entry
    entry=$(cat << EOF
{
    "generation": $gen,
    "base": "$b",
    "head": "$h",
    "status": "finalized",
    "implementer_engine": "claude-sonnet-5",
    "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "dispositions_sha256": "$disp",
    "findings_sha256": "$findings",
    "seat_artifact_sha256": { "s0": "$seat" }
  }
EOF
)
    chain_disk="${chain_disk}${chain_disk:+,}$entry"
    chain_receipt="$chain_disk"
  done
  printf '[\n%s\n]\n' "$chain_disk" > "$LEDGER/review-$phase/chain.json"
  write_receipt_json "$phase" "{
  \"kind\": \"review\",
  \"phase\": \"$phase\",
  \"branch\": \"work\",
  \"phase_base_sha\": \"$FP_BASE\",
  \"chain\": [
$chain_receipt
  ],
  \"verdict\": \"SHIP-AS-IS\",
  \"open_findings\": [],
  \"resolved_from\": \"test\",
  \"written_at\": \"2026-09-04T00:00:00Z\"
}"
}

FP_REPO="$TEST_TMP/abbrev_repo"
mkdir -p "$FP_REPO"
(
  cd "$FP_REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "initial" > file.txt
  git add file.txt
  git commit -q -m "c1"
)
FP_BASE=$(git -C "$FP_REPO" rev-parse HEAD)
(
  cd "$FP_REPO"
  git checkout -q -b work
  echo "ABBREV_BODY one" >> file.txt
  git add file.txt
  git commit -q -m "c2"
)
FP_H1=$(git -C "$FP_REPO" rev-parse HEAD)
(
  cd "$FP_REPO"
  echo "ABBREV_BODY two" >> file.txt
  git add file.txt
  git commit -q -m "c3"
)
FP_H2=$(git -C "$FP_REPO" rev-parse HEAD)
git -C "$FP_REPO" branch fp-h1 "$FP_H1"

write_fp_phase ab9 "$FP_REPO" "$FP_BASE" "$FP_H1" 9
AB9_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase ab9 --branch fp-h1 --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); AB9_RC=$?
assert_exit_code "$AB9_RC" "0" "abbrev: a 9-digit old receipt passes"
assert_contains "$AB9_OUT" "core.abbrev 9" "abbrev: 9-digit match names the length"

write_fp_phase ab10 "$FP_REPO" "$FP_BASE" "$FP_H1" 10
AB10_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase ab10 --branch fp-h1 --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); AB10_RC=$?
assert_exit_code "$AB10_RC" "0" "abbrev: a 10-digit old receipt passes"
assert_contains "$AB10_OUT" "core.abbrev 10" "abbrev: 10-digit match names the length"

write_fp_phase abchain "$FP_REPO" "$FP_BASE" "$FP_H1" 9 "$FP_H1" "$FP_H2" 10
git -C "$FP_REPO" checkout -q work
ABCH_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase abchain --branch work --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); ABCH_RC=$?
assert_exit_code "$ABCH_RC" "0" "abbrev: one chain with generation 9 then 10 passes"
assert_contains "$ABCH_OUT" "generation 1 matched with core.abbrev 9" "abbrev: generation 1 used 9"
assert_contains "$ABCH_OUT" "generation 2 matched with core.abbrev 10" "abbrev: generation 2 used 10"

write_fp_phase abbad "$FP_REPO" "$FP_BASE" "$FP_H1" tamper
ABBAD_FULL=$(fp_sha "$FP_REPO" diff --full-index "$FP_BASE..$FP_H1")
ABBAD_OUT=$(node "$SCRIPT" --ledger "$LEDGER" --phase abbad --branch fp-h1 --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); ABBAD_RC=$?
assert_exit_code "$ABBAD_RC" "1" "abbrev: a one-character content change fails"
assert_contains "$ABBAD_OUT" "diff_sha256 mismatch for generation 1: expected '$(node -e 'const fs=require("fs"); const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(r.diff_sha256)' "$LEDGER/review-abbad/g1/range.json")', computed '$ABBAD_FULL'" "abbrev: mismatch text is the full-index hash, unchanged"

# New receipt: producer pins --full-index, so a later core.abbrev does not move the fingerprint.
FP_NEW="$TEST_TMP/abbrev_new_repo"
mkdir -p "$FP_NEW"
(
  cd "$FP_NEW"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  git config core.abbrev 12
  echo "initial" > file.txt
  git add file.txt
  git commit -q -m "c1"
)
FPN_BASE=$(git -C "$FP_NEW" rev-parse HEAD)
(
  cd "$FP_NEW"
  git checkout -q -b work
  echo "ABBREV_BODY new" >> file.txt
  git add file.txt
  git commit -q -m "c2"
)
FPN_HEAD=$(git -C "$FP_NEW" rev-parse HEAD)
FPN_LEDGER="$TEST_TMP/abbrev_new_ledger"
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
FPN_COL=$(node "$HETERO_SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$FP_NEW" --ledger "$FPN_LEDGER" --phase abnew --generation 1 --branch work --phase-base "$FPN_BASE" --seats "gpt-m1/low@codex" 2>&1); FPN_COL_RC=$?
assert_exit_code "$FPN_COL_RC" "0" "abbrev: collect of a new receipt exits 0"
FPN_EXPECT=$(fp_sha "$FP_NEW" diff --full-index "$FPN_BASE..$FPN_HEAD")
FPN_SHORT=$(fp_sha "$FP_NEW" -c core.abbrev=12 diff "$FPN_BASE..$FPN_HEAD")
FPN_GOT=$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(r.diff_sha256)' "$FPN_LEDGER/review-abnew/g1/range.json")
assert_eq "$FPN_GOT" "$FPN_EXPECT" "abbrev: new range.json is the --full-index hash"
assert_neq "$FPN_GOT" "$FPN_SHORT" "abbrev: that hash is not the core.abbrev 12 hash"
echo '{"schema_version": 1, "phase": "abnew", "generation": 1, "findings": []}' > "$TEST_TMP/abnew_disp.json"
FPN_FIN=$(node "$HETERO_SCRIPT" finalize --repo-root "$FP_NEW" --ledger "$FPN_LEDGER" --phase abnew --generation 1 --branch work --dispositions "$TEST_TMP/abnew_disp.json" 2>&1); FPN_FIN_RC=$?
assert_exit_code "$FPN_FIN_RC" "0" "abbrev: finalize of the new receipt exits 0"
git -C "$FP_NEW" config core.abbrev 7
FPN_OUT=$(node "$SCRIPT" --ledger "$FPN_LEDGER" --phase abnew --branch work --phase-base "$FPN_BASE" --repo-root "$FP_NEW" 2>&1); FPN_RC=$?
assert_exit_code "$FPN_RC" "0" "abbrev: new receipt still passes after core.abbrev changes"
assert_not_contains "$FPN_OUT" "core.abbrev" "abbrev: the matching new receipt does not take the abbrev fallback"

# Negative control: without the 7..12 retry, the 9- and 10-digit receipts are red again.
M_AB=$(cm_mutant abbrev_off check-phase-review-receipt.js "for (let abbrev = 7; abbrev <= 12; abbrev++) {" "for (let abbrev = 7; abbrev <= 6; abbrev++) {") || fail "mutation setup failed (abbrev fallback)"
AB9M_OUT=$(node "$M_AB/scripts/check-phase-review-receipt.js" --ledger "$LEDGER" --phase ab9 --branch fp-h1 --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); AB9M_RC=$?
assert_exit_code "$AB9M_RC" "1" "abbrev (mutation): 9-digit receipt is red without the retry"
assert_contains "$AB9M_OUT" "diff_sha256 mismatch for generation 1" "abbrev (mutation): 9-digit failure keeps the mismatch text"
AB10M_OUT=$(node "$M_AB/scripts/check-phase-review-receipt.js" --ledger "$LEDGER" --phase ab10 --branch fp-h1 --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); AB10M_RC=$?
assert_exit_code "$AB10M_RC" "1" "abbrev (mutation): 10-digit receipt is red without the retry"
assert_contains "$AB10M_OUT" "diff_sha256 mismatch for generation 1" "abbrev (mutation): 10-digit failure keeps the mismatch text"
# Same mutant, mixed generations (9 then 10). Parameters match the ABCH_OUT run; repo must be on work.
git -C "$FP_REPO" checkout -q work
test "$(git -C "$FP_REPO" rev-parse --abbrev-ref HEAD)" = "work" || fail "abbrev (mutation): FP_REPO is not on work before the mixed chain"
ABCHM_OUT=$(node "$M_AB/scripts/check-phase-review-receipt.js" --ledger "$LEDGER" --phase abchain --branch work --phase-base "$FP_BASE" --repo-root "$FP_REPO" 2>&1); ABCHM_RC=$?
assert_exit_code "$ABCHM_RC" "1" "abbrev (mutation): mixed 9-then-10 chain is red without the retry"
assert_contains "$ABCHM_OUT" "diff_sha256 mismatch for generation 1" "abbrev (mutation): mixed chain names generation 1"

finalize_test

