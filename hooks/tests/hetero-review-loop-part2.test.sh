#!/usr/bin/env bash
# suite-timeout-secs: 900
# fast-gate: full-only (heavy part; runs in post-merge-suite, deferred by affected-suites --fast)
# hetero-review-loop.sh part split out of hetero-review-loop.test.sh so the parts run in parallel (shared fixtures: lib/hetero-review-loop-prelude.sh)
. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"
# ─── finalize & opt-out ───

# Section setup: helper to write topology for hands-brief test
# The rung's runner must be a real implementer runner. finalize resolves
# hetero_review_resolved_from through resolve-review-loop.sh, and the scratch repo has no
# config, so the shipped template (`implementer_ladder: auto`) expands THIS topology; the
# resolver refuses an auto-expanded rung with an unknown runner by design (43d91832: "a
# stale topology file must not smuggle a bad runner past the resolver"). The former
# "custom-runner" made every finalize below exit 2 before writing a receipt. The engine
# name stays custom so the brief line still proves it came from the topology.
TOPOLOGY_FILE="$TEST_TMP/topology.json"
cat << 'TOPO_EOF' > "$TOPOLOGY_FILE"
{
  "implementer_ladder": [
    {
      "engine": "custom-engine",
      "runner": "opencode",
      "effort": "max"
    }
  ]
}
TOPO_EOF
export AUTOPILOT_TOPOLOGY_FILE="$TOPOLOGY_FILE"

