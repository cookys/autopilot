#!/usr/bin/env bash
# [fill] block (fleet task 01M8YECCBY1D3TY3K26JRCZN6H): while a fresh block with fill: lines is in the session
# transcript, lane_dispatch_max and the advisory threshold give way to the number of listed tasks; braked,
# stale, absent or line-less blocks keep the old limits (negative controls).
. "$(dirname "$0")/lib.sh"

FIX="$HOOKS_DIR/tests/lib/subagent-budget-fixture.js"
NOW=1790000000000
export AUTOPILOT_SUBAGENT_BUDGET_NOW_MS=$NOW
export AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK=1
unset AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE AUTOPILOT_AGENT_ACTIVITY
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
REPO="$TEST_TMP/repo"; mkdir -p "$REPO"
git -C "$REPO" init -q 2>/dev/null
PROJ="$TEST_TMP/claude/projects/p"; mkdir -p "$PROJ"
HOOK=subagent-budget.js
mk() { node "$FIX" "$PROJ" "$1" "$NOW" "$2"; }
same_lane() { node -e 'const [n,lane]=process.argv.slice(1);const a=[];for(let i=0;i<+n;i++)a.push({id:`${lane}-${i}`,brief:[`Lane: ${lane}`],turns:1});console.log(JSON.stringify(a))' "$1" "$2"; }
payload() {
  node -e '
    const [sid,prompt,proj,repo]=process.argv.slice(1);
    console.log(JSON.stringify({tool_name:"Agent",session_id:sid,cwd:repo,transcript_path:proj+"/"+sid+".jsonl",tool_input:{prompt:prompt.replace(/\\n/g,"\n"),model:"sonnet"}}));
  ' "$1" "$2" "$PROJ" "$REPO"
}
fire() { run_hook "$HOOK" "$(payload "$@")"; }
expect_deny() { fire "$1" "$2"; assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "$3: denied"; }
expect_allow() { fire "$1" "$2"; assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "$3: not denied"; assert_eq 0 "$__RUN_EXIT" "$3: exit 0"; }
write_agents() {
  node -e '
    const fs = require("fs");
    const path = require("path");
    const { sanitizeSessionId } = require(process.argv[1]);
    const dir = path.join(process.argv[2], "agents", sanitizeSessionId(process.argv[3]));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const rows = JSON.parse(process.argv[4]);
    for (const r of rows) {
      const file = path.join(dir, r.file || (r.agent_id + ".json"));
      fs.writeFileSync(file, JSON.stringify(r.body) + "\n");
      if (r.mtimeMs != null) { const d = new Date(Number(r.mtimeMs)); fs.utimesSync(file, d, d); }
    }
  ' "$REPO_ROOT/scripts/lib/live-state-dir.js" "$AUTOPILOT_LIVE_DIR" "$1" "$2"
}
running_body() { node -e 'const n=+process.argv[1], now=+process.argv[2], extra=process.argv[3]?JSON.parse(process.argv[3]):{}; const iso=new Date(now).toISOString(); const rows=[]; for (let i=0;i<n;i++) rows.push({agent_id:"run-"+i, body:Object.assign({agent_id:"run-"+i, last_tool_at:iso}, extra)}); process.stdout.write(JSON.stringify(rows));' "$1" "$NOW" "${2:-}"; }
# put_block <sid> <age_ms> <text with \n escapes>: append one transcript row carrying the wake brief
put_block() {
  node -e 'const fs=require("fs");const [f,age,now,text]=process.argv.slice(1);fs.appendFileSync(f,JSON.stringify({type:"user",timestamp:new Date(+now-+age).toISOString(),message:{role:"user",content:text.replace(/\\n/g,"\n")}})+"\n")' "$PROJ/$1.jsonl" "$2" "$NOW" "$3"
}
A=01M8YECCBY1D3TY3K26JRCZN6H
B=01M8Y8GKCFXJHMBFXR7V7QAZR3
HDR='[fill] seat=autopilot--claude startable=10 pool_reading=ok five_hour_pct=30'
LINES=""
for i in 01 02 03 04 05 06 07 08 09 10; do LINES="$LINES\nfill: 01M8YECCBY1D3TY3K26JRCZN$i title $i"; done

mk n1 "$(same_lane 8 alpha)"
expect_deny n1 'Engine: sonnet\nLane: alpha\ngo' "no block: old lane_dispatch_max applies"

mk f1 "$(same_lane 8 alpha)"; put_block f1 60000 "wake\n$HDR$LINES"
expect_allow f1 'Engine: sonnet\nLane: alpha\ngo' "fill lines: lane_dispatch_max lifted"
mk f2 "$(same_lane 11 alpha)"; put_block f2 60000 "wake\n$HDR$LINES"
expect_allow f2 'Engine: sonnet\nLane: alpha\ngo' "fill lines: 12th dispatch allowed"

mk b1 "$(same_lane 8 alpha)"; put_block b1 60000 "wake\n[fill] seat=autopilot--claude startable=10 braked=pool_85"
expect_deny b1 'Engine: sonnet\nLane: alpha\ngo' "braked=pool_85: old limit"

mk s1 "$(same_lane 8 alpha)"; put_block s1 3600000 "wake\n$HDR$LINES"
expect_deny s1 'Engine: sonnet\nLane: alpha\ngo' "stale block: old limit"

mk m1 "$(same_lane 8 alpha)"; put_block m1 60000 "wake\n$HDR\nfill: SHORT nope\nfill:"
expect_deny m1 'Engine: sonnet\nLane: alpha\ngo' "malformed lines only: old limit"

mk v1 '[]'; write_agents v1 "$(running_body 3)"; put_block v1 60000 "wake\n[fill] seat=autopilot--claude startable=3 pool_reading=ok five_hour_pct=-\nfill: $A one\nfill: $B two\nfill: 01M8YECCBY1D3TY3K26JRCZN6J three"
fire v1 'Task: x\ngo'
assert_contains "$__RUN_STDOUT" '3 subagents appear running (advisory threshold 3' "fill: advisory threshold is the listed count"
assert_not_contains "$__RUN_STDOUT" 'at most 3' "fill: no 'at most 3' text"
mk v2 '[]'; write_agents v2 "$(running_body 3)"
fire v2 'Task: x\ngo'
assert_not_contains "$__RUN_STDOUT" 'appear running' "no block: 3 running stays below threshold 8"

finalize_test
