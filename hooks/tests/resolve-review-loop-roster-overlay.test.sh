# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Tests for the roster overlay in resolve-review-loop.sh (scripts/lib/roster-overlay.js):
# the template is the only roster, a repo file overlays it by whole group, and a group that does
# not qualify is IGNORED — that group falls back to the roster — instead of refusing the file.
#   * a stub with no seat fields resolves to the roster, field by field
#   * one override group comes from the repo, every other group from the roster
#   * a mixed file: the qualified group and the non-seat knob come from the repo, the stray group
#     from the roster, exit 0, and one stderr line names the stray field names
#   * an incomplete / empty / doubled / malformed override falls back to the roster whole
#   * an unreadable template or repo file exits 3 (the only overlay refusals left)
#   * negative control: with the incomplete-group check broken, the partial block is applied
. "$(dirname "$0")/lib.sh"

unset REVIEW_LOOP_CONFIG_OVERRIDE ENGINE_CAPABILITY_DIR ENGINE_CAPABILITY_FILE ENGINE_SCORECARD_DIR AUTOPILOT_QUALIFICATION_OVERRIDE
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"

SCRIPT="$REPO_ROOT/scripts/resolve-review-loop.sh"
TEMPLATE="$REPO_ROOT/project-config-template/review-loop-config.md"

