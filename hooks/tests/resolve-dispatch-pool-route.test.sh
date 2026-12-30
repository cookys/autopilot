#!/usr/bin/env bash
# Pool-aware mechanical routing (fleet 01M883AEHTJWZH95JSY1MSKEFX): on a seat of the
# singularaion account pool the mechanical roles (hands, fast-worker, test-runner) resolve to a
# non-Claude engine (agy, codex A, codex B); judgment roles stay Claude; private lanes never
# resolve to kimi or another Chinese-model engine; the switch OFF restores the old output exactly.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/resolve-dispatch.sh"
NOCFG="/dev/null/nonexistent"

# run_pool <env assignments...> bash ...   (sandbox env; never the real config)
run_pool() {
  env -u AUTOPILOT_ACCOUNT -u CLAUDE_CONFIG_DIR -u AUTOPILOT_LANE -u AUTOPILOT_POOL_MECH_ROUTE \
    -u AUTOPILOT_MECH_ROUTE_EXCLUDE -u AUTOPILOT_POOL_MECH_ROUTE_CONFIG -u AUTOPILOT_CLAUDE_LOAD_THRESHOLD -u AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D \
    AUTOPILOT_QUOTA_JSON_FILE="$TEST_TMP/no-quota.json" AUTOPILOT_CONFIG_FILE="$TEST_TMP/no-config.json" \
    MODEL_ROUTING_CONFIG_OVERRIDE="${OVERRIDE_FILE:-$NOCFG}" \
    "$@" 2>&1
}

BASE_HANDS="$(run_pool bash "$SCRIPT" --role hands)"
BASE_FW="$(run_pool bash "$SCRIPT" --role fast-worker)"
BASE_TR="$(run_pool bash "$SCRIPT" --role test-runner)"

# (a) singularaion mechanical roles -> agy / codex
for role in hands fast-worker test-runner; do
  OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion bash "$SCRIPT" --role "$role")"
  assert_contains "$OUT" '"engine":"agy"'        "(a) singularaion $role -> agy"
  assert_contains "$OUT" '"source":"pool-route"' "(a) singularaion $role source pool-route"
  assert_not_contains "$OUT" '"model":"haiku"'   "(a) $role not Claude haiku"
  assert_not_contains "$OUT" '"model":"sonnet"'  "(a) $role not Claude sonnet"
done
OUT="$(run_pool CLAUDE_CONFIG_DIR=/x/.claude-profiles/singularaion bash "$SCRIPT" --role hands)"
assert_contains "$OUT" '"engine":"agy"'          "(a) pool detected from CLAUDE_CONFIG_DIR profile"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion AUTOPILOT_MECH_ROUTE_EXCLUDE=agy bash "$SCRIPT" --role hands)"
assert_contains "$OUT" '"pool":"codex A"'        "(a) exclude agy -> codex A"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion "AUTOPILOT_MECH_ROUTE_EXCLUDE=agy,codex A" bash "$SCRIPT" --role hands)"
assert_contains "$OUT" '"pool":"codex B"'        "(a) exclude agy,codex A -> codex B"

# (b) judgment roles stay Claude on singularaion; other pools unchanged
for role in reviewer planner debugger deep-reasoner implementer; do
  BASE="$(run_pool bash "$SCRIPT" --role "$role")"
  OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion bash "$SCRIPT" --role "$role")"
  assert_eq "$BASE" "$OUT" "(b) singularaion $role unchanged (Claude)"
done
OUT="$(run_pool AUTOPILOT_ACCOUNT=stranity bash "$SCRIPT" --role hands)"
assert_eq "$BASE_HANDS" "$OUT"                   "(b) other pool: hands unchanged"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion bash "$SCRIPT" --role implementer --tree)"
assert_not_contains "$OUT" 'pool-route'          "(b) --tree table never pool-routed"

# (c) private lane never resolves to kimi / Chinese-model engines
for lane in private-demo private-demo-2; do
  OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion AUTOPILOT_LANE=$lane bash "$SCRIPT" --role hands)"
  case "$OUT" in *'"engine":"agy"'*|*'"engine":"codex"'*) ok=1;; *) ok=0;; esac
  assert_eq "1" "$ok"                            "(c) private lane $lane mechanical -> codex/agy"
  assert_not_contains "$OUT" "kimi"              "(c) private lane $lane no kimi"
