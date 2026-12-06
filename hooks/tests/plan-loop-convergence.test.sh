#!/usr/bin/env bash
# plan-loop-convergence.test.sh — the plan loop (dispatch-plan-review.js, policy version 2) takes its stop decision
# from scripts/lib/loop-convergence.js via scripts/lib/plan-convergence.js. Sandbox HOME, no seat is called.
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
PC="${PLAN_CONV_LIB:-$REPO_ROOT/scripts/lib/plan-convergence.js}"
LC="$REPO_ROOT/scripts/lib/loop-convergence.js"
SCRIPT="$REPO_ROOT/scripts/dispatch-plan-review.js"

probe() {
  timeout 60 node -e '
const pc = require(process.argv[1]); const lc = require(process.argv[2]);
const run = new Function("pc", "lc", "return (" + process.argv[3] + ");");
Promise.resolve().then(() => run(pc, lc)).then(
  (v) => process.stdout.write(JSON.stringify(v === undefined ? null : v)),
  (e) => process.stdout.write("ERR:" + e.constructor.name + ":" + e.message));
' "$PC" "$LC" "$1" 2>&1
}

PLAN1='# Plan\n\n## Scope\none\n\n## Design\nalpha\n'
PLAN2='# Plan\n\n## Scope\none\n\n## Design\nbeta repaired\n'
# a generation helper: blocker f1 accepted at g1 (Design), then g2 with a repaired Design section
PRE="const R=new Set(['R1']);
const blk=(fp,extra)=>Object.assign({fingerprint:fp,rubric_id:'R1',affected_surface:'Design',candidate_blocker:true,disposition:'accepted_blocker',failure_scenario:'x then y',claim:'c'},extra||{});
const g1=pc.derivePlanConvergence({generation:1,findings:[blk('f1')],planText:'$PLAN1'.replace(/\\\\n/g,'\\n'),planSha256:'a',rubricIds:R,state:null});
const t2='$PLAN2'.replace(/\\\\n/g,'\\n');"

# --- converges: g2 repaired, prior check fixed, 0 new -> open 0, outcome converged, READY stays terminal ----------------
OUT="$(probe "(() => { $PRE
  const g2=pc.derivePlanConvergence({generation:2,findings:[],planText:t2,planSha256:'b',rubricIds:R,state:g1.next,priorCheckResults:[{id:'f1',status:'fixed'}]});
  const d=pc.stopDecision({generation:2,maxGenerations:5,base:{verdict:'READY',terminal:true,reason:'no_accepted_blockers',repairAuthorized:false},outcome:g2.block.outcome});
  return [g1.block.outcome,g1.block.open.count,g2.block.open.count,g2.block.outcome,d.verdict,d.terminal,lc.verifyConvergenceBlock(g2.block).ok];
})()")"
assert_eq "$OUT" '["continue",1,0,"converged","READY",true,true]' "plan loop converges at open=0 and the READY freeze stands; block re-derives"

# --- negative control: no prior_checks -> blocker stays open, READY freeze must be refused ---------------------------
OUT="$(probe "(() => { $PRE
  const g2=pc.derivePlanConvergence({generation:2,findings:[],planText:t2,planSha256:'b',rubricIds:R,state:g1.next,priorCheckResults:null});
  const d=pc.stopDecision({generation:2,maxGenerations:5,base:{verdict:'READY',terminal:true,reason:'no_accepted_blockers',repairAuthorized:false},outcome:g2.block.outcome});
  return [g2.block.open.count,g2.block.outcome,d.verdict,d.terminal,d.reason];
})()")"
assert_eq "$OUT" '[1,"continue","CONDITIONAL",false,"prior_blockers_unverified"]' "NC: unverified prior blocker never freezes READY (legacy logic would)"

# --- diverging at g3 -----------------------------------------------------------------------------------------------
OUT="$(probe "(() => { $PRE
  const nf=(s)=>pc.derivePlanConvergence({generation:s.g,findings:[],planText:t2,planSha256:'b'+s.g,rubricIds:R,state:s.st,priorCheckResults:[{id:'f1',status:'not_fixed'}]});
  const g2=nf({g:2,st:g1.next}); const g3=nf({g:3,st:g2.next});
  const d=pc.stopDecision({generation:3,maxGenerations:5,base:{verdict:'CONDITIONAL',terminal:false,reason:'accepted_blockers_authorize_generation_2',repairAuthorized:true},outcome:g3.block.outcome});
  return [g2.block.outcome,g3.block.outcome,d.terminal,d.reason,lc.verifyConvergenceBlock(g3.block).ok];
})()")"
assert_eq "$OUT" '["continue","diverging",true,"diverging",true]' "plan loop stops early at g3 with diverging"

# --- cap: 5 blockers, one fixed per generation -> g5 still has open=1 -> cap outcome, stops for the PM ------------------
OUT="$(probe "(() => {
  const R=new Set(['R1']);
  const blk=(fp)=>({fingerprint:fp,rubric_id:'R1',affected_surface:'Design',candidate_blocker:true,disposition:'accepted_blocker',failure_scenario:'x then y',claim:'c'});
  const ids=['a','b','c','d','e'];
  const plan=(v)=>'# P\n\n## Design\n'+v+'\n';
  let st=pc.derivePlanConvergence({generation:1,findings:ids.map(blk),planText:plan('v0'),planSha256:'s0',rubricIds:R,state:null}).next;
  let last;
  for (let g=2; g<=5; g++) {
    const checks=ids.map((id,k)=>({id,status:k<g-1?'fixed':'not_fixed'}));
    last=pc.derivePlanConvergence({generation:g,findings:[],planText:plan('v'+g),planSha256:'s'+g,rubricIds:R,state:st,priorCheckResults:checks}); st=last.next;
  }
  const d=pc.stopDecision({generation:5,maxGenerations:5,base:{verdict:'CONDITIONAL',terminal:false,reason:'x',repairAuthorized:true},outcome:last.block.outcome});
  return [last.block.open.count,last.block.outcome,d.terminal,d.reason];
})()")"
assert_eq "$OUT" '[1,"cap",true,"generation_cap_requires_depth_0_adjudication"]' "plan loop hits cap 5 with open>0 and stops"

# --- policy gating of the CLI caps -----------------------------------------------------------------------------------
ARGS=(--repo-root "$TEST_TMP" --plan-file p.md --rubric-file r.md --ticket t --session-id s)
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 3 2>&1)"
assert_contains "$OUT" "hard cap 2" "version 1 (default) keeps hard cap 2"
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 6 --policy-version 2 2>&1)"
assert_contains "$OUT" "hard cap 5" "version 2 hard cap is 5 (generation 6 refused)"
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 3 --policy-version 2 2>&1)"
case "$OUT" in *"hard cap"*) fail "version 2 generation 3 must pass the cap check: $OUT" ;; *) : ;; esac

finalize_test
