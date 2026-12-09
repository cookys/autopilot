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
assert_eq "$OUT" '[1,"cap","CONDITIONAL",true,"generation_cap_requires_depth_0_adjudication"]' "NC: unanswered prior checks at g2 hand off (cap), never freeze READY and never loop on"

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
  for (let g=2; g<=4; g++) {
    const checks=ids.map((id,k)=>({id,status:k<g-1?'fixed':'not_fixed'}));
    last=pc.derivePlanConvergence({generation:g,findings:[],planText:plan('v'+g),planSha256:'s'+g,rubricIds:R,state:st,priorCheckResults:checks}); st=last.next;
  }
  const d=pc.stopDecision({generation:4,maxGenerations:4,base:{verdict:'CONDITIONAL',terminal:false,reason:'x',repairAuthorized:true},outcome:last.block.outcome});
  return [last.block.open.count,last.block.outcome,d.terminal,d.reason,last.block.cap_action];
})()")"
assert_eq "$OUT" '[2,"cap",true,"generation_cap_requires_depth_0_adjudication","split_or_rewrite"]' "plan loop hits plan cap 4 with open>0, stops, and records split_or_rewrite"

# --- finding 8: a candidate with no disposition is pending, never counted open --------------------------------------------
OUT="$(probe "(() => { $PRE
  const p=pc.derivePlanConvergence({generation:1,findings:[blk('c1',{disposition:null})],planText:'$PLAN1'.replace(/\\\\n/g,'\\n'),planSha256:'a',rubricIds:R,state:null});
  return [p.block.open.count,p.block.outcome,p.block.pending_ids];
})()")"
assert_eq "$OUT" '[0,"continue",["c1"]]' "NC8 a pending candidate is not open and does not converge the loop"

# --- finding 5: a failed refutation / unanswered checks derive a handoff, not another repair round -----------------------
OUT="$(probe "(() => { $PRE
  const st={...g1.next,prior_blockers:[{id:'r1',locus_key:g1.next.prior_blockers[0].locus_key,anchor:'design',kind:'refuted',status:'open'}]};
  const g2=pc.derivePlanConvergence({generation:2,findings:[],planText:t2,planSha256:'b',rubricIds:R,state:st,priorCheckResults:[{id:'r1',status:'refutation_fails'}]});
  return [g2.block.outcome,g2.block.handoff_reason,g2.block.open.count];
})()")"
assert_eq "$OUT" '["cap","refutation_fails",1]' "NC5 refutation_fails at g2 hands off with the open item retained"

# --- finding 6: a derived outcome decides the stop; a legacy terminal verdict cannot override an open blocker ------------
OUT="$(probe "(() => {
  const d=pc.stopDecision({generation:2,maxGenerations:5,base:{verdict:'READY',terminal:true,reason:'no_accepted_blockers',repairAuthorized:false},outcome:'continue',allReady:true,openCount:1});
  return [d.verdict,d.terminal,d.repairAuthorized];
})()")"
assert_eq "$OUT" '["CONDITIONAL",false,true]' "NC6 an open blocker keeps repair authorized even when the legacy decision said READY"

# --- finding 4: prior checks need a different-family seat, the same snapshot and a full per-kind answer ------------------
OUT="$(probe "(() => {
  const pb=[{id:'b1',kind:'accepted'}];
  const raw=JSON.stringify({results:[{id:'b1',status:'fixed',reason:'section rewritten'}]});
  const env=(o)=>({plan_sha256:'S',seat:{seat_id:'x',family:'openai'},roster:[{seat_id:'x',family:'openai'}],excluded_seats:[],raw,...o});
  const v=(e)=>!!pc.validatePriorChecks(e,{planSha256:'S',priorBlockers:pb,depth0Family:'anthropic'}).results;
  return [v(env({})),v(env({seat:{seat_id:'x',family:'anthropic'}})),v(env({plan_sha256:'OLD'})),v(env({raw:'[{\"id\":\"b1\",\"status\":\"fixed\"}]'})),v([{id:'b1',status:'fixed'}])];
})()")"
assert_eq "$OUT" '[true,false,false,false,false]' "NC4 prior-check evidence: bare array, same family, stale snapshot and unparsed answer are all refused"

# --- finding 7: duplicate headings are ambiguous; a fixed check on a vanished heading stays open --------------------------
OUT="$(probe "(() => { $PRE
  const dup='# P\n\n## Design\na\n\n## Design\nb\n';
  const a=pc.resolveAnchor('Design',lc.planSections(dup),null);
  const gone=pc.derivePlanConvergence({generation:2,findings:[],planText:'# P\n\n## Scope\none\n',planSha256:'b',rubricIds:R,state:g1.next,priorCheckResults:[{id:'f1',status:'fixed'}]});
  return [a.startsWith('unresolved-')?'ambiguous':a,gone.block.open.count,gone.block.outcome];
})()")"
assert_eq "$OUT" '["ambiguous",1,"continue"]' "NC7 ambiguous heading is not guessed; a fixed row cannot close a blocker whose anchor vanished"