# jq-free field read from the resolver's JSON.
jget() { node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=d[process.argv[1]];process.stdout.write(typeof v==="string"?v:JSON.stringify(v));' "$1"; }
has_key() { node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(String(Object.prototype.hasOwnProperty.call(d, process.argv[1])));' "$1"; }

# 1. roster resolved straight from the template (no repo file in the way).
ROSTER_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEMPLATE" bash "$SCRIPT" 2>/dev/null)"; rc=$?
assert_eq "0" "$rc" "template alone resolves"

# 2. empty stub -> roster values, field by field.
STUB="$TEST_TMP/stub.md"
printf '# stub\n\n- loop_max_rounds: 5\n' > "$STUB"
STUB_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$STUB" bash "$SCRIPT" 2>/dev/null)"; rc=$?
assert_eq "0" "$rc" "stub with no seat fields resolves"
for k in reviewer_engine reviewer_effort reviewer_runner reviewer_endpoint \
         implementer_engine implementer_effort implementer_runner \
         verification_author_present verification_author_engine verification_author_runner verification_author_effort \
         qc_panel min_panel_size qc_panel_aggregation consult_engine discuss_engine; do
  assert_eq "$(printf '%s' "$ROSTER_JSON" | jget "$k")" "$(printf '%s' "$STUB_JSON" | jget "$k")" "stub follows the roster for $k"
done
assert_eq "false" "$(printf '%s' "$STUB_JSON" | has_key cn_models)" "default (unset cn_models) omits cn_models from JSON (absent means allow)"
assert_eq "Qwen3.8-27B-QUASAR-NVFP4" "$(printf '%s' "$STUB_JSON" | jget reviewer_engine)" "roster loop reviewer is the local qwen"
assert_eq "anthropic-compatible" "$(printf '%s' "$STUB_JSON" | jget reviewer_runner)" "roster loop reviewer runner is anthropic-compatible"
assert_eq "default" "$(printf '%s' "$STUB_JSON" | jget reviewer_effort)" "roster loop reviewer effort is default"
assert_eq "qwen_local" "$(printf '%s' "$STUB_JSON" | jget reviewer_endpoint)" "roster loop reviewer endpoint is qwen_local"
assert_eq '["gemini-helium-high","grok-4.7","GLM-5.3","claude-opus-5-5-medium"]' "$(printf '%s' "$STUB_JSON" | jget reviewer_fallback_preference)" "reviewer fallback order follows the picker: helium-high, then grok, then GLM, then agyclaude; never codex (PM 01M7AHAM)"
assert_eq "GLM-5.3" "$(printf '%s' "$STUB_JSON" | jget verification_author_engine)" "roster VA seat is GLM-5.3"
assert_eq "cc-shim" "$(printf '%s' "$STUB_JSON" | jget verification_author_runner)" "roster VA runner is cc-shim"
assert_eq "glm" "$(printf '%s' "$STUB_JSON" | jget verification_author_endpoint)" "roster VA endpoint is glm"
assert_eq '["gpt-6-astra","gpt-6.1-sol","GLM-5.3","gemini-4-neon-high"]' "$(printf '%s' "$STUB_JSON" | jget qc_panel)" "roster qc panel"
assert_eq "[]" "$(printf '%s' "$STUB_JSON" | jget roster_overrides)" "no override declared -> roster_overrides is empty"
assert_eq "$STUB" "$(printf '%s' "$STUB_JSON" | jget config_path)" "config_path still names the repo file"

# 3. one override group (implementer): that group from the repo, the others from the roster.
OVR="$TEST_TMP/override.md"
cat > "$OVR" <<'EOF'
# one override
- loop_max_rounds: 7
- override: implementer | until 2099-01-01 | trial of another implementer
- implementer_engine: grok-4.7
- implementer_effort: low
- implementer_runner: grok
EOF
OVR_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$OVR" bash "$SCRIPT" 2>/dev/null)"; rc=$?
assert_eq "0" "$rc" "one override group resolves"
assert_eq "grok-4.7" "$(printf '%s' "$OVR_JSON" | jget implementer_engine)" "override group comes from the repo (engine)"
assert_eq "grok" "$(printf '%s' "$OVR_JSON" | jget implementer_runner)" "override group comes from the repo (runner)"
assert_eq "Qwen3.8-27B-QUASAR-NVFP4" "$(printf '%s' "$OVR_JSON" | jget reviewer_engine)" "other group (reviewer) still from the roster"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget qc_panel)" "$(printf '%s' "$OVR_JSON" | jget qc_panel)" "other group (qc_panel) still from the roster"
assert_eq "7" "$(printf '%s' "$OVR_JSON" | jget loop_max_rounds)" "non-seat knob written in the repo file wins"
assert_eq '[{"group":"implementer","until":"2099-01-01","reason":"trial of another implementer","expired":false}]' "$(printf '%s' "$OVR_JSON" | jget roster_overrides)" "roster_overrides lists the declared group"

# 3d. autopilot's own config inherits the GLM-5.3@cc-shim/glm VA seat from the roster (no VA override).
VA_CFG="$REPO_ROOT/.claude/review-loop-config.md"
VA_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$VA_CFG" bash "$SCRIPT" 2>/dev/null)"; rc=$?
assert_eq "0" "$rc" "autopilot's own config resolves"
assert_eq "GLM-5.3@cc-shim/glm" "$(printf '%s' "$VA_JSON" | jget verification_author_engine)@$(printf '%s' "$VA_JSON" | jget verification_author_runner)/$(printf '%s' "$VA_JSON" | jget verification_author_endpoint)" "autopilot's own config inherits GLM-5.3@cc-shim/glm VA from roster"

# 3e. negative: retired qoderclicn runner on verification_author_runner is rejected.
QOD_OVR="$TEST_TMP/qoder-va-override.md"
cat > "$QOD_OVR" <<'EOF'
- override: verification_author | until 2099-01-01 | retired qoderclicn test
- verification_author_present: true
- verification_author_engine: Qwen3.8-Max
- verification_author_effort: high
- verification_author_runner: qoderclicn
EOF
qod_out="$(REVIEW_LOOP_CONFIG_OVERRIDE="$QOD_OVR" bash "$SCRIPT" 2>&1 >/dev/null)"; qod_rc=$?
assert_eq "3" "$qod_rc" "retired qoderclicn verification_author_runner exits 3"
assert_contains "$qod_out" "qoderclicn" "retired qoderclicn rejection names the runner"

# 3b. an incomplete override group is ignored whole: the group falls back to the roster, no half group.
INC="$TEST_TMP/incomplete.md"
printf -- '- override: implementer | until 2099-01-01 | x\n- implementer_engine: grok-4.7\n' > "$INC"
INC_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$INC" bash "$SCRIPT" 2>"$TEST_TMP/incomplete.err")"; rc=$?
assert_eq "0" "$rc" "an incomplete override does not refuse the file"
assert_eq "[]" "$(printf '%s' "$INC_JSON" | jget roster_overrides)" "an incomplete override is not reported as declared"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_engine)" "$(printf '%s' "$INC_JSON" | jget implementer_engine)" "the whole incomplete group follows the roster (engine)"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_runner)" "$(printf '%s' "$INC_JSON" | jget implementer_runner)" "no half group: the repo's partial field does not leak"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_effort)" "$(printf '%s' "$INC_JSON" | jget implementer_effort)" "the whole incomplete group follows the roster (effort)"
assert_contains "$(cat "$TEST_TMP/incomplete.err")" "ignored implementer_engine" "names the ignored field"
assert_contains "$(cat "$TEST_TMP/incomplete.err")" "missing: implementer_runner, implementer_effort" "names the missing fields"

