#!/usr/bin/env bash
# routing-table-drift.test.sh — contract for scripts/check-routing-table-drift.js:
#   (1) green on the real repo (canonical md + routing-table.json agree);
#   (2) RED when the md role table is missing a row for a role the json defines
#       (negative control: the implementer row deleted -> exit 1, names implementer);
#   (3) RED when the packaged codex mirror's md carries a wrong mode for a role
#       (negative control: mirror implementer mode flipped -> exit 1, names mode);
#   (4) the packaged checker and the root checker are byte-identical (one source,
#       two copies — sync-codex-plugin-skills.sh keeps them in sync).
# Negative controls double as the "撤修正會紅" proof: case (2) is red precisely
# because the json->md reverse direction was added; case (3) is red because the
# mode column is compared (a845023208).
. "$(dirname "$0")/lib.sh"

CHECKER="$REPO_ROOT/scripts/check-routing-table-drift.js"
MIRROR_CHECKER="$REPO_ROOT/platforms/codex/plugin/scripts/check-routing-table-drift.js"
CANONICAL_MD="$REPO_ROOT/references/model-routing.md"
MIRROR_MD="$REPO_ROOT/platforms/codex/plugin/references/model-routing.md"
ROUTING_JSON="$REPO_ROOT/scripts/lib/routing-table.json"

assert_file_exists "$CHECKER" "root drift checker exists"
assert_file_exists "$MIRROR_CHECKER" "packaged drift checker exists"

# ─────────────────────────────────────────────────────────────────────────────
# 1. Green on the real repo, both copies.
# ─────────────────────────────────────────────────────────────────────────────
OUT=$(timeout 60 node "$CHECKER" 2>&1); RC=$?
assert_exit_code "$RC" "0" "root checker exits 0 on the real repo"
assert_contains "$OUT" "OK:" "root checker prints the OK line"

OUT=$(timeout 60 node "$MIRROR_CHECKER" 2>&1); RC=$?
assert_exit_code "$RC" "0" "packaged checker exits 0 on the real repo"

# ─────────────────────────────────────────────────────────────────────────────
# 2. Negative control — md missing the implementer row must be RED.
#    The reverse direction (json roles -> md row) is the fix under test; without
#    it this case is green (the md-only loop never notices a deleted row).
# ─────────────────────────────────────────────────────────────────────────────
MISSING="$TEST_TMP/missing-implementer.md"
grep -v '^| \*\*implementer\*\* |' "$CANONICAL_MD" > "$MISSING"
if grep -q '^| \*\*implementer\*\* |' "$MISSING"; then
  fail "fixture: implementer row still present after removal"
fi
OUT=$(timeout 60 env AUTOPILOT_MODEL_ROUTING_MD="$MISSING" node "$CHECKER" 2>&1); RC=$?
assert_exit_code "$RC" "1" "missing implementer row exits 1"
assert_contains "$OUT" "implementer" "missing implementer row is named in the error"
assert_contains "$OUT" "no row" "error explains the row is missing from the md"

# ─────────────────────────────────────────────────────────────────────────────
# 3. Negative control — packaged mirror md with a wrong mode must be RED.
#    Mode comparison landed in a845023208; without it this case is green.
#    The fixture flips the implementer row's mode to the opposite of whatever
#    the json says, so it stays red when the routing table changes.
# ─────────────────────────────────────────────────────────────────────────────
IMPL_MODEL=$(node -e 'const t=require(process.argv[1]);process.stdout.write(t.roles.implementer.model)' "$ROUTING_JSON")
IMPL_MODE=$(node -e 'const t=require(process.argv[1]);process.stdout.write(t.roles.implementer.mode)' "$ROUTING_JSON")
if [ "$IMPL_MODE" = "default" ]; then WRONG_MODE_VALUE="plan"; else WRONG_MODE_VALUE="default"; fi
WRONG_MODE="$TEST_TMP/wrong-mode.md"
sed_mutant "$MIRROR_MD" "$WRONG_MODE" "s/^| \*\*implementer\*\* | ${IMPL_MODEL} | ${IMPL_MODE} |/| **implementer** | ${IMPL_MODEL} | ${WRONG_MODE_VALUE} |/"
OUT=$(timeout 60 env AUTOPILOT_MODEL_ROUTING_MD="$WRONG_MODE" node "$MIRROR_CHECKER" 2>&1); RC=$?
assert_exit_code "$RC" "1" "packaged checker with wrong implementer mode exits 1"
assert_contains "$OUT" "implementer" "wrong mode names the role"
assert_contains "$OUT" "mode" "wrong mode error mentions the mode column"

# ─────────────────────────────────────────────────────────────────────────────
# 4. The two checker copies are byte-identical (mirror sync, not hand-edit).
# ─────────────────────────────────────────────────────────────────────────────
if cmp -s "$CHECKER" "$MIRROR_CHECKER"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "packaged checker drifted from the root checker (run scripts/sync-codex-plugin-skills.sh)"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 5. Sync ritual stays green: the generated block in every copy matches the json.
# ─────────────────────────────────────────────────────────────────────────────
OUT=$(timeout 120 bash "$REPO_ROOT/scripts/sync-model-routing.sh" --check 2>&1); RC=$?
assert_exit_code "$RC" "0" "sync-model-routing.sh --check is green after regeneration"

finalize_test