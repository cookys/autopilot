# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# RED at 48aa19a3fdc8eb21ab3a1036dbc7a32a6a61e0ef: 198 passed, 2 failed — Engine-without-Lane deny had no three-line template and no "This brief is still missing:".
# Test for hooks/subagent-budget.js - per-lane relay and turn ceilings on Agent dispatch (plan
# docs/plans/2026-10-18-subagent-budget-gate.md, KR1-KR7). Everything lives under TEST_TMP: HOME,
# the live-state dir (AUTOPILOT_LIVE_DIR from lib.sh), the panel store and the decision ledger
# (both under the scratch repo's .git), fixture transcripts. The clock is injected.
. "$(dirname "$0")/lib.sh"
# The PM-seat advisory dedupe state lives under XDG_RUNTIME_DIR; a private one keeps a second run on the same host green.
export XDG_RUNTIME_DIR="$TEST_TMP/xdg"; mkdir -p -m 700 "$XDG_RUNTIME_DIR"

FIX="$HOOKS_DIR/tests/lib/subagent-budget-fixture.js"
NOW=1790000000000
export AUTOPILOT_SUBAGENT_BUDGET_NOW_MS=$NOW
export AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK=1
unset AUTOPILOT_SUBAGENT_BUDGET_MODE AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX
unset AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE
# Legacy fixtures below were written for ceilings 4/300/400 and advisory 3; pinned explicitly. The shipped defaults (40/1500/2000) are tested in subagent-budget-defaults.test.sh.
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=4 AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX=300 AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX=400 AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=3
# The default mode is warn; the KR/LR/hdrhint suites below test the opt-in remind behaviour, so they say so explicitly.
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

REPO="$TEST_TMP/repo"; mkdir -p "$REPO"
git -C "$REPO" init -q 2>/dev/null
PROJ="$TEST_TMP/claude/projects/p"; mkdir -p "$PROJ"
LEDGER="$REPO/.git/autopilot/ledger/decisions.jsonl"
DECDIR="$REPO/.git/autopilot/decisions"
HOOK=subagent-budget.js

# mk <session> '<agents json>'
mk() { node "$FIX" "$PROJ" "$1" "$NOW" "$2"; }
# agents <n> <lane-prefix-or-same> : n agents with `Lane: <lane>` and 1 turn each
same_lane() { node -e 'const [n,lane,extra]=process.argv.slice(1);const a=[];for(let i=0;i<+n;i++)a.push(Object.assign({id:`${lane}-${i}`,brief:[`Lane: ${lane}`],turns:1},JSON.parse(extra||"{}")));console.log(JSON.stringify(a))' "$1" "$2" "${3:-}"; }
# payload <session> <prompt-with-\n-escapes> [description] [transcript-session-dir-override]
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
expect_silent() { assert_eq 0 "$__RUN_EXIT" "$1: exit 0"; assert_eq "" "$__RUN_STDOUT" "$1: no stdout"; }
cards() { node -e 'const fs=require("fs");const d=process.argv[1];let n=0;try{for(const f of fs.readdirSync(d)){if(!f.endsWith(".json"))continue;n+=JSON.parse(fs.readFileSync(d+"/"+f,"utf8")).decisions.length}}catch{}console.log(n)' "$DECDIR"; }
ledger_rows() { [ -f "$LEDGER" ] && wc -l <"$LEDGER" | tr -d ' ' || echo 0; }

# ---- KR1: the 5th dispatch of a lane is denied, with and without a session-mode marker ----------------------------
mk s1 "$(same_lane 4 alpha)"
expect_deny s1 'Engine: sonnet\nLane: alpha\ngo' "" "KR1 5th dispatch, no marker"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 4, config" "KR1 reason names the ceiling and its source"
assert_contains "$__RUN_STDOUT" "Budget-Ack:" "KR1 reason names the ack line"
assert_contains "$__RUN_STDOUT" "panel card d-" "KR1 reason names the card"
printf '{"session_id":"s1m","level":"l5","expires_at":"2099-01-01T00:00:00Z"}' >"$AUTOPILOT_SESSION_MODE_DIR/s1m.json"
mk s1m "$(same_lane 4 alpha)"
expect_deny s1m 'Engine: sonnet\nLane: alpha\ngo' "" "KR1 5th dispatch, marker present"
mk s1b "$(same_lane 3 alpha)"
expect_allow s1b 'Engine: sonnet\nLane: alpha\ngo' "" "KR1 4th dispatch allowed"
# lane key: the Lane: line, not the description
mk s1c '[{"id":"a1","brief":["Lane: alpha"],"description":"one"},{"id":"a2","brief":["Lane: alpha"],"description":"two"},{"id":"a3","brief":["Lane: alpha"],"description":"three"},{"id":"a4","brief":["Lane: alpha"],"description":"four"}]'
expect_deny s1c 'Engine: sonnet\nLane: alpha\ngo' "unrelated words" "KR1 Lane: line keys the lane over description"
# description fallback, first line, trimmed, lower-cased (agent side reads meta.json description)
mk s1d '[{"id":"a1","description":"Fix Loader"},{"id":"a2","description":"fix loader"},{"id":"a3","description":"FIX LOADER  "},{"id":"a4","description":"fix loader"}]'
expect_deny s1d 'Task: x\ngo' "  Fix Loader
second line" "description fallback lane"
# malformed Lane: line falls back to description; a Lane: quoted later in the brief never matches
expect_deny s1d 'Task: x\nLane: bad lane!\ngo' "fix loader" "malformed Lane: falls back to description"
expect_allow s1d 'Engine: sonnet\n1\n2\n3\nLane: other\ngo' "unrelated" "Lane: on line 5 is read"
expect_allow s1d 'Task: x\n1\n2\n3\n4\nLane: fix-loader-quoted\ngo' "" "Lane: on line 6 never matches, no description => no lane"
# a dispatch with no lane counts only toward the root total
expect_allow s1d 'Task: x\ngo' "" "no lane allowed"

# ---- reviewers are excluded from the relay count (their turns still count) -----------------------------------------
mk s2 "$(node -e 'console.log(JSON.stringify([0,1,2].map(i=>({id:"i"+i,brief:["Lane: rev"]})).concat([3,4].map(i=>({id:"r"+i,brief:["Lane: rev","Role: reviewer"]})))))')"
expect_allow s2 'Engine: sonnet\nLane: rev\ngo' "" "reviewer: 3 implementers + 2 reviewers, new implementer allowed"
mk s2b "$(node -e 'console.log(JSON.stringify([0,1,2,3].map(i=>({id:"i"+i,brief:["Lane: rev"]}))))')"
expect_allow s2b 'Engine: sonnet\nRole: reviewer\nLane: rev\ngo' "" "reviewer dispatch is not counted against the relay ceiling"
expect_deny s2b 'Engine: sonnet\nLane: rev\ngo' "" "4 implementers deny a 5th implementer"
mk s2c '[{"id":"r1","brief":["Lane: rev2","Role: reviewer"],"turns":300}]'
expect_deny s2c 'Engine: sonnet\nLane: rev2\ngo' "" "reviewer turns count toward the lane turn total"

# ---- KR2: lane turns 299 / 300; root hour 399 / 400 -----------------------------------------------------------------
mk s3a '[{"id":"t1","brief":["Lane: big"],"turns":299}]'
expect_allow s3a 'Engine: sonnet\nLane: big\ngo' "" "KR2 lane turns 299"
mk s3b '[{"id":"t1","brief":["Lane: big"],"turns":300}]'
expect_deny s3b 'Engine: sonnet\nLane: big\ngo' "" "KR2 lane turns 300"
assert_contains "$__RUN_STDOUT" "lane_turns_max 300" "KR2 reason names lane_turns_max"
root_spread() { node -e 'const [total,age,extra]=process.argv.slice(1);const a=[];let left=+total,i=0;while(left>0){const n=Math.min(100,left);a.push(Object.assign({id:"g"+i,brief:["Lane: g"+i],turns:n,ageMs:+age},JSON.parse(extra||"{}")));left-=n;i++}console.log(JSON.stringify(a))' "$@"; }
mk s4a "$(root_spread 399 60000)"
expect_allow s4a 'Engine: sonnet\nLane: fresh\ngo' "" "KR2 root hour 399"
mk s4b "$(root_spread 400 60000)"
expect_deny s4b 'Engine: sonnet\nLane: fresh\ngo' "" "KR2 root hour 400"
assert_contains "$__RUN_STDOUT" "root_turns_per_hour_max 400" "KR2 reason names root_turns_per_hour_max"
# window boundary: a turn exactly 60 min old is outside; one ms younger is inside; a future ts counts
mk s4c "$(root_spread 399 60000 | node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8"));a.push({id:"edge",brief:["Lane: edge"],turns:1,ageMs:3600000});console.log(JSON.stringify(a))')"
expect_allow s4c 'Engine: sonnet\nLane: fresh\ngo' "" "window: exactly 60 min old is not counted"
mk s4d "$(root_spread 399 60000 | node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8"));a.push({id:"edge",brief:["Lane: edge"],turns:1,ageMs:3599999});console.log(JSON.stringify(a))')"
expect_deny s4d 'Engine: sonnet\nLane: fresh\ngo' "" "window: 3599999 ms old is counted"
mk s4e "$(root_spread 399 60000 | node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8"));a.push({id:"fut",brief:["Lane: fut"],turns:1,ageMs:-5000});console.log(JSON.stringify(a))')"
expect_deny s4e 'Engine: sonnet\nLane: fresh\ngo' "" "window: a future ts counts"
# missing ts counts toward the hour never; with the default lane window it also skips lane totals
mk s4f "$(root_spread 400 0 '{"noTs":true}')"
expect_allow s4f 'Engine: sonnet\nLane: fresh\ngo' "" "no ts: not in the hour"
mk s4g '[{"id":"n1","brief":["Lane: nots"],"turns":300,"noTs":true}]'
expect_allow s4g 'Engine: sonnet\nLane: nots\ngo' "" "no ts: not counted in lane totals while the window is on"
# default lane window (360 min) drops starts older than 6 hours; only the hour total uses the 60 min filter
mk s5a "$(same_lane 4 old '{"ageMs":172800000,"mtimeAgeMs":172800000}')"
expect_allow s5a 'Engine: sonnet\nLane: old\ngo' "" "dispatches older than the lane window do not count"
mk s5b '[{"id":"o1","brief":["Lane: old2"],"turns":300,"ageMs":172800000,"mtimeAgeMs":172800000}]'
expect_allow s5b 'Engine: sonnet\nLane: old2\ngo' "" "lane turns older than the lane window do not count"
mk s5c "$(root_spread 400 172800000 '{"mtimeAgeMs":172800000}')"
expect_allow s5c 'Engine: sonnet\nLane: fresh\ngo' "" "old turns do not count toward the hour"

