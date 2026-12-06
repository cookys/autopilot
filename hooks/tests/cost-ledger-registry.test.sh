#!/usr/bin/env bash
# cost-tracker.js registers its ledger in the per-OS-user list; the cost.turn reader merges every listed ledger
# (no env), counting a row present in two ledgers once.
. "$(dirname "$0")/lib.sh"

TR="$TEST_TMP/transcript.jsonl"
A="$TEST_TMP/acct-a"; B="$TEST_TMP/acct-b"; mkdir -p "$A" "$B"
LIST="$HOOK_HOME/.local/state/autopilot/cost-ledgers.list"
payload() { printf '{"session_id":"%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$1" "$TR" "$TEST_TMP"; }
turn() { printf '{"type":"assistant","requestId":"%s","message":{"id":"%s","model":"claude-sonnet-5","usage":{"input_tokens":10,"output_tokens":7}}}\n' "$1" "$1"; }

turn t1 > "$TR"
CLAUDE_CONFIG_DIR="$A" run_hook cost-tracker.js "$(payload sess-a)"
turn t2 > "$TR"
CLAUDE_CONFIG_DIR="$B" run_hook cost-tracker.js "$(payload sess-b)"
turn t3 >> "$TR"
CLAUDE_CONFIG_DIR="$B" run_hook cost-tracker.js "$(payload sess-b)"
assert_eq 2 "$(wc -l < "$LIST")" "two accounts registered, a rerun does not duplicate"
# a row present in both ledgers (same bytes)
head -n 1 "$A/metrics/costs.jsonl" >> "$B/metrics/costs.jsonl"
EXPECT=$(( $(wc -l < "$A/metrics/costs.jsonl") + $(wc -l < "$B/metrics/costs.jsonl") - 1 ))

N=$(HOME="$HOOK_HOME" node -e '
const { read } = require(process.argv[1] + "/src/status/events/sources/cost.js");
const env = { ...process.env }; delete env.AUTOPILOT_COST_LEDGERS; delete env.XDG_STATE_HOME; delete env.CLAUDE_CONFIG_DIR;
const r = read({ project: { all: true }, env, home: process.env.HOME }, {});
process.stdout.write(String(r.events.length));' "$REPO_ROOT")
assert_eq "$EXPECT" "$N" "reader without env sees both ledgers, the shared row once"
finalize_test