# --- policy gating of the CLI caps -----------------------------------------------------------------------------------
ARGS=(--repo-root "$TEST_TMP" --plan-file p.md --rubric-file r.md --ticket t --session-id s)
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 3 --policy-version 1 2>&1)"
assert_contains "$OUT" "hard cap 2" "an explicit version 1 keeps its historical cap 2"
mkdir -p "$TEST_TMP/fresh" && printf '# P\n\n## Design\nx\n' >"$TEST_TMP/fresh/p.md" && printf '# R\n- R1: scope\n' >"$TEST_TMP/fresh/r.md"
(cd "$TEST_TMP/fresh" && git init -q . && git add . && git -c user.email=a@b -c user.name=t commit -qm i)
OUT="$(HOME="$TEST_TMP" timeout 60 node "$SCRIPT" --repo-root "$TEST_TMP/fresh" --plan-file p.md --rubric-file r.md --ticket t --session-id s1 --generation 1 --policy-version 1 --runner codex --model gpt-x --fleet-task 01M95TNX1M88HH8M3H73C9XEFB 2>&1)"
assert_contains "$OUT" "policy_version_1_freeze_refused" "a fresh loop freezing version 1 is refused (default is version 2)"
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 3 2>&1)"
case "$OUT" in *"hard cap"*|*policy_version_1*) fail "default invocation must run on version 2 and pass generation 3: $OUT" ;; *) : ;; esac
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 5 --policy-version 2 2>&1)"
assert_contains "$OUT" "hard cap 4" "version 2 plan hard cap is 4 (generation 5 refused)"
OUT="$(timeout 60 node "$SCRIPT" "${ARGS[@]}" --generation 3 --policy-version 2 2>&1)"
case "$OUT" in *"hard cap"*) fail "version 2 generation 3 must pass the cap check: $OUT" ;; *) : ;; esac

# --- review generation 2: the located anchor travels with every recorded finding row ------------------------------------
OUT="$(probe "(() => { $PRE
  const p=pc.derivePlanConvergence({generation:1,findings:[blk('c9',{disposition:null})],planText:'$PLAN1'.replace(/\\\\n/g,'\\n'),planSha256:'a',rubricIds:R,state:null});
  return p.block.findings.map(x=>x.anchor);
})()")"
assert_eq "$OUT" '["design"]' "R2-2 a pending candidate's row records its resolved anchor"

# --- R3 #3: the family comes from the roster; an excluded or unlisted seat cannot answer ------------------------------------
OUT="$(probe "(() => {
  const pb=[{id:'b1',kind:'accepted'}];
  const raw=JSON.stringify({results:[{id:'b1',status:'fixed',reason:'section rewritten'}]});
  const env=(o)=>({plan_sha256:'S',seat:{seat_id:'x',family:'openai'},roster:[{seat_id:'x',family:'openai'}],excluded_seats:[],raw,...o});
  const v=(e)=>!!pc.validatePriorChecks(e,{planSha256:'S',priorBlockers:pb,depth0Family:'anthropic'}).results;
  return [v(env({})),v(env({excluded_seats:[{seat_id:'x',family:'openai'}]})),v(env({roster:[{seat_id:'y',family:'openai'}]})),v(env({roster:[{seat_id:'x',family:'anthropic'}]}))];
})()")"
assert_eq "$OUT" '[true,false,false,false]' "R3#3 excluded, unlisted and roster-family-mismatch seats are refused"

# --- gen-2 review #6: a surface naming several headings is ambiguous and counts as a new finding ----------------------------
OUT="$(probe "(() => { $PRE
  const f=Object.assign(blk('n1'),{affected_surface:'Scope and Design',disposition:null,candidate_blocker:false,failure_scenario:'unrelated'});
  const g2=pc.derivePlanConvergence({generation:2,findings:[f],planText:'$PLAN1'.replace(/\\\\n/g,'\\n'),planSha256:'a2',rubricIds:R,state:g1.next,priorCheckResults:[{id:'f1',status:'not_fixed'}]});
  return [g2.block.findings[0].anchor,g2.block.findings[0].class];
})()")"
assert_eq "$OUT" '[null,"new"]' "gen2#6 a surface matching several headings is ambiguous and counted new, never narrowed to one"

# --- gen-2 review #7: at the hard cap a v2 converged outcome overrides a legacy cap STOP -------------------------------------
OUT="$(probe "(() => {
  const d=pc.stopDecision({generation:5,maxGenerations:5,base:{verdict:'STOP',terminal:true,reason:'generation_cap_with_accepted_blockers',repairAuthorized:false},outcome:'converged',allReady:true,openCount:0});
  return [d.verdict,d.terminal,d.reason];
})()")"
assert_eq "$OUT" '["READY",true,"converged_no_open_blockers"]' "gen2#7 at the cap, findings v2 judges non-blocking do not count toward STOP"

# --- gen-2 review #5: a reworded finding after a deferred ruling keeps the original blocker's identity ------------------------
OUT="$(probe "(() => {
  const prior=[];
  const rows=[{id:'w2',class:'re_raised',joins:'b1',locus_key:'R1#design',anchor:'design'}];
  const folded=pc.foldDeferredRulings({priorBlockers:prior,findings:[{fingerprint:'w2',candidate_blocker:true,disposition:'accepted_blocker'}],rows});
  return folded.map(b=>[b.id,b.kind,b.status]);
})()")"
assert_eq "$OUT" '[["b1","accepted","open"]]' "gen2#5 a reworded accepted ruling re-opens the original blocker id, not a second one under the new fingerprint"

# --- conv-wire g3 F3: a deferred rejected re_raised candidate becomes a refuted open item ----------------------------------
OUT="$(probe "(() => {
  const rows=[{id:'w3',class:'re_raised',joins:'b1',locus_key:'[REDACTED]',anchor:'design'}];
  const folded=pc.foldDeferredRulings({priorBlockers:[],findings:[{fingerprint:'w3',candidate_blocker:true,disposition:'rejected'}],rows});
  return folded.map(b=>[b.id,b.kind,b.status]);
})()")"
assert_eq "$OUT" '[["w3","refuted","open"]]' "conv-wire g3 F3 a rejected re_raised candidate is kept as a refuted open item"

finalize_test