# ---- in-flight agents count, because transcripts are read, not costs.jsonl ----------------------------------------
assert_file_absent "$HOOK_HOME/.claude/metrics/costs.jsonl" "no costs.jsonl exists in the sandbox"
expect_deny s3b 'Engine: sonnet\nLane: big\ngo' "" "in-flight transcripts counted with no costs.jsonl"

# ---- KR3: Budget-Ack ------------------------------------------------------------------------------------------------
mk s6 "$(same_lane 4 ackl)"
before=$(ledger_rows)
expect_deny s6 'Engine: sonnet\nLane: ackl\nBudget-Ack:\ngo' "" "KR3 empty reason denied"
expect_deny s6 'Engine: sonnet\nLane: ackl\nBudget-Ack: 1234567\ngo' "" "KR3 7-character reason denied"
assert_contains "$__RUN_STDOUT" "at least 8 characters" "KR3 reason explains the short ack"
assert_eq "$before" "$(ledger_rows)" "KR3 a denied ack writes no ledger row"
expect_allow s6 'Engine: sonnet\nLane: ackl\nBudget-Ack: 12345678\ngo' "" "KR3 8-character reason passes"
assert_eq "$((before + 1))" "$(ledger_rows)" "KR3 one ledger row appended"
assert_contains "$(tail -1 "$LEDGER")" '"decision_id":"budget-ack-ackl-5"' "KR3 ledger row id"
assert_contains "$(tail -1 "$LEDGER")" '"class":"tactical"' "KR3 ledger row class"
assert_contains "$(tail -1 "$LEDGER")" '"kind":"decision"' "KR3 ledger row kind"
expect_allow s6 'Engine: sonnet\nLane: ackl\n1\n2\n3\n4\n5\n6\n7\nBudget-Ack: tenth line counts\ngo' "" "ack on line 10 counts"
expect_deny s6 'Engine: sonnet\nLane: ackl\n1\n2\n3\n4\n5\n6\n7\n8\nBudget-Ack: eleventh line, ignored\ngo' "" "ack beyond line 10 ignored"
# an ack under the ceiling writes nothing
mk s6b "$(same_lane 1 fine)"
n=$(ledger_rows)
expect_allow s6b 'Engine: sonnet\nLane: fine\nBudget-Ack: unnecessary ack\ngo' "" "ack under the ceiling"
assert_eq "$n" "$(ledger_rows)" "KR3 no row when no ceiling was hit"

# ---- KR4: exactly one card per (session, lane) ----------------------------------------------------------------------
mk s7 "$(same_lane 4 cardl)"
c0=$(cards)
expect_deny s7 'Engine: sonnet\nLane: cardl\ngo' "" "KR4 first deny"
assert_eq "$((c0 + 1))" "$(cards)" "KR4 first deny opens one card"
assert_contains "$__RUN_STDOUT" "has been opened" "KR4 first reason says opened"
expect_deny s7 'Engine: sonnet\nLane: cardl\ngo' "" "KR4 second deny"
assert_eq "$((c0 + 1))" "$(cards)" "KR4 second deny opens no card"
assert_contains "$__RUN_STDOUT" "is already open" "KR4 second reason says already open"
mk s7b "$(same_lane 4 cardm)"
expect_deny s7b 'Engine: sonnet\nLane: cardm\ngo' "" "KR4 other session, other lane"
assert_eq "$((c0 + 2))" "$(cards)" "KR4 another session opens its own card"

# ---- KR5: hour line only on the root_turns_per_hour_max hit; under the cap the allow is silent -----------
mk s8 '[{"id":"c1","brief":["Lane: ctx"],"turns":10},{"id":"c2","brief":["Lane: small"],"turns":2}]'
fire s8 'Engine: sonnet\nLane: other\ngo'
assert_eq "" "$__RUN_STDOUT" "KR5 under the hour cap: silent"
assert_eq 0 "$__RUN_EXIT" "KR5 under the hour cap: exit 0"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "KR5 under the hour cap: not denied"
AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX=12 fire s8 'Engine: sonnet\nLane: other\ngo'
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "KR5 at the hour cap takes the remind hit path"
assert_contains "$__RUN_STDOUT" "subagent-budget: last 60 min 12 subagent turns, ~$" "KR5 hit path includes the hour line"
assert_contains "$__RUN_STDOUT" "heaviest lane: ctx (10 turns, 1 dispatches)" "KR5 heaviest lane on the hit path"
AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX=400

# ---- KR6: fail-open ---------------------------------------------------------------------------------------------------
fire s1 'Engine: sonnet\nLane: alpha\ngo' "" NONE
expect_silent "KR6 no transcript_path"
mk s9 '[{"id":"bad1","raw":"this is not json\n{nor this"}]'
fire s9 'Engine: sonnet\nLane: x\ngo'
expect_silent "KR6 corrupt jsonl"
fire s-never-created 'Engine: sonnet\nLane: x\ngo'
expect_silent "KR6 missing subagents dir"
mk s9b "$(same_lane 4 locked)"
chmod 000 "$PROJ/s9b/subagents"
if [ "$(id -u)" != 0 ]; then
  fire s9b 'Engine: sonnet\nLane: locked\ngo'
  expect_silent "KR6 unreadable directory"
fi
chmod 755 "$PROJ/s9b/subagents"
run_hook "$HOOK" "not json at all"
expect_silent "KR6 unparseable payload"
run_hook "$HOOK" '{"tool_name":"Bash","session_id":"s1"}'
expect_silent "other tools are untouched"

# ---- modes and knobs ---------------------------------------------------------------------------------------------------
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn fire s1 'Engine: sonnet\nLane: alpha\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "warn mode never denies"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "warn mode says so"
export AUTOPILOT_SUBAGENT_BUDGET_MODE=off
fire s1 'Engine: sonnet\nLane: alpha\ngo'; expect_silent "mode off"
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=2
mk s10 "$(same_lane 2 envl)"
expect_deny s10 'Engine: sonnet\nLane: envl\ngo' "" "env override lane_dispatch_max=2"
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=4
unset AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX  # the env would override the file
printf '{"subagent_budget":{"lane_turns_max":5}}' >"$AUTOPILOT_CONFIG_FILE"
mk s10b '[{"id":"k1","brief":["Lane: cfgl"],"turns":5}]'
expect_deny s10b 'Engine: sonnet\nLane: cfgl\ngo' "" "config file lane_turns_max=5"
export AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX=300
printf '{"subagent_budget":{"mode":"off"}}' >"$AUTOPILOT_CONFIG_FILE"
unset AUTOPILOT_SUBAGENT_BUDGET_MODE  # the env would override the file
fire s10b 'Engine: sonnet\nLane: cfgl\ngo'; expect_silent "config mode off"
printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind

# ---- cache: invalidates on size change, lives under the live dir, transcripts untouched ---------------------------------
mk s11 '[{"id":"w1","brief":["Lane: warm"],"turns":299}]'
expect_allow s11 'Engine: sonnet\nLane: warm\ngo' "" "cache: 299 allowed (cold)"
expect_allow s11 'Engine: sonnet\nLane: warm\ngo' "" "cache: 299 allowed (warm)"
assert_file_exists "$AUTOPILOT_LIVE_DIR/subagent-budget/cache/s11.json" "cache lives under the live dir"
sum_before=$(cksum <"$PROJ/s11/subagents/agent-w1.jsonl")
mk s11 '[{"id":"w1","brief":["Lane: warm"],"turns":300}]'
expect_deny s11 'Engine: sonnet\nLane: warm\ngo' "" "cache: file changed, recount denies at 300"
assert_neq "$sum_before" "$(cksum <"$PROJ/s11/subagents/agent-w1.jsonl")" "fixture rewritten"
before=$(cksum <"$PROJ/s11/subagents/agent-w1.jsonl")
fire s11 'Engine: sonnet\nLane: warm\ngo'
assert_eq "$before" "$(cksum <"$PROJ/s11/subagents/agent-w1.jsonl")" "hook never writes a transcript"
assert_file_absent "$HOOK_HOME/.claude/metrics/costs.jsonl" "hook never writes costs.jsonl"

