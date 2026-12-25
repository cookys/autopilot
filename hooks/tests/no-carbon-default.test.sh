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

# --- 5. fleet runner_defaults drives the panel carbon seat and pace-select's reviewer ------
# A published reviewer default that is NOT the builtin name reaches both call sites
# (renamed only through the fleet rename table). Red on the pre-pool base, where both
# sites spelled gemini-4-neon-high literally. Fake fleet bin + fresh AUTOPILOT_HOME, so
# the feed → cache → builtin chain never inherits another case's pool.
make_feed_case() { # $1 tag, $2 fleet-doc json file
  local dir="$TEST_TMP/pool-$1"
  mkdir -p "$dir/home/.autopilot"
  node -e '
    const fs = require("node:fs");
    const payload = JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1], "utf8")));
    fs.writeFileSync(process.argv[2], JSON.stringify({ entries: [{ name: "fleet.model-pool", payload }] }) + "\n");
  ' "$2" "$dir/feed.json"
  cat > "$dir/fleet" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == feed && "\$2" == show ]]; then
  cat "$dir/feed.json"
  exit 0
fi
echo unexpected >&2
exit 2
EOF
  chmod +x "$dir/fleet"
  AUTOPILOT_FLEET_BIN="$(cd "$dir" && pwd)/fleet"
  AUTOPILOT_HOME="$dir/home/.autopilot"
}

FLEET_DOC="$TEST_TMP/fleet-reviewer-renamed.json"
cat > "$FLEET_DOC" <<'JSON'
{
  "schema": "fleet.model-pool/1",
  "runner_defaults": {
    "agy": {
      "implementer": "gemini-helium-low",
      "reviewer": "gemini-helium-xhigh",
      "default": "gemini-helium-low"
    }
  }
}
JSON
make_feed_case reviewer "$FLEET_DOC"
export AUTOPILOT_FLEET_BIN AUTOPILOT_HOME

PANEL_FLEET_SEAT="$(AUTOPILOT_FLEET_BIN="$AUTOPILOT_FLEET_BIN" AUTOPILOT_HOME="$AUTOPILOT_HOME" node -e '
const { resolveSeat } = require(process.argv[1]);
const r = resolveSeat({ runner: "agy", model: "carbon", endpoint: "", effort: "" }, process.argv[2]);
process.stdout.write(JSON.stringify({ allowed: r.allowed, model: r.model, reason: r.reason || "" }));
' "$REPO_ROOT/scripts/dispatch-panel.js" "$PROMPT")"
assert_eq "$(printf '%s' "$PANEL_FLEET_SEAT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.model)')" \
  "gemini-helium-xhigh" "panel carbon seat follows the fleet reviewer default"
assert_eq "$(printf '%s' "$PANEL_FLEET_SEAT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(String(d.allowed))')" \
  "true" "panel carbon seat stays allowed under the fleet reviewer default"

PACE_FLEET_MODEL="$(AUTOPILOT_FLEET_BIN="$AUTOPILOT_FLEET_BIN" AUTOPILOT_HOME="$AUTOPILOT_HOME" node -e '
const { selectEngine } = require(process.argv[1]);
const pools = require(process.argv[2]);
const roles = require(process.argv[3]).pace;
const pace = { schema: "capacity.pace/1", generated_at: null, rows: [
  { pool: "agy", class: "other", stale: false, used_pct: 10, expected_pct: 80, hours_to_reset: 100 },
] };
const r = selectEngine({ pace, pools, roles, role: "reviewer", checkEndpoint: () => true, env: process.env });
process.stdout.write(String(r.model));
' "$REPO_ROOT/scripts/pace-select.js" "$REPO_ROOT/scripts/lib/noncq-pools.json" "$REPO_ROOT/scripts/lib/routing-table.json")"
assert_eq "$PACE_FLEET_MODEL" "gemini-helium-xhigh" "pace-select reviewer emits the fleet reviewer default"

# --- 6. no fleet settings readable: the builtin defaults -----------------------------------
BUILTIN_DIR="$TEST_TMP/pool-broken"
mkdir -p "$BUILTIN_DIR/home/.autopilot"
printf '#!/usr/bin/env bash\necho courier-missing >&2\nexit 1\n' > "$BUILTIN_DIR/fleet"
chmod +x "$BUILTIN_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$(cd "$BUILTIN_DIR" && pwd)/fleet"
export AUTOPILOT_HOME="$BUILTIN_DIR/home/.autopilot"

PANEL_BUILTIN_SEAT="$(node -e '
const { resolveSeat } = require(process.argv[1]);
const r = resolveSeat({ runner: "agy", model: "carbon", endpoint: "", effort: "" }, process.argv[2]);
process.stdout.write(JSON.stringify({ allowed: r.allowed, model: r.model, reason: r.reason || "" }));
' "$REPO_ROOT/scripts/dispatch-panel.js" "$PROMPT")"
assert_eq "$(printf '%s' "$PANEL_BUILTIN_SEAT" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.model)')" \
  "gemini-4-neon-high" "panel carbon seat falls back to the builtin reviewer default"
PACE_BUILTIN_MODEL="$(node -e '
const { selectEngine } = require(process.argv[1]);
const pools = require(process.argv[2]);
const roles = require(process.argv[3]).pace;
const pace = { schema: "capacity.pace/1", generated_at: null, rows: [
  { pool: "agy", class: "other", stale: false, used_pct: 10, expected_pct: 80, hours_to_reset: 100 },
] };
const r = selectEngine({ pace, pools, roles, role: "reviewer", checkEndpoint: () => true, env: process.env });
process.stdout.write(String(r.model));
' "$REPO_ROOT/scripts/pace-select.js" "$REPO_ROOT/scripts/lib/noncq-pools.json" "$REPO_ROOT/scripts/lib/routing-table.json")"
assert_eq "$PACE_BUILTIN_MODEL" "gemini-4-neon-high" "pace-select reviewer falls back to the builtin reviewer default"

# --- 7. the published agy tables and builtin candidates carry no carbon/argon/hydrogen -----
# Red on the base tables, where routing-table.json and noncq-pools.json still named
# gemini-4-hydrogen-*/gemini-4-carbon-*. `_`-prefixed keys are dated narrative, not tables.
TABLE_SCAN="$(node -e '
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const hit = [];
for (const f of ["scripts/lib/routing-table.json", "scripts/lib/noncq-pools.json"]) {
  const walk = (v) => {
    if (typeof v === "string") {
      if (/gemini-4-(carbon|argon|hydrogen)/.test(v)) hit.push(`${f}: ${v}`);
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k.startsWith("_")) continue;
        walk(x);
      }
    }
  };
  walk(JSON.parse(fs.readFileSync(path.join(root, f), "utf8")));
}
const { cloudModelSet } = require(path.join(root, "scripts/lib/model-pool.js"));
for (const id of cloudModelSet()) {
  if (/carbon|argon|hydrogen/.test(id)) hit.push(`model-pool builtin candidate: ${id}`);
}
process.stdout.write(hit.join(" | "));
' "$REPO_ROOT")"
assert_eq "$TABLE_SCAN" "" "published agy tables and builtin candidates carry no carbon/argon/hydrogen id"

# --- 8. the helium tiers are known agy models in dispatch-panel -----------------------------
PANEL_SRC="$(cat "$REPO_ROOT/scripts/dispatch-panel.js")"
for m in gemini-helium-low gemini-helium-medium gemini-helium-high gemini-helium-xhigh; do
  assert_contains "$PANEL_SRC" "'$m'" "dispatch-panel available list carries $m"
done

finalize_test