done
OVERRIDE_FILE="$TEST_TMP/cn-override.md"
cat > "$OVERRIDE_FILE" <<'CFG'
| Role | Model | Mode |
|------|-------|------|
| hands | kimi-code/k3 | default |
| fast-worker | glm-5.3 | default |
CFG
OUT="$(run_pool AUTOPILOT_LANE=private-demo bash "$SCRIPT" --role hands)"
assert_not_contains "$OUT" "kimi"                "(c) private lane: override row naming kimi is refused"
OUT="$(run_pool AUTOPILOT_LANE=private-demo bash "$SCRIPT" --role fast-worker)"
assert_not_contains "$OUT" "glm"                 "(c) private lane: override row naming glm is refused"
OUT="$(run_pool AUTOPILOT_LANE=autopilot bash "$SCRIPT" --role hands)"
assert_contains "$OUT" "kimi-code/k3"            "(c) non-private lane keeps the override row"
unset OVERRIDE_FILE

# (d) switch OFF restores current behaviour exactly
for role in hands fast-worker test-runner; do
  OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion AUTOPILOT_POOL_MECH_ROUTE=0 bash "$SCRIPT" --role "$role")"
  case "$role" in hands) B="$BASE_HANDS";; fast-worker) B="$BASE_FW";; *) B="$BASE_TR";; esac
  assert_eq "$B" "$OUT"                          "(d) switch off: $role identical to unrouted output"
done
echo '{"enabled":false}' > "$TEST_TMP/off.json"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/off.json" bash "$SCRIPT" --role hands)"
assert_eq "$BASE_HANDS" "$OUT"                   "(d) config enabled:false: identical to unrouted output"

# (e) the routed output still passes through the data-class gate (finish_ok); transcript is Claude only
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion bash "$SCRIPT" --role hands --data-class transcript)"; EC=$?
assert_eq "3" "$EC"                              "(e) routed non-Claude + transcript: gate refuses (exit 3)"
assert_contains "$OUT" "only Claude allowed"     "(e) routed transcript refusal says only Claude"
assert_not_contains "$OUT" '"engine"'            "(e) refused routed output prints no JSON"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion bash "$SCRIPT" --role planner --data-class transcript)"; EC=$?
assert_eq "0" "$EC"                              "(e) Claude + transcript: exit 0"
assert_contains "$OUT" '"model":"sonnet"'        "(e) Claude transcript still resolves"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion bash "$SCRIPT" --role hands --data-class bogus)"; EC=$?
assert_eq "3" "$EC"                              "(e) routed + unknown data class: refused exit 3"
assert_not_contains "$OUT" '"engine"'            "(e) refused routed output prints no JSON"
cat > "$TEST_TMP/cn-route.json" <<'CFG'
{"enabled":true,"pools":["singularaion"],"roles":["hands"],"engines":[{"engine":"kimi","pool":"kimi","runner":"kimi","model":"kimi-code/k3"}],"private_allowed_engines":["codex","agy","claude"],"private_barred_model_pattern":"kimi"}
CFG
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/cn-route.json" bash "$SCRIPT" --role hands --data-class transcript)"; EC=$?
assert_eq "3" "$EC"                              "(e) routed Chinese-model engine + transcript: gate refuses (exit 3)"
OUT="$(run_pool AUTOPILOT_ACCOUNT=singularaion AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/cn-route.json" bash "$SCRIPT" --role hands)"; EC=$?
assert_eq "0" "$EC"                              "(e) same config without data class: not gated"

