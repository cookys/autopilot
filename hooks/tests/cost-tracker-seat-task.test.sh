#!/usr/bin/env bash
# cost-tracker.js — a top-level seat session (no AUTOPILOT_FLEET_TASK from a dispatch rail) still attributes spend to a
# task: fleet_task = the seat's own open task with the latest progress, from `fleet tasks --mine --json`, cached 120 s per
# session. Env wins; another seat's task, a closed task, or an unreadable fleet gives null (never guessed).
# RED on the base: fleet_task was null for every top-level seat row (hangar read-back: member/fleet_task/lane all null).
. "$(dirname "$0")/lib.sh"
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
CFG="$TEST_TMP/cfg"; mkdir -p "$CFG"
export XDG_RUNTIME_DIR="$(mktemp -d -p /dev/shm autopilot-test-xdg-XXXXXX)"; chmod 700 "$XDG_RUNTIME_DIR"; trap 'rm -rf "$XDG_RUNTIME_DIR"; cleanup_test_tmp' EXIT
unset AUTOPILOT_LANE AUTOPILOT_FLEET_TASK AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_PARENT_RUN_ID FLEET_ADDRESS FLEET_MEMBER AUTOPILOT_FLEET_ADDRESS 2>/dev/null || true
LEDGER="$CFG/metrics/costs.jsonl"
TR="$TEST_TMP/transcript.jsonl"
payload() { printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$1" "$TR" "$TEST_TMP"; }
turn() { printf '{"type":"assistant","requestId":"%s","message":{"id":"%s","model":"claude-sonnet-5","usage":{"input_tokens":10,"output_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":5}}}\n' "$1" "$1"; }
last() { tail -n 1 "$LEDGER" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(JSON.stringify([r.member,r.fleet_task]));'; }

T_OLD=01M8AAAAAAAAAAAAAAAAAAAAAA; T_NEW=01M8BBBBBBBBBBBBBBBBBBBBBB; T_OTHER=01M8CCCCCCCCCCCCCCCCCCCCCC; T_DONE=01M8DDDDDDDDDDDDDDDDDDDDDD; T_ENV=01M8EEEEEEEEEEEEEEEEEEEEEE
FLEET="$TEST_TMP/fleet-seat"
cat > "$FLEET" <<STUB
#!/bin/sh
if [ "\$1" = whoami ]; then echo "ns/cour/seat--claude@s"; exit 0; fi
if [ "\$1" = tasks ]; then
  [ -f "$TEST_TMP/tasks-down" ] && exit 3
  cat <<'JSON'
[{"task_id":"$T_OLD","state":"running","assignee_addr":"ns/cour/seat--claude","last_progress_at":"2026-12-03T10:00:00.000Z"},
 {"task_id":"$T_NEW","state":"waiting","assignee_addr":"ns/cour/seat--claude","last_progress_at":"2026-12-03T12:00:00.000Z"},
 {"task_id":"$T_OTHER","state":"running","assignee_addr":"ns/cour/other--claude","last_progress_at":"2026-12-03T13:00:00.000Z"},
 {"task_id":"$T_DONE","state":"result_reported","assignee_addr":"ns/cour/seat--claude","last_progress_at":"2026-12-03T14:00:00.000Z"}]
JSON
  exit 0
fi
exit 1
STUB
chmod +x "$FLEET"
run() { CLAUDE_CONFIG_DIR="$CFG" AUTOPILOT_ACCOUNT=pool-test FLEET_BIN="$FLEET" "$@"; }

turn a1 > "$TR"
run run_hook cost-tracker.js "$(payload seat-1)"
eq "[\"ns/cour/seat--claude\",\"$T_NEW\"]" "$(last)" "top-level seat: member from whoami, fleet_task = own open task with latest progress"

turn a2 >> "$TR"; : > "$TEST_TMP/tasks-down"
run run_hook cost-tracker.js "$(payload seat-1)"
eq "[\"ns/cour/seat--claude\",\"$T_NEW\"]" "$(last)" "cached answer used when fleet no longer answers"

turn a3 > "$TR"
run run_hook cost-tracker.js "$(payload seat-2)"
eq "[\"ns/cour/seat--claude\",null]" "$(last)" "unreadable fleet and no cache: fleet_task null, not guessed"
rm -f "$TEST_TMP/tasks-down"

turn a4 >> "$TR"
AUTOPILOT_FLEET_TASK=$T_ENV run run_hook cost-tracker.js "$(payload seat-3)"
eq "[\"ns/cour/seat--claude\",\"$T_ENV\"]" "$(last)" "AUTOPILOT_FLEET_TASK from a dispatch rail wins over the seat lookup"
finalize_test