# 3c. until dates: expired still applies (TTL reminds, never blocks), the until day itself is not expired,
# a date that does not exist and a bad format void the declaration (the group falls back to the roster),
# and an empty override block is ignored whole.
ovr_file() {  # ovr_file <name> <until-part>
  printf -- '- override: implementer | %s | ttl case\n- implementer_engine: grok-4.7\n- implementer_effort: low\n- implementer_runner: grok\n' "$2" > "$TEST_TMP/$1.md"
}
ovr_file expired "until 2000-01-01"
EXP_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/expired.md" bash "$SCRIPT" 2>"$TEST_TMP/expired.err")"; rc=$?
assert_eq "0" "$rc" "an expired override does not block (exit 0)"
assert_eq "grok-4.7" "$(printf '%s' "$EXP_JSON" | jget implementer_engine)" "an expired override still applies"
assert_contains "$(printf '%s' "$EXP_JSON" | jget roster_overrides)" '"expired":true' "expired override reports expired:true"
assert_contains "$(cat "$TEST_TMP/expired.err")" "override for implementer expired on 2000-01-01" "expired override prints a warning on stderr"
TODAY_UTC="$(node -e 'process.stdout.write(new Date().toISOString().slice(0,10))')"
ovr_file today "until $TODAY_UTC"
TODAY_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/today.md" bash "$SCRIPT" 2>"$TEST_TMP/today.err")"; rc=$?
assert_eq "0" "$rc" "an override whose until day is today resolves"
assert_contains "$(printf '%s' "$TODAY_JSON" | jget roster_overrides)" '"expired":false' "the until day itself is not expired"
assert_not_contains "$(cat "$TEST_TMP/today.err")" "expired on" "no expiry warning on the until day"
assert_contains "$(printf '%s' "$OVR_JSON" | jget roster_overrides)" '"expired":false' "a future date is not expired"
ovr_file nodate "until 2026-02-31"
ND_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/nodate.md" bash "$SCRIPT" 2>"$TEST_TMP/nodate.err")"; rc=$?
assert_eq "0" "$rc" "a date that does not exist (02-31) does not refuse the file"
assert_eq "[]" "$(printf '%s' "$ND_JSON" | jget roster_overrides)" "the void declaration is not reported as declared"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_engine)" "$(printf '%s' "$ND_JSON" | jget implementer_engine)" "the group falls back to the roster on an impossible date"
assert_contains "$(cat "$TEST_TMP/nodate.err")" "does not exist" "says the date does not exist"
ovr_file month13 "until 2026-13-01"
M13_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/month13.md" bash "$SCRIPT" 2>"$TEST_TMP/month13.err")"; rc=$?
assert_eq "0" "$rc" "month 13 does not refuse the file"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_engine)" "$(printf '%s' "$M13_JSON" | jget implementer_engine)" "month 13 falls back to the roster"
assert_contains "$(cat "$TEST_TMP/month13.err")" "ignored implementer_engine" "names the ignored fields for month 13"
ovr_file badfmt "until 06/11/2026"
BF_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/badfmt.md" bash "$SCRIPT" 2>"$TEST_TMP/badfmt.err")"; rc=$?
assert_eq "0" "$rc" "a malformed until does not refuse the file"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_engine)" "$(printf '%s' "$BF_JSON" | jget implementer_engine)" "a malformed until falls back to the roster"
assert_contains "$(cat "$TEST_TMP/badfmt.err")" 'must be "until YYYY-MM-DD"' "says what shape until takes"
printf -- '- override: implementer | until 2099-01-01 | empty block\n' > "$TEST_TMP/emptyblock.md"
EB_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/emptyblock.md" bash "$SCRIPT" 2>"$TEST_TMP/emptyblock.err")"; rc=$?
assert_eq "0" "$rc" "an empty override block does not refuse the file"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_engine)" "$(printf '%s' "$EB_JSON" | jget implementer_engine)" "an empty block falls back to the roster"
assert_contains "$(cat "$TEST_TMP/emptyblock.err")" "has no fields" "says the block has no fields"
# A group declared twice: neither declaration counts, the group falls back to the roster whole.
printf -- '- override: implementer | until 2099-01-01 | first\n- override: implementer | until 2098-01-01 | second\n- implementer_engine: grok-4.7\n- implementer_effort: low\n- implementer_runner: grok\n' > "$TEST_TMP/doubled.md"
DB_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/doubled.md" bash "$SCRIPT" 2>"$TEST_TMP/doubled.err")"; rc=$?
assert_eq "0" "$rc" "a doubled declaration does not refuse the file"
assert_eq "[]" "$(printf '%s' "$DB_JSON" | jget roster_overrides)" "neither doubled declaration is reported as declared"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget implementer_engine)" "$(printf '%s' "$DB_JSON" | jget implementer_engine)" "a doubled declaration falls back to the roster"
assert_contains "$(cat "$TEST_TMP/doubled.err")" "declared 2 times" "says the group is declared twice"

