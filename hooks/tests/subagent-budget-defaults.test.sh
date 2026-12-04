#!/usr/bin/env bash
# Defaults of hooks/subagent-budget.js: lane_dispatch_max 40 (remind still denies at that ceiling) and the
# concurrency advisory stays 8. Env knobs are all UNSET here, so these cases exercise the shipped defaults.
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
same_lane() { node -e 'const [n,lane,extra]=process.argv.slice(1);const a=[];for(let i=0;i<+n;i++)a.push(Object.assign({id:`${lane}-${i}`,brief:[`Lane: ${lane}`],turns:1},JSON.parse(extra||"{}")));console.log(JSON.stringify(a))' "$1" "$2" "${3:-}"; }
payload() {
  node -e '
    const [sid,prompt,desc,tp]=process.argv.slice(1);
    const p={tool_name:"Agent",session_id:sid,cwd:process.argv[6],tool_input:{prompt:prompt.replace(/\\n/g,"\n"),model:"sonnet"}};
    if(desc) p.tool_input.description=desc;
    if(tp!=="NONE") p.transcript_path=tp||process.argv[5]+"/"+sid+".jsonl";
    console.log(JSON.stringify(p));
  ' "$1" "$2" "${3:-}" "${4:-}" "$PROJ" "$REPO"
}
fire() { run_hook "$HOOK" "$(payload "$@")"; }
expect_deny() { fire "$1" "$2" "${3:-}"; assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "${4:-}: denied"; }
expect_allow() { fire "$1" "$2" "${3:-}"; assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "${4:-}: not denied"; assert_eq 0 "$__RUN_EXIT" "${4:-}: exit 0"; }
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

# lane ceiling default 40 (remind still denies): 39 existing -> 40th allowed; 40 existing -> 41st denied
mk d39 "$(same_lane 39 alpha)"
expect_allow d39 'Engine: sonnet\nLane: alpha\ngo' "" "default: 40th dispatch of a lane allowed"
mk d40 "$(same_lane 40 alpha)"
expect_deny d40 'Engine: sonnet\nLane: alpha\ngo' "" "default: 41st dispatch of a lane denied"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40" "default: reason names ceiling 40"

# Advisory compares running with the floor. 7 running against 7 startable is silent. 8 against 7 speaks.
# The shipped default of concurrent_advise_max is on (not 0) and is not a fixed count of 8.
printf '%s\n' '{"seats":[{"seat":"only","startable":7}]}' >"$TEST_TMP/floor.json"
export AUTOPILOT_SUBAGENT_BUDGET_FLOOR_JSON="$TEST_TMP/floor.json"
mk a7 '[]'; write_agents a7 "$(running_body 7)"
fire a7 'Task: x\ngo'
assert_not_contains "$__RUN_STDOUT" '目前 ' "default: 7 running is not over 7 startable"
mk a8 '[]'; write_agents a8 "$(running_body 8)"
fire a8 'Task: x\ngo'
assert_contains "$__RUN_STDOUT" '目前 8 條 / 可開工 7 張' "default: 8 running over 7 startable"
assert_not_contains "$__RUN_STDOUT" '上限' "default: advisory does not say 上限"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "default: 8 running does not deny"
unset AUTOPILOT_SUBAGENT_BUDGET_MODE
mk a8b '[]'; write_agents a8b "$(running_body 0)"
# No floor gap and no lane history: unset mode must not deny. remind is opt-in, not the default.
fire a8b 'Engine: sonnet\nLane: alpha\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "default mode is not remind"

finalize_test
