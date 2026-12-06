#!/usr/bin/env bash
# cost-tracker.js — infra-style seat: separate CLAUDE_CONFIG_DIR, no XDG_RUNTIME_DIR, no .claude.json. Rows are still written,
# carry member (FLEET_SEAT env wins with zero `fleet` calls; else whoami, cached in the metrics dir so the second Stop does not
# spawn fleet again) and fleet_task (rail env, else the seat's own open task).
# RED on the base: FLEET_SEAT was ignored and, with no private runtime dir, whoami ran on every Stop (member null when it timed out).
. "$(dirname "$0")/lib.sh"
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
CFG="$TEST_TMP/infra-cfg"; mkdir -p "$CFG"
trap cleanup_test_tmp EXIT
unset XDG_RUNTIME_DIR AUTOPILOT_LANE AUTOPILOT_FLEET_TASK AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_PARENT_RUN_ID FLEET_ADDRESS FLEET_MEMBER AUTOPILOT_FLEET_ADDRESS FLEET_SEAT 2>/dev/null || true
LEDGER="$CFG/metrics/costs.jsonl"; TR="$TEST_TMP/transcript.jsonl"; CALLS="$TEST_TMP/calls"; : > "$CALLS"
T1=01M8AAAAAAAAAAAAAAAAAAAAAA; T2=01M8BBBBBBBBBBBBBBBBBBBBBB
FLEET="$TEST_TMP/fleet-seat"
cat > "$FLEET" <<STUB
#!/bin/sh
echo "\$1" >> "$CALLS"
if [ "\$1" = whoami ]; then echo "ns/cour/infra--claude@s"; exit 0; fi
if [ "\$1" = tasks ]; then echo '[{"task_id":"$T1","state":"running","assignee_addr":"ns/cour/infra--claude","last_progress_at":"2026-12-03T10:00:00.000Z"},{"task_id":"$T2","state":"running","assignee_addr":"ns/cour/envseat--claude","last_progress_at":"2026-12-03T10:00:00.000Z"}]'; exit 0; fi
exit 1
STUB
chmod +x "$FLEET"
payload() { printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$1" "$TR" "$TEST_TMP"; }
turn() { printf '{"type":"assistant","requestId":"%s","message":{"id":"%s","model":"claude-sonnet-5","usage":{"input_tokens":10,"output_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":5}}}\n' "$1" "$1"; }
last() { tail -n 1 "$LEDGER" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(JSON.stringify([r.member,r.fleet_task]));'; }
run() { CLAUDE_CONFIG_DIR="$CFG" AUTOPILOT_ACCOUNT=infra FLEET_BIN="$FLEET" "$@"; }

turn a1 > "$TR"
FLEET_SEAT=ns/cour/envseat--claude run run_hook cost-tracker.js "$(payload s-env)"
eq '["ns/cour/envseat--claude","'$T2'"]' "$(last)" "FLEET_SEAT env gives member; fleet_task from the seat's task list"

turn a2 > "$TR"; : > "$CALLS"
run run_hook cost-tracker.js "$(payload s-who)"
eq '["ns/cour/infra--claude","'$T1'"]' "$(last)" "no env: member from whoami on an infra seat with no XDG dir"
turn a3 >> "$TR"; : > "$CALLS"
run run_hook cost-tracker.js "$(payload s-who)"
eq '["ns/cour/infra--claude","'$T1'"]' "$(last)" "second Stop still attributed"
eq "0" "$(grep -c . "$CALLS")" "second Stop spawned no fleet call (member and task cached in the metrics dir)"
finalize_test