# 3d. the template's fenced brain_seat_identity_file example is not a pin: a stub repo must not inherit it
# (SOURCE=override would otherwise seat an incumbent brain from the roster's example line).
assert_eq "null" "$(printf '%s' "$STUB_JSON" | jget brain_seat)" "stub repo: no brain seat from the roster's fenced example"
BRAIN="$TEST_TMP/brain.md"; printf -- '- brain_seat_identity_file: .claude/brain-seat-identity.json\n' > "$BRAIN"
BRAIN_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$BRAIN" bash "$SCRIPT" 2>/dev/null)"
assert_contains "$(printf '%s' "$BRAIN_JSON" | jget brain_seat)" '"seat_class":"incumbent"' "a repo that writes the pin itself still seats the brain"

# 4. a mixed file: one qualified override, one group's fields outside any block, one non-seat knob.
# The qualified group and the knob come from the repo, the stray group from the roster, exit 0, and one
# stderr line names the stray field names. (This is the case that used to refuse the whole file.)
MIX="$TEST_TMP/mixed.md"
cat > "$MIX" <<'EOF'
- loop_max_rounds: 7
- override: implementer | until 2099-01-01 | trial of another implementer
- implementer_engine: grok-4.7
- implementer_effort: low
- implementer_runner: grok
- reviewer_engine: gpt-5.5
- reviewer_effort: high
EOF
MIX_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$MIX" bash "$SCRIPT" 2>"$TEST_TMP/mixed.err")"; rc=$?
assert_eq "0" "$rc" "a mixed file resolves instead of refusing"
assert_eq "grok-4.7" "$(printf '%s' "$MIX_JSON" | jget implementer_engine)" "the qualified group comes from the repo"
assert_eq "7" "$(printf '%s' "$MIX_JSON" | jget loop_max_rounds)" "the non-seat knob comes from the repo"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget reviewer_engine)" "$(printf '%s' "$MIX_JSON" | jget reviewer_engine)" "the stray group follows the roster"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget reviewer_effort)" "$(printf '%s' "$MIX_JSON" | jget reviewer_effort)" "the stray group follows the roster (effort)"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget reviewer_runner)" "$(printf '%s' "$MIX_JSON" | jget reviewer_runner)" "the roster supplies the stray group's fields the repo never wrote"
assert_contains "$(printf '%s' "$MIX_JSON" | jget roster_overrides)" '"group":"implementer"' "roster_overrides lists only the override that applied"
assert_contains "$(cat "$TEST_TMP/mixed.err")" "ignored reviewer_engine, reviewer_effort" "one stderr line names the stray field names"
assert_contains "$(cat "$TEST_TMP/mixed.err")" "fix:" "the line says how to make it take effect"
assert_not_contains "$(cat "$TEST_TMP/mixed.err")" "gpt-5.5" "the line names field names only, never values"
# The ignored fields must not survive into the effective config the resolver reads.
MIX_EFF="$TEST_TMP/mixed-effective.md"
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$MIX" --out "$MIX_EFF" >/dev/null 2>&1; rc=$?
assert_eq "0" "$rc" "the overlay writes the effective config for a mixed file"
assert_not_contains "$(cat "$MIX_EFF")" "- reviewer_engine: gpt-5.5" "the effective config drops the ignored field"
assert_contains "$(cat "$MIX_EFF")" "- reviewer_engine: Qwen3.8-27B-QUASAR-NVFP4" "the effective config keeps the roster's reviewer seat"
assert_contains "$(cat "$MIX_EFF")" "- implementer_engine: grok-4.7" "the effective config keeps the applied override"

# 4b. a legacy full copy: every seat field outside an override block -> the whole file still resolves,
# each affected group falls back to the roster, and one line per group names its fields.
LEG="$TEST_TMP/legacy.md"
cat > "$LEG" <<'EOF'
- reviewer_engine: gpt-5.5
- reviewer_effort: high
- reviewer_runner: codex
- qc_panel: gpt-5.5, claude-opus
- qc_panel_runners: codex, claude-native
- qc_panel_efforts: high, high
- loop_max_rounds: 5
EOF
LEG_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$LEG" bash "$SCRIPT" 2>"$TEST_TMP/legacy.err")"; rc=$?
assert_eq "0" "$rc" "a legacy full copy resolves instead of refusing"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget reviewer_engine)" "$(printf '%s' "$LEG_JSON" | jget reviewer_engine)" "the legacy reviewer group follows the roster"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget qc_panel)" "$(printf '%s' "$LEG_JSON" | jget qc_panel)" "the legacy qc_panel group follows the roster"
assert_eq "5" "$(printf '%s' "$LEG_JSON" | jget loop_max_rounds)" "the non-seat knob still comes from the repo"
assert_eq "[]" "$(printf '%s' "$LEG_JSON" | jget roster_overrides)" "a legacy copy declares no override"
assert_contains "$(cat "$TEST_TMP/legacy.err")" "ignored reviewer_engine, reviewer_effort, reviewer_runner" "names the offending reviewer fields"
assert_contains "$(cat "$TEST_TMP/legacy.err")" "ignored qc_panel, qc_panel_runners, qc_panel_efforts" "names the offending qc_panel fields"
assert_contains "$(cat "$TEST_TMP/legacy.err")" "delete those lines" "prints the fix"
assert_contains "$(cat "$TEST_TMP/legacy.err")" "- override: reviewer | until YYYY-MM-DD" "prints the override shape"
assert_eq "2" "$(grep -c 'resolve-review-loop: ignored' "$TEST_TMP/legacy.err")" "one line per ignored group"

