#!/usr/bin/env bash
# Test for the lanes map of scripts/lib/routing-table.json, scripts/lib/data-class-policy.js (check-lane),
# and lane data-class gates in dispatch-model-guard.js & subagent-budget.js.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
POLICY_JS="$REPO_ROOT/scripts/lib/data-class-policy.js"
. "$REPO_ROOT/hooks/tests/lib.sh"
export AUTOPILOT_DATA_CLASS_LANE_MODE=enforce

# 1. 308 + agy -> exit 3 (refused)
set +e
ERR_OUT="$(node "$POLICY_JS" check-lane --lane 308 --engine kimi 2>&1)"
RC=$?
set -e
assert_eq 3 "$RC" "308-kimi-refused"
assert_contains "$ERR_OUT" "private lane" "308-kimi-reason"

# 2. 308 + sonnet -> exit 0 (allowed)
set +e
ERR_OUT="$(node "$POLICY_JS" check-lane --lane 308 --engine sonnet 2>&1)"
RC=$?
set -e
assert_eq 0 "$RC" "308-sonnet-allowed"

# 3. unregistered lane + agy -> exit 3 (fail-closed as private)
set +e
ERR_OUT="$(node "$POLICY_JS" check-lane --lane unknown-lane-xyz --engine glm-zai 2>&1)"
RC=$?
set -e
assert_eq 3 "$RC" "unregistered-lane-refused"

# 4. three -glm lanes + local glm-5.3-flash -> exit 0 (allowed)
for L in autopilot-glm codeforge-glm fleet-glm; do
  set +e
  ERR_OUT="$(node "$POLICY_JS" check-lane --lane "$L" --engine glm-5.3-flash 2>&1)"
  RC=$?
  set -e
  assert_eq 0 "$RC" "${L}-local-glm-allowed"
done

# 4b. public lanes may use cloud glm/kimi (operator 2026-11-25); transcript tasks keep the allowlist
for L in autopilot-glm fleet-glm fleet-glm2 glm-canary2 codeforge-glm; do
  set +e; node "$POLICY_JS" check-lane --lane "$L" --engine glm-5.4 >/dev/null 2>&1; RC=$?; set -e
  assert_eq 0 "$RC" "${L}-cloud-glm-allowed"
done
set +e; node "$POLICY_JS" check-lane --lane autopilot --engine kimi >/dev/null 2>&1; RC=$?; set -e
assert_eq 0 "$RC" "public-kimi-allowed"
set +e; node "$POLICY_JS" check-lane --lane autopilot-glm --engine glm-5.4 --data-class transcript >/dev/null 2>&1; RC=$?; set -e
assert_eq 3 "$RC" "public-glm-transcript-refused"

# 4c. PM probes 01M8QKJEM9: restricted = private + infrastructure lanes
for L in mple2 hangar ops updater mnemos; do
  set +e; node "$POLICY_JS" check-lane --lane "$L" --engine glm-zai >/dev/null 2>&1; RC=$?; set -e
  assert_eq 3 "$RC" "${L}-cloud-glm-refused"
done
set +e; node "$POLICY_JS" check-lane --lane mple2 --engine glm-5.3-flash --endpoint glm_local >/dev/null 2>&1; RC=$?; set -e
assert_eq 0 "$RC" "mple2-local-allowed"
set +e; node "$POLICY_JS" check-lane --lane 308 --engine codex >/dev/null 2>&1; RC=$?; set -e
assert_eq 0 "$RC" "308-codex-allowed"

# 4d. the single-file CHECK_LANE_CMD bundle gives the same verdicts from an empty directory
BUNDLE="$TEST_TMP/check-lane.js"
node "$REPO_ROOT/scripts/build-check-lane-bundle.js" --out "$BUNDLE" >/dev/null
mkdir -p "$TEST_TMP/empty"
for P in "mple2 glm-zai 3" "hangar glm-zai 3" "fleet-glm glm-zai 0" "308 codex 0" "nolane glm-zai 3" "glm-canary2 kimi 0"; do
  set -- $P
  set +e; (cd "$TEST_TMP/empty" && node "$BUNDLE" --lane "$1" --engine "$2" >/dev/null 2>&1); RC=$?; set -e
  assert_eq "$3" "$RC" "bundle-$1-$2"
done

# 5. missing lanes registry -> exit 3 (fail-closed)
set +e
ERR_OUT="$(AUTOPILOT_DATA_CLASS_LANES_PATH="$TEST_TMP/nonexistent-lanes.json" node "$POLICY_JS" check-lane --lane autopilot-glm --engine sonnet 2>&1)"
RC=$?
set -e
assert_eq 3 "$RC" "missing-registry-fail-closed"

# 6. dispatch-model-guard.js overloaded Claude reroute: 308 (private) vs autopilot-glm (internal)
PACE_FILE="$TEST_TMP/pace.v1.json"
NOW_ISO="$(node -e 'process.stdout.write(new Date().toISOString())')"
cat > "$PACE_FILE" <<EOF
{
  "generated_at": "$NOW_ISO",
  "stale": false,
  "rows": [
    { "pool": "claude", "class": "claude", "used_pct": 90, "status": "ALERT_HIGH" },
    { "pool": "agy", "class": "google", "used_pct": 10, "status": "OK" }
  ],
  "burn_more": { "targets_in_order": ["agy"] }
}
EOF

PAYLOAD_308='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: inventory\nLane: 308\nSize: S\nUsed-by: n/a test\nStages: build,review,merged\nFleet-Task: 01M8KJ0AFPG09HC05ESDB3SV25\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_PACE_FILE="$PACE_FILE" run_hook dispatch-model-guard.js "$PAYLOAD_308"
assert_contains "$__RUN_STDOUT" "Claude-only" "dmg-308-claude-only"

PAYLOAD_GLM='{"tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"Engine: sonnet\nRole: inventory\nLane: autopilot-glm\nSize: S\nUsed-by: n/a test\nStages: build,review,merged\nFleet-Task: 01M8KJ0AFPG09HC05ESDB3SV25\nDo work."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
AUTOPILOT_PACE_FILE="$PACE_FILE" run_hook dispatch-model-guard.js "$PAYLOAD_GLM"
assert_contains "$__RUN_STDOUT" "Use agy instead" "dmg-internal-suggests-agy"

echo "ALL_PASS"