# ---- BL-0209: nested dispatch (flat subagents dir, meta.json parentAgentId/spawnDepth), clock override ----------------
# payload_x <session> <prompt> <transcript-path> [agent_id]: like payload, plus an explicit transcript path and agent_id.
payload_x() {
  node -e '
    const [sid,prompt,tp,aid]=process.argv.slice(1);
    const p={tool_name:"Agent",session_id:sid,cwd:process.argv[5],transcript_path:tp,tool_input:{prompt:prompt.replace(/\\n/g,"\n"),model:"sonnet"}};
    if(aid) p.agent_id=aid;
    console.log(JSON.stringify(p));
  ' "$1" "$2" "$3" "${4:-}" "$REPO"
}
fire_x() { run_hook "$HOOK" "$(payload_x "$@")"; }
sub_tp() { echo "$PROJ/$1/subagents/agent-$2.jsonl"; }   # a subagent's own transcript path

# nested dispatch is counted whichever transcript_path the harness sends: main transcript, or the foreman's own file
mk n1 '[{"id":"a0","brief":["Lane: nl"],"depth":1},{"id":"a1","brief":["Lane: nl"],"depth":1},{"id":"a2","brief":["Lane: nl"],"depth":1},{"id":"a3","brief":["Lane: nl"],"depth":1}]'
fire_x n1 'Engine: sonnet\nLane: nl\ngo' "$PROJ/n1.jsonl"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 depth-0 transcript_path counts the flat dir"
fire_x n1 'Engine: sonnet\nLane: nl\ngo' "$(sub_tp n1 a0)" a0
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 foreman's own transcript_path + agent_id counts"
fire_x n1 'Engine: sonnet\nLane: nl\ngo' "$(sub_tp n1 a0)"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 foreman's own transcript_path without agent_id counts"
fire_x n1 'Engine: sonnet\nLane: nl\ngo' "$PROJ/n1.jsonl" a0
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 agent_id with the main transcript_path counts"
mk n1b '[{"id":"a0","brief":["Lane: nl"],"depth":1},{"id":"a1","brief":["Lane: nl"],"depth":1}]'
fire_x n1b 'Engine: sonnet\nLane: nl\ngo' "$(sub_tp n1b a0)" a0
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 under the ceiling from a foreman path is allowed"
assert_eq 0 "$__RUN_EXIT" "BL0209 under the ceiling from a foreman path: exit 0"
assert_eq "" "$__RUN_STDOUT" "BL0209 under the ceiling from a foreman path: silent under the hour cap"
# neither candidate dir exists => fail-open
fire_x n-none 'Engine: sonnet\nLane: nl\ngo' "$PROJ/elsewhere/agent-x.jsonl" x
expect_silent "BL0209 no candidate dir"

# depth-2 transcripts without Lane: bill their turns to the depth-1 ancestor's lane
mk n2 '[{"id":"f1","brief":["Lane: tl"],"depth":1,"turns":1},{"id":"c1","parent":"f1","depth":2,"description":"loaderef independent code review","turns":299}]'
expect_deny n2 'Engine: sonnet\nLane: tl\ngo' "" "BL0209 depth-2 turns reach the ancestor lane (1 + 299 = 300)"
assert_contains "$__RUN_STDOUT" "lane_turns_max 300" "BL0209 ancestry denial names lane_turns_max"
mk n2b '[{"id":"f1","brief":["Lane: tl2"],"depth":1,"turns":1},{"id":"c1","parent":"f1","depth":2,"turns":298}]'
expect_allow n2b 'Engine: sonnet\nLane: tl2\ngo' "" "BL0209 299 turns across the chain still allowed"
# grandchild: two hops up
mk n2c '[{"id":"f1","brief":["Lane: tl3"],"depth":1,"turns":1},{"id":"c1","parent":"f1","depth":2,"turns":1},{"id":"g1","parent":"c1","depth":3,"turns":298}]'
expect_deny n2c 'Engine: sonnet\nLane: tl3\ngo' "" "BL0209 grandchild turns reach the root ancestor lane"
# the nearest ancestor with a Lane: wins over a farther one
mk n2d '[{"id":"f1","brief":["Lane: far"],"depth":1},{"id":"c1","brief":["Lane: near"],"parent":"f1","depth":2},{"id":"g1","parent":"c1","depth":3,"turns":300}]'
expect_deny n2d 'Engine: sonnet\nLane: near\ngo' "" "BL0209 nearest ancestor Lane: wins"
expect_allow n2d 'Engine: sonnet\nLane: far\ngo' "" "BL0209 a farther ancestor does not get the turns"

# a foreman (agent_id) dispatching without Lane: joins the foreman's lane
expect_allow n2 'Task: x\ngo' "" "BL0209 depth-0 dispatch without Lane: has no lane"
fire_x n2 'Engine: sonnet\ngo' "$PROJ/n2.jsonl" f1
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 foreman (agent_id) dispatch without Lane: lands in the foreman's lane"
assert_contains "$__RUN_STDOUT" "lane 'tl'" "BL0209 the denial names the foreman's lane"
fire_x n2 'Engine: sonnet\ngo' "$(sub_tp n2 f1)"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 foreman path without agent_id also lands in the foreman's lane"
fire_x n2 'Engine: sonnet\ngo' "$PROJ/n2.jsonl" c1
assert_contains "$__RUN_STDOUT" "lane 'tl'" "BL0209 a depth-2 dispatcher inherits the ancestor lane"
fire_x n2 'Engine: sonnet\nLane: other\ngo' "$PROJ/n2.jsonl" f1
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 an explicit Lane: beats the dispatcher's lane"
fire_x n2 'Task: x\ngo' "$PROJ/n2.jsonl" no-such-agent
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 unknown agent_id => no lane, no crash"

# parentAgentId cycle / missing file: no crash, falls back to the description
mk n3 '[{"id":"c1","parent":"c2","depth":1,"description":"cyc"},{"id":"c2","parent":"c1","depth":1,"description":"cyc"},{"id":"c3","parent":"ghost","depth":1,"description":"cyc"},{"id":"c4","parent":"c4","depth":1,"description":"cyc"}]'
expect_deny n3 'Task: x\ngo' "cyc" "BL0209 cycle / ghost parent fall back to description (4 dispatches)"
fire_x n3 'Task: x\ngo' "$PROJ/n3.jsonl" c1
expect_silent_or_allow() { assert_eq 0 "$__RUN_EXIT" "$1: exit 0"; }
expect_silent_or_allow "BL0209 cyclic dispatcher does not crash"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 cyclic dispatcher without lane is allowed"
mk n3b '[{"id":"z1","parent":"z2","depth":2,"turns":400},{"id":"z2","parent":"z3","depth":2},{"id":"z3","parent":"z1","depth":2}]'
fire_x n3b 'Engine: sonnet\nLane: q\ngo' "$PROJ/n3b.jsonl" z1
assert_eq 0 "$__RUN_EXIT" "BL0209 3-cycle no crash"
# the ancestor walk stops after 8 hops: h8 reaches h0, h9 does not
chain() { node -e 'const t=+process.argv[1];const a=[{id:"h0",brief:["Lane: deep"],depth:1}];for(let i=1;i<=10;i++)a.push({id:"h"+i,parent:"h"+(i-1),depth:i+1,turns:i===t?300:0});console.log(JSON.stringify(a))' "$1"; }
mk n3c "$(chain 8)"
expect_deny n3c 'Engine: sonnet\nLane: deep\ngo' "" "BL0209 8 hops up still reaches the ancestor lane"
mk n3d "$(chain 9)"
expect_allow n3d 'Engine: sonnet\nLane: deep\ngo' "" "BL0209 9 hops up is not attributed"