# 4c. the ignore lines are capped: more ignored groups than the cap still prints at most 8.
CAP="$TEST_TMP/cap.md"
: > "$CAP"
for f in reviewer_engine implementer_engine verification_author_engine qc_panel \
         consult_engine discuss_engine plan_reviewer_x plan_deep_reviewer_x; do
  printf -- '- %s: some-engine\n' "$f" >> "$CAP"
done
for i in 1 2 3; do printf -- '- override: bogus_group_%s | until 2099-01-01 | x\n' "$i" >> "$CAP"; done
REVIEW_LOOP_CONFIG_OVERRIDE="$CAP" bash "$SCRIPT" >/dev/null 2>"$TEST_TMP/cap.err"; rc=$?
assert_eq "0" "$rc" "a file with many ignored groups still resolves"
assert_eq "8" "$(grep -c 'resolve-review-loop: ignored' "$TEST_TMP/cap.err")" "at most 8 ignore lines per config"

# 5. template unreadable -> exit 3, nothing silently built in. A copy of the plugin tree without the roster.
PLUG="$TEST_TMP/plug"
mkdir -p "$PLUG/scripts/lib"
for f in "$REPO_ROOT"/scripts/*; do
  [ -f "$f" ] && [ "$(basename "$f")" != resolve-review-loop.sh ] && ln -s "$f" "$PLUG/scripts/$(basename "$f")"
done
for f in "$REPO_ROOT"/scripts/lib/*; do
  [ -f "$f" ] && [ "$(basename "$f")" != roster-overlay.js ] && ln -s "$f" "$PLUG/scripts/lib/$(basename "$f")"
done
cp "$SCRIPT" "$PLUG/scripts/resolve-review-loop.sh"
out="$(REVIEW_LOOP_CONFIG_OVERRIDE="$STUB" bash "$PLUG/scripts/resolve-review-loop.sh" 2>&1 >/dev/null)"; rc=$?
assert_eq "3" "$rc" "missing template exits 3"
assert_contains "$out" "roster template unreadable" "says the roster is unreadable"
# The other unreadable input keeps its refusal too: an unreadable repo file is still fatal, only a
# repo file that READS but does not qualify is ignored.
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$TEST_TMP/no-such-repo-file.md" \
  --out "$TEST_TMP/unreadable-out.md" >/dev/null 2>"$TEST_TMP/unreadable.err"; rc=$?
assert_eq "3" "$rc" "an unreadable repo file still exits 3"
assert_contains "$(cat "$TEST_TMP/unreadable.err")" "repo review-loop config unreadable" "says the repo file is unreadable"

# 6. negative control: break the all-or-nothing check in a copy of the lib, so an incomplete block IS applied
# and mixes the repo's partial group with whatever the roster does not supply. Step 3b must be red on that
# broken lib, which proves it measures this check and not something else. Asserted at the lib level: the
# broken mix is not a resolvable config, so the resolver would fail for an unrelated reason.
mkdir -p "$PLUG/project-config-template"
cp "$TEMPLATE" "$PLUG/project-config-template/review-loop-config.md"
cp "$REPO_ROOT/scripts/lib/roster-overlay.js" "$PLUG/scripts/lib/roster-overlay.js"
sed_mutate "$PLUG/scripts/lib/roster-overlay.js" 's/if (need.length) {/if (false) {/'
BROKEN_EFF="$TEST_TMP/broken-effective.md"
node "$PLUG/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$INC" --out "$BROKEN_EFF" >/dev/null 2>&1; rc=$?
assert_eq "0" "$rc" "the broken lib still writes an effective config"
assert_contains "$(cat "$BROKEN_EFF")" "- implementer_engine: grok-4.7" "the broken lib applies the incomplete block (negative control is red on the broken lib)"
assert_not_contains "$(cat "$BROKEN_EFF")" "- implementer_runner:" "the broken lib half-mixes the group: the roster's runner is gone"
# The real lib keeps the group whole, from the roster.
REAL_EFF="$TEST_TMP/real-effective.md"
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$INC" --out "$REAL_EFF" >/dev/null 2>&1; rc=$?
assert_eq "0" "$rc" "the real lib writes an effective config"
assert_not_contains "$(cat "$REAL_EFF")" "- implementer_engine: grok-4.7" "the real lib ignores the incomplete block"
assert_contains "$(cat "$REAL_EFF")" "- implementer_runner:" "the real lib keeps the roster's whole group"

# 7. TEST-ONLY knob REVIEW_LOOP_ROSTER_TEMPLATE: a fixture roster (the real template with patched fields,
# built by lib/roster-fixture.js) replaces the roster; the repo file still goes through the overlay rules.
printf -- '- reviewer_engine: fixture-reviewer\n- reviewer_runner: codex\n- reviewer_effort: low\n' > "$TEST_TMP/patch.md"
node "$REPO_ROOT/hooks/tests/lib/roster-fixture.js" build "$TEST_TMP/patch.md" "$TEST_TMP/fixture-roster.md"
FX_JSON="$(REVIEW_LOOP_ROSTER_TEMPLATE="$TEST_TMP/fixture-roster.md" REVIEW_LOOP_CONFIG_OVERRIDE="$STUB" bash "$SCRIPT" 2>/dev/null)"; rc=$?
assert_eq "0" "$rc" "fixture roster through the knob resolves"
assert_eq "fixture-reviewer" "$(printf '%s' "$FX_JSON" | jget reviewer_engine)" "the knob's roster supplies the patched seat"
assert_eq "$(printf '%s' "$ROSTER_JSON" | jget qc_panel)" "$(printf '%s' "$FX_JSON" | jget qc_panel)" "unpatched groups still equal the real roster"
REVIEW_LOOP_ROSTER_TEMPLATE="$TEST_TMP/fixture-roster.md" REVIEW_LOOP_CONFIG_OVERRIDE="$LEG" bash "$SCRIPT" >/dev/null 2>&1; rc=$?
assert_eq "0" "$rc" "a legacy full copy still resolves when the roster comes from the knob"

# 8. production caller: check-contract-schema.js passes the template itself through REVIEW_LOOP_CONFIG_OVERRIDE.
node "$REPO_ROOT/scripts/check-contract-schema.js" >/dev/null 2>&1 </dev/null; rc=$?
assert_eq "0" "$rc" "check-contract-schema.js exits 0 at the tip"

# 8b. cn_models: deny — review/consult seats never land on a Chinese-family engine.
DENY="$TEST_TMP/cn-deny.md"; printf -- '- cn_models: deny\n' > "$DENY"
DENY_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$DENY" bash "$SCRIPT" 2>"$TEST_TMP/cn-deny.err")"; rc=$?
assert_eq "0" "$rc" "cn_models: deny resolves"
assert_eq "true" "$(printf '%s' "$DENY_JSON" | has_key cn_models)" "deny emits cn_models in JSON"
assert_eq "deny" "$(printf '%s' "$DENY_JSON" | jget cn_models)" "JSON reports cn_models deny"
assert_eq "gemini-helium-high" "$(printf '%s' "$DENY_JSON" | jget reviewer_engine)" "deny replaces the qwen reviewer with the first non-CN fallback"
assert_eq "agy" "$(printf '%s' "$DENY_JSON" | jget reviewer_runner)" "deny replacement runner comes from routing-table fallback.reviewer"
assert_eq "high" "$(printf '%s' "$DENY_JSON" | jget reviewer_effort)" "deny replacement effort comes from routing-table fallback.reviewer"
assert_eq "" "$(printf '%s' "$DENY_JSON" | jget reviewer_endpoint)" "deny replacement clears the endpoint"
assert_eq '["gemini-helium-high","grok-4.7","claude-opus-5-5-medium"]' "$(printf '%s' "$DENY_JSON" | jget reviewer_fallback_preference)" "deny drops GLM from the fallback preference, order kept"
assert_eq '["gpt-6-astra","gpt-6.1-sol","gemini-4-neon-high"]' "$(printf '%s' "$DENY_JSON" | jget qc_panel)" "deny drops GLM from qc_panel"
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$DENY" --out "$TEST_TMP/cn-deny.eff" >/dev/null 2>&1
assert_contains "$(grep '^- qc_panel_runners:' "$TEST_TMP/cn-deny.eff")" "codex, codex, agy" "qc_panel_runners drops the same position"
assert_contains "$(grep '^- qc_panel_efforts:' "$TEST_TMP/cn-deny.eff")" "low, medium, high" "qc_panel_efforts drops the same position"
assert_contains "$(grep '^- qc_panel_endpoints:' "$TEST_TMP/cn-deny.eff")" "@none, @none, @none" "qc_panel_endpoints drops the same position"
for _cn in Qwen GLM glm qwen kimi deepseek minimax; do
  assert_not_contains "$(printf '%s' "$DENY_JSON" | jget reviewer_engine)" "$_cn" "deny reviewer_engine has no $_cn"
  assert_not_contains "$(printf '%s' "$DENY_JSON" | jget qc_panel)" "$_cn" "deny qc_panel has no $_cn"
  assert_not_contains "$(printf '%s' "$DENY_JSON" | jget reviewer_fallback_preference)" "$_cn" "deny fallback preference has no $_cn"
  assert_not_contains "$(printf '%s' "$DENY_JSON" | jget verification_author_engine)" "$_cn" "deny verification_author has no $_cn"
done
assert_contains "$(cat "$TEST_TMP/cn-deny.err")" "resolve-review-loop: cn_models=deny replaced reviewer: Qwen3.8-27B-QUASAR-NVFP4 -> gemini-helium-high" "deny logs the reviewer replacement"
assert_not_contains "$(cat "$TEST_TMP/cn-deny.err")" "is not exactly" "cn_models: deny is a normal setting: no 'is not exactly' reason line, only the replacement notes"

# allow / unset: effective config identical to before except the cn_models line itself.
ALLOW="$TEST_TMP/cn-allow.md"; printf -- '- cn_models: allow\n' > "$ALLOW"
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$ALLOW" --out "$TEST_TMP/cn-allow.eff" >/dev/null 2>&1
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$STUB" --out "$TEST_TMP/cn-unset.eff" >/dev/null 2>&1
diff <(sort "$TEST_TMP/cn-allow.eff") <(sort "$TEST_TMP/cn-unset.eff") > "$TEST_TMP/cn-diff.txt" || true
assert_eq "" "$(cat "$TEST_TMP/cn-diff.txt")" "allow and unset carry the same lines (only the cn_models line's position differs by source)"
ALLOW_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ALLOW" bash "$SCRIPT" 2>/dev/null)"
assert_eq "false" "$(printf '%s' "$ALLOW_JSON" | has_key cn_models)" "cn_models: allow omits cn_models from JSON (absent means allow)"
assert_eq "allow" "$(REVIEW_LOOP_CONFIG_OVERRIDE="$ALLOW" bash "$SCRIPT" --field cn_models 2>/dev/null)" "--field cn_models still prints allow when JSON omits it"
assert_eq "$(printf '%s' "$STUB_JSON" | jget reviewer_engine)" "$(printf '%s' "$ALLOW_JSON" | jget reviewer_engine)" "allow keeps the roster reviewer"

# An unknown value is treated as deny, with one stderr reason line.
MAYBE="$TEST_TMP/cn-maybe.md"; printf -- '- cn_models: maybe\n' > "$MAYBE"
MAYBE_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$MAYBE" bash "$SCRIPT" 2>"$TEST_TMP/cn-maybe.err")"; rc=$?
assert_eq "0" "$rc" "cn_models: maybe does not refuse"
assert_eq "deny" "$(printf '%s' "$MAYBE_JSON" | jget cn_models)" "unknown cn_models value reads as deny"
assert_eq "gemini-helium-high" "$(printf '%s' "$MAYBE_JSON" | jget reviewer_engine)" "unknown cn_models value behaves as deny"
assert_contains "$(cat "$TEST_TMP/cn-maybe.err")" "cn_models" "unknown cn_models value prints a stderr reason"

# A project override naming a Chinese engine still loses to deny.
GLM_OVR="$TEST_TMP/cn-glm-override.md"
cat > "$GLM_OVR" <<'EOF'
- cn_models: deny
- override: reviewer | until 2099-01-01 | project pins GLM
- reviewer_engine: GLM-5.3
- reviewer_runner: cc-shim
- reviewer_effort: high
- reviewer_endpoint: glm
- reviewer_fallback_preference: gemini-helium-high, grok-4.7, GLM-5.3
EOF
GLM_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$GLM_OVR" bash "$SCRIPT" 2>"$TEST_TMP/cn-glm-override.err")"; rc=$?
assert_eq "0" "$rc" "GLM override plus deny resolves"
assert_eq "gemini-helium-high" "$(printf '%s' "$GLM_JSON" | jget reviewer_engine)" "deny wins over a project GLM override"
assert_contains "$(cat "$TEST_TMP/cn-glm-override.err")" "resolve-review-loop: cn_models=deny replaced reviewer: GLM-5.3 -> gemini-helium-high" "deny logs the override being replaced"

# cn_models is exact-case: only `allow` allows. `Allow` and an empty value are deny,
# with one stderr reason, and the effective config spells `- cn_models: deny`.
for _case in Allow empty; do
  if [[ "$_case" == "Allow" ]]; then printf -- '- cn_models: Allow\n' > "$TEST_TMP/cn-$_case.md"; else printf -- '- cn_models:\n' > "$TEST_TMP/cn-$_case.md"; fi
  CN_CASE_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/cn-$_case.md" bash "$SCRIPT" 2>"$TEST_TMP/cn-$_case.err")"; rc=$?
  assert_eq "0" "$rc" "cn_models: $_case resolves as deny"
  assert_eq "deny" "$(printf '%s' "$CN_CASE_JSON" | jget cn_models)" "cn_models: $_case reads as deny"
  assert_eq "gemini-helium-high" "$(printf '%s' "$CN_CASE_JSON" | jget reviewer_engine)" "cn_models: $_case reviewer is not a Chinese model"
  assert_contains "$(cat "$TEST_TMP/cn-$_case.err")" "cn_models" "cn_models: $_case prints a stderr reason"
  node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$TEST_TMP/cn-$_case.md" --out "$TEST_TMP/cn-$_case.eff" >/dev/null 2>&1
  assert_contains "$(grep '^- cn_models:' "$TEST_TMP/cn-$_case.eff")" "- cn_models: deny" "cn_models: $_case effective config spells deny"
done
CN_CAP_FIELD="$(REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/cn-Allow.md" bash "$SCRIPT" --field cn_models 2>/dev/null)"; rc=$?
assert_eq "0" "$rc" "--field cn_models resolves for cn_models: Allow"
assert_eq "deny" "$CN_CAP_FIELD" "--field cn_models prints deny for cn_models: Allow"

# No usable replacement: a preference naming only a Chinese model leaves the seat empty
# (`-> none`), instead of scanning the whole routing table for some other engine.
NOREPL="$TEST_TMP/cn-only-glm.md"
cat > "$NOREPL" <<'EOF'
- cn_models: deny
- override: reviewer | until 2099-01-01 | only GLM preferred
- reviewer_engine: GLM-5.3
- reviewer_runner: cc-shim
- reviewer_effort: high
- reviewer_endpoint: glm
- reviewer_fallback_preference: GLM-5.3
EOF
node "$REPO_ROOT/scripts/lib/roster-overlay.js" --template "$TEMPLATE" --repo "$NOREPL" --out "$TEST_TMP/cn-only-glm.eff" >"$TEST_TMP/cn-only-glm.out" 2>"$TEST_TMP/cn-only-glm.err"; rc=$?
assert_eq "0" "$rc" "cn_models: deny with only a Chinese fallback resolves"
assert_contains "$(cat "$TEST_TMP/cn-only-glm.err")" "replaced reviewer: GLM-5.3 -> none" "no usable replacement leaves the reviewer seat empty"
# The seat is truly empty, not just "a - reviewer_engine: line exists": the resolver reads the
# blanked seat back as nothing through --field reviewer_engine. It exits 3 on the blanked
# reviewer_runner before emitting any field (the blank seat IS the refusal's cause), so the rc
# is pinned next to the empty readback.
NOREPL_FIELD="$(REVIEW_LOOP_CONFIG_OVERRIDE="$NOREPL" bash "$SCRIPT" --field reviewer_engine 2>/dev/null)"; rc=$?
assert_eq "3" "$rc" "the resolver refuses the config whose reviewer seat deny blanked (blank reviewer_runner)"
assert_eq "" "$NOREPL_FIELD" "reviewer_engine is truly empty: --field reviewer_engine prints nothing"
assert_not_contains "$(grep '^- reviewer_engine:' "$TEST_TMP/cn-only-glm.eff")" "gemini-helium-high" "no whole-table fallback fills the seat"
# The --field readback above can pass even if the seat kept GLM, because the resolver exits 3 on
# the blank reviewer_runner before printing any field. Pin the effective config line itself.
assert_eq "- reviewer_engine:" "$(grep '^- reviewer_engine:' "$TEST_TMP/cn-only-glm.eff" | sed 's/[[:space:]]*$//')" "the effective config line itself is blank after the colon"
assert_eq "- reviewer_runner:" "$(grep '^- reviewer_runner:' "$TEST_TMP/cn-only-glm.eff" | sed 's/[[:space:]]*$//')" "the effective config reviewer_runner line is blank after the colon too"
assert_contains "$(grep '^- cn_models:' "$TEST_TMP/cn-only-glm.eff")" "- cn_models: deny" "effective config spells cn_models: deny"

finalize_test
