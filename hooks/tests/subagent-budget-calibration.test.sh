# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# LANE DISPATCH CALIBRATION (Fleet-Task 01M9E7214EB4450HE5XH3CGBDT): the lane dispatch ceiling is no longer a fixed
# 40. The hook reads TWO sources for a lane's per-day dispatch counts:
#   1. <liveBase>/subagent-budget/dispatch-history.jsonl — one line per counted dispatch EVENT of a lane
#      ({lane, id, day, corr}); the daily count is the number of DISTINCT ids of that day, so concurrent invocations
#      never collapse a cumulative total. `id` is the identity of the TOOL INVOCATION (never the transcript name:
#      two invocations of one session see the same transcript), `corr` is the dispatch-usage ledger identity of the
#      same dispatch, so a dispatch recorded in BOTH sources counts once no matter which session requests the lane.
#   2. the persistent dispatch-usage ledger (<state dir>/dispatch-usage-YYYYMM.jsonl): rows with a requester.lane,
#      deduplicated by run_id — a lane with 14 days of recorded dispatch activity is calibrated on day one.
# Calibration reads the 14 COMPLETED days PRECEDING today (today's own growing count never moves the ceiling during
# the day's own spike) and needs >= 7 such days; then ceiling = floor(p90(daily n) * 1.25) with NO floor (a quiet
# lane gets a quiet ceiling). Fewer days fall back to the configured ceiling. An explicit lane_dispatch_max (env or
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
# Production history writes go through ensurePrivateDir only. This sandbox maps
# ancestors to overflow uid 65534, so the walk refuses every real path. Remap
# those overflow-owned ancestors to uid 0 for this suite's hook processes; the
# real walk still refuses a symlink leaf and a world-writable leaf.
if ! node -e '
  const rp = require(process.argv[1]);
  const dir = process.argv[2];
  process.exit(rp.evaluatePrivateDir(dir).decision === "refuse" ? 1 : 0);
' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$AUTOPILOT_LIVE_DIR/subagent-budget" 2>/dev/null; then
  cat > "$TEST_TMP/overflow-private-dir-preload.js" <<'JS'