# load route (any pool; Claude 5H usage over threshold -> grok first)
mk() { # mk <file> <pool> <five_hour_pct|null> ...  -> one claude seat row per (pool,pct) pair + a null seat
  local f="$1"; shift
  local rows="" sep=""
  while [[ $# -ge 2 ]]; do
    rows+="$sep{\"kind\":\"seat\",\"harness\":\"claude\",\"pool\":\"$1\",\"five_hour_pct\":$2}"; sep=","; shift 2
  done
  echo "[$rows,{\"kind\":\"harness\",\"harness\":\"agy\",\"pool\":\"gemini\",\"windows\":[{\"kind\":\"five_hour\",\"used_pct\":99}]}]" > "$f"
}

TEST_TMP="$TEST_TMP" node -e 'const fs=require("fs");const p="scripts/lib/routing-table.json";const j=JSON.parse(fs.readFileSync(p,"utf8"));j.pool_mech_route.load_route.enabled=true;fs.writeFileSync(process.env.TEST_TMP+"/routing-load-enabled.json",JSON.stringify(j.pool_mech_route,null,2))'
HIGH="$TEST_TMP/high.json";  mk "$HIGH" poola 85 poolb 10
LOW="$TEST_TMP/low.json";    mk "$LOW" poola 40 poolb 10
NULLS="$TEST_TMP/null.json"; mk "$NULLS" poola null poolb null
EDGE="$TEST_TMP/edge.json";  mk "$EDGE" poola 70
echo 'not json' > "$TEST_TMP/bad.json"

# (a) high -> grok for both roles; output carries engine/runner
for role in implementer fast-worker; do
  OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role "$role")"
  assert_contains "$OUT" '"engine":"grok"'         "(a) high usage: $role -> grok"
  assert_contains "$OUT" '"source":"load-route"'   "(a) high usage: $role source load-route"
  assert_not_contains "$OUT" '"model":"sonnet"'    "(a) high usage: $role not sonnet"
done

# (b) low / exactly at threshold / null / unreadable -> table default
# implementer default is grok-4.7 (source default, no load-route engine). fast-worker stays sonnet.
BASE="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" bash "$SCRIPT" --role implementer)"
assert_contains "$BASE" '"model":"grok-4.7"'       "(b) baseline implementer is grok-4.7"
assert_contains "$BASE" '"source":"default"'       "(b) baseline implementer is the table default"
assert_not_contains "$BASE" '"engine"'             "(b) baseline implementer is not load-routed"
for f in "$LOW" "$EDGE" "$NULLS" "$TEST_TMP/bad.json" "$TEST_TMP/missing.json"; do
  OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$f" bash "$SCRIPT" --role implementer)"; EC=$?
  assert_eq "0" "$EC"                              "(b) $(basename "$f") implementer exit 0"
  assert_contains "$OUT" '"model":"grok-4.7"'      "(b) $(basename "$f") implementer stays grok-4.7"
  assert_contains "$OUT" '"source":"default"'      "(b) $(basename "$f") implementer source default"
  assert_not_contains "$OUT" '"engine"'            "(b) $(basename "$f") implementer not load-routed"
  OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$f" bash "$SCRIPT" --role fast-worker)"; EC=$?
  assert_eq "0" "$EC"                              "(b) $(basename "$f") fast-worker exit 0"
  assert_contains "$OUT" '"model":"sonnet"'        "(b) $(basename "$f") fast-worker stays sonnet"
done
# fleet absent from PATH and no fixture -> sonnet, no hang
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola PATH=/usr/bin:/bin AUTOPILOT_QUOTA_JSON_FILE= bash "$SCRIPT" --role implementer)"; EC=$?
assert_eq "0" "$EC"                                "(b) fleet unavailable: exit 0"

# (c) threshold is configurable (env, config file); roles outside the list never routed
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$LOW" AUTOPILOT_CLAUDE_LOAD_THRESHOLD=30 bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"grok"'           "(c) env threshold 30 + usage 40 -> grok"
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" AUTOPILOT_CLAUDE_LOAD_THRESHOLD=90 bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(c) env threshold 90 + usage 85 -> table default grok-4.7"
assert_contains "$OUT" '"source":"default"'        "(c) env threshold 90 + usage 85 -> not load-routed"
assert_not_contains "$OUT" '"engine"'              "(c) env threshold 90 + usage 85 -> no engine field"
for role in reviewer planner researcher; do
  B="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" bash "$SCRIPT" --role "$role")"
  OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role "$role")"
  assert_eq "$B" "$OUT"                            "(c) high usage: $role unchanged"
done
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer --tree)"
assert_not_contains "$OUT" 'load-route'            "(c) --tree table never load-routed"

# (d) own pool scopes the reading; exclude falls to the next engine; switch off restores sonnet
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poolc AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(d) own pool absent from the rows -> table default grok-4.7"
assert_not_contains "$OUT" '"engine"'              "(d) own pool absent -> not load-routed"
mk "$TEST_TMP/own.json" poolb 20 other 90
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poolb AUTOPILOT_QUOTA_JSON_FILE="$TEST_TMP/own.json" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(d) own pool low (20) beats other pool high (90)"
assert_not_contains "$OUT" '"engine"'              "(d) own pool low -> not load-routed"
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_MECH_ROUTE_EXCLUDE=grok AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"agy"'            "(d) exclude grok -> agy"
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_POOL_MECH_ROUTE=0 AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer)"
assert_eq "$BASE" "$OUT"                           "(d) switch off: identical to unrouted output"

