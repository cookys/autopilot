#!/usr/bin/env bash
# Header the script prints passes dispatch-model-guard; a copy missing Cost is denied.
. "$(dirname "$0")/lib.sh"

export AUTOPILOT_DISPATCH_ROLE=probe-brief-header
export AUTOPILOT_STATE_DIR="$TEST_TMP/btr-state"
unset AUTOPILOT_FLEET_TASK

SCRIPT="$REPO_ROOT/scripts/dispatch-brief-header.js"
TASK_ID='01M8ZKCC8N7AQ1VN187VVPXC7K'

# Negative: an engine absent from the routing table fails closed and prints no header.
set +e
BAD_OUT="$(node "$SCRIPT" --fleet-task "$TASK_ID" --role worker --lane autopilot --size S --engine not-a-real-engine 2>"$TEST_TMP/bad.err")"
BAD_EC=$?
set -e
assert_eq 1 "$BAD_EC" "unknown engine exits 1"
assert_eq "" "$BAD_OUT" "unknown engine prints no header"
assert_contains "$(cat "$TEST_TMP/bad.err")" "unknown engine" "unknown engine names the failure"

set +e
node "$SCRIPT" --role worker --lane autopilot --size S --engine opus >/dev/null 2>"$TEST_TMP/usage.err"
MISS_EC=$?
set -e
assert_eq 2 "$MISS_EC" "missing --fleet-task exits 2"

HDR="$(node "$SCRIPT" --fleet-task "$TASK_ID" --role worker --lane autopilot --size S --engine opus --model-reason 'hardest judgment only')"
assert_eq 0 "$?" "script prints a header"
assert_contains "$HDR" "Engine: opus" "header Engine line"
assert_contains "$HDR" "Role: worker" "header Role line"
assert_contains "$HDR" "Lane: autopilot" "header Lane line"
assert_contains "$HDR" "Size: S" "header Size line"
assert_contains "$HDR" "Used-by: n/a generated" "header Used-by line"
assert_contains "$HDR" "Model-Reason: hardest judgment only" "header Model-Reason line"
assert_contains "$HDR" "Stages: build,review,merged" "header Stages line"
assert_contains "$HDR" "Fleet-Task: $TASK_ID" "header Fleet-Task line"
HDR_MIN="$(node "$SCRIPT" --fleet-task "$TASK_ID" --role worker --lane autopilot --size S --engine opus)"
assert_contains "$HDR_MIN" "Model-Reason: " "required flags only still print a Model-Reason line"
COST="$(node -e 'process.stdout.write(require(process.argv[1]).costLineFor("opus"))' "$REPO_ROOT/hooks/lib/brief-header-template.js")"
assert_contains "$HDR" "$COST" "header Cost line matches the guard cost table"

# Negative control, shown denied before the intact header is allowed.
DAMAGED="$(printf '%s\n' "$HDR" | grep -v '^Cost:')"
printf '%s\n' "$DAMAGED" >"$TEST_TMP/damaged.txt"
printf '%s\n' "$HDR" >"$TEST_TMP/header.txt"
node -e '
  const fs = require("fs");
  const dir = process.argv[1];
  function payload(name) {
    const prompt = fs.readFileSync(dir + "/" + name + ".txt", "utf8");
    fs.writeFileSync(dir + "/" + name + ".json", JSON.stringify({
      tool_name: "Agent",
      tool_input: { model: "opus", prompt },
      hook_event_name: "PreToolUse",
      cwd: dir,
    }));
  }
  payload("damaged");
  payload("header");
' "$TEST_TMP"

run_hook dispatch-model-guard.js "$(cat "$TEST_TMP/damaged.json")"
assert_eq 0 "$__RUN_EXIT" "damaged-header hook exit"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "header missing Cost is rejected"
assert_contains "$__RUN_STDOUT" "Cost:" "rejection names Cost"

run_hook dispatch-model-guard.js "$(cat "$TEST_TMP/header.json")"
assert_eq 0 "$__RUN_EXIT" "script-header hook exit"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "script header passes the guard"

PAYLOAD='{"tool_name":"Agent","tool_input":{"model":"haiku","prompt":"Do the work with no header lines."},"hook_event_name":"PreToolUse","cwd":"'"$TEST_TMP"'"}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_contains "$__RUN_STDOUT" "scripts/dispatch-brief-header.js" "missing-header denial names the header script"

finalize_test