# dispatch slots: depth >= 2 transcripts take none by default; the switch counts them
mk n4 '[{"id":"d0","brief":["Lane: dl"],"depth":1},{"id":"d1","brief":["Lane: dl"],"depth":1},{"id":"d2","brief":["Lane: dl"]},{"id":"d3","parent":"d0","depth":2},{"id":"d4","parent":"d0","depth":2}]'
expect_allow n4 'Engine: sonnet\nLane: dl\ngo' "" "BL0209 default: 3 depth<=1 + 2 depth-2 => 3 dispatch slots, allowed"
nested_count() {
  node -e '
    const h=require(process.argv[1]);
    const p={tool_name:"Agent",session_id:process.argv[2],transcript_path:process.argv[3]};
    const e=h.withLanes(h.collect(p));
    console.log(h.tally(e,"dl",1790000000000,process.argv[4]==="true").laneDispatches);
  ' "$HOOKS_DIR/$HOOK" n4 "$PROJ/n4.jsonl" "$1"
}
assert_eq 3 "$(nested_count false)" "BL0209 tally countNested=false => 3"
assert_eq 5 "$(nested_count true)" "BL0209 tally countNested=true => 5"
assert_eq 3 "$(node -e 'const h=require(process.argv[1]);const p={tool_name:"Agent",session_id:"n4",transcript_path:process.argv[2]};console.log(h.tally(h.withLanes(h.collect(p)),"dl",1790000000000).laneDispatches)' "$HOOKS_DIR/$HOOK" "$PROJ/n4.jsonl")" "BL0209 tally default excludes nested"
# a nested transcript's turns count either way
mk n4b '[{"id":"d0","brief":["Lane: dl2"],"depth":1},{"id":"d3","parent":"d0","depth":2,"turns":300}]'
expect_deny n4b 'Engine: sonnet\nLane: dl2\ngo' "" "BL0209 nested turns count although nested dispatches do not"

# clock override: ignored without the explicit test flag
mk n5 "$(root_spread 400 60000)"
expect_deny n5 'Engine: sonnet\nLane: fresh\ngo' "" "BL0209 override honoured with the test flag"
AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK= fire n5 'Engine: sonnet\nLane: fresh\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 override ignored without the test flag (real clock: old turns)"
assert_not_contains "$__RUN_STDOUT" "last 60 min" "BL0209 production clock is under the hour cap, so no status line"
AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK=0 fire n5 'Engine: sonnet\nLane: fresh\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "BL0209 flag value other than 1 does not enable the override"

# ---- d-0bb18035: Engine: briefs must carry a Lane: (own or inherited) --------------------------------------------------
LR_DENY='"permissionDecision":"deny"'
mk lr1 '[{"id":"x1","brief":["Lane: other"]}]'
for withmarker in 0 1; do
  if [ "$withmarker" = 1 ]; then printf '{"session_id":"lr1","level":"l5","expires_at":"2099-01-01T00:00:00Z"}' >"$AUTOPILOT_SESSION_MODE_DIR/lr1.json"; fi
  c0=$(cards)
  fire lr1 'Engine: sonnet\nRole: worker\ngo'
  assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR marker=$withmarker Engine: without Lane: denied"
  assert_contains "$__RUN_STDOUT" 'Lane: <name>' "LR marker=$withmarker reason shows the format"
  assert_contains "$__RUN_STDOUT" '[A-Za-z0-9][A-Za-z0-9._-]{0,63}' "LR marker=$withmarker reason shows the name rule"
  assert_contains "$__RUN_STDOUT" 'Budget-Ack: <reason' "LR marker=$withmarker reason shows the ack way"
  assert_eq "$c0" "$(cards)" "LR marker=$withmarker no panel card opened"
done
rm -f "$AUTOPILOT_SESSION_MODE_DIR/lr1.json"
# invalid Lane: values count as no lane
fire lr1 'Engine: sonnet\nLane:\ngo'; assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR empty Lane: denied"
fire lr1 'Engine: sonnet\nLane: -x\ngo'; assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR Lane: -x denied"
fire lr1 'Engine: sonnet\nLane: bad lane!\ngo'; assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR Lane: with a space denied"
# a description does not stand in for the lane of an Engine: brief
fire lr1 'Engine: sonnet\ngo' "some description"; assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR description does not replace Lane:"
expect_allow lr1 'Engine: sonnet\nRole: worker\nLane: lr-ok\ngo' "" "LR valid Lane: allowed"
# no subagents dir yet (first dispatch of a session): a depth-0 Engine: brief is still checked
fire lr-never-created 'Engine: sonnet\ngo'; assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR first dispatch, no subagents dir, no Lane: denied"
fire lr-never-created 'Engine: sonnet\nLane: first\ngo'; expect_silent "LR first dispatch with Lane: stays fail-open"
# not an Engine: brief (Explore etc.): description fallback, no deny
expect_allow lr1 'Find the loader\ngo' "explore it" "LR non-Engine brief without Lane: allowed"
expect_allow lr1 ' Engine: sonnet\ngo' "" "LR leading space is not an Engine: brief"
# inheritance: a subagent dispatcher that has a lane passes the Engine: brief without Lane:
mk lr2 '[{"id":"f1","brief":["Lane: parentlane"],"depth":1}]'
fire_x lr2 'Engine: sonnet\ngo' "$(sub_tp lr2 f1)" f1
assert_not_contains "$__RUN_STDOUT" "$LR_DENY" "LR inherits the dispatcher's lane"
mk lr3 '[{"id":"g1","brief":["no lane here"],"depth":1,"description":"desc only"}]'
fire_x lr3 'Engine: sonnet\ngo' "$(sub_tp lr3 g1)" g1
assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR dispatcher with only a description gives no lane"
# Budget-Ack passes, with a ledger row; a short reason does not
before=$(ledger_rows)
fire lr1 'Engine: sonnet\nBudget-Ack: short\ngo'
assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR short ack still denied"
assert_contains "$__RUN_STDOUT" 'at least 8 characters' "LR short ack explained"
assert_eq "$before" "$(ledger_rows)" "LR denied ack writes no row"
expect_allow lr1 'Engine: sonnet\nBudget-Ack: format exception for test\ngo' "" "LR Budget-Ack passes the missing lane"
assert_eq "$((before + 1))" "$(ledger_rows)" "LR ack writes one ledger row"
# warn mode only warns; off ignores
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn fire lr1 'Engine: sonnet\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "LR warn mode never denies"
assert_not_contains "$__RUN_STDOUT" 'lane ceilings cannot apply' "LR warn mode does not warn on a missing lane"
AUTOPILOT_SUBAGENT_BUDGET_MODE=off fire lr1 'Engine: sonnet\ngo'; expect_silent "LR mode off"

# an Engine: brief without Lane: is never billed to its description lane (that lane is at its ceiling here)
mk lr4 '[{"id":"d0","description":"dsc"},{"id":"d1","description":"dsc"},{"id":"d2","description":"dsc"},{"id":"d3","description":"dsc"}]'
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn fire lr4 'Engine: sonnet\ngo' "dsc"
assert_not_contains "$__RUN_STDOUT" 'lane ceilings cannot apply' "LR warn: missing Lane: is not warned"
assert_not_contains "$__RUN_STDOUT" "lane 'dsc' already has" "LR warn: description lane is not counted for an Engine: brief"
c0=$(cards); before=$(ledger_rows)
expect_allow lr4 'Engine: sonnet\nBudget-Ack: format exception for test\ngo' "dsc" "LR ack: Engine: brief without Lane: passes"
assert_not_contains "$__RUN_STDOUT" "lane 'dsc'" "LR ack: description lane is not counted"
assert_eq "$c0" "$(cards)" "LR ack: no panel card opened"
assert_not_contains "$(tail -n 1 "$LEDGER")" "budget-ack-dsc" "LR ack: ledger row is not filed under the description lane"
assert_eq "$((before + 1))" "$(ledger_rows)" "LR ack: one ledger row"
# remind mode, no Lane:, description lane at its ceiling: still the format deny, and no card
c0=$(cards)
fire lr4 'Engine: sonnet\ngo' "dsc"
assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR remind: denied for the missing Lane:"
assert_not_contains "$__RUN_STDOUT" "lane 'dsc'" "LR remind: reason does not name the description lane"
assert_eq "$c0" "$(cards)" "LR remind: no panel card from the description lane"
# depth-0 Engine: brief without Lane: is checked even when the payload has no transcript_path
fire lr1 'Engine: sonnet\ngo' "" NONE
assert_contains "$__RUN_STDOUT" "$LR_DENY" "LR no transcript_path: Engine: without Lane: denied"
fire lr1 'Engine: sonnet\nLane: x\ngo' "" NONE; expect_silent "LR no transcript_path with Lane: stays fail-open"
fire lr1 'Task: x\ngo' "" NONE; expect_silent "LR no transcript_path non-Engine stays fail-open"

# hdrhint: Engine present, Lane absent (autopilot dispatch) lists Lane and the three-line template.
HDR_TMPL='Engine: <model>\nRole: <role>\nLane: <slug>'
fire lr1 'Engine: sonnet\nRole: worker\ngo'
assert_contains "$__RUN_STDOUT" "$LR_DENY" "hdrhint engine-without-lane denied"
assert_contains "$__RUN_STDOUT" "$HDR_TMPL" "hdrhint engine-without-lane has the template"
assert_contains "$__RUN_STDOUT" "This brief is still missing:" "hdrhint engine-without-lane lists what is missing"
assert_contains "$__RUN_STDOUT" "Lane:" "hdrhint engine-without-lane lists Lane"
# Negative: all three lines stay allowed. Role alone is not a deny.
expect_allow lr1 'Engine: sonnet\nRole: worker\nLane: hdrhint-ok\ngo' "" "hdrhint complete brief stays allowed"
expect_allow lr1 'Engine: sonnet\nLane: hdrhint-ok\ngo' "" "hdrhint missing only Role is not denied"