# (e) explicit project override row beats the load route
OVERRIDE_FILE="$TEST_TMP/override.md"
cat > "$OVERRIDE_FILE" <<'CFG'
| Role | Model | Mode |
|------|-------|------|
| implementer | haiku | default |
CFG
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"source":"project"'        "(e) project row still wins under high usage"
assert_contains "$OUT" '"model":"haiku"'           "(e) project row model kept"
unset OVERRIDE_FILE

# (f) data-class gate still applies to the routed engine; transcript is Claude only
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer --data-class transcript)"; EC=$?
assert_eq "3" "$EC"                                "(f) routed grok + transcript (non-Claude): exit 3"
assert_contains "$OUT" "only Claude allowed"      "(f) grok transcript refusal says only Claude"
assert_not_contains "$OUT" '"engine"'             "(f) refused routed output prints no JSON"
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role implementer --data-class bogus)"; EC=$?
assert_eq "3" "$EC"                                "(f) routed + unknown data class: exit 3"
assert_not_contains "$OUT" '"engine"'              "(f) refused routed output prints no JSON"

# pool-scoped reading (PM ruling): own pool 5H, else own pool 7D (threshold 80), newest seat wins
mk2() { # mk2 <file> <pool> <five|null> <seven|null> <written_at_ms|null> ... (quads)
  local f="$1"; shift
  local rows="" sep=""
  while [[ $# -ge 4 ]]; do
    rows+="$sep{\"kind\":\"seat\",\"harness\":\"claude\",\"pool\":\"$1\",\"five_hour_pct\":$2,\"seven_day_pct\":$3,\"quota_written_at_ms\":$4}"; sep=","; shift 4
  done
  echo "[$rows]" > "$f"
}
P="$TEST_TMP/p.json"
mk2 "$P" own 85 null 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"grok"'           "(g1) own pool 5H high -> grok"
mk2 "$P" own 20 null 1000 other 95 95 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(g2) own 5H low, other pool high -> table default (other pools unused)"
assert_not_contains "$OUT" '"engine"'              "(g2) not load-routed"
mk2 "$P" own null 85 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"grok"'           "(g3) own pool only 7D 85 -> grok"
mk2 "$P" own null 75 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(g3) own pool only 7D 75 -> table default"
assert_not_contains "$OUT" '"engine"'              "(g3) 7D 75 not load-routed"
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_CLAUDE_LOAD_THRESHOLD_7D=70 AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"grok"'           "(g3) env 7D threshold 70 + 7D 75 -> grok"
mk2 "$P" own 20 95 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(g4) 5H low + 7D high -> 5H rules, table default"
assert_not_contains "$OUT" '"engine"'              "(g4) not load-routed"
mk2 "$P" own null null 1000 other 90 90 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(g5) own pool no numbers -> table default"
assert_not_contains "$OUT" '"engine"'              "(g5) not load-routed"
mk2 "$P" own 90 null 1000 own 30 null 2000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(g6) newest seat (30) wins over older higher (90) -> table default"
assert_not_contains "$OUT" '"engine"'              "(g6) not load-routed"
mk2 "$P" own 30 null 1000 own 90 null 2000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"grok"'           "(g6) newest seat (90) wins -> grok"
mk2 "$P" own 90 null 1000 own 30 null 1000
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_ACCOUNT=own AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"engine":"grok"'           "(g6) same time -> larger value -> grok"
OUT="$(run_pool AUTOPILOT_POOL_MECH_ROUTE_CONFIG="$TEST_TMP/routing-load-enabled.json" AUTOPILOT_QUOTA_JSON_FILE="$P" bash "$SCRIPT" --role implementer)"
assert_contains "$OUT" '"model":"grok-4.7"'        "(g7) own pool name unknown -> unreadable, table default"
assert_not_contains "$OUT" '"engine"'              "(g7) not load-routed"



# (h) default (enabled:false) does not load-route even at high usage
OUT="$(run_pool AUTOPILOT_ACCOUNT=poola AUTOPILOT_QUOTA_JSON_FILE="$HIGH" bash "$SCRIPT" --role fast-worker)"
assert_not_contains "$OUT" 'load-route'        "(h) default disabled: high usage not load-routed"
assert_contains "$OUT" '"source":"default"'  "(h) default disabled: source default"
finalize_test
