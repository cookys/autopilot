#!/usr/bin/env bash
# LANE DISPATCH CALIBRATION (Fleet-Task 01M9E7214EB4450HE5XH3CGBDT): the lane dispatch ceiling is no longer a fixed
# 40. The hook keeps <liveBase>/subagent-budget/dispatch-history.jsonl (one row per counted dispatch of a lane:
# {lane, day, n}); with >= 7 days of history inside the last 14 the ceiling is floor(p90(daily n) * 1.25), floored
# up to lane_dispatch_max; fewer days fall back to the configured ceiling. An explicit lane_dispatch_max (env or
# config) always wins. The warning names the effective ceiling and its source (p90-calibrated / config / default).
# Sandbox: HOME, AUTOPILOT_LIVE_DIR (lib.sh), TMPDIR all live under TEST_TMP; the history file is written there.
. "$(dirname "$0")/lib.sh"

FIX="$HOOKS_DIR/tests/lib/subagent-budget-fixture.js"
NOW=1790000000000
export AUTOPILOT_SUBAGENT_BUDGET_NOW_MS=$NOW
export AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK=1
unset AUTOPILOT_SUBAGENT_BUDGET_MODE AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX AUTOPILOT_AGENT_ACTIVITY
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
REPO="$TEST_TMP/repo"; mkdir -p "$REPO"
git -C "$REPO" init -q 2>/dev/null
PROJ="$TEST_TMP/claude/projects/p"; mkdir -p "$PROJ"
HOOK=subagent-budget.js
HIST="$AUTOPILOT_LIVE_DIR/subagent-budget/dispatch-history.jsonl"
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
# seed_hist <lane> <comma-separated daily counts>: one history row per day (day = NOW - i days); a 0 count is skipped.
seed_hist() {
  node -e '
    const fs=require("fs"), path=require("path");
    const [file,lane,now,countsArg]=process.argv.slice(1);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows=[];
    countsArg.split(",").forEach((s,i)=>{
      const n=Number(s.trim());
      if (!(n>=1)) return;
      const day=new Date(Number(now)-i*86400000).toISOString().slice(0,10);
      rows.push(JSON.stringify({lane, day, n, at:new Date(Number(now)).toISOString()}));
    });
    fs.writeFileSync(file, rows.length?rows.join("\n")+"\n":"");
  ' "$HIST" "$1" "$NOW" "$2"
}

# ---- p90 calibration: 14 days of 90/day -> ceiling floor(90*1.25)=112, source p90-calibrated -----------------------
seed_hist cal90 '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk cal60 "$(same_lane 60 cal90)"
expect_allow cal60 'Engine: sonnet\nLane: cal90\ngo' "" "p90: 60 dispatches of a 90/day lane are under the calibrated ceiling"
mk cal113 "$(same_lane 113 cal90)"
expect_deny cal113 'Engine: sonnet\nLane: cal90\ngo' "" "p90: 113 dispatches are over the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "p90: warning names the calibrated ceiling and its source"

# p90 is the nearest-rank ceiling index over the 14 daily counts (index ceil(0.9*14)-1 = 12, the 13th largest):
# 13 days of 20 + 1 day of 3 -> p90 = 20, ceiling floor(20*1.25) = 25, but the floor is lane_dispatch_max 40.
seed_hist cal20 '20,20,20,20,20,20,20,20,20,20,20,20,20,3'
mk cal41 "$(same_lane 41 cal20)"
expect_deny cal41 'Engine: sonnet\nLane: cal20\ngo' "" "p90 floor: 41 dispatches of a 20/day lane trip the floored ceiling 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, p90-calibrated" "p90 floor: the floored ceiling is still named p90-calibrated"
# A busy day lifts p90 above the floor: 13 days of 90 + 1 day of 5 -> p90 = 90, ceiling 112.
seed_hist cal20b '90,90,90,90,90,90,90,90,90,90,90,90,90,5'
mk cal20b113 "$(same_lane 113 cal20b)"
expect_deny cal20b113 'Engine: sonnet\nLane: cal20b\ngo' "" "p90: 113 dispatches are over the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "p90: busy history names the calibrated ceiling"

# Calibration only relaxes: p90*1.25 below lane_dispatch_max (40) stays 40, still labelled p90-calibrated.
seed_hist cal10 '10,10,10,10,10,10,10'
mk cal10x "$(same_lane 41 cal10)"
expect_deny cal10x 'Engine: sonnet\nLane: cal10\ngo' "" "p90 floor: 41 dispatches of a 10/day lane still trip 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, p90-calibrated" "p90 floor: the floored ceiling is still named p90-calibrated"