# ---- KR7: latency, 200 transcripts x 300 turns, second call warm ---------------------------------------------------------
mk s12 "$(node -e 'const a=[];for(let i=0;i<200;i++)a.push({id:"p"+i,brief:["Lane: lat"+i],turns:300,ageMs:4800000});console.log(JSON.stringify(a))')"
fire s12 'Engine: sonnet\nLane: latnew\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "KR7 cold call is not denied"
assert_eq 0 "$__RUN_EXIT" "KR7 cold call exit 0"
assert_eq "" "$__RUN_STDOUT" "KR7 cold call under the hour cap is silent"
times=""
for _ in $(seq 1 20); do
  t0=$(date +%s%N)
  fire s12 'Engine: sonnet\nLane: latnew\ngo'
  t1=$(date +%s%N)
  times="$times $(( (t1 - t0) / 1000000 ))"
done
p95=$(printf '%s\n' $times | sort -n | awk '{a[NR]=$1} END{i=int(NR*0.95+0.999999); if(i<1)i=1; print a[i]}')
echo "# KR7 warm latency ms (20 calls): $times  p95=$p95"
# Default (load-robust): the absolute 300 ms bound went red on a loaded host (424 ms at load ~45), because it is mostly node
# start-up time. Instead compare against a one-transcript session timed in the same breath: the 200x300-turn warm scan must
# stay within KR7_RATIO x that baseline median (plus KR7_SLACK_MS), so machine load scales both sides. The absolute bound
# stays as the opt-in @slow variant (SUBAGENT_BUDGET_SLOW_TIMING=1); unquarantine = never, it is the plan's KR7 wording,
# run it on a quiet host before a release.
mk s12b "$(same_lane 1 base)"
fire s12b 'Engine: sonnet\nLane: basenew\ngo'
btimes=""
for _ in $(seq 1 20); do
  t0=$(date +%s%N)
  fire s12b 'Engine: sonnet\nLane: basenew\ngo'
  t1=$(date +%s%N)
  btimes="$btimes $(( (t1 - t0) / 1000000 ))"
