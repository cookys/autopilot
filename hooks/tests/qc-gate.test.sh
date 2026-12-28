# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# qc-gate.test.sh — resolve-qc-gate.sh regression suite.
#
# Covers config resolution + fail-closed enum + CSV-space normalization
# (the v2.22.0 review's fail-OPEN Major). The .githooks/pre-push QC-Verdict
# section that consumed it was removed (Fleet-Task 01MAKR2MQWD241R4T6S3KGD50Q);
# resolve-qc-gate.sh remains for qc-evidence-status and dirty-protected-paths.
. "$(dirname "$0")/lib.sh"

RESOLVE="$REPO_ROOT/scripts/resolve-qc-gate.sh"
CFG="$TEST_TMP/cfg.md"

# ---- resolve-qc-gate.sh ----
printf -- '- mode: block\n- protected_paths: skills/,agents/\n- evidence: trailer\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field mode)" "block" "resolve: block"

printf -- '- mode: warn\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field mode)" "warn" "resolve: warn"

printf -- '- mode: chaos\n- evidence: telepathy\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field mode)" "block" "resolve: garbage mode → fail-closed block"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field evidence)" "trailer" "resolve: garbage evidence → trailer"

# CSV normalization (the Major fail-OPEN fix): space-after-comma must not survive
printf -- '- protected_paths: skills/, agents/ , scripts/\n' > "$CFG"
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=$CFG "$RESOLVE" --field protected_paths)" "skills/,agents/,scripts/" "resolve: CSV spaces normalized"

# no config readable → template/built-in default is block
assert_eq "$(QC_GATE_CONFIG_OVERRIDE=/nonexistent/nope.md "$RESOLVE" --field mode)" "block" "resolve: missing config → block"

finalize_test
