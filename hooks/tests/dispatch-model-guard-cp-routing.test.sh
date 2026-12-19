#!/usr/bin/env bash
export AUTOPILOT_GATE_ASSUME_BLOCK=1
# CP route advisory on dispatch-model-guard: the kept advise() path emits a Route-Fallback
# line when the chain head is down; the CP Escalation deny was deleted (lane h07).
. "$(dirname "$0")/lib.sh"

export AUTOPILOT_ROUTE_PROBE_STUB='{"glm":false,"local":false,"sonnet":true,"astra":true,"neon":false}'
export AUTOPILOT_MECHANICAL_REROUTE=off
export AUTOPILOT_FLEET_TASK=01M8ZKCC8N7AQ1VN187VVPXC7K
export AUTOPILOT_PARENT_RUN_ID=cp-routing-test

# The fixtures use Role probe (an allowed read-only role): claude-worker-agent-block
# denies Role worker before applyCpRoute runs, and that gate is not what these cases
# measure — the route probe stub and the advise() line are.

# Fallback advisory: implementation chain, local down.
IMPL='Engine: glm
Role: probe
Type: implementation
Do the closed edit.'
PAYLOAD=$(node -e 'const prompt=process.argv[1]; process.stdout.write(JSON.stringify({tool_name:"Agent",hook_event_name:"PreToolUse",cwd:process.argv[2],tool_input:{model:"glm",subagent_type:"general-purpose",prompt}}))' "$IMPL" "$TEST_TMP")
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "fallback-exit"
assert_contains "$__RUN_STDERR" "Route-Fallback: glm unavailable; using sonnet" "fallback-line"
assert_not_contains "$__RUN_STDOUT" "permissionDecision" "fallback-not-denied"

export AUTOPILOT_ROUTE_PROBE_STUB='{"glm":true,"local":true,"sonnet":true,"astra":true,"neon":true}'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "local-up-exit"
assert_not_contains "$__RUN_STDERR" "Route-Fallback:" "local-up-no-line"

# Probe failure does not deny.
export AUTOPILOT_ROUTE_PROBE_STUB='error'
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "probe-error-exit"
assert_contains "$__RUN_STDERR" "fail-open" "probe-error-logged"
assert_not_contains "$__RUN_STDOUT" "permissionDecision" "probe-error-not-denied"

finalize_test