done
bmed=$(printf '%s\n' $btimes | sort -n | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
KR7_RATIO=${KR7_RATIO:-3}; KR7_SLACK_MS=${KR7_SLACK_MS:-60}
kr7_bound=$(( bmed * KR7_RATIO + KR7_SLACK_MS ))
echo "# KR7 baseline (1 transcript) ms: $btimes  median=$bmed  bound=$kr7_bound"
if [ "$p95" -le "$kr7_bound" ]; then assert_eq ok ok "KR7 p95 ${p95} ms <= ${KR7_RATIO}x baseline median ${bmed} + ${KR7_SLACK_MS} (${kr7_bound})"; else fail "KR7 p95 ${p95} ms > ${kr7_bound} (${KR7_RATIO}x baseline median ${bmed} + ${KR7_SLACK_MS})"; fi
if [ "${SUBAGENT_BUDGET_SLOW_TIMING:-}" = 1 ]; then
  if [ "$p95" -le 300 ]; then assert_eq ok ok "KR7 @slow p95 ${p95} ms <= 300"; else fail "KR7 @slow p95 ${p95} ms > 300"; fi
else
  echo "# KR7 @slow absolute 300 ms bound skipped (set SUBAGENT_BUDGET_SLOW_TIMING=1)"
fi

# ---- P2 concurrency advisory (never denies). RED captured on the unmodified hook. ------------------------------------
# RED at 36493565d13db8bcdbe25559b74c4683270fc4ac: 210 passed, 5 failed — no "subagents appear running" line at 3 stamps, no "scan truncated" line on a 250-file dir, and AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX / config concurrent_advise_max were not read.
ADV_EXACT='目前 3 條 / 可開工 2 張'
write_floor() {
  local n="$1"
  local f="$TEST_TMP/floor-$n.json"
  printf '%s\n' "{\"seats\":[{\"seat\":\"only\",\"startable\":$n}]}" >"$f"
  export AUTOPILOT_SUBAGENT_BUDGET_FLOOR_JSON="$f"
}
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

mk adv0 '[]'
fire adv0 'Task: x\ngo'
ADV_BASE="$__RUN_STDOUT"
assert_not_contains "$ADV_BASE" 'permissionDecision' "advisory baseline has no permissionDecision"
assert_not_contains "$ADV_BASE" 'appear running' "advisory baseline has no concurrency line"

mk adv3 '[]'
write_agents adv3 "$(running_body 3)"
write_floor 2
fire adv3 'Task: x\ngo'
assert_contains "$__RUN_STDOUT" "$ADV_EXACT" "advisory: 3 running over 2 startable"
assert_not_contains "$__RUN_STDOUT" '上限' "advisory: the line does not say 上限"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "advisory: 3 running does not deny"
assert_eq 0 "$__RUN_EXIT" "advisory: 3 running exits 0"

# A named owner whose seat is absent from the floor must not borrow another seat's count (review r3 floor-seat-mismatch).
mk advmis '[]'
write_agents advmis "$(running_body 3)"
write_floor 2
FLEET_ADDRESS=ns/cour/mine fire advmis 'Task: x\ngo'
assert_not_contains "$__RUN_STDOUT" '目前 ' "advisory: owner absent from floor fails open, no borrowed count"

mk adv2 '[]'
write_agents adv2 "$(running_body 2)"
write_floor 2
fire adv2 'Task: x\ngo'
assert_not_contains "$__RUN_STDOUT" '目前 ' "advisory: 2 running is not over 2 startable"
assert_eq "$ADV_BASE" "$__RUN_STDOUT" "advisory: covered floor matches the empty-directory baseline"

mk advz '[]'
write_agents advz "$(running_body 3)"
write_floor 0
AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=0 fire advz 'Task: x\ngo'
assert_eq "$ADV_BASE" "$__RUN_STDOUT" "advisory: knob 0 is byte-identical to the baseline"
export AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=3

mk adva '[]'
write_agents adva "$(running_body 3)"
AUTOPILOT_AGENT_ACTIVITY=off fire adva 'Task: x\ngo'
assert_eq "$ADV_BASE" "$__RUN_STDOUT" "advisory: AUTOPILOT_AGENT_ACTIVITY=off matches the baseline with 3 running stamps"
unset AUTOPILOT_AGENT_ACTIVITY

mk advp '[]'
write_agents advp "$(running_body 250)"
write_floor 0
fire advp 'Task: x\ngo'
assert_contains "$__RUN_STDOUT" '掃描被截斷，至少 ' "advisory partial names a lower bound"
assert_contains "$__RUN_STDOUT" '目前 ' "advisory partial names the running count"
assert_contains "$__RUN_STDOUT" '可開工 0 張' "advisory partial names the floor"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "advisory partial does not deny"

mk adve '[]'
write_agents adve "$(running_body 1)"
write_floor 0
AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=1 fire adve 'Task: x\ngo'
assert_contains "$__RUN_STDOUT" '目前 1 條 / 可開工 0 張' "advisory: a non-zero knob still compares with the floor"
unset AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX  # let the config file speak
printf '%s\n' '{"subagent_budget":{"concurrent_advise_max":0}}' >"$AUTOPILOT_CONFIG_FILE"
mk advf '[]'
write_agents advf "$(running_body 1)"
write_floor 0
fire advf 'Task: x\ngo'
assert_not_contains "$__RUN_STDOUT" '目前 ' "advisory: config concurrent_advise_max 0 disables the line"
rm -f "$AUTOPILOT_CONFIG_FILE"
export AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=3
write_floor 3
fire adv3 'Task: x\ngo'
assert_not_contains "$__RUN_STDOUT" '目前 ' "advisory: 3 running is not over 3 startable"
write_floor 2
export AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=3

# ---- default warn mode + runaway ceiling (PM 2026-11-03). RED before the change: default was remind, no runaway_multiple. -----
# Override remind for this section only; every case below runs with the mode UNSET (the default) unless it says otherwise.
unset AUTOPILOT_SUBAGENT_BUDGET_MODE
card_files() { find "$DECDIR" -type f 2>/dev/null | wc -l | tr -d ' '; }
ptr_files() { find "$AUTOPILOT_LIVE_DIR/subagent-budget/cards" -type f 2>/dev/null | wc -l | tr -d ' '; }
runaway_rows() { [ -f "$LEDGER" ] && { grep -c 'runaway_block' "$LEDGER" || true; } || echo 0; }
# no_card_snapshot: card store + pointer files, taken before and compared after
NC0="$(card_files)/$(ptr_files)"
# lane_dispatch_max 4: 4 dispatches = 1x (warn), 11 = 2.75x (warn), 12 = 3x (warn; runaway deny is off for this ceiling)
mk w1 "$(same_lane 4 wl)"
fire w1 'Engine: sonnet\nLane: wl\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: 1x ceiling does not deny"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "default mode: 1x ceiling warns"
mk w2 "$(same_lane 11 wl2)"
fire w2 'Engine: sonnet\nLane: wl2\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: 2.75x ceiling does not deny"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "default mode: 2.75x ceiling warns"
RB0=$(runaway_rows)
mk w3 "$(same_lane 12 wl3)"
fire w3 'Engine: sonnet\nLane: wl3\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: 3x ceiling does not deny"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "default mode: 3x ceiling warns"
assert_not_contains "$__RUN_STDOUT" "runaway ceiling, dispatch denied" "default mode: 3x is not a runaway deny"
assert_eq "$RB0" "$(runaway_rows)" "default mode: 3x writes no runaway_block row"
# turns and hour: lane_turns_max 300 -> 900 warns; root_turns_per_hour_max 400 -> 1200 warns
mk w4 '[{"id":"t1","brief":["Lane: wt"],"turns":899}]'
fire w4 'Engine: sonnet\nLane: wt\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: lane turns 899 (2.997x) warns only"
mk w5 '[{"id":"t1","brief":["Lane: wt"],"turns":900}]'
fire w5 'Engine: sonnet\nLane: wt\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: lane turns 900 (3x) does not deny"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "default mode: lane turns 900 (3x) warns"
mk w6 "$(root_spread 1200 60000)"
fire w6 'Engine: sonnet\nLane: fresh\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: root hour 3x does not deny"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "default mode: root hour 3x warns"
# Budget-Ack is not required: the same 3x count stays a warning and writes no ledger row
RB1=$(runaway_rows); LB1=$(ledger_rows)
fire w3 'Engine: sonnet\nLane: wl3\nBudget-Ack: owner said keep going\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "runaway ceilings: Budget-Ack is not a deny path"
assert_eq "$LB1" "$(ledger_rows)" "runaway ceilings: Budget-Ack writes no ledger row"
assert_eq "$RB1" "$(runaway_rows)" "runaway ceilings: Budget-Ack writes no runaway_block row"
fire w3 'Engine: sonnet\nLane: wl3\nBudget-Ack: short\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "runaway ceilings: a short Budget-Ack still does not deny"
# lane_missing warning is gone in the default (warn) mode; remind mode still denies (see LR above)
fire w1 'Engine: sonnet\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "default mode: lane_missing does not deny"
assert_not_contains "$__RUN_STDOUT" 'lane ceilings cannot apply' "default mode: lane_missing does not warn"
# none of the above opened an owner card or a pointer file
assert_eq "$NC0" "$(card_files)/$(ptr_files)" "default mode: no card file and no card pointer was created (1x, 2.75x, 3x, ack)"
# runaway_multiple knob
export AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE=0
mk w7 "$(same_lane 40 wl7)"
fire w7 'Engine: sonnet\nLane: wl7\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "runaway_multiple=0: 10x does not deny"
export AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE=5
mk w8 "$(same_lane 16 wl8)"
fire w8 'Engine: sonnet\nLane: wl8\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "runaway_multiple=5: 4x does not deny"
mk w9 "$(same_lane 20 wl9)"
fire w9 'Engine: sonnet\nLane: wl9\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "runaway_multiple=5: 5x of lane_dispatch_max still only warns"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "runaway_multiple=5: 5x warns"
unset AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE
# Legacy fixtures below were written for ceilings 4/300/400 and advisory 3; pinned explicitly. The shipped defaults (40/1500/2000) are tested in subagent-budget-defaults.test.sh.
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=4 AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX=300 AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX=400 AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX=3
printf '{"subagent_budget":{"runaway_multiple":2}}' >"$AUTOPILOT_CONFIG_FILE"
mk w10 "$(same_lane 8 wl10)"
fire w10 'Engine: sonnet\nLane: wl10\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "runaway_multiple from config file (2): 2x of a warn-only ceiling does not deny"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "runaway_multiple from config file (2): 2x warns"
printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"
assert_eq "$NC0" "$(card_files)/$(ptr_files)" "runaway knobs: still no card file and no pointer"
# remind (opt-in) keeps opening the card
c0=$(cards)
mk w1b "$(same_lane 4 wlr)"
AUTOPILOT_SUBAGENT_BUDGET_MODE=remind fire w1b 'Engine: sonnet\nLane: wlr\ngo'
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "remind opt-in: 1x ceiling denies"
assert_eq "$((c0 + 1))" "$(cards)" "remind opt-in: opens one owner card"
# off stays silent
AUTOPILOT_SUBAGENT_BUDGET_MODE=off fire w3 'Engine: sonnet\nLane: wl3\ngo'; expect_silent "off mode with a runaway count"

# ---- lane window: lane totals count only starts inside lane_window_minutes (default 360). RED before the window. -----
# 13 dispatches of one lane, starts spread from just outside 6h back to 3 days: none inside the default window.
mk lwAllow "$(node -e 'const a=[];for(let i=0;i<13;i++){const age=21600001+Math.floor(i*(259200000-21600001)/12);a.push({id:"o"+i,brief:["Lane: lold"],turns:1,ageMs:age});}console.log(JSON.stringify(a))')"
fire lwAllow 'Engine: sonnet\nLane: lold\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "lane window: 13 dispatches older than 6h are not denied"
# 12 starts inside the last 6 hours are over the pinned ceiling and only warn (runaway deny is off).
mk lwBlock "$(same_lane 12 lnew '{"ageMs":60000}')"
fire lwBlock 'Engine: sonnet\nLane: lnew\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "lane window: 12 dispatches inside 6h are not denied"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "lane window: inside-window overage warns"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 4, config" "lane window: warning names the pinned ceiling"
# lane_window_minutes 0 counts every transcript again, including ones older than 6 hours
printf '{"subagent_budget":{"lane_window_minutes":0}}' >"$AUTOPILOT_CONFIG_FILE"
mk lwAll "$(same_lane 13 lold2 '{"ageMs":259200000}')"
fire lwAll 'Engine: sonnet\nLane: lold2\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "lane_window_minutes 0: all-time count does not deny 13 old dispatches"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "lane_window_minutes 0: the overage warns"
printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"

# ---- Per-ticket Claude budget ceiling --------------------------------------------------------------------------------
TICKET_UNDER="01M7ZKZ8D4511JJ451P71J73R1"
TICKET_ID="01M7ZKZ8D4511JJ451P71J73R3"
# Under 80%: silent (no ticket advisory)
mk st1 "[{\"id\":\"t1\",\"brief\":[\"Lane: tlane\",\"Fleet-Task: $TICKET_UNDER\"],\"turns\":1}]"
expect_allow st1 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_UNDER\nClaude-Budget: 100\ngo" "" "ticket under 80% allowed"
assert_not_contains "$__RUN_STDOUT" "Claude 預算" "ticket under 80% is silent"
# 80-100%: one advisory line
mk st2 "[{\"id\":\"t1\",\"brief\":[\"Lane: tlane\",\"Fleet-Task: $TICKET_ID\"],\"turns\":5}]"
USAGE_JSON=$(node "$REPO_ROOT/scripts/ticket-claude-usage.js" --fleet-task "$TICKET_ID" --session st2 --transcript "$PROJ/st2.jsonl")
TICKET_USD=$(node -e 'console.log(JSON.parse(process.argv[1]).usd)' "$USAGE_JSON")
ADV_BUDGET=$(node -e 'console.log((Number(process.argv[1]) / 0.85).toFixed(4))' "$TICKET_USD")
expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\nClaude-Budget: $ADV_BUDGET\ngo" "" "ticket 80-100% allowed"
assert_contains "$__RUN_STDOUT" "Claude 預算已使用" "ticket 80-100% emits advisory"
# Over budget (>= 100%): warns in Traditional Chinese, does not deny, even with Budget-Ack
OVER_BUDGET=$(node -e 'console.log((Number(process.argv[1]) * 0.5).toFixed(4))' "$TICKET_USD")
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\nClaude-Budget: $OVER_BUDGET\nBudget-Ack: try to bypass\ngo" "" "ticket over budget warns in warn mode"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "ticket over budget names the exhausted budget"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "ticket over budget says it does not block"
# (a) per_ticket_usd with no Claude-Budget line warns over budget
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\ngo" "" "(a) per_ticket_usd with no Claude-Budget warns over budget"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "(a) warning in Traditional Chinese"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "(a) warning does not block"
# (b) Brief Claude-Budget overrides config (both higher and lower)
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\nClaude-Budget: 100\ngo" "" "(b) brief Claude-Budget higher than config raises cap"
assert_not_contains "$__RUN_STDOUT" "Claude 預算已用盡" "(b) a higher Claude-Budget line is not an exhausted-budget warning"
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD=100 AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\nClaude-Budget: $OVER_BUDGET\ngo" "" "(b) brief Claude-Budget lower than config lowers cap"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "(b) a lower Claude-Budget line warns and does not deny"
assert_contains "$__RUN_STDOUT" "在 Agent 提示詞內加一行「Claude-Budget: <美元數>」（整行、行首，無縮排），或在 ~/.autopilot/config.json 的 subagent_budget.per_ticket_usd 調整預設" "(b) warning includes how-to-raise instructions"
# (b2) Inline-in-header Claude-Budget is NOT parsed (must be standalone line at line start)
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet | Claude-Budget: 100\nLane: tlane\nFleet-Task: $TICKET_ID\ngo" "" "(b2) inline-in-header Claude-Budget is ignored"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "(b2) ignored inline budget still warns on the config cap"
# (b3) Prompt-file referenced brief with Claude-Budget is parsed
printf 'Engine: sonnet\nLane: tlane\nFleet-Task: %s\nClaude-Budget: 100\n' "$TICKET_ID" >"$REPO/brief.md"
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\nRead $REPO/brief.md\n" "" "(b3) prompt-file referenced Claude-Budget raises cap"
# (c) Spend written by session A blocks session B on the same ticket (cross-session ledger)
TICKET_CROSS="01M7ZKZ8D4511JJ451P71J73R4"
mk st_a "[{\"id\":\"ta1\",\"brief\":[\"Lane: tlane\",\"Fleet-Task: $TICKET_CROSS\"],\"turns\":5}]"
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st_a "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_CROSS\nClaude-Budget: 100\ngo" "" "(c) session A records spend to ledger"
printf '{"hook_event_name":"SubagentStop","session_id":"st_a","transcript_path":"%s/st_a.jsonl"}\n' "$PROJ" | node "$HOOKS_DIR/$HOOK" >/dev/null
ONCE_BUDGET=$(node -e 'console.log((Number(process.argv[1]) * 1.5).toFixed(4))' "$TICKET_USD")
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$ONCE_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st_once "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_CROSS\ngo" "" "PreToolUse then SubagentStop books spend once"
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st_b "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_CROSS\ngo" "" "(c) session B warned by session A spend on same ticket"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "(c) session B warning in Traditional Chinese"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "(c) cross-session spend does not deny"
# (c2) Dispatch then session ends (SubagentStop books final dispatch) -> new session sees the spend
TICKET_LAST="01M7ZKZ8D4511JJ451P71J73R5"
mk st_last "[{\"id\":\"tl1\",\"brief\":[\"Lane: tlane\",\"Fleet-Task: $TICKET_LAST\"],\"turns\":5}]"
printf '{"hook_event_name":"SubagentStop","session_id":"st_last","transcript_path":"%s/st_last.jsonl"}\n' "$PROJ" | node "$HOOKS_DIR/$HOOK" >/dev/null
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st_next "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_LAST\ngo" "" "dispatch then session ends -> new session sees the spend"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "SubagentStop-booked spend warns the new session"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "SubagentStop-booked spend does not deny"
# (d) Ticketless brief unaffected
AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$OVER_BUDGET" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow st2 "Engine: sonnet\nLane: tlane\ngo" "" "(d) ticketless brief unaffected by per_ticket_usd"
# Kill switch: AUTOPILOT_TICKET_BUDGET=0 disables ticket ceiling
AUTOPILOT_TICKET_BUDGET=0 expect_allow st2 "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_ID\nClaude-Budget: $OVER_BUDGET\ngo" "" "AUTOPILOT_TICKET_BUDGET=0 disables ticket ceiling"
assert_not_contains "$__RUN_STDOUT" "Claude 預算已用盡" "AUTOPILOT_TICKET_BUDGET=0 emits no exhausted-budget warning"
# 10x of the prompt amount denies; just under 10x still only warns. Budget-Ack does not pass the deny.
# A fresh ticket and session, so the 10-minute reopen guard and the earlier ledger do not apply.
TICKET_HARD="01M7ZKZ8D4511JJ451P71J73RH"
mk sthard "[{\"id\":\"th1\",\"brief\":[\"Lane: tlane\",\"Fleet-Task: $TICKET_HARD\"],\"turns\":5}]"
HARD_JSON=$(node "$REPO_ROOT/scripts/ticket-claude-usage.js" --fleet-task "$TICKET_HARD" --session sthard --transcript "$PROJ/sthard.jsonl")
HARD_USD=$(node -e 'console.log(JSON.parse(process.argv[1]).usd)' "$HARD_JSON")
HARD_BUDGET=$(node -e 'console.log((Number(process.argv[1]) * 0.09).toFixed(4))' "$HARD_USD")
UNDER_HARD=$(node -e 'console.log((Number(process.argv[1]) * 0.2).toFixed(4))' "$HARD_USD")
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow sthard "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_HARD\nClaude-Budget: $UNDER_HARD\ngo" "" "ticket under 10x still allows"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "ticket under 10x warns"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "ticket under 10x does not deny"
AUTOPILOT_SUBAGENT_BUDGET_MODE=warn fire sthard "Engine: sonnet\nLane: tlane\nFleet-Task: $TICKET_HARD\nClaude-Budget: $HARD_BUDGET\nBudget-Ack: try to bypass the hard line\ngo"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "ticket at 10x denies"
assert_contains "$__RUN_STDOUT" "10 倍" "ticket at 10x names the multiple"
assert_not_contains "$__RUN_STDOUT" "只警告，不擋" "ticket at 10x is not the warn line"

# ---- single-line pipe header: Lane: and Role: on one Engine:/Role:/Lane: line ---------------------------
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
mk sl1 "$(node -e 'console.log(JSON.stringify([0,1,2,3].map(i=>({id:"slp"+i,brief:["Engine: sonnet | Role: implementer | Lane: alpha | Size: S"],turns:1}))))')"
expect_deny sl1 'Engine: sonnet | Role: implementer | Lane: alpha | Size: S' "" "SL 5th single-line dispatch denied"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 4, config" "SL reason names lane_dispatch_max 4"
mk sl1b "$(same_lane 4 alpha)"
expect_deny sl1b 'Engine: sonnet | Role: implementer | Lane: alpha | Size: S' "" "SL single-line new dispatch is the 5th"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 4, config" "SL new single-line names the ceiling"
mk sl2 "$(node -e 'console.log(JSON.stringify([0,1,2].map(i=>({id:"slu"+i,brief:["Engine: sonnet | Role: implementer | Lane: alpha | Size: S"],turns:1}))))')"
expect_allow sl2 'Engine: sonnet | Role: implementer | Lane: alpha | Size: S' "" "SL single-line under ceiling allowed"
assert_not_contains "$__RUN_STDOUT" "lane_missing" "SL under ceiling has no lane_missing"
mk sl3 "$(node -e 'console.log(JSON.stringify([0,1,2,3].map(i=>({id:"sli"+i,brief:["Engine: sonnet | Role: implementer | Lane: slrev | Size: S"]})).concat([{id:"slr",brief:["Engine: sonnet | Role: reviewer | Lane: slrev | Size: S"]}])))')"
expect_allow sl3 'Engine: sonnet | Role: reviewer | Lane: slrev | Size: S' "" "SL single-line reviewer excluded from relay count"
expect_deny sl3 'Engine: sonnet | Role: implementer | Lane: slrev | Size: S' "" "SL four single-line implementers deny a 5th"
mk sl4 "$(same_lane 4 alpha)"
expect_allow sl4 'Task: x | Lane: alpha\ngo' "" "prose pipe line does not set the lane"
mk sl5 "$(node -e 'console.log(JSON.stringify([0,1,2].map(i=>({id:"sle"+i,brief:["Lane: slx"]})).concat([{id:"sler",brief:["Engine: sonnet | Role: reviewer | Lane: slx | Size: S"]}])))')"
expect_allow sl5 'Engine: sonnet\nLane: slx\ngo' "" "SL past single-line reviewer takes no relay slot"

AUTOPILOT_SUBAGENT_BUDGET_MODE=warn expect_allow sl1b 'Engine: sonnet | Role: implementer | Lane: alpha | Size: S' "" "SL warn mode stays warn at the ceiling"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "SL warn mode note"

# ---- 失控倍數不再擋 lane_dispatch_max：24/8 對基礎席與一般席都只警告。 ----
unset AUTOPILOT_SUBAGENT_BUDGET_MODE
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=8
mk infra24 "$(same_lane 24 infra)"
infra_fire() {
  FLEET_ADDRESS="fixture/seat/$1" AUTOPILOT_FLEET_ADDRESS="" fire infra24 'Engine: sonnet\nLane: infra\ngo'
}
for seat in pm--claude hangar--claude; do
  infra_fire "$seat"
  assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "infra_${seat}_24_of_8_warns: not denied"
  assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "infra_${seat}_24_of_8_warns: warning context"
  assert_contains "$__RUN_STDOUT" "lane_dispatch_max 8, config" "infra_${seat}_24_of_8_warns: names the ceiling"
  assert_eq 0 "$__RUN_EXIT" "infra_${seat}_24_of_8_warns: exit 0"
done
FLEET_ADDRESS="fixture/seat/lane--claude" AUTOPILOT_FLEET_ADDRESS="" fire infra24 'Engine: sonnet\nLane: infra\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "lane_seat_24_of_8_warns: same 24/8 is not denied"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "lane_seat_24_of_8_warns: warn only"
# (a) remind mode is also a ceiling: each foundation seat at 1x warns, a lane seat denies
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
mk infra9 "$(same_lane 8 infra9)"
for seat in pm--claude hangar--claude; do
  FLEET_ADDRESS="fixture/seat/$seat" AUTOPILOT_FLEET_ADDRESS="" fire infra9 'Engine: sonnet\nLane: infra9\ngo'
  assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "infra_${seat}_remind_8_of_8_warns: not denied"
  assert_contains "$__RUN_STDOUT" "infra seat, not blocking" "infra_${seat}_remind_8_of_8_warns: warning context"
  assert_eq 0 "$__RUN_EXIT" "infra_${seat}_remind_8_of_8_warns: exit 0"
done
FLEET_ADDRESS="fixture/seat/lane--claude" AUTOPILOT_FLEET_ADDRESS="" fire infra9 'Engine: sonnet\nLane: infra9\ngo'
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "lane_seat_remind_8_of_8_denies"
unset AUTOPILOT_SUBAGENT_BUDGET_MODE
# (b) per-ticket Claude budget exhausted: foundation seats and a lane seat both warn.
# One prior dispatch stays under the lane ceiling, so the only hit is per_ticket_usd.
TICKET_INFRA="01M7ZKZ8D4511JJ451P71J73R6"
mk tkinfra "[{\"id\":\"ti1\",\"brief\":[\"Lane: tkinfra\",\"Fleet-Task: $TICKET_INFRA\"],\"turns\":5}]"
TKINFRA_JSON=$(node "$REPO_ROOT/scripts/ticket-claude-usage.js" --fleet-task "$TICKET_INFRA" --session tkinfra --transcript "$PROJ/tkinfra.jsonl")
TKINFRA_USD=$(node -e 'console.log(JSON.parse(process.argv[1]).usd)' "$TKINFRA_JSON")
TKINFRA_OVER=$(node -e 'console.log((Number(process.argv[1]) * 0.5).toFixed(4))' "$TKINFRA_USD")
for seat in pm--claude hangar--claude; do
  FLEET_ADDRESS="fixture/seat/$seat" AUTOPILOT_FLEET_ADDRESS="" \
    AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$TKINFRA_OVER" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn \
    fire tkinfra "Engine: sonnet\nLane: tkinfra\nFleet-Task: $TICKET_INFRA\ngo"
  assert_not_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "infra_${seat}_per_ticket_exhausted_warns: not denied"
  assert_contains "$__RUN_STDOUT" "只警告，不擋" "infra_${seat}_per_ticket_exhausted_warns: warning context"
  assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "infra_${seat}_per_ticket_exhausted_warns: names exhausted budget"
  assert_eq 0 "$__RUN_EXIT" "infra_${seat}_per_ticket_exhausted_warns: exit 0"
done
FLEET_ADDRESS="fixture/seat/lane--claude" AUTOPILOT_FLEET_ADDRESS="" \
  AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD="$TKINFRA_OVER" AUTOPILOT_SUBAGENT_BUDGET_MODE=warn \
  fire tkinfra "Engine: sonnet\nLane: tkinfra\nFleet-Task: $TICKET_INFRA\ngo"
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "lane_seat_per_ticket_exhausted_warns"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "lane_seat_per_ticket_exhausted_warns: names exhausted budget"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "lane_seat_per_ticket_exhausted_warns: does not block"
unset FLEET_ADDRESS
# (c) clearing INFRA_SEAT_MEMBERS makes the pm 24/8 case deny
node -e '
  const hook = require(process.argv[1]);
  hook.INFRA_SEAT_MEMBERS.clear();
  process.env.FLEET_ADDRESS = "fixture/seat/pm--claude";
  process.env.AUTOPILOT_FLEET_ADDRESS = "";
  const payload = JSON.parse(process.argv[2]);
  hook.run(payload);
' "$HOOKS_DIR/$HOOK" "$(payload infra24 'Engine: sonnet\nLane: infra\ngo')" >"$TEST_TMP/infra-cleared.out"
assert_not_contains "$(cat "$TEST_TMP/infra-cleared.out")" '"permissionDecision"' "infra_exception_removed_pm_24_still_warns"
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=4
unset FLEET_ADDRESS

# ---- PM 01M9157ZDD: default $25 warns; the 3rd reopen of one Fleet-Task inside 10 minutes denies. ----
unset AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD AUTOPILOT_SUBAGENT_BUDGET_MODE AUTOPILOT_TICKET_BUDGET
TICKET_USD25="01M7ZKZ8D4511JJ451P71J73R7"
# One assistant turn on this fixture is $0.005, so 4000 turns ($20) stay under the default 25 and 5001 ($25.005) cross it.
mk usd_under "[{\"id\":\"uu\",\"brief\":[\"Lane: usd\",\"Fleet-Task: $TICKET_USD25\"],\"turns\":4000}]"
expect_allow usd_under "Engine: sonnet\nLane: usd\nFleet-Task: $TICKET_USD25\ngo" "" "under default 25 USD is allowed"
assert_not_contains "$__RUN_STDOUT" "Claude 預算已用盡" "under default 25 USD is silent about an exhausted budget"
mk usd_over "[{\"id\":\"uo\",\"brief\":[\"Lane: usd\",\"Fleet-Task: $TICKET_USD25\"],\"turns\":5001}]"
expect_allow usd_over "Engine: sonnet\nLane: usd\nFleet-Task: $TICKET_USD25\ngo" "" "over default 25 USD is not denied"
assert_contains "$__RUN_STDOUT" "只警告，不擋" "over default 25 USD only warns"
assert_contains "$__RUN_STDOUT" "Claude 預算已用盡" "over default 25 USD names the exhausted budget"
# A Claude-Budget line still overrides the default 25.
expect_allow usd_over "Engine: sonnet\nLane: usd\nFleet-Task: $TICKET_USD25\nClaude-Budget: 100\ngo" "" "Claude-Budget above spend overrides the default 25"
assert_not_contains "$__RUN_STDOUT" "Claude 預算已用盡" "Claude-Budget above spend is not an exhausted-budget warning"

# 2 prior starts = this dispatch is the 2nd reopen (allowed). 3 prior starts = the 3rd reopen (denied).
TICKET_SPIN="01M7ZKZ8D4511JJ451P71J73R8"
spin_agents() { node -e 'const [n,age,id,ticket,extra]=process.argv.slice(1); const a=[]; for (let i=0;i<+n;i++) a.push(Object.assign({id:id+"-"+i,brief:["Lane: spin","Fleet-Task: "+ticket],body:"go",turns:1,ageMs:+age},JSON.parse(extra||"{}"))); console.log(JSON.stringify(a))' "$1" "$2" "$3" "$TICKET_SPIN" "${4:-}"; }
mk spin2 "$(spin_agents 2 60000 s2)"
expect_allow spin2 "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\ngo" "" "2nd reopen inside 10 minutes is not denied"
assert_not_contains "$__RUN_STDOUT" "重開" "2nd reopen does not mention the reopen block"
mk spin3 "$(spin_agents 3 60000 s3 '{"brief":["Lane: spin","Fleet-Task: '"$TICKET_SPIN"'","Budget-Ack: owner said keep going"]}')"
expect_deny spin3 "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\nBudget-Ack: owner said keep going\ngo" "" "3rd reopen inside 10 minutes is denied"
assert_contains "$__RUN_STDOUT" "第 3 次重開" "3rd reopen names the block"
assert_contains "$__RUN_STDOUT" "$TICKET_SPIN" "3rd reopen names the Fleet-Task"
# PM 01M917P7Y5: only the same brief with no output counts. Parallel dispatches with another scope are never capped.
mk spinpar "$(spin_agents 5 60000 sp '{"brief":["Lane: spin","Fleet-Task: '"$TICKET_SPIN"'","Account: other"]}')"
expect_allow spinpar "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\ngo" "" "five parallel starts with another brief are not a reopen block"
assert_not_contains "$__RUN_STDOUT" "第 3 次重開" "different briefs do not trip the reopen block"
mk spinout "$(spin_agents 3 60000 so '{"writes":true}')"
expect_allow spinout "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\ngo" "" "three same-brief starts that wrote output are not a reopen block"
assert_not_contains "$__RUN_STDOUT" "第 3 次重開" "starts with output do not trip the reopen block"
for gitcmd in 'git -C /repo commit -m done' 'git -c push.default=current push' "git -C '/tmp/a;b' commit -m done" 'FOO=1 git commit -m x' 'if git commit -m x; then :; fi' '{ git push; }' '! git push' 'git -C /r \\\n commit -m x'; do
  mk spingit "$(spin_agents 3 60000 sg "{\"bash\":\"$gitcmd\"}")"
  expect_allow spingit "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\ngo" "" "same-brief starts that ran '$gitcmd' are output, not a reopen block"
done
for rocmd in 'git log --grep commit' 'git diff -- commit' "printf '%s' git commit" 'git log # ; git commit' 'git --version commit' 'git -v commit' 'git --exec-path /tmp commit'; do
  mk spinro "$(spin_agents 3 60000 sr "{\"brief\":[\"Lane: spin\",\"Fleet-Task: $TICKET_SPIN\",\"Budget-Ack: owner said keep going\"],\"bash\":\"$rocmd\"}")"
  expect_deny spinro "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\nBudget-Ack: owner said keep going\ngo" "" "read-only '$rocmd' is not output, reopen still denied"
done
# Same three starts, but older than 10 minutes: not counted.
mk spinold "$(spin_agents 3 660000 sold)"
expect_allow spinold "Engine: sonnet\nLane: spin\nFleet-Task: $TICKET_SPIN\ngo" "" "3 starts older than 10 minutes are not a reopen block"
assert_not_contains "$__RUN_STDOUT" "第 3 次重開" "starts outside 10 minutes do not trip the reopen block"

finalize_test