'use strict';
const Module = require('module');
const fs = require('fs');
const OVERFLOW_UID = 65534;
function remapStat(st) {
  if (st && st.uid === OVERFLOW_UID) st.uid = 0;
  return st;
}
const wrappedFs = new Proxy(fs, {
  get(target, prop) {
    if (prop === 'lstatSync') return (p, o) => remapStat(target.lstatSync(p, o));
    if (prop === 'statSync') return (p, o) => remapStat(target.statSync(p, o));
    const v = target[prop];
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const exp = origLoad.apply(this, arguments);
  if (exp && typeof exp.ensurePrivateDir === 'function' && !exp.__overflowWrapped
      && String(request).includes('runtime-paths')) {
    const innerEnsure = exp.ensurePrivateDir;
    const innerEval = exp.evaluatePrivateDir;
    exp.ensurePrivateDir = (target, deps) => innerEnsure(target, Object.assign({ fs: wrappedFs }, deps || {}));
    if (typeof innerEval === 'function') {
      exp.evaluatePrivateDir = (target, deps, depth) => innerEval(target, Object.assign({ fs: wrappedFs }, deps || {}), depth);
    }
    exp.__overflowWrapped = true;
  }
  return exp;
};
JS
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require $TEST_TMP/overflow-private-dir-preload.js"
fi
# The persistent dispatch-usage ledger lives in the state dir. Isolation mirrors lib/dispatch-usage.js ledgerDir:
# an explicit AUTOPILOT_STATE_DIR wins; an AUTOPILOT_LIVE_DIR without it is the isolation request the writer honours.
STATE_DIR="$TEST_TMP/state"; mkdir -p "$STATE_DIR"
export AUTOPILOT_STATE_DIR="$STATE_DIR"
# The hook's dispatch-correlation identity reads these from the environment (a rail exports AUTOPILOT_PARENT_RUN_ID
# to its child; a depth-0 session keys its ledger row by tool_use_id). This suite tests the hook in isolation, so
# the rail identity must never leak in from the invoking session.
unset AUTOPILOT_PARENT_RUN_ID AUTOPILOT_ROOT_RUN_ID
mk() { node "$FIX" "$PROJ" "$1" "${3:-$NOW}" "$2"; }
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
# seed_hist <lane> <comma-separated daily counts over the COMPLETED days>: one event row per unit of a day
# (day = NOW - (i+1) days; a 0 count is skipped). Distinct ids per day make the day's count = number of ids.
seed_hist() {
  node -e '
    const fs=require("fs"), path=require("path");
    const [file,lane,now,countsArg]=process.argv.slice(1);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows=[];
    countsArg.split(",").forEach((s,i)=>{
      const n=Number(s.trim());
      if (!(n>=1)) return;
      const day=new Date(Number(now)-(i+1)*86400000).toISOString().slice(0,10);
      for (let k=0;k<n;k++) rows.push(JSON.stringify({lane, id:`${lane}-${i}-${k}`, day, at:new Date(Number(now)).toISOString()}));
    });
    fs.writeFileSync(file, rows.length?rows.join("\n")+"\n":"");
  ' "$HIST" "$1" "$NOW" "$2"
}
# seed_usage <lane> <comma-separated daily counts over the COMPLETED days>: dispatch-usage ledger rows in the UTC
# month of each day (a start row + a finished row of the SAME run_id must collapse to one dispatch).
seed_usage() {
  node -e '
    const fs=require("fs"), path=require("path");
    const [dir,lane,now,countsArg]=process.argv.slice(1);
    fs.mkdirSync(dir, { recursive: true });
    const byMonth=new Map();
    countsArg.split(",").forEach((s,i)=>{
      const n=Number(s.trim());
      if (!(n>=1)) return;
      const ms=Number(now)-(i+1)*86400000;
      const d=new Date(ms);
      const ym=`${d.getUTCFullYear()}${String(d.getUTCMonth()+1).padStart(2,"0")}`;
      let rows=byMonth.get(ym); if (!rows) { rows=[]; byMonth.set(ym, rows); }
      for (let k=0;k<n;k++) {
        const run_id=`${lane}-u${i}-${k}`;
        const base={schema:"dispatch_usage/1", run_id, status:"done", started_at:Math.floor(ms/1000), ended_at:Math.floor(ms/1000)+5, runner:"claude", usage:{input_tokens:1,output_tokens:1}, usage_source:"provider_response", provider_session_id:`ps-${run_id}`, requester:{member:null, session_id:"other-session", lane}};
        rows.push(JSON.stringify(base));
        rows.push(JSON.stringify(Object.assign({}, base, {status:"running", ended_at:null})));
      }
    });
    for (const [ym, rows] of byMonth) fs.writeFileSync(path.join(dir, `dispatch-usage-${ym}.jsonl`), rows.join("\n")+"\n");
  ' "$STATE_DIR" "$1" "$NOW" "$2"
}

# ---- p90 calibration: 14 COMPLETED days of 90/day -> ceiling floor(90*1.25)=112, source p90-calibrated ------------
seed_hist cal90 '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk cal60 "$(same_lane 60 cal90)"
expect_allow cal60 'Engine: sonnet\nLane: cal90\ngo' "" "p90: 60 dispatches of a 90/day lane are under the calibrated ceiling"
mk cal113 "$(same_lane 113 cal90)"
expect_deny cal113 'Engine: sonnet\nLane: cal90\ngo' "" "p90: 113 dispatches are over the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "p90: warning names the calibrated ceiling and its source"

# p90 is the nearest-rank ceiling index over the 14 daily counts (index ceil(0.9*14)-1 = 12, the 13th largest):
# 13 days of 20 + 1 day of 3 -> p90 = 20, ceiling floor(20*1.25) = 25. There is NO floor: the default 40 does not
# hold a quiet lane up (an operator who wants 40 sets lane_dispatch_max explicitly).
seed_hist cal20 '20,20,20,20,20,20,20,20,20,20,20,20,20,3'
mk cal26 "$(same_lane 26 cal20)"
expect_deny cal26 'Engine: sonnet\nLane: cal20\ngo' "" "no floor: 26 dispatches of a 20/day lane trip the calibrated ceiling 25"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 25, p90-calibrated" "no floor: the calibrated ceiling is named p90-calibrated"
mk cal20 "$(same_lane 20 cal20)"
expect_allow cal20 'Engine: sonnet\nLane: cal20\ngo' "" "no floor: 20 dispatches are under the calibrated ceiling 25"
# A busy day lifts p90 above the quiet one: 13 days of 90 + 1 day of 5 -> p90 = 90, ceiling 112.
seed_hist cal20b '90,90,90,90,90,90,90,90,90,90,90,90,90,5'
mk cal20b113 "$(same_lane 113 cal20b)"
expect_deny cal20b113 'Engine: sonnet\nLane: cal20b\ngo' "" "p90: 113 dispatches are over the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "p90: busy history names the calibrated ceiling"

# Calibration is honest in BOTH directions: a quiet lane's p90*1.25 below the default 40 stays low (10/day -> 12),
# still labelled p90-calibrated. The 13th dispatch of such a lane trips it.
seed_hist cal10 '10,10,10,10,10,10,10'
mk cal10x "$(same_lane 13 cal10)"
expect_deny cal10x 'Engine: sonnet\nLane: cal10\ngo' "" "no floor: 13 dispatches of a 10/day lane trip the calibrated ceiling 12"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 12, p90-calibrated" "no floor: the low calibrated ceiling is still named p90-calibrated"

# ---- the moving ceiling: today's growing count never moves it -------------------------------------------------------
# Seven previous days of 90 -> p90 = 90 -> ceiling 112 no matter how many dispatches the lane adds TODAY. An earlier
# build counted today too: 112 dispatches today became the nearest-rank p90 of eight observations and lifted the
# ceiling to 140, so the ceiling rose during the very spike it should catch. Today's events are recorded (the
# history file grows) but calibration must stay at 112.
seed_hist move90 '90,90,90,90,90,90,90'
mk move113 "$(same_lane 113 move90)"
expect_deny move113 'Engine: sonnet\nLane: move90\ngo' "" "moving ceiling: 113 dispatches trip 112 even though today is a spike day"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "moving ceiling: today's 113 did not lift the ceiling to 140"
# The boundary itself: the ceiling is a ">= limit" gate (the 4th dispatch of a ceiling-4 lane is the 4th, denied).
# 112 dispatches today are AT the calibrated ceiling 112 -> denied with the calibrated warning; 111 is allowed with
# no lane warning. The ceiling stays 112 no matter that today's own count is part of the spike (it is excluded from
# calibration, so today's 112 never lifted the ceiling to 140 the way the old build's eight-observation p90 did).
rm -f "$HIST"
seed_hist move90b '90,90,90,90,90,90,90'
mk move111 "$(same_lane 111 move90b)"
expect_allow move111 'Engine: sonnet\nLane: move90b\ngo' "" "moving ceiling boundary: 111 dispatches today are under the calibrated ceiling 112"
assert_not_contains "$__RUN_STDOUT" "lane_dispatch_max" "moving ceiling boundary: no lane warning at 111"
mk move112 "$(same_lane 112 move90b)"
expect_deny move112 'Engine: sonnet\nLane: move90b\ngo' "" "moving ceiling boundary: 112 dispatches today trip the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "moving ceiling boundary: the ceiling is still 112 (today did not lift it to 140)"

# ---- fewer than 7 days of history: fall back to lane_dispatch_max (40), source default ------------------------------
seed_hist short6 '90,90,90,90,90,90'
mk short41 "$(same_lane 41 short6)"
expect_deny short41 'Engine: sonnet\nLane: short6\ngo' "" "short history: 41 dispatches trip the default ceiling 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "short history: warning names the default ceiling and its source"

# A lane the history does not know: default ceiling, no crash, no calibration.
mk unknown41 "$(same_lane 41 never-seen)"
expect_deny unknown41 'Engine: sonnet\nLane: never-seen\ngo' "" "unknown lane: 41 dispatches trip the default ceiling 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "unknown lane: warning names the default ceiling"

# ---- existing dispatch records count from day one (dispatch-history-source) ------------------------------------------
# The lane has NO rows in the new history file but 14 days of rows in the persistent dispatch-usage ledger: the
# calibration must read them, so day one already calibrates instead of starting at 40. The ledger rows carry a
# requester.lane; a start row and its finished row share one run_id and must collapse to one dispatch.
rm -f "$HIST"
seed_usage usagelane '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk usage60 "$(same_lane 60 usagelane)"
expect_allow usage60 'Engine: sonnet\nLane: usagelane\ngo' "" "ledger source: 60 dispatches of a 90/day ledger lane are under the calibrated ceiling"
mk usage113 "$(same_lane 113 usagelane)"
expect_deny usage113 'Engine: sonnet\nLane: usagelane\ngo' "" "ledger source: 113 dispatches are over the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "ledger source: the warning is calibrated on the existing ledger, not the default 40"

# Ledger rows are NOT skipped by the requesting session (the old own-session skip double-counted the OTHER
# direction): the same 90/day written under the dispatching session id still calibrates — the session is not the
# dedupe key, the corr identity is.
rm -f "$HIST"
seed_usage selfsession '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,lane,now,sid]=process.argv.slice(1);
  const file=path.join(dir, `dispatch-usage-${new Date(Number(now)).toISOString().slice(0,7).replace("-","")}.jsonl`);
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map((l)=>{const r=JSON.parse(l);r.requester.session_id=sid;return JSON.stringify(r);});
  fs.writeFileSync(file, rows.join("\n")+"\n");
' "$STATE_DIR" selfsession "$NOW" self60
mk self60 "$(same_lane 60 selfsession)"
expect_allow self60 'Engine: sonnet\nLane: selfsession\ngo' "" "ledger rows of the requesting session still count: 60 dispatches of a 90/day lane are under the calibrated ceiling"
assert_not_contains "$__RUN_STDOUT" "lane_dispatch_max 40" "ledger rows of the requesting session are not skipped by session identity"
# HISTORY-SOURCE OVERLAP: the same dispatch recorded in BOTH sources counts once, independent of session. The
# history events carry corr = the ledger run_id; the ledger rows of that run_id are dropped for ANY session.
# 7 ledger days of 8/day (56 run ids) + the same 56 dispatches re-recorded as today's history events (same corr,
# the hook's own invocations of them): without the corr dedupe the ledger days would count 8 history ids + 8 runs
# = 16 each, p90 = 16, ceiling 20 — and 15 dispatches would pass. With it each day counts once: p90 = 8,
# ceiling 10, so 15 is denied.
rm -f "$HIST"
seed_usage overlap '8,8,8,8,8,8,8'
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,lane,now,histFile]=process.argv.slice(1);
  const file=path.join(dir, `dispatch-usage-${new Date(Number(now)).toISOString().slice(0,7).replace("-","")}.jsonl`);
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map((l)=>JSON.parse(l));
  const byDay=new Map();
  for (const r of rows) {
    if (r.status!=="running") continue; // one history event per dispatch, keyed by its start row
    const day=new Date(r.started_at*1000).toISOString().slice(0,10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(r.run_id);
  }
  const hist=[];
  for (const [day, runIds] of byDay) for (const runId of runIds) {
    hist.push(JSON.stringify({lane, id:`inv:overlap-${runId}`, day, at:new Date(Number(now)).toISOString(), corr:runId}));
  }
  fs.mkdirSync(path.dirname(histFile), { recursive: true });
  fs.writeFileSync(histFile, hist.join("\n")+"\n");
' "$STATE_DIR" overlap "$NOW" "$HIST"
mk overlap15 "$(same_lane 15 overlap)"
expect_deny overlap15 'Engine: sonnet\nLane: overlap\ngo' "" "overlap: 15 dispatches trip the once-counted ceiling 10 (the overlapping ledger rows did not inflate it to 20)"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 10, p90-calibrated" "overlap: the ceiling counts the overlapping dispatch once"

# MALFORMED-OVERLAP: a history row with a valid lane/day/corr but NO event id is discarded — its corr must NOT be
# registered, or it would suppress the matching valid ledger row of the same day and undercount that day. The
# malformed row's corr names a run id the OLDEST day's LEDGER carries but NO history event owns (a dispatch the
# history never saw): registering the corr early would drop that ledger row, the day would count 9 instead of 10,
# p90 = 9, ceiling 11 — while with corr registered only after the id validates the day counts 10: p90 = 10,
# ceiling 12. Discriminating counts: 11 dispatches trip the buggy ceiling 11 but pass the fixed ceiling 12; 12
# trips both. The oldest day is the p90 index of a 7-day window (ceil(0.9*7)-1 = 6), so the drop moves p90.
rm -f "$HIST"
seed_usage ovlp9 '9,9,9,9,9,9,9'
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,lane,now,histFile]=process.argv.slice(1);
  const file=path.join(dir, `dispatch-usage-${new Date(Number(now)).toISOString().slice(0,7).replace("-","")}.jsonl`);
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean); // keep the seed lines as STRINGS
  const byDay=new Map();
  for (const l of rows) {
    const r=JSON.parse(l);
    if (r.status!=="running") continue;
    const day=new Date(r.started_at*1000).toISOString().slice(0,10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(r.run_id);
  }
  const days=[...byDay.keys()].sort();
  const oldest=days[0]; // the p90-index day of a 7-day window
  const extraRun=`${lane}-extra`; // a run the OLDEST day\x27s ledger carries but NO history event owns
  const ms=new Date(oldest+"T12:00:00Z").getTime();
  const base={schema:"dispatch_usage/1", run_id:extraRun, status:"done", started_at:Math.floor(ms/1000), ended_at:Math.floor(ms/1000)+5, runner:"claude", usage:{input_tokens:1,output_tokens:1}, usage_source:"provider_response", provider_session_id:`ps-${extraRun}`, requester:{member:null, session_id:"other-session", lane}};
  // rows from the seed are JSON STRINGS: append the extra run as strings, never re-encode.
  rows.push(JSON.stringify(base));
  rows.push(JSON.stringify(Object.assign({}, base, {status:"running", ended_at:null})));
  fs.writeFileSync(file, rows.join("\n")+"\n");
  const hist=[];
  for (const day of days) for (const runId of byDay.get(day)) {
    hist.push(JSON.stringify({lane, id:`inv:ovlp-${runId}`, day, at:new Date(Number(now)).toISOString(), corr:runId}));
  }
  // One malformed row: valid lane/day/corr, NO event id. It must not register its corr.
  hist.push(JSON.stringify({lane, corr:extraRun, day:oldest, at:new Date(Number(now)).toISOString()}));
  fs.mkdirSync(path.dirname(histFile), { recursive: true });
  fs.writeFileSync(histFile, hist.join("\n")+"\n");
' "$STATE_DIR" ovlp9 "$NOW" "$HIST"
mk ovlp11 "$(same_lane 11 ovlp9)"
expect_allow ovlp11 'Engine: sonnet\nLane: ovlp9\ngo' "" "malformed-overlap: 11 dispatches are under the once-counted ceiling 12 (the id-less row's corr did not suppress the unowned ledger row to 9/day -> 11)"
assert_not_contains "$__RUN_STDOUT" "lane_dispatch_max" "malformed-overlap: no lane warning at 11 of ceiling 12"
mk ovlp12 "$(same_lane 12 ovlp9)"
expect_deny ovlp12 'Engine: sonnet\nLane: ovlp9\ngo' "" "malformed-overlap: 12 dispatches trip the once-counted ceiling 12"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 12, p90-calibrated" "malformed-overlap: the day counts 10, not 9 — the malformed row registered no corr"

# ---- incomplete-history fallback: a source that exists but yields no usable records falls back to the default --------
# A COMPLETELY MALFORMED history file (every line broken JSON) carries no history at all: the calibration must NOT
# silently succeed on it. The ledger source carries 7 quiet days of 1 dispatch (a lane that ran once a day): if the
# malformed history file were treated as "no history", the count would silently calibrate on the surviving source —
# p90 = 1, ceiling 1 — instead of throwing to the default ceiling 40. 2 dispatches trip ceiling 1 but pass 40.
# The history append of THIS call would normally give the corrupt file one valid row; the live dir is made
# non-private so ensurePrivateDir refuses the append and the file is read exactly as written (then restored).
rm -f "$HIST"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl
seed_usage quietsrc '1,1,1,1,1,1,1'
printf 'this is not json\n{{{broken\n' >"$HIST"
chmod 777 "$(dirname "$HIST")"
mk quietsrc2 "$(same_lane 2 quietsrc)"
expect_allow quietsrc2 'Engine: sonnet\nLane: quietsrc\ngo' "" "malformed history: 2 dispatches pass the default 40 (the corrupt file did not silently calibrate ceiling 1 on the surviving quiet source)"
assert_not_contains "$__RUN_STDOUT" "lane_dispatch_max" "malformed history: no lane warning at 2 of the default 40"
mk quietsrc41 "$(same_lane 41 quietsrc)"
expect_deny quietsrc41 'Engine: sonnet\nLane: quietsrc\ngo' "" "malformed history: 41 dispatches trip the default ceiling 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "malformed history: the warning names the default ceiling"
chmod 700 "$(dirname "$HIST")"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl

# A corrupt MONTHLY ledger must fail even when an EARLIER file supplied valid rows (cross-month case): the window
# spans two months, the older month is valid (7 days of 90) and the newer month is garbage. Per-file parse success
# is the old check: the ledger days must not silently calibrate on the surviving file's 7 days (ceiling 112 would
# deny at 113); the failure goes to the default ceiling 40 instead.
# CLOCK SEAM: the suite clock (2026-09-21) puts the whole 14-day window in September, so an "older month" file
# would collide with the newer one. This section runs at a clock early in September: the window then spans
# 202608 (days 2..8 back) and 202609 (day 1 back), the valid rows land in dispatch-usage-202608.jsonl and the
# garbage in dispatch-usage-202609.jsonl — two DIFFERENT files, and the base's global rows.length check masks
# the corrupt newer file because the older one supplied valid rows.
rm -f "$HIST"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl
NOW2=$(node -e 'console.log(new Date("2026-09-02T12:00:00Z").getTime())')
export AUTOPILOT_SUBAGENT_BUDGET_NOW_MS=$NOW2
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,lane,now]=process.argv.slice(1);
  fs.mkdirSync(dir, { recursive: true });
  const rows=[];
  for (let i=2;i<=8;i++) {
    const ms=Number(now)-i*86400000;
    for (let k=0;k<90;k++) {
      const run_id=`${lane}-x${i}-${k}`;
      rows.push(JSON.stringify({schema:"dispatch_usage/1", run_id, status:"done", started_at:Math.floor(ms/1000), ended_at:Math.floor(ms/1000)+5, runner:"claude", usage:{input_tokens:1,output_tokens:1}, usage_source:"provider_response", provider_session_id:`ps-${run_id}`, requester:{member:null, session_id:"other-session", lane}}));
    }
  }
  const older=path.join(dir, `dispatch-usage-${new Date(Number(now)-8*86400000).toISOString().slice(0,7).replace("-","")}.jsonl`);
  fs.writeFileSync(older, rows.join("\n")+"\n");
  const newer=path.join(dir, `dispatch-usage-${new Date(Number(now)).toISOString().slice(0,7).replace("-","")}.jsonl`);
  fs.writeFileSync(newer, "total garbage, not jsonl\n");