# ---- fewer than 7 days of history: fall back to lane_dispatch_max (40), source default ------------------------------
seed_hist short6 '90,90,90,90,90,90'
mk short41 "$(same_lane 41 short6)"
expect_deny short41 'Engine: sonnet\nLane: short6\ngo' "" "short history: 41 dispatches trip the default ceiling 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "short history: warning names the default ceiling and its source"

# A lane the history does not know: default ceiling, no crash, no calibration.
mk unknown41 "$(same_lane 41 never-seen)"
expect_deny unknown41 'Engine: sonnet\nLane: never-seen\ngo' "" "unknown lane: 41 dispatches trip the default ceiling 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "unknown lane: warning names the default ceiling"

# ---- explicit config wins over calibration (operator override first) ------------------------------------------------
seed_hist cfg90 '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk cfg60 "$(same_lane 60 cfg90)"
printf '{"subagent_budget":{"lane_dispatch_max":30}}' >"$AUTOPILOT_CONFIG_FILE"
expect_deny cfg60 'Engine: sonnet\nLane: cfg90\ngo' "" "config: explicit lane_dispatch_max 30 beats the p90 history"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 30, config" "config: warning names the config ceiling and its source"
printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"

# Explicit env wins the same way.
export AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX=50
mk env60 "$(same_lane 60 cfg90)"
expect_deny env60 'Engine: sonnet\nLane: cfg90\ngo' "" "env: explicit lane_dispatch_max 50 beats the p90 history"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 50, config" "env: warning names the env ceiling and its source"
unset AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX

# ---- the hook records its own counted dispatches --------------------------------------------------------------------
# One lane, one session, 3 existing dispatches (under the default ceiling): the 4th is allowed. Each hook invocation
# appends exactly ONE row whose `n` is the lane's counted dispatches today including this call — so a lane seeded at
# n=2 grows to n=3 after the next counted dispatch of the same day.
rm -f "$HIST"
mk rec4 "$(same_lane 4 rec)"
seed_hist rec '2'
expect_allow rec4 'Engine: sonnet\nLane: rec\ngo' "" "record: the 4th dispatch of the lane is allowed"
assert_file_exists "$HIST" "record: the history file exists after counted dispatches"
REC_LANES=$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const today=new Date(Number(process.argv[2])).toISOString().slice(0,10);const mine=rows.filter(r=>r.lane==="rec"&&r.day===today);console.log(mine.length+" "+(mine.length===2&&mine[0].n===2&&mine[1].n===3?"ok":"bad"))' "$HIST" "$NOW" 2>&1)
assert_eq "2 ok" "$REC_LANES" "record: one row per invocation with the running same-day count (seeded 2, appended 3)"
# Reviewers take no dispatch slot, so a reviewer-only session records nothing.
rm -f "$HIST"
mk revonly '[{"id":"r1","brief":["Lane: revrec","Role: reviewer"],"turns":1}]'
fire revonly 'Engine: sonnet\nRole: reviewer\nLane: revrec\ngo'
assert_file_absent "$HIST" "record: a reviewer-only dispatch writes no history row"

# ---- negative control: history cannot lift a ceiling the operator pinned in config ----------------------------------
# With 90/day of history but an explicit config ceiling of 30, the 31st dispatch still trips (deny in remind) — the
# calibration never overrides an operator-set lane_dispatch_max. The same dispatch under NO history only trips at 41.
seed_hist neg90 '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk neg31 "$(same_lane 31 neg90)"
printf '{"subagent_budget":{"lane_dispatch_max":30}}' >"$AUTOPILOT_CONFIG_FILE"
expect_deny neg31 'Engine: sonnet\nLane: neg90\ngo' "" "negative control: config ceiling 30 denies the 31st dispatch despite 90/day history"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 30, config" "negative control: the pinned config ceiling is the one named"
printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"
mk neg31b "$(same_lane 31 neg90)"
expect_allow neg31b 'Engine: sonnet\nLane: neg90\ngo' "" "negative control: without the config ceiling the same 31 dispatches are under 40"

# ---- warn mode: the same calibrated ceiling only warns, never denies -----------------------------------------------
unset AUTOPILOT_SUBAGENT_BUDGET_MODE
seed_hist warn90 '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk warn60 "$(same_lane 60 warn90)"
fire warn60 'Engine: sonnet\nLane: warn90\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "warn mode: 60 dispatches under the calibrated ceiling are not denied"
fire warn60 'Engine: sonnet\nLane: warn90\ngo'  # second call: now 61 recorded dispatches; still under 112
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "warn mode: still not denied above 60"

finalize_test