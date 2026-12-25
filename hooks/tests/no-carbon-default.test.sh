#!/usr/bin/env bash
# no-carbon-default (Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ) — the operator forbade
# gemini-4-carbon-* as a built-in default. With NO model spelled and NO project
# config, the four default entry points must compute neon, never carbon:
#   1. project-config-template/review-loop-config.md  — the roster qc_panel agy seat
#   2. scripts/dispatch-research.sh                   — the carbon seat name
#   3. scripts/dispatch-panel.js                      — RUNNER_ALIASES/MODEL_ALIASES carbon
#   4. scripts/resolve-review-loop.sh                 — the gemini-flash alias
# No real engine is touched: the resolver is pure config resolution, the research
# seat table is extracted from the script and executed, and the panel alias is
# computed by the module's own resolveSeat (the stub-free, model-alias path).
. "$(dirname "$0")/lib.sh"

unset REVIEW_LOOP_CONFIG_OVERRIDE ENGINE_CAPABILITY_FILE ENGINE_SCORECARD_DIR AUTOPILOT_QUALIFICATION_OVERRIDE
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"

jget() {
  node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=d[process.argv[1]];process.stdout.write(v===undefined?"":(typeof v==="string"?v:JSON.stringify(v)));' "$1"
}

# --- 1. roster template: the qc_panel agy seat is neon, the family check passes ---
ROSTER_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$REPO_ROOT/project-config-template/review-loop-config.md" bash "$REPO_ROOT/scripts/resolve-review-loop.sh" 2>/dev/null)"
RC=$?
assert_eq "$RC" "0" "roster template resolves (panel family check passes with the neon seat)"
QC_PANEL="$(printf '%s' "$ROSTER_JSON" | jget qc_panel)"
assert_contains "$QC_PANEL" "gemini-4-neon-high" "roster qc_panel agy seat is neon-high"
assert_not_contains "$QC_PANEL" "gemini-4-carbon" "roster qc_panel carries no carbon seat"

# --- 2. dispatch-research.sh: the carbon seat name computes neon / google ---------
RESEARCH_SEAT="$(bash -c '. "$(dirname "$0")/lib/agy-model-alias.sh"; eval "$(sed -n "/^resolve_seat()/,/^}/p" "$0")"; resolve_seat carbon' "$REPO_ROOT/scripts/dispatch-research.sh")"
assert_eq "$RESEARCH_SEAT" "agy|gemini-4-neon-high|google" \
  "research carbon seat resolves to agy neon-high, family google"

# --- 3. dispatch-panel.js: the carbon seat alias computes neon ---------------------
PROMPT="$TEST_TMP/clean-prompt.txt"
printf 'Compare two lock strategies.\n' > "$PROMPT"
PANEL_SEAT="$(node -e '
const { resolveSeat } = require(process.argv[1]);
const r = resolveSeat({ runner: "agy", model: "carbon", endpoint: "", effort: "" }, process.argv[2]);
process.stdout.write(JSON.stringify({ allowed: r.allowed, runner: r.runner, model: r.model, reason: r.reason || "" }));
' "$REPO_ROOT/scripts/dispatch-panel.js" "$PROMPT")"
assert_eq "$(printf '%s' "$PANEL_SEAT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.model)')" \
  "gemini-4-neon-high" "panel carbon seat alias resolves to neon-high"
assert_eq "$(printf '%s' "$PANEL_SEAT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(String(d.allowed))')" \
  "true" "panel carbon seat is allowed (known agy model)"
assert_not_contains "$PANEL_SEAT" "gemini-4-carbon" "panel carbon seat carries no carbon model"

# --- 4. resolve-review-loop.sh: the gemini-flash alias (no model spelled) ---------
ALIAS_CFG="$TEST_TMP/no-carbon-alias.md"
cat > "$ALIAS_CFG" <<'EOF'
- override: reviewer | until 2099-01-01 | agy default alias, no model spelled
- reviewer_engine: gemini-flash
- reviewer_runner: agy
- reviewer_effort: high
- consult_dispatch: off
- discuss_dispatch: off
EOF
ALIAS_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ALIAS_CFG" bash "$REPO_ROOT/scripts/resolve-review-loop.sh" 2>/dev/null)"
ALIAS_RC=$?
assert_eq "$ALIAS_RC" "0" "alias-only reviewer config resolves"
assert_eq "$(printf '%s' "$ALIAS_OUT" | jget reviewer_engine)" "gemini-4-neon-high" \
  "resolver gemini-flash alias computes neon-high"
assert_not_contains "$ALIAS_OUT" "gemini-4-carbon" "resolved output carries no carbon model"

finalize_test