' "$STATE_DIR" crosslane "$NOW2"
mk cross41 "$(same_lane 41 crosslane)" "$NOW2"
expect_deny cross41 'Engine: sonnet\nLane: crosslane\ngo' "" "cross-month: a corrupt monthly ledger fails even though an earlier file supplied valid rows (41 trips the default 40)"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "cross-month: the warning names the default ceiling"
# Restore the suite clock and clean up: the garbage ledger and this lane's history must not leak into the sections below.
export AUTOPILOT_SUBAGENT_BUDGET_NOW_MS=$NOW
rm -f "$HIST"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl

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

# ---- the hook records one event per dispatch attempt ------------------------------------------------------------------
# First dispatch of an empty window: the OLD code gated on c.laneDispatches > 0 and skipped recording the first
# dispatch of every empty lane window. One session, one lane, no prior rows: this invocation must append exactly one
# event (the first attempt IS an eligible dispatch the ceiling saw).
rm -f "$HIST"
mk rec1 "$(same_lane 1 rec)"
expect_allow rec1 'Engine: sonnet\nLane: rec\ngo' "" "record: the first dispatch of an empty lane window is allowed"
assert_file_exists "$HIST" "record: the first dispatch of an empty window writes the history file"
REC_LANES=$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const today=new Date(Number(process.argv[2])).toISOString().slice(0,10);const mine=rows.filter(r=>r.lane==="rec"&&r.day===today);console.log(mine.length+" "+(mine.length===1&&typeof mine[0].id==="string"&&mine[0].id?"ok":"bad"))' "$HIST" "$NOW" 2>&1)
assert_eq "1 ok" "$REC_LANES" "record: exactly one event with an id for the first dispatch of the window"
# A SECOND invocation of the same session on the same lane: the event id is the identity of THIS tool invocation
# (tool_use_id, else a per-invocation random), NOT the transcript name — two invocations of one session see the
# same transcript snapshot, so a transcript-derived id would collapse them into one event and undercount the day.
# Every attempt is its own event: the second invocation appends a SECOND distinct id.
fire rec1 'Engine: sonnet\nLane: rec\ngo'
REC_LANES2=$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const today=new Date(Number(process.argv[2])).toISOString().slice(0,10);const mine=rows.filter(r=>r.lane==="rec"&&r.day===today);const ids=new Set(mine.map(r=>r.id));console.log(mine.length+" "+ids.size+" "+(mine.length===2&&ids.size===2?"ok":"bad"))' "$HIST" "$NOW" 2>&1)
assert_eq "2 2 ok" "$REC_LANES2" "record: two invocations of one session (same transcript) leave two distinct events (no collapse)"
# DISPATCH-ATTEMPT IDENTITY, the reviewer's exact case: two SIMULTANEOUS dispatches of one session against the
# SAME transcript snapshot (identical preceding transcript, one denied attempt among them) must not share an
# event id. Same session, same fixture, two tool_use_ids fired concurrently: two events, two distinct ids.
rm -f "$HIST"
mk twin "$(same_lane 1 twin)"
P1=$(payload twin 'Engine: sonnet\nLane: twin\ngo')
P2=$(payload twin 'Engine: sonnet\nLane: twin\ngo')
P1="${P1%\}},\"tool_use_id\":\"toolu_twin_a\"}"
P2="${P2%\}},\"tool_use_id\":\"toolu_twin_b\"}"
run_hook "$HOOK" "$P1" & pid1=$!
run_hook "$HOOK" "$P2" & pid2=$!
wait "$pid1" "$pid2" 2>/dev/null
TWIN=$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const today=new Date(Number(process.argv[2])).toISOString().slice(0,10);const mine=rows.filter(r=>r.lane==="twin"&&r.day===today);const ids=new Set(mine.map(r=>r.id));console.log(mine.length+" "+ids.size+" "+(mine.length===2&&ids.size===2&&ids.has("inv:toolu_twin_a")&&ids.has("inv:toolu_twin_b")?"ok":"bad"))' "$HIST" "$NOW" 2>&1)
assert_eq "2 2 ok" "$TWIN" "attempt identity: two simultaneous invocations of one session against the same transcript leave two distinct events keyed by their tool invocation"
# A DENIED dispatch still records: the attempt was an eligible dispatch the ceiling saw. Ceiling 4 (explicit), 4
# existing, the 5th is denied in remind mode — and the denial appends one more event. A SECOND denied attempt of
# the same lane creates no new transcript, so its event id must still be its own invocation identity: two denials,
# two distinct ids (the collapse the old transcript-derived id caused).
rm -f "$HIST"
printf '{"subagent_budget":{"lane_dispatch_max":4}}' >"$AUTOPILOT_CONFIG_FILE"
seed_hist deniedlane '4,4,4,4,4,4,4'
mk denied5 "$(same_lane 5 deniedlane)"
expect_deny denied5 'Engine: sonnet\nLane: deniedlane\ngo' "" "denied dispatch: the 5th is denied under the pinned ceiling 4"
D1=$(payload denied5 'Engine: sonnet\nLane: deniedlane\ngo')
D2=$(payload denied5 'Engine: sonnet\nLane: deniedlane\ngo')
D1="${D1%\}},\"tool_use_id\":\"toolu_denied_a\"}"
D2="${D2%\}},\"tool_use_id\":\"toolu_denied_b\"}"
run_hook "$HOOK" "$D1" >/dev/null 2>&1
run_hook "$HOOK" "$D2" >/dev/null 2>&1
REC_DENIED=$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const today=new Date(Number(process.argv[2])).toISOString().slice(0,10);const mine=rows.filter(r=>r.lane==="deniedlane"&&r.day===today);const ids=new Set(mine.map(r=>r.id));console.log(mine.length+" "+ids.size+" "+(mine.length===3&&ids.size===3&&ids.has("inv:toolu_denied_a")&&ids.has("inv:toolu_denied_b")?"ok":"bad"))' "$HIST" "$NOW" 2>&1)
assert_eq "3 3 ok" "$REC_DENIED" "denied dispatch: two denied attempts of one lane (no new transcript) append two distinct events of their own"
printf '{}\n' >"$AUTOPILOT_CONFIG_FILE"
# Reviewers take no dispatch slot, so a reviewer-only session records nothing.
rm -f "$HIST"
mk revonly '[{"id":"r1","brief":["Lane: revrec","Role: reviewer"],"turns":1}]'
fire revonly 'Engine: sonnet\nRole: reviewer\nLane: revrec\ngo'
assert_file_absent "$HIST" "record: a reviewer-only dispatch writes no history row"
# CONCURRENT invocations: two hook processes, same lane, different sessions, each appending an event. The old build
# wrote a cumulative `n` read-then-append, so two concurrent calls appended the SAME total and Math.max collapsed
# them into one count. Each event now carries its own id; the day's count is the number of distinct ids.
rm -f "$HIST"
mk concA2 "$(same_lane 1 conc '{"id":"cA"}')"
mk concB2 "$(same_lane 1 conc '{"id":"cB"}')"
# Fire two payloads concurrently (same lane, distinct sessions). Each invocation's event id is its own tool
# invocation identity (a per-invocation random here: the payloads carry no tool_use_id), so each appends a
# distinct event no matter that the fixtures could look alike.
P1=$(payload concA2 'Engine: sonnet\nLane: conc\ngo')
P2=$(payload concB2 'Engine: sonnet\nLane: conc\ngo')
run_hook "$HOOK" "$P1" & pid1=$!
run_hook "$HOOK" "$P2" & pid2=$!
wait "$pid1" "$pid2" 2>/dev/null
CONC=$(node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const today=new Date(Number(process.argv[2])).toISOString().slice(0,10);const mine=rows.filter(r=>r.lane==="conc"&&r.day===today);const ids=new Set(mine.map(r=>r.id));console.log(ids.size>=2?"ok":"bad "+mine.length+"/"+ids.size)' "$HIST" "$NOW" 2>&1)
assert_eq "ok" "$CONC" "concurrent: two concurrent invocations leave two distinct events (no cumulative collapse)"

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

# ---- warn mode: the same calibrated ceiling only warns, never denies ------------------------------------------------
# The warning must be ASSERTED, not just the absence of a decision: at 60 of a 90/day lane (ceiling 112) there is no
# lane warning; above the ceiling the calibrated warning AND its source are present; still no permission decision.
unset AUTOPILOT_SUBAGENT_BUDGET_MODE
seed_hist warn90 '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk warn60 "$(same_lane 60 warn90)"
fire warn60 'Engine: sonnet\nLane: warn90\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "warn mode: 60 dispatches under the calibrated ceiling are not denied"
assert_not_contains "$__RUN_STDOUT" "lane_dispatch_max" "warn mode: 60 dispatches under 112 emit NO lane warning"
assert_eq 0 "$__RUN_EXIT" "warn mode: exit 0 under the ceiling"
fire warn60 'Engine: sonnet\nLane: warn90\ngo'  # second call: one more event recorded; still under 112
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "warn mode: still not denied above 60"
assert_not_contains "$__RUN_STDOUT" "lane_dispatch_max" "warn mode: still no lane warning above 60"
mk warn113 "$(same_lane 113 warn90)"
fire warn113 'Engine: sonnet\nLane: warn90\ngo'
assert_not_contains "$__RUN_STDOUT" '"permissionDecision"' "warn mode: 113 dispatches over the ceiling are still not denied"
assert_contains "$__RUN_STDOUT" "warn mode, not blocking" "warn mode: the over-ceiling dispatch warns"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112" "warn mode: the warning names the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "p90-calibrated" "warn mode: the warning names the calibration source"

# ---- writer stamps a real lane (never an Agent description) -------------------------------------------------------
# Live readback: every dispatch-usage row had requester.lane null because the rails never passed --lane, and the
# one dispatch-history row stored the Agent tool description. The writer must fill requester.lane from --lane,
# AUTOPILOT_DISPATCH_LANE, AUTOPILOT_LANE, or the brief's Lane: line. The hook must record the brief Lane:, not
# a description fallback. The warn-mode section above unsets MODE; restore remind so ceiling asserts still deny.
export AUTOPILOT_SUBAGENT_BUDGET_MODE=remind
rm -f "$HIST"
WRITER_STATE="$TEST_TMP/writer-state"; mkdir -p "$WRITER_STATE"
WRITER_BRIEF="$TEST_TMP/writer-brief.md"
printf 'Engine: grok\nRole: implementer\nLane: writelane\nSize: S\n' >"$WRITER_BRIEF"
WRITER_YM=$(node -e 'const d=new Date(Number(process.argv[1])); console.log(`${d.getUTCFullYear()}${String(d.getUTCMonth()+1).padStart(2,"0")}`)' "$NOW")
env -u AUTOPILOT_LANE -u AUTOPILOT_DISPATCH_LANE -u AUTOPILOT_DISPATCH_BRIEF_FILE \
  AUTOPILOT_STATE_DIR="$WRITER_STATE" AUTOPILOT_DISPATCH_BOARD_PUBLISH=off DISPATCH_QUIET=1 \
  node "$REPO_ROOT/scripts/lib/dispatch-usage.js" start --role implementer --run-id writer-brief-1 --runner grok \
  --brief-file "$WRITER_BRIEF" --started-at "$(node -e 'console.log(Math.floor(Number(process.argv[1])/1000))' "$NOW")"
WRITER_LANE=$(node -e '
  const fs=require("fs"), path=require("path");
  const file=path.join(process.argv[1], "dispatch-usage-"+process.argv[2]+".jsonl");
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const last=rows[rows.length-1];
  const lane=last && last.requester && last.requester.lane;
  console.log(lane==null || lane==="" ? "null" : String(lane));
' "$WRITER_STATE" "$WRITER_YM")
assert_eq "writelane" "$WRITER_LANE" "writer: a start row from a brief Lane: line carries a non-null requester.lane"
# --lane wins over the brief; AUTOPILOT_LANE fills when the brief has no Lane:.
env -u AUTOPILOT_DISPATCH_LANE AUTOPILOT_LANE=envlane \
  AUTOPILOT_STATE_DIR="$WRITER_STATE" AUTOPILOT_DISPATCH_BOARD_PUBLISH=off DISPATCH_QUIET=1 \
  node "$REPO_ROOT/scripts/lib/dispatch-usage.js" start --role implementer --run-id writer-env-1 --runner grok \
  --started-at "$(node -e 'console.log(Math.floor(Number(process.argv[1])/1000))' "$NOW")"
WRITER_ENV=$(node -e '
  const fs=require("fs"), path=require("path");
  const file=path.join(process.argv[1], "dispatch-usage-"+process.argv[2]+".jsonl");
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const hit=rows.find(r=>r.run_id==="writer-env-1");
  const lane=hit && hit.requester && hit.requester.lane;
  console.log(lane==null || lane==="" ? "null" : String(lane));
' "$WRITER_STATE" "$WRITER_YM")
assert_eq "envlane" "$WRITER_ENV" "writer: AUTOPILOT_LANE fills requester.lane when --lane and the brief are absent"
# Address-only writer: no --lane, no lane env, no brief. The fleet seat (and requester.member) last
# segment is the same validated fallback the calibration reader uses.
env -u AUTOPILOT_LANE -u AUTOPILOT_DISPATCH_LANE -u AUTOPILOT_DISPATCH_BRIEF_FILE -u AUTOPILOT_REQUESTER_MEMBER \
  FLEET_ADDRESS='ns/host/addrlane' \
  AUTOPILOT_STATE_DIR="$WRITER_STATE" AUTOPILOT_DISPATCH_BOARD_PUBLISH=off DISPATCH_QUIET=1 \
  node "$REPO_ROOT/scripts/lib/dispatch-usage.js" start --role implementer --run-id writer-addr-1 --runner grok \
  --started-at "$(node -e 'console.log(Math.floor(Number(process.argv[1])/1000))' "$NOW")"
WRITER_ADDR=$(node -e '
  const fs=require("fs"), path=require("path");
  const file=path.join(process.argv[1], "dispatch-usage-"+process.argv[2]+".jsonl");
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const hit=rows.find(r=>r.run_id==="writer-addr-1");
  const lane=hit && hit.requester && hit.requester.lane;
  console.log(lane==null || lane==="" ? "null" : String(lane));
' "$WRITER_STATE" "$WRITER_YM")
assert_eq "addrlane" "$WRITER_ADDR" "writer: an address-only invocation fills requester.lane from the fleet seat"
# Negative control: --lane still wins over the address fallback.
env -u AUTOPILOT_LANE -u AUTOPILOT_DISPATCH_LANE -u AUTOPILOT_DISPATCH_BRIEF_FILE \
  FLEET_ADDRESS='ns/host/addrlane' \
  AUTOPILOT_STATE_DIR="$WRITER_STATE" AUTOPILOT_DISPATCH_BOARD_PUBLISH=off DISPATCH_QUIET=1 \
  node "$REPO_ROOT/scripts/lib/dispatch-usage.js" start --role implementer --run-id writer-addr-2 --runner grok \
  --lane explicitlane --started-at "$(node -e 'console.log(Math.floor(Number(process.argv[1])/1000))' "$NOW")"
WRITER_ADDR_WIN=$(node -e '
  const fs=require("fs"), path=require("path");
  const file=path.join(process.argv[1], "dispatch-usage-"+process.argv[2]+".jsonl");
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const hit=rows.find(r=>r.run_id==="writer-addr-2");
  const lane=hit && hit.requester && hit.requester.lane;
  console.log(lane==null || lane==="" ? "null" : String(lane));
' "$WRITER_STATE" "$WRITER_YM")
assert_eq "explicitlane" "$WRITER_ADDR_WIN" "writer: --lane wins over the fleet-seat address fallback"
# Description is not a lane: a non-Engine brief whose only identity is the Agent description must not write that
# description into dispatch-history.
mk desc1 '[]'
fire desc1 'Task: x\ngo' "Fix Loader Description"
DESC_HIST=$(node -e '
  const fs=require("fs");
  const file=process.argv[1];
  if (!fs.existsSync(file)) { console.log("ok"); process.exit(0); }
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const bad=rows.filter(r=>typeof r.lane==="string" && /description|fix loader/i.test(r.lane));
  console.log(bad.length===0 ? "ok" : "bad "+JSON.stringify(bad.map(r=>r.lane)));
' "$HIST")
assert_eq "ok" "$DESC_HIST" "writer: Agent description is never stored as the history lane"
# Description matching a real lane must not inherit that lane's calibrated ceiling.
# 14 days of 90/day calibrate caldesc to 112. A description-only dispatch with 50
# in-window agents is under 112 but over the default 40: inheriting the calibrated
# ceiling would allow it; the real-lane split must deny at default 40.
rm -f "$HIST"
seed_hist caldesc '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk desccal "$(node -e 'const a=[]; for (let i=0;i<50;i++) a.push({id:"dc"+i, description:"caldesc", turns:1, brief:["no lane"]}); console.log(JSON.stringify(a));')"
fire desccal 'Task: x\ngo' "caldesc"
assert_contains "$__RUN_STDOUT" '"permissionDecision":"deny"' "description calibration: a description matching a calibrated lane does not inherit that ceiling"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "description calibration: description-only dispatch uses the default ceiling, not p90"
assert_not_contains "$__RUN_STDOUT" "p90-calibrated" "description calibration: the warning is not p90-calibrated"
rm -f "$HIST"
mk briefhist "$(same_lane 1 briefhist)"
fire briefhist 'Engine: sonnet\nLane: briefhist\ngo' "unrelated description words"
BRIEF_HIST=$(node -e '
  const fs=require("fs");
  const file=process.argv[1];
  if (!fs.existsSync(file)) { console.log("missing"); process.exit(0); }
  const rows=fs.readFileSync(file,"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  const mine=rows.filter(r=>r.lane==="briefhist");
  const desc=rows.filter(r=>typeof r.lane==="string" && r.lane!=="briefhist");
  console.log(mine.length>=1 && desc.length===0 ? "ok" : "bad n="+mine.length+" other="+desc.length);
' "$HIST")
assert_eq "ok" "$BRIEF_HIST" "writer: history records the brief Lane: slug, not the Agent description"
# Negative control: a symlink leaf is an untrusted directory chain. ensurePrivateDir must refuse,
# and AUTOPILOT_LIVE_DIR must not reopen the write through that link.
rm -f "$HIST"
rmdir "$AUTOPILOT_LIVE_DIR/subagent-budget" 2>/dev/null || rm -rf "$AUTOPILOT_LIVE_DIR/subagent-budget"
SYM_TARGET="$TEST_TMP/untrust-history"; mkdir -p "$SYM_TARGET"; chmod 700 "$SYM_TARGET"
ln -s "$SYM_TARGET" "$AUTOPILOT_LIVE_DIR/subagent-budget"
mk symlink1 "$(same_lane 1 symlinklane)"
fire symlink1 'Engine: sonnet\nLane: symlinklane\ngo'
assert_file_absent "$SYM_TARGET/dispatch-history.jsonl" "private-dir: history is not written through a symlink leaf"
rm -f "$AUTOPILOT_LIVE_DIR/subagent-budget"
mkdir -p "$AUTOPILOT_LIVE_DIR/subagent-budget"
chmod 700 "$AUTOPILOT_LIVE_DIR/subagent-budget"

# ---- fallback: old ledger rows with requester.lane null still classify by seat ------------------------------------
# Live rows have requester.lane always null; they carry no lane_id, ticket or tag. runner is the engine, not the
# lane. seat (and requester.member) is the dispatching fleet address; its last segment is the lane slug. Rows
# whose only identity is that fallback field must still produce a p90 ceiling. Negative control: if laneDayCounts
# only reads requester.lane, these rows are invisible, the lane has no history, and the warning names default 40
# instead of p90-calibrated — this assertion goes red.
rm -f "$HIST"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,lane,now,countsArg]=process.argv.slice(1);
  fs.mkdirSync(dir, { recursive: true });
  const byMonth=new Map();
  countsArg.split(",").forEach((s,i)=>{
    const n=Number(s.trim());
    if (!(n>=1)) return;
    const ms=Number(now)-(i+1)*86400000;
    const d=new Date(ms);
    const ym=`${d.getUTCFullYear()}${String(d.getUTCMonth()+1).padStart(2,"0")}`;
    let rows=byMonth.get(ym); if (!rows) { rows=[]; byMonth.set(ym, rows); }
    for (let k=0;k<n;k++) {
      const run_id=`${lane}-fb${i}-${k}`;
      rows.push(JSON.stringify({
        schema:"dispatch_usage/1", run_id, status:"done", started_at:Math.floor(ms/1000), ended_at:Math.floor(ms/1000)+5,
        runner:"grok", usage:{input_tokens:1,output_tokens:1}, usage_source:"provider_response",
        provider_session_id:`ps-${run_id}`, seat:`ns/host/${lane}`,
        requester:{member:null, session_id:"other-session", lane:null}
      }));
    }
  });
  for (const [ym, rows] of byMonth) fs.writeFileSync(path.join(dir, `dispatch-usage-${ym}.jsonl`), rows.join("\n")+"\n");
' "$STATE_DIR" seatfb "$NOW" '90,90,90,90,90,90,90,90,90,90,90,90,90,90'
mk seatfb60 "$(same_lane 60 seatfb)"
expect_allow seatfb60 'Engine: sonnet\nLane: seatfb\ngo' "" "fallback seat: 60 dispatches of a 90/day seat-only ledger lane are under the calibrated ceiling"
mk seatfb113 "$(same_lane 113 seatfb)"
expect_deny seatfb113 'Engine: sonnet\nLane: seatfb\ngo' "" "fallback seat: 113 dispatches are over the calibrated ceiling 112"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 112, p90-calibrated" "fallback seat: old rows with requester.lane null still calibrate from seat (negative control: without fallback this is default 40)"
# requester.member last segment is the second fallback when seat is absent.
rm -f "$HIST"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,lane,now,countsArg]=process.argv.slice(1);
  fs.mkdirSync(dir, { recursive: true });
  const byMonth=new Map();
  countsArg.split(",").forEach((s,i)=>{
    const n=Number(s.trim());
    if (!(n>=1)) return;
    const ms=Number(now)-(i+1)*86400000;
    const d=new Date(ms);
    const ym=`${d.getUTCFullYear()}${String(d.getUTCMonth()+1).padStart(2,"0")}`;
    let rows=byMonth.get(ym); if (!rows) { rows=[]; byMonth.set(ym, rows); }
    for (let k=0;k<n;k++) {
      const run_id=`${lane}-mb${i}-${k}`;
      rows.push(JSON.stringify({
        schema:"dispatch_usage/1", run_id, status:"done", started_at:Math.floor(ms/1000), ended_at:Math.floor(ms/1000)+5,
        runner:"codex", usage:{input_tokens:1,output_tokens:1}, usage_source:"provider_response",
        provider_session_id:`ps-${run_id}`,
        requester:{member:`ns/host/${lane}`, session_id:"other-session", lane:null}
      }));
    }
  });
  for (const [ym, rows] of byMonth) fs.writeFileSync(path.join(dir, `dispatch-usage-${ym}.jsonl`), rows.join("\n")+"\n");
' "$STATE_DIR" memfb "$NOW" '10,10,10,10,10,10,10'
mk memfb13 "$(same_lane 13 memfb)"
expect_deny memfb13 'Engine: sonnet\nLane: memfb\ngo' "" "fallback member: 13 dispatches of a 10/day member-only ledger lane trip the calibrated ceiling 12"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 12, p90-calibrated" "fallback member: requester.member classifies old rows when seat is absent"
# runner is NOT a lane: rows whose only extra field is runner=grok must not calibrate lane "grok".
rm -f "$HIST"
rm -f "$STATE_DIR"/dispatch-usage-*.jsonl
node -e '
  const fs=require("fs"), path=require("path");
  const [dir,now]=process.argv.slice(1);
  fs.mkdirSync(dir, { recursive: true });
  const rows=[];
  for (let i=1;i<=7;i++) {
    const ms=Number(now)-i*86400000;
    for (let k=0;k<90;k++) {
      const run_id=`runnerfb-${i}-${k}`;
      rows.push(JSON.stringify({
        schema:"dispatch_usage/1", run_id, status:"done", started_at:Math.floor(ms/1000), ended_at:Math.floor(ms/1000)+5,
        runner:"grok", usage:{input_tokens:1,output_tokens:1}, usage_source:"provider_response",
        provider_session_id:`ps-${run_id}`,
        requester:{member:null, session_id:"other-session", lane:null}
      }));
    }
  }
  const ym=new Date(Number(now)).toISOString().slice(0,7).replace("-","");
  fs.writeFileSync(path.join(dir, `dispatch-usage-${ym}.jsonl`), rows.join("\n")+"\n");
' "$STATE_DIR" "$NOW"
mk runner41 "$(same_lane 41 grok)"
expect_deny runner41 'Engine: sonnet\nLane: grok\ngo' "" "fallback negative: runner is not a lane, 41 dispatches still trip the default 40"
assert_contains "$__RUN_STDOUT" "lane_dispatch_max 40, default" "fallback negative: runner-only rows do not calibrate"

finalize_test