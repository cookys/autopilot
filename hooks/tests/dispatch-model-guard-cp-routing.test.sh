#!/usr/bin/env bash
export AUTOPILOT_GATE_ASSUME_BLOCK=1
# CP escalation on dispatch-model-guard: the same brief without Escalation is denied; with it, allowed.
. "$(dirname "$0")/lib.sh"

export AUTOPILOT_ROUTE_PROBE_STUB='{"glm":true,"local":true,"sonnet":true,"astra":true,"neon":true}'
export AUTOPILOT_MECHANICAL_REROUTE=off
export AUTOPILOT_FLEET_TASK=01M8ZKCC8N7AQ1VN187VVPXC7K
export AUTOPILOT_PARENT_RUN_ID=cp-routing-test

BASE='Engine: astra
Role: reviewer
Type: review
Do the review.'

# Negative control: expensive engine, no Escalation line.
PAYLOAD=$(node -e 'const prompt=process.argv[1]; process.stdout.write(JSON.stringify({tool_name:"Agent",hook_event_name:"PreToolUse",cwd:process.argv[2],tool_input:{model:"astra",subagent_type:"reviewer",prompt}}))' "$BASE" "$TEST_TMP")
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "deny-exit"
assert_contains "$__RUN_STDOUT" "permissionDecision" "deny-decision"
assert_contains "$__RUN_STDOUT" "Escalation: <signal>" "deny-names-the-line"

OK="$BASE
Escalation: permissions gate"
PAYLOAD=$(node -e 'const prompt=process.argv[1]; process.stdout.write(JSON.stringify({tool_name:"Agent",hook_event_name:"PreToolUse",cwd:process.argv[2],tool_input:{model:"astra",subagent_type:"reviewer",prompt}}))' "$OK" "$TEST_TMP")
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "allow-exit"
assert_not_contains "$__RUN_STDOUT" "permissionDecision" "allow-not-denied"

# Negative control: Escalation with no signal on that line, then ordinary text.
EMPTY_ESC="$BASE
Escalation:
Do the review."
PAYLOAD=$(node -e 'const prompt=process.argv[1]; process.stdout.write(JSON.stringify({tool_name:"Agent",hook_event_name:"PreToolUse",cwd:process.argv[2],tool_input:{model:"astra",subagent_type:"reviewer",prompt}}))' "$EMPTY_ESC" "$TEST_TMP")
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "empty-escalation-exit"
assert_contains "$__RUN_STDOUT" "permissionDecision" "empty-escalation-denied"

# Negative control: published label "operations" is ops; astra is above sonnet.
OPS='Engine: astra
Role: worker
Type: operations
Do the patrol.'
PAYLOAD=$(node -e 'const prompt=process.argv[1]; process.stdout.write(JSON.stringify({tool_name:"Agent",hook_event_name:"PreToolUse",cwd:process.argv[2],tool_input:{model:"astra",subagent_type:"general-purpose",prompt}}))' "$OPS" "$TEST_TMP")
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "ops-exit"
assert_contains "$__RUN_STDOUT" "permissionDecision" "ops-above-default-denied"

# Cheaper than the review default (sonnet) passes with no Escalation line.
CHEAP='Engine: haiku
Role: reviewer
Type: review
Do the review.'
PAYLOAD=$(node -e 'const prompt=process.argv[1]; process.stdout.write(JSON.stringify({tool_name:"Agent",hook_event_name:"PreToolUse",cwd:process.argv[2],tool_input:{model:"haiku",subagent_type:"reviewer",prompt}}))' "$CHEAP" "$TEST_TMP")
run_hook dispatch-model-guard.js "$PAYLOAD"
assert_eq 0 "$__RUN_EXIT" "cheap-exit"
assert_not_contains "$__RUN_STDOUT" "Escalation:" "cheap-no-escalation-demand"

# Fallback advisory: implementation chain, local down.
export AUTOPILOT_ROUTE_PROBE_STUB='{"glm":false,"local":false,"sonnet":true,"astra":true,"neon":false}'
IMPL='Engine: glm
Role: worker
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