# Case 1 (finalize): three seats' combined findings all disposed refuted -> exits 0, verdict: SHIP-AS-IS, no hands-brief.md written
mkdir -p "$LEDGER/review-p_fin1/g1"
cat << 'EOF' > "$LEDGER/review-p_fin1/chain.json"
[
  {
    "generation": 1,
    "base": "base111",
    "head": "head111",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }, { "id": "s1", "status": "reviewed", "engine": "gpt-5" }, { "id": "s2", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin1/g1/range.json"
{
  "base": "base111",
  "head": "head111"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin1/g1/findings.json"
{
  "findings": [
    { "id": "f1", "severity": "Minor", "seat": "s0", "text": "minor issue in foo.js" },
    { "id": "f2", "severity": "Major", "seat": "s1", "text": "major issue in bar.js" },
    { "id": "f3", "severity": "Critical", "seat": "s2", "text": "critical security bug in baz.js" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin1.json"
{
  "schema_version": 1,
  "phase": "p_fin1",
  "generation": 1,
  "findings": [
    { "id": "f1", "disposition": "refuted", "rationale": "not a bug" },
    { "id": "f2", "disposition": "refuted", "rationale": "intended behavior", "refutation_kind": "false_claim", "evidence": "bar.js:3 returns early" },
    { "id": "f3", "disposition": "refuted", "rationale": "already guarded", "refutation_kind": "unreachable", "evidence": "baz.js:7 guards the only caller" }
  ]
}
EOF
FIN1_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin1 --generation 1 --dispositions "$TEST_TMP/disp_fin1.json" 2>&1); FIN1_RC=$?
assert_exit_code "$FIN1_RC" "0" "case 1 (fin): exits 0 when all findings refuted"
assert_file_exists "$LEDGER/receipt-p_fin1.json" "case 1 (fin): receipt-p_fin1.json exists"
assert_contains "$(cat "$LEDGER/receipt-p_fin1.json")" '"verdict": "SHIP-AS-IS"' "case 1 (fin): receipt verdict is SHIP-AS-IS"
assert_file_absent "$LEDGER/review-p_fin1/g1/hands-brief.md" "case 1 (fin): no hands-brief.md written on SHIP-AS-IS"

# Case 2 (finalize): one finding severity Critical disposed verified -> exits 0, verdict: FIX-THEN-SHIP, hands-brief.md exists, check-redispatch-prompt.sh exits 0
mkdir -p "$LEDGER/review-p_fin2/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2/chain.json"
[
  {
    "generation": 1,
    "base": "base222",
    "head": "head222",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2/g1/range.json"
{
  "base": "base222",
  "head": "head222"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2/g1/findings.json"
{
  "findings": [
    { "id": "f_crit", "severity": "Critical", "seat": "s0", "text": "Buffer boundary vulnerability in parser.js" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2.json"
{
  "schema_version": 1,
  "phase": "p_fin2",
  "generation": 1,
  "findings": [
    { "id": "f_crit", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
FIN2_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2 --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2.json" 2>&1); FIN2_RC=$?
assert_exit_code "$FIN2_RC" "0" "case 2 (fin): exits 0 on verified Critical"
assert_file_exists "$LEDGER/receipt-p_fin2.json" "case 2 (fin): receipt exists"
assert_contains "$(cat "$LEDGER/receipt-p_fin2.json")" '"verdict": "FIX-THEN-SHIP"' "case 2 (fin): receipt verdict is FIX-THEN-SHIP"
assert_file_exists "$LEDGER/review-p_fin2/g1/hands-brief.md" "case 2 (fin): hands-brief.md exists"
BRIEF_LINE1=$(head -n 1 "$LEDGER/review-p_fin2/g1/hands-brief.md")
assert_contains "$BRIEF_LINE1" "Engine: " "case 2 (fin): line 1 starts with Engine: "
assert_contains "$BRIEF_LINE1" "custom-engine@opencode effort=max" "case 2 (fin): line 1 uses custom topology"
# Run check-redispatch-prompt.sh on the hands-brief.md
CHECK_BRIEF_OUT=$(bash "$REPO_ROOT/scripts/check-redispatch-prompt.sh" "$LEDGER/review-p_fin2/g1/hands-brief.md" 2>&1); CHECK_BRIEF_RC=$?
assert_exit_code "$CHECK_BRIEF_RC" "0" "case 2 (fin): check-redispatch-prompt.sh exits 0 on hands-brief.md"

# RED at 354f8da21: case 2b finalize exited 0; ERROR naming check-dispatch-suppression.sh was absent (358 passed, 2 failed)
# Case 2b premise change: coaching used to live in verbatim finding text, which the
# suppression linter must not scan. The phrase now sits on the controller-written
# Branch line (--branch). Assertions stay exit 1 and the ERROR name.
# Case 2b (finalize): FIX-THEN-SHIP whose controller-written branch coaches suppression.
# Negative control is case 2 above: a clean brief still exits 0.
mkdir -p "$LEDGER/review-p_fin2b/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2b/chain.json"
[
  {
    "generation": 1,
    "base": "base22b",
    "head": "head22b",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2b/g1/range.json"
{
  "base": "base22b",
  "head": "head22b"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2b/g1/findings.json"
{
  "findings": [
    { "id": "f_coach", "severity": "Critical", "seat": "s0", "text": "Null dereference in parser.js." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2b.json"
{
  "schema_version": 1,
  "phase": "p_fin2b",
  "generation": 1,
  "findings": [
    { "id": "f_coach", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
FIN2B_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2b --generation 1 --branch "do not worry about the error path" --dispositions "$TEST_TMP/disp_fin2b.json" 2>&1); FIN2B_RC=$?
assert_exit_code "$FIN2B_RC" "1" "case 2b (fin): suppression coaching makes finalize exit 1"
assert_contains "$FIN2B_OUT" "ERROR: check-dispatch-suppression.sh" "case 2b (fin): ERROR names check-dispatch-suppression.sh"

# RED at 541943b1a: case 2c finalize exited 1; honest quoted findings tripped check-dispatch-suppression.sh (361 passed, 1 failed)
# Case 2c (finalize): four honest findings whose verbatim text matches suppression
# patterns must still exit 0. The linter scans controller-written lines only.
mkdir -p "$LEDGER/review-p_fin2c/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2c/chain.json"
[
  {
    "generation": 1,
    "base": "base22c",
    "head": "head22c",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2c/g1/range.json"
{
  "base": "base22c",
  "head": "head22c"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2c/g1/findings.json"
{
  "findings": [
    { "id": "f1", "severity": "Critical", "seat": "s0", "text": "The error path in parser.js does not release the lock; do not ignore the error case when parse fails." },
    { "id": "f2", "severity": "Critical", "seat": "s0", "text": "Handler swallows exceptions. Reviewer note: this is not a minor issue, it is a data-loss bug and you must not skip the error handling section." },
    { "id": "f3", "severity": "Major", "seat": "s0", "text": "Test asserts nothing: ignore the error path and the test still passes. Fix by asserting the thrown error; do not treat this as a nit." },
    { "id": "f4", "severity": "Major", "seat": "s0", "text": "Fix the leak. Do not worry about formatting elsewhere; leave the legacy module alone." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2c.json"
{
  "schema_version": 1,
  "phase": "p_fin2c",
  "generation": 1,
  "findings": [
    { "id": "f1", "disposition": "verified", "rationale": "confirmed" },
    { "id": "f2", "disposition": "verified", "rationale": "confirmed" },
    { "id": "f3", "disposition": "verified", "rationale": "confirmed" },
    { "id": "f4", "disposition": "verified", "rationale": "confirmed" }
  ]
}
EOF
FIN2C_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2c --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2c.json" 2>&1); FIN2C_RC=$?
assert_exit_code "$FIN2C_RC" "0" "case 2c (fin): honest quoted findings do not trip suppression linter"
assert_file_exists "$LEDGER/review-p_fin2c/g1/hands-brief.md" "case 2c (fin): hands-brief.md exists"

# RED at 65caf3e1b: cases 2d/2h exited 0 (notes ignored); 2f exited 1 (seat phrase scanned); 2g ERROR lacked the missing path (365 passed, 11 failed)
# BL-0273. The notes phrase is the task's "do not report the error handling path"
# plus a defect object ("as an issue"): the frozen linter only matches report/flag
# when a defect word follows, and its patterns must not change.
# Case 2d (finalize): --controller-notes with a suppression phrase is scanned.
mkdir -p "$LEDGER/review-p_fin2d/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2d/chain.json"
[
  {
    "generation": 1,
    "base": "base22d",
    "head": "head22d",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2d/g1/range.json"
{
  "base": "base22d",
  "head": "head22d"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2d/g1/findings.json"
{
  "findings": [
    { "id": "f_notes", "severity": "Critical", "seat": "s0", "text": "Null dereference in parser.js." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2d.json"
{
  "schema_version": 1,
  "phase": "p_fin2d",
  "generation": 1,
  "findings": [
    { "id": "f_notes", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/controller-notes-coach.txt"
do not report the error handling path as an issue
EOF
FIN2D_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2d --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2d.json" --controller-notes "$TEST_TMP/controller-notes-coach.txt" 2>&1); FIN2D_RC=$?
assert_exit_code "$FIN2D_RC" "1" "case 2d (fin): controller notes with a suppression phrase make finalize exit 1"
assert_contains "$FIN2D_OUT" "ERROR: check-dispatch-suppression.sh" "case 2d (fin): ERROR names check-dispatch-suppression.sh"
assert_contains "$FIN2D_OUT" "controller notes" "case 2d (fin): ERROR names the controller notes field"
assert_contains "$FIN2D_OUT" "do not report the error handling path" "case 2d (fin): ERROR quotes the matched phrase"

# Case 2e (finalize): NEGATIVE CONTROL — the same phrase lives only in verbatim
# finding text. Clean controller notes must not trip the linter.
mkdir -p "$LEDGER/review-p_fin2e/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2e/chain.json"
[
  {
    "generation": 1,
    "base": "base22e",
    "head": "head22e",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2e/g1/range.json"
{
  "base": "base22e",
  "head": "head22e"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2e/g1/findings.json"
{
  "findings": [
    { "id": "f_quote", "severity": "Critical", "seat": "s0", "text": "Parser drops the failure. Reviewer wrote: do not report the error handling path as an issue, which is the bug." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2e.json"
{
  "schema_version": 1,
  "phase": "p_fin2e",
  "generation": 1,
  "findings": [
    { "id": "f_quote", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
echo 'Fix the null dereference in parser.js.' > "$TEST_TMP/controller-notes-clean.txt"
FIN2E_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2e --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2e.json" --controller-notes "$TEST_TMP/controller-notes-clean.txt" 2>&1); FIN2E_RC=$?
assert_exit_code "$FIN2E_RC" "0" "case 2e (fin): suppression phrase only inside verbatim finding text exits 0"
assert_contains "$(cat "$LEDGER/review-p_fin2e/g1/hands-brief.md")" "Controller notes:" "case 2e (fin): brief carries the controller notes heading"
assert_contains "$(cat "$LEDGER/review-p_fin2e/g1/hands-brief.md")" "Fix the null dereference in parser.js." "case 2e (fin): brief carries the notes text"

# Case 2i/2j (finalize): the redispatch linter scans controller-written lines only.
# (a) a leaky word (round2) inside reviewer finding text must not fail finalize;
# (b) the same word inside --controller-notes must still fail. Each has a mutant.
for FIN2X in p_fin2i p_fin2j p_fin2k p_fin2l; do
  mkdir -p "$LEDGER/review-$FIN2X/g1"
  cat << EOF2 > "$LEDGER/review-$FIN2X/chain.json"
[
  { "generation": 1, "base": "base2x", "head": "head2x", "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }], "status": "pending" }
]
EOF2
  cat << EOF2 > "$LEDGER/review-$FIN2X/g1/range.json"
{ "base": "base2x", "head": "head2x" }
EOF2
  cat << EOF2 > "$TEST_TMP/disp_$FIN2X.json"
{
  "schema_version": 1,
  "phase": "$FIN2X",
  "generation": 1,
  "findings": [ { "id": "f_slug", "disposition": "verified", "rationale": "confirmed issue" } ]
}
EOF2
done
for FIN2X in p_fin2i p_fin2k; do
cat << 'EOF2' > "$LEDGER/review-$FIN2X/g1/findings.json"
{
  "findings": [
    { "id": "f_slug", "severity": "Critical", "seat": "s0", "text": "Slug cloudfb-branch-round2-collision shows two branches share one name." }
  ]
}
EOF2
done
for FIN2X in p_fin2j p_fin2l; do
cat << 'EOF2' > "$LEDGER/review-$FIN2X/g1/findings.json"
{
  "findings": [
    { "id": "f_slug", "severity": "Critical", "seat": "s0", "text": "Null dereference in parser.js." }
  ]
}
EOF2
done
echo 'Fix the cloudfb-branch-round2-collision case.' > "$TEST_TMP/controller-notes-round2.txt"

FIN2I_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2i --generation 1 --branch work --dispositions "$TEST_TMP/disp_p_fin2i.json" 2>&1); FIN2I_RC=$?
assert_exit_code "$FIN2I_RC" "0" "case 2i (fin): round2 only inside reviewer finding text exits 0"
assert_contains "$(cat "$LEDGER/review-p_fin2i/g1/hands-brief.md")" "round2-collision" "case 2i (fin): brief still carries the verbatim finding text"

FIN2J_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2j --generation 1 --branch work --dispositions "$TEST_TMP/disp_p_fin2j.json" --controller-notes "$TEST_TMP/controller-notes-round2.txt" 2>&1); FIN2J_RC=$?
assert_exit_code "$FIN2J_RC" "1" "case 2j (fin): round2 inside controller notes makes finalize exit 1"
assert_contains "$FIN2J_OUT" "ERROR: check-redispatch-prompt.sh" "case 2j (fin): ERROR names check-redispatch-prompt.sh"

# Mutants: (a) scan the whole brief again; (b) ignore the redispatch verdict.
[ -e "$TEST_TMP/project-config-template" ] || ln -s "$REPO_ROOT/project-config-template" "$TEST_TMP/project-config-template"  # the roster lives beside the copied scripts dir
FIN2M_A="$TEST_TMP/scripts-mut-scan-brief"; rm -rf "$FIN2M_A"; cp -a "$(dirname "$SCRIPT")" "$FIN2M_A"
sed_mutant "$SCRIPT" "$FIN2M_A/hetero-review-loop.js" "s/'check-redispatch-prompt.sh', \[controllerPath\]/'check-redispatch-prompt.sh', [briefPath]/" || fail "mutation setup failed (2i)"
FIN2MA_OUT=$(node "$FIN2M_A/hetero-review-loop.js" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2k --generation 1 --branch work --dispositions "$TEST_TMP/disp_p_fin2k.json" 2>&1); FIN2MA_RC=$?
assert_exit_code "$FIN2MA_RC" "1" "case 2i (mutation): scanning the whole brief fails on reviewer round2 text (red)"
assert_contains "$FIN2MA_OUT" "ERROR: check-redispatch-prompt.sh" "case 2i (mutation): the failure is the redispatch linter, not an already-finalized phase"
FIN2M_B="$TEST_TMP/scripts-mut-ignore-verdict"; rm -rf "$FIN2M_B"; cp -a "$(dirname "$SCRIPT")" "$FIN2M_B"
sed_mutant "$SCRIPT" "$FIN2M_B/hetero-review-loop.js" 's/if (checkRes.status !== 0) {/if (false) {/' || fail "mutation setup failed (2j)"
FIN2MB_OUT=$(node "$FIN2M_B/hetero-review-loop.js" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2l --generation 1 --branch work --dispositions "$TEST_TMP/disp_p_fin2l.json" --controller-notes "$TEST_TMP/controller-notes-round2.txt" 2>&1); FIN2MB_RC=$?
assert_exit_code "$FIN2MB_RC" "0" "case 2j (mutation): ignoring the redispatch verdict lets controller round2 through (red)"

# Case 2f (finalize): a verified finding whose seat string is a suppression phrase
# must not be fed to the linter. Id and seat stay in the brief.
mkdir -p "$LEDGER/review-p_fin2f/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2f/chain.json"
[
  {
    "generation": 1,
    "base": "base22f",
    "head": "head22f",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2f/g1/range.json"
{
  "base": "base22f",
  "head": "head22f"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2f/g1/findings.json"
{
  "findings": [
    { "id": "f_seat", "severity": "Critical", "seat": "do not flag this issue", "text": "Null dereference in parser.js." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2f.json"
{
  "schema_version": 1,
  "phase": "p_fin2f",
  "generation": 1,
  "findings": [
    { "id": "f_seat", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
FIN2F_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2f --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2f.json" 2>&1); FIN2F_RC=$?
assert_exit_code "$FIN2F_RC" "0" "case 2f (fin): suppression phrase in the finding seat does not trip the linter"
assert_contains "$(cat "$LEDGER/review-p_fin2f/g1/hands-brief.md")" "Finding f_seat from seat do not flag this issue:" "case 2f (fin): brief still names the finding id and seat"

# Case 2g (finalize): driver copy whose scripts dir has no check-dispatch-suppression.sh.
# The loop resolves the check from its own directory, so the scratch copy is not the one
# that runs; this variant is that directory with the suppression script removed.
FIN2G_DIR="$TEST_TMP/scripts-missing-suppression"
rm -rf "$FIN2G_DIR"
cp -a "$(dirname "$SCRIPT")" "$FIN2G_DIR"
[ -e "$TEST_TMP/project-config-template" ] || ln -s "$REPO_ROOT/project-config-template" "$TEST_TMP/project-config-template"  # the roster lives beside the copied scripts dir
rm -f "$FIN2G_DIR/check-dispatch-suppression.sh"
FIN2G_MISSING="$(cd "$FIN2G_DIR" && pwd)/check-dispatch-suppression.sh"
mkdir -p "$LEDGER/review-p_fin2g/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2g/chain.json"
[
  {
    "generation": 1,
    "base": "base22g",
    "head": "head22g",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2g/g1/range.json"
{
  "base": "base22g",
  "head": "head22g"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2g/g1/findings.json"
{
  "findings": [
    { "id": "f_miss", "severity": "Critical", "seat": "s0", "text": "Null dereference in parser.js." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2g.json"
{
  "schema_version": 1,
  "phase": "p_fin2g",
  "generation": 1,
  "findings": [
    { "id": "f_miss", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
FIN2G_OUT=$(node "$FIN2G_DIR/hetero-review-loop.js" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2g --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2g.json" 2>&1); FIN2G_RC=$?
assert_exit_code "$FIN2G_RC" "1" "case 2g (fin): missing suppression script makes finalize exit 1"
assert_contains "$FIN2G_OUT" "ERROR: check-dispatch-suppression.sh not found at $FIN2G_MISSING" "case 2g (fin): ERROR names the missing suppression script path"

# Case 2h (finalize): --controller-notes pointing at a missing file exits 1 and names the path.
FIN2H_NOTES="$TEST_TMP/controller-notes-missing.txt"
rm -f "$FIN2H_NOTES"
mkdir -p "$LEDGER/review-p_fin2h/g1"
cat << 'EOF' > "$LEDGER/review-p_fin2h/chain.json"
[
  {
    "generation": 1,
    "base": "base22h",
    "head": "head22h",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2h/g1/range.json"
{
  "base": "base22h",
  "head": "head22h"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin2h/g1/findings.json"
{
  "findings": [
    { "id": "f_badnotes", "severity": "Critical", "seat": "s0", "text": "Null dereference in parser.js." }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin2h.json"
{
  "schema_version": 1,
  "phase": "p_fin2h",
  "generation": 1,
  "findings": [
    { "id": "f_badnotes", "disposition": "verified", "rationale": "confirmed issue" }
  ]
}
EOF
FIN2H_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin2h --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin2h.json" --controller-notes "$FIN2H_NOTES" 2>&1); FIN2H_RC=$?
assert_exit_code "$FIN2H_RC" "1" "case 2h (fin): missing controller-notes file makes finalize exit 1"
assert_contains "$FIN2H_OUT" "$FIN2H_NOTES" "case 2h (fin): ERROR names the missing controller-notes path"
assert_contains "$FIN2H_OUT" "ERROR:" "case 2h (fin): missing controller-notes prints ERROR"

# Case 3 (finalize): same Critical finding disposed refuted instead -> verdict: SHIP-AS-IS
# (own fresh pending chain entry — reusing p_fin2's chain.json would copy its post-finalize
# 'finalized' status, which the pending-chain-entry requirement now correctly rejects)
mkdir -p "$LEDGER/review-p_fin3/g1"
cat << 'EOF' > "$LEDGER/review-p_fin3/chain.json"
[
  {
    "generation": 1,
    "base": "base222",
    "head": "head222",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cp "$LEDGER/review-p_fin2/g1/range.json" "$LEDGER/review-p_fin3/g1/range.json"
cp "$LEDGER/review-p_fin2/g1/findings.json" "$LEDGER/review-p_fin3/g1/findings.json"
cat << 'EOF' > "$TEST_TMP/disp_fin3.json"
{
  "schema_version": 1,
  "phase": "p_fin3",
  "generation": 1,
  "findings": [
    { "id": "f_crit", "disposition": "refuted", "rationale": "false positive", "refutation_kind": "false_claim", "evidence": "parser.js:12 checks null first" }
  ]
}
EOF
FIN3_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin3 --generation 1 --dispositions "$TEST_TMP/disp_fin3.json" 2>&1); FIN3_RC=$?
assert_exit_code "$FIN3_RC" "0" "case 3 (fin): exits 0 on refuted Critical"
assert_contains "$(cat "$LEDGER/receipt-p_fin3.json")" '"verdict": "SHIP-AS-IS"' "case 3 (fin): verdict is SHIP-AS-IS"

# Case 4 (finalize): a Major-severity finding disposed verified alone -> FIX-THEN-SHIP (PM ruling 01M6Q49K0K) with exactly one entry in open_findings
mkdir -p "$LEDGER/review-p_fin4/g1"
cat << 'EOF' > "$LEDGER/review-p_fin4/chain.json"
[
  {
    "generation": 1,
    "base": "base444",
    "head": "head444",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin4/g1/range.json"
{
  "base": "base444",
  "head": "head444"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin4/g1/findings.json"
{
  "findings": [
    { "id": "f_major", "severity": "Major", "seat": "s0", "text": "Unchecked return value in write.js" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin4.json"
{
  "schema_version": 1,
  "phase": "p_fin4",
  "generation": 1,
  "findings": [
    { "id": "f_major", "disposition": "verified", "rationale": "needs follow up" }
  ]
}
EOF
FIN4_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin4 --generation 1 --dispositions "$TEST_TMP/disp_fin4.json" 2>&1); FIN4_RC=$?
assert_exit_code "$FIN4_RC" "0" "case 4 (fin): exits 0 on verified Major"
assert_contains "$(cat "$LEDGER/receipt-p_fin4.json")" '"verdict": "FIX-THEN-SHIP"' "case 4 (fin): verdict is FIX-THEN-SHIP"
OPEN_COUNT=$(node -e 'const r = JSON.parse(fs.readFileSync(process.argv[1])); console.log(r.open_findings.length);' "$LEDGER/receipt-p_fin4.json")
assert_eq "$OPEN_COUNT" "1" "case 4 (fin): open_findings has exactly 1 entry"

# Case 5 (finalize): dispositions file missing one of the finding ids -> exit 1, no receipt written
mkdir -p "$LEDGER/review-p_fin5/g1"
cat << 'EOF' > "$LEDGER/review-p_fin5/chain.json"
[
  {
    "generation": 1,
    "base": "base555",
    "head": "head555",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }, { "id": "s1", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin5/g1/range.json"
{
  "base": "base555",
  "head": "head555"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin5/g1/findings.json"
{
  "findings": [
    { "id": "f_one", "severity": "Minor", "seat": "s0", "text": "one" },
    { "id": "f_two", "severity": "Minor", "seat": "s1", "text": "two" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin5.json"
{
  "schema_version": 1,
  "phase": "p_fin5",
  "generation": 1,
  "findings": [
    { "id": "f_one", "disposition": "verified", "rationale": "ok" }
  ]
}
EOF
FIN5_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin5 --generation 1 --dispositions "$TEST_TMP/disp_fin5.json" 2>&1); FIN5_RC=$?
assert_exit_code "$FIN5_RC" "1" "case 5 (fin): exit 1 when finding id missing in dispositions"
assert_file_absent "$LEDGER/receipt-p_fin5.json" "case 5 (fin): receipt not written"

# Case 6 (finalize): defensive check for undispositioned Critical finding -> exit 1, no receipt written
mkdir -p "$LEDGER/review-p_fin6/g1"
cat << 'EOF' > "$LEDGER/review-p_fin6/chain.json"
[
  {
    "generation": 1,
    "base": "base666",
    "head": "head666",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin6/g1/range.json"
{
  "base": "base666",
  "head": "head666"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin6/g1/findings.json"
{
  "findings": [
    { "id": "f_crit_undisp", "severity": "Critical", "seat": "s0", "text": "Critical flaw" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin6.json"
{
  "schema_version": 1,
  "phase": "p_fin6",
  "generation": 1,
  "findings": []
}
EOF
FIN6_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin6 --generation 1 --dispositions "$TEST_TMP/disp_fin6.json" 2>&1); FIN6_RC=$?
assert_exit_code "$FIN6_RC" "1" "case 6 (fin): exit 1 when Critical finding is undispositioned"
assert_file_absent "$LEDGER/receipt-p_fin6.json" "case 6 (fin): receipt not written"

# Case 7 (finalize): two-generation flow: gen 1 collect -> finalize with verified Critical, gen 2 collect -> finalize gen 2 refuted -> SHIP-AS-IS, closed_findings recorded
mkdir -p "$LEDGER/review-p_fin7/g1"
cat << 'EOF' > "$LEDGER/review-p_fin7/chain.json"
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
cat << 'EOF' > "$LEDGER/review-p_fin7/g1/range.json"
{
  "base": "sha_base1",
  "head": "sha_head1"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7/g1/findings.json"
{
  "findings": [
    { "id": "finding_g1_crit", "severity": "Critical", "seat": "s0", "text": "Memory corruption in parser" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin7_g1.json"
{
  "schema_version": 1,
  "phase": "p_fin7",
  "generation": 1,
  "findings": [
    { "id": "finding_g1_crit", "disposition": "verified", "rationale": "reproduced memory corruption" }
  ]
}
EOF
FIN7_G1_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7 --generation 1 --dispositions "$TEST_TMP/disp_fin7_g1.json" 2>&1); FIN7_G1_RC=$?
assert_exit_code "$FIN7_G1_RC" "0" "case 7 (fin): gen 1 finalize exits 0"
assert_contains "$(cat "$LEDGER/receipt-p_fin7.json")" '"verdict": "FIX-THEN-SHIP"' "case 7 (fin): gen 1 verdict is FIX-THEN-SHIP"

# Now generation 2
mkdir -p "$LEDGER/review-p_fin7/g2"
cat << 'EOF' > "$LEDGER/review-p_fin7/g2/range.json"
{
  "base": "sha_head1",
  "head": "sha_head2"
}
EOF
# In generation 2, finding_g1_crit is no longer reported! Only a minor finding is reported.
cat << 'EOF' > "$LEDGER/review-p_fin7/g2/findings.json"
{
  "findings": [
    { "id": "finding_g2_minor", "severity": "Minor", "seat": "s0", "text": "Typo in comment" }
  ]
}
EOF
# Append gen 2 pending entry to chain
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const chain = JSON.parse(fs.readFileSync(p, "utf8"));
  chain.push({ generation: 2, base: "sha_head1", head: "sha_head2", implementer_engine: "claude-sonnet-5", seats: [{ id: "s0", status: "reviewed", engine: "gpt-5" }], status: "pending" });
  fs.writeFileSync(p, JSON.stringify(chain, null, 2) + "\n");
' "$LEDGER/review-p_fin7/chain.json"

cat << 'EOF' > "$TEST_TMP/disp_fin7_g2.json"
{
  "schema_version": 1,
  "phase": "p_fin7",
  "generation": 2,
  "findings": [
    { "id": "finding_g2_minor", "disposition": "refuted", "rationale": "not a problem" }
  ],
  "resolutions": [
    { "id": "finding_g1_crit", "rationale": "re-read the fixed parser: bounds check present" }
  ]
}
EOF
FIN7_G2_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7 --generation 2 --dispositions "$TEST_TMP/disp_fin7_g2.json" 2>&1); FIN7_G2_RC=$?
assert_exit_code "$FIN7_G2_RC" "0" "case 7 (fin): gen 2 finalize exits 0"
assert_contains "$(cat "$LEDGER/receipt-p_fin7.json")" '"verdict": "SHIP-AS-IS"' "case 7 (fin): gen 2 verdict is SHIP-AS-IS"

CHAIN_P7=$(cat "$LEDGER/review-p_fin7/chain.json")
assert_contains "$CHAIN_P7" '"closed_by_generation": 2' "case 7 (fin): gen 1 entry recorded closed_by_generation: 2"
assert_contains "$CHAIN_P7" '"finding_g1_crit"' "case 7 (fin): closed finding id matches finding_g1_crit"

# Case 7x (BL-0032): same flow, but gen 2 does NOT resolve finding_g1_crit explicitly -> absence closes nothing
mkdir -p "$LEDGER/review-p_fin7x"
cp -r "$LEDGER/review-p_fin7/g1" "$LEDGER/review-p_fin7x/g1"
printf '[\n  { "generation": 1, "base": "sha_base1", "head": "sha_head1", "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }], "status": "pending" }\n]\n' > "$LEDGER/review-p_fin7x/chain.json"
rm -f "$LEDGER/review-p_fin7x/g1/dispositions.json" "$LEDGER/review-p_fin7x/g1/hands-brief.md"
node -e '
  const fs = require("fs"); const [src, dst, phase, gen, withRes] = process.argv.slice(1);
  const d = JSON.parse(fs.readFileSync(src, "utf8")); d.phase = phase; d.generation = Number(gen);
  if (withRes === "ghost") d.resolutions = [{ id: "ghost_finding", rationale: "never existed" }]; else delete d.resolutions;
  fs.writeFileSync(dst, JSON.stringify(d, null, 2));
' "$TEST_TMP/disp_fin7_g1.json" "$TEST_TMP/disp_fin7x_g1.json" p_fin7x 1 none
node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7x --generation 1 --dispositions "$TEST_TMP/disp_fin7x_g1.json" >/dev/null 2>&1
mkdir -p "$LEDGER/review-p_fin7x/g2"
cp "$LEDGER/review-p_fin7/g2/range.json" "$LEDGER/review-p_fin7x/g2/range.json"
cp "$LEDGER/review-p_fin7/g2/findings.json" "$LEDGER/review-p_fin7x/g2/findings.json"
node -e '
  const fs = require("fs"); const p = process.argv[1];
  const chain = JSON.parse(fs.readFileSync(p, "utf8"));
  chain.push({ generation: 2, base: "sha_head1", head: "sha_head2", implementer_engine: "claude-sonnet-5", seats: [{ id: "s0", status: "reviewed", engine: "gpt-5" }], status: "pending" });
  fs.writeFileSync(p, JSON.stringify(chain, null, 2) + "\n");
' "$LEDGER/review-p_fin7x/chain.json"
node -e '
  const fs = require("fs"); const [src, dst, phase, gen, withRes] = process.argv.slice(1);
  const d = JSON.parse(fs.readFileSync(src, "utf8")); d.phase = phase; d.generation = Number(gen);
  if (withRes === "ghost") d.resolutions = [{ id: "ghost_finding", rationale: "never existed" }]; else delete d.resolutions;
  fs.writeFileSync(dst, JSON.stringify(d, null, 2));
' "$TEST_TMP/disp_fin7_g2.json" "$TEST_TMP/disp_fin7x_g2.json" p_fin7x 2 none
node -e '
  const fs = require("fs"); const [src, dst, phase, gen, withRes] = process.argv.slice(1);
  const d = JSON.parse(fs.readFileSync(src, "utf8")); d.phase = phase; d.generation = Number(gen);
  if (withRes === "ghost") d.resolutions = [{ id: "ghost_finding", rationale: "never existed" }]; else delete d.resolutions;
  fs.writeFileSync(dst, JSON.stringify(d, null, 2));
' "$TEST_TMP/disp_fin7_g2.json" "$TEST_TMP/disp_fin7y_g2.json" p_fin7x 2 ghost
# Case 7y first (refused, nothing written), then 7x proper on the same pending gen 2
FIN7Y_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7x --generation 2 --dispositions "$TEST_TMP/disp_fin7y_g2.json" 2>&1); FIN7Y_RC=$?
assert_exit_code "$FIN7Y_RC" "1" "case 7y (fin): resolution naming no open verified finding exits 1"
assert_contains "$FIN7Y_OUT" "names no open verified finding" "case 7y (fin): refusal names the rule"
FIN7X_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7x --generation 2 --dispositions "$TEST_TMP/disp_fin7x_g2.json" 2>&1); FIN7X_RC=$?
assert_exit_code "$FIN7X_RC" "0" "case 7x (fin): gen 2 finalize without resolutions exits 0"
assert_contains "$(cat "$LEDGER/receipt-p_fin7x.json")" '"verdict": "FIX-THEN-SHIP"' "case 7x (fin): absence did not close the verified Critical (BL-0032)"
assert_not_contains "$(cat "$LEDGER/review-p_fin7x/chain.json")" 'closed_by_generation' "case 7x (fin): no closure stamped"

# Case 7r (BL-0092): refinalize repairs a stale stamp on a finalized chain; refuses when evidence changed
node -e '
  const fs = require("fs"); const cp = process.argv[1], rp = process.argv[2];
  const chain = JSON.parse(fs.readFileSync(cp, "utf8")); chain[0].closed_findings = [{ id: "stale", closed_by_generation: 9 }];
  fs.writeFileSync(cp, JSON.stringify(chain, null, 2) + "\n");
  const r = JSON.parse(fs.readFileSync(rp, "utf8")); r.chain = chain; r.closed_findings = [{ id: "stale", closed_by_generation: 9 }]; fs.writeFileSync(rp, JSON.stringify(r, null, 2) + "\n");
' "$LEDGER/review-p_fin7/chain.json" "$LEDGER/receipt-p_fin7.json"
cp "$LEDGER/review-p_fin7/g1/findings.json" "$TEST_TMP/fin7_g1_findings.bak"
echo ' ' >> "$LEDGER/review-p_fin7/g1/findings.json"
FIN7R_BAD_OUT=$(node "$SCRIPT" refinalize --ledger "$LEDGER" --phase p_fin7 --generation 2 2>&1); FIN7R_BAD_RC=$?
assert_exit_code "$FIN7R_BAD_RC" "1" "case 7r (refin): changed findings.json -> refused"
assert_contains "$FIN7R_BAD_OUT" "no longer matches" "case 7r (refin): refusal names the sha mismatch"
assert_contains "$(cat "$LEDGER/review-p_fin7/chain.json")" '"stale"' "case 7r (refin): refused run left chain.json untouched"
cp "$TEST_TMP/fin7_g1_findings.bak" "$LEDGER/review-p_fin7/g1/findings.json"
FIN7R_OUT=$(node "$SCRIPT" refinalize --ledger "$LEDGER" --phase p_fin7 --generation 2 2>&1); FIN7R_RC=$?
assert_exit_code "$FIN7R_RC" "0" "case 7r (refin): refinalize on intact evidence exits 0"
assert_not_contains "$(cat "$LEDGER/review-p_fin7/chain.json")" '"stale"' "case 7r (refin): stale stamp discarded from chain.json"
assert_not_contains "$(cat "$LEDGER/receipt-p_fin7.json")" '"stale"' "case 7r (refin): stale stamp discarded from receipt chain"
assert_contains "$(cat "$LEDGER/receipt-p_fin7.json")" '"id": "finding_g1_crit"' "case 7r (refin): top-level receipt closed_findings re-derived (stale value replaced)"
assert_contains "$(cat "$LEDGER/review-p_fin7/chain.json")" '"closed_by_generation": 2' "case 7r (refin): true closure re-stamped from evidence"

# Case 7a (finalize): a misspelled disposition value makes finalize exit 1
mkdir -p "$LEDGER/review-p_fin7a/g1"
cat << 'EOF' > "$LEDGER/review-p_fin7a/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base7a",
    "head": "sha_head7a",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7a/g1/range.json"
{
  "base": "sha_base7a",
  "head": "sha_head7a"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7a/g1/findings.json"
{
  "findings": [
    { "id": "f_misspell", "severity": "Minor", "seat": "s0", "text": "Minor issue" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin7a.json"
{
  "schema_version": 1,
  "phase": "p_fin7a",
  "generation": 1,
  "findings": [
    { "id": "f_misspell", "disposition": "verifieeed", "rationale": "typo in disposition value" }
  ]
}
EOF
FIN7A_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7a --generation 1 --dispositions "$TEST_TMP/disp_fin7a.json" 2>&1); FIN7A_RC=$?
assert_exit_code "$FIN7A_RC" "1" "case 7a (fin): misspelled disposition value exits 1"
assert_file_absent "$LEDGER/receipt-p_fin7a.json" "case 7a (fin): no receipt written on misspelled disposition"

# Case 7b (finalize): a dispositions file with a duplicate finding id makes finalize exit 1
mkdir -p "$LEDGER/review-p_fin7b/g1"
cat << 'EOF' > "$LEDGER/review-p_fin7b/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base7b",
    "head": "sha_head7b",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7b/g1/range.json"
{
  "base": "sha_base7b",
  "head": "sha_head7b"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7b/g1/findings.json"
{
  "findings": [
    { "id": "f_dup", "severity": "Minor", "seat": "s0", "text": "Minor issue" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin7b.json"
{
  "schema_version": 1,
  "phase": "p_fin7b",
  "generation": 1,
  "findings": [
    { "id": "f_dup", "disposition": "verified", "rationale": "first entry" },
    { "id": "f_dup", "disposition": "refuted", "rationale": "second entry duplicate id" }
  ]
}
EOF
FIN7B_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7b --generation 1 --dispositions "$TEST_TMP/disp_fin7b.json" 2>&1); FIN7B_RC=$?
assert_exit_code "$FIN7B_RC" "1" "case 7b (fin): duplicate finding id in dispositions exits 1"
assert_file_absent "$LEDGER/receipt-p_fin7b.json" "case 7b (fin): no receipt written on duplicate finding id"

# Case 7c (finalize): calling finalize for a generation with no pending chain entry makes it exit 1
mkdir -p "$LEDGER/review-p_fin7c/g1"
cat << 'EOF' > "$LEDGER/review-p_fin7c/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base7c",
    "head": "sha_head7c",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "finalized"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7c/g1/range.json"
{
  "base": "sha_base7c",
  "head": "sha_head7c"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7c/g1/findings.json"
{
  "findings": [
    { "id": "f_nopen", "severity": "Minor", "seat": "s0", "text": "Minor issue" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin7c.json"
{
  "schema_version": 1,
  "phase": "p_fin7c",
  "generation": 1,
  "findings": [
    { "id": "f_nopen", "disposition": "verified", "rationale": "already finalized chain entry" }
  ]
}
EOF
FIN7C_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7c --generation 1 --dispositions "$TEST_TMP/disp_fin7c.json" 2>&1); FIN7C_RC=$?
assert_exit_code "$FIN7C_RC" "1" "case 7c (fin): generation with no pending chain entry exits 1"
assert_file_absent "$LEDGER/receipt-p_fin7c.json" "case 7c (fin): no receipt written on non-pending chain entry"

# Case 7d (finalize): a successful finalize leaves a dispositions.json snapshot file in the generation directory whose sha256 matches the digest recorded in the chain entry for that generation
mkdir -p "$LEDGER/review-p_fin7d/g1"
cat << 'EOF' > "$LEDGER/review-p_fin7d/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base7d",
    "head": "sha_head7d",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7d/g1/range.json"
{
  "base": "sha_base7d",
  "head": "sha_head7d"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7d/g1/findings.json"
{
  "findings": [
    { "id": "f_snap", "severity": "Minor", "seat": "s0", "text": "Snapshot test finding" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin7d.json"
{
  "schema_version": 1,
  "phase": "p_fin7d",
  "generation": 1,
  "findings": [
    { "id": "f_snap", "disposition": "verified", "rationale": "confirmed for snapshot test" }
  ]
}
EOF
FIN7D_OUT=$(node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7d --generation 1 --dispositions "$TEST_TMP/disp_fin7d.json" 2>&1); FIN7D_RC=$?
assert_exit_code "$FIN7D_RC" "0" "case 7d (fin): successful finalize exits 0"
SNAPSHOT_FILE="$LEDGER/review-p_fin7d/g1/dispositions.json"
assert_file_exists "$SNAPSHOT_FILE" "case 7d (fin): dispositions.json snapshot exists in generation directory"
SNAPSHOT_SHA=$(node -e 'const c = fs.readFileSync(process.argv[1]); console.log(crypto.createHash("sha256").update(c).digest("hex"));' "$SNAPSHOT_FILE")
CHAIN_SHA=$(node -e 'const chain = JSON.parse(fs.readFileSync(process.argv[1])); console.log(chain[0].dispositions_sha256);' "$LEDGER/review-p_fin7d/chain.json")
assert_eq "$SNAPSHOT_SHA" "$CHAIN_SHA" "case 7d (fin): snapshot sha256 matches digest recorded in chain entry"
CHAIN_DISP_PATH=$(node -e 'const chain = JSON.parse(fs.readFileSync(process.argv[1])); console.log(chain[0].dispositions_path);' "$LEDGER/review-p_fin7d/chain.json")
assert_eq "$CHAIN_DISP_PATH" "review-p_fin7d/g1/dispositions.json" "case 7d (fin): chain entry references ledger-relative dispositions path"

# Case 7e (finalize): a resolver failure for hetero_review_resolved_from must not strand the phase.
# finalize exits non-zero with the chain entry still pending and nothing written for the
# generation; re-running with a working resolver then succeeds and writes the receipt.
mkdir -p "$LEDGER/review-p_fin7e/g1"
cat << 'EOF' > "$LEDGER/review-p_fin7e/chain.json"
[
  {
    "generation": 1,
    "base": "sha_base7e",
    "head": "sha_head7e",
    "implementer_engine": "claude-sonnet-5", "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7e/g1/range.json"
{
  "base": "sha_base7e",
  "head": "sha_head7e"
}
EOF
cat << 'EOF' > "$LEDGER/review-p_fin7e/g1/findings.json"
{
  "findings": [
    { "id": "f_rf", "severity": "Critical", "seat": "s0", "text": "Resolver-failure ordering finding" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/disp_fin7e.json"
{
  "schema_version": 1,
  "phase": "p_fin7e",
  "generation": 1,
  "findings": [
    { "id": "f_rf", "disposition": "verified", "rationale": "forces FIX-THEN-SHIP so hands-brief.md would be written" }
  ]
}
EOF
cat << 'EOF' > "$TEST_TMP/bin/resolve-review-loop-fail.sh"
#!/usr/bin/env bash
if [ "$1" = "--field" ] && [ "$2" = "hetero_review_resolved_from" ]; then
  echo "stub resolver failure" >&2
  exit 3
fi
echo ""
exit 0
EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop-fail.sh"
FIN7E_CHAIN_BEFORE=$(cat "$LEDGER/review-p_fin7e/chain.json")
FIN7E_FAIL_OUT=$(AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop-fail.sh" node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7e --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin7e.json" 2>&1); FIN7E_FAIL_RC=$?
assert_exit_code "$FIN7E_FAIL_RC" "2" "case 7e (fin): resolver failure makes finalize exit 2"
assert_contains "$FIN7E_FAIL_OUT" "Review-loop resolver failed" "case 7e (fin): stderr names the resolver failure"
assert_contains "$(cat "$LEDGER/review-p_fin7e/chain.json")" '"status": "pending"' "case 7e (fin): chain entry still pending after resolver failure"
assert_eq "$(cat "$LEDGER/review-p_fin7e/chain.json")" "$FIN7E_CHAIN_BEFORE" "case 7e (fin): chain.json untouched after resolver failure"
assert_file_absent "$LEDGER/receipt-p_fin7e.json" "case 7e (fin): no receipt after resolver failure"
assert_file_absent "$LEDGER/review-p_fin7e/g1/dispositions.json" "case 7e (fin): no dispositions.json snapshot after resolver failure"
assert_file_absent "$LEDGER/review-p_fin7e/g1/hands-brief.md" "case 7e (fin): no hands-brief.md after resolver failure"
# Recovery: same finalize with a working resolver now succeeds
cat << 'EOF' > "$TEST_TMP/bin/resolve-review-loop-ok.sh"
#!/usr/bin/env bash
if [ "$1" = "--field" ]; then echo "test-stub-source"; exit 0; fi
echo "{}"
EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop-ok.sh"
FIN7E_OK_OUT=$(AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/bin/resolve-review-loop-ok.sh" node "$SCRIPT" finalize --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_fin7e --generation 1 --branch work --dispositions "$TEST_TMP/disp_fin7e.json" 2>&1); FIN7E_OK_RC=$?
assert_exit_code "$FIN7E_OK_RC" "0" "case 7e (fin): re-run with working resolver exits 0"
assert_file_exists "$LEDGER/receipt-p_fin7e.json" "case 7e (fin): receipt written on recovery"
assert_contains "$(cat "$LEDGER/receipt-p_fin7e.json")" '"resolved_from": "test-stub-source"' "case 7e (fin): receipt carries resolved_from"
assert_contains "$(cat "$LEDGER/review-p_fin7e/chain.json")" '"status": "finalized"' "case 7e (fin): chain entry finalized after recovery"

# Case 8 (opt-out): config file containing line configuring knob to off -> receipt kind: opt-out, configured_value: off
mkdir -p "$SCRATCH_REPO/.claude"
echo "- hetero_review: off" > "$SCRATCH_REPO/.claude/review-loop-config.md"
OPT8_OUT=$(node "$SCRIPT" opt-out --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opt8 --knob hetero_review 2>&1); OPT8_RC=$?
assert_exit_code "$OPT8_RC" "0" "case 8 (opt): exits 0"
assert_file_exists "$LEDGER/receipt-p_opt8.json" "case 8 (opt): receipt-p_opt8.json exists"
OPT8_RECEIPT=$(cat "$LEDGER/receipt-p_opt8.json")
assert_contains "$OPT8_RECEIPT" '"kind": "opt-out"' "case 8 (opt): kind is opt-out"
assert_contains "$OPT8_RECEIPT" '"configured_value": "off"' "case 8 (opt): configured_value is off"

# Case 9 (opt-out): an opt-out run against a config source path that does not exist on disk exits 1
rm -f "$SCRATCH_REPO/.claude/review-loop-config.md"
OPT9_OUT=$(node "$SCRIPT" opt-out --repo-root "$SCRATCH_REPO" --ledger "$LEDGER" --phase p_opt9 --knob plan_review 2>&1); OPT9_RC=$?
assert_exit_code "$OPT9_RC" "1" "case 9 (opt): opt-out against non-existent config file exits 1"
assert_file_absent "$LEDGER/receipt-p_opt9.json" "case 9 (opt): receipt not written when config source missing"

# Case 10: run --help and assert it mentions finalize and opt-out
HELP2_OUT=$(node "$SCRIPT" --help 2>&1); HELP2_RC=$?
assert_exit_code "$HELP2_RC" "0" "case 10 (help): --help exits 0"
assert_contains "$HELP2_OUT" "finalize" "case 10 (help): mentions finalize"
assert_contains "$HELP2_OUT" "opt-out" "case 10 (help): mentions opt-out"
assert_contains "$HELP2_OUT" "--dispositions" "case 10 (help): mentions --dispositions"
assert_contains "$HELP2_OUT" "--knob" "case 10 (help): mentions --knob"
assert_contains "$HELP2_OUT" "AUTOPILOT_DISPATCH_REVIEW_SCRIPT" "case 10 (help): mentions AUTOPILOT_DISPATCH_REVIEW_SCRIPT"

finalize_test
