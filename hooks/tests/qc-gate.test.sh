# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# qc-gate.test.sh — resolve-qc-gate.sh regression suite + pre-push archive-ref guard.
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

# ---- pre-push: archive refs are create-only with a dated name ----
SBX="$TEST_TMP/repo"
mkdir -p "$SBX/scripts" "$SBX/.githooks"
cp "$REPO_ROOT/.githooks/pre-push" "$SBX/.githooks/pre-push"
git -C "$SBX" init -q
git -C "$SBX" config user.email t@local; git -C "$SBX" config user.name t
git -C "$SBX" config autopilot.testIdentityGate off
printf '%s\n' '#!/bin/bash' 'exit 0' > "$SBX/scripts/validate.sh"
git -C "$SBX" add -A; git -C "$SBX" commit -q -m base
TIP="$(git -C "$SBX" rev-parse HEAD)"
run_ref() { # <remote_ref> <local_sha> <remote_sha>
  echo "$1 $2 $1 $3" | ( cd "$SBX" && bash .githooks/pre-push 2>&1 )
}
archive=refs/archive/2026-12-09/fix/x
zero=0000000000000000000000000000000000000000
OUT="$(run_ref "$archive" "$TIP" "$zero")"; EX=$?
assert_eq "$EX" "0" "hook: create dated archive"
OUT="$(run_ref "$archive" "$TIP" "$TIP")"; EX=$?
assert_eq "$EX" "1" "hook: reject archive overwrite"
assert_contains "$OUT" "refused (create only, dated name)" "hook: archive overwrite diagnostic"
OUT="$(run_ref "$archive" "$zero" "$TIP")"; EX=$?
assert_eq "$EX" "1" "hook: reject archive deletion"
OUT="$(run_ref refs/archive/notadate/x "$TIP" "$zero")"; EX=$?
assert_eq "$EX" "1" "hook: reject malformed archive name"

finalize_test
