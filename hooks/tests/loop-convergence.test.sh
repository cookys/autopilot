#!/usr/bin/env bash
# loop-convergence.test.sh — NC1..NC6 of project/plans/2026-12-06-loop-convergence.md plus the review follow-ups.
# Drives scripts/lib/loop-convergence.js, repair-recheck.js, the receipt checker (Mode B) and the M6 gate.
# Sandbox HOME and temp dirs only; no seat, fleet or network is called.
. "$(dirname "$0")/lib.sh"

LC="$REPO_ROOT/scripts/lib/loop-convergence.js"
RR="$REPO_ROOT/scripts/lib/repair-recheck.js"
GATE="$REPO_ROOT/scripts/lib/new-mechanism-gate.js"
CHK="$REPO_ROOT/scripts/check-phase-review-receipt.js"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"

# probe <js expression over lc and rr>: prints the JSON value, or ERR:<class>:<message> when it throws.
probe() {
  timeout 60 node -e '
const lc = require(process.argv[1]); const rr = require(process.argv[2]);
const run = new Function("lc", "rr", "return (" + process.argv[3] + ");");
Promise.resolve().then(() => run(lc, rr)).then(
  (v) => process.stdout.write(JSON.stringify(v === undefined ? null : v)),
  (e) => process.stdout.write("ERR:" + e.constructor.name + ":" + e.message));
' "$LC" "$RR" "$1" 2>&1
}

PRE='const L1 = lc.planLocusKey("R1","scope");'

# --- NC1 ---------------------------------------------------------------------------------------------------------
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const f=(id,t)=>({id,locus_key:L1,severity:'blocking',failure_scenario:t,introduced_by_change:false,cites_changed:false});
  const d=lc.deriveGeneration({generation:2,findings:[f('f1','wording one'),f('f2','different wording')],priorBlockers:prior,changedLocusKeys:[L1],priorCheckResults:[{id:'b1',status:'not_fixed'}],digestUnchanged:false,newRejectedIds:[],openHistoryPrev:[1],handoffReason:null,cap:lc.PLAN_CAP});
  return {classes:d.classified.map(x=>x.class),open:d.open.count,ids:d.open.items.map(x=>x.id),outcome:d.outcome};
})()")"
assert_eq "$OUT" '{"classes":["re_raised","re_raised"],"open":1,"ids":["b1"],"outcome":"continue"}' "NC1 reworded re-raise stays one open blocker, no new finding"

# --- NC2 ---------------------------------------------------------------------------------------------------------
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const base={generation:2,findings:[],priorBlockers:prior,changedLocusKeys:[L1],digestUnchanged:false,newRejectedIds:[],openHistoryPrev:[1],handoffReason:null,cap:lc.PLAN_CAP};
  const a=lc.deriveGeneration({...base,priorCheckResults:[{id:'b1',status:'not_fixed'}]});
  const b=lc.deriveGeneration({...base,priorCheckResults:null});
  const c=lc.deriveGeneration({...base,priorCheckResults:[{id:'b1',status:'fixed'}]});
  return [a.outcome,b.outcome,c.outcome,a.open.count,b.open.count,c.open.count];
})()")"
assert_eq "$OUT" '["continue","cap","converged",1,1,0]' "NC2 not_fixed stays open; missing prior_checks at g2 is a handoff cap, not continue; only fixed closes"

# --- NC3 ---------------------------------------------------------------------------------------------------------
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const g=(n,h)=>lc.deriveGeneration({generation:n,findings:[],priorBlockers:prior,changedLocusKeys:[L1],priorCheckResults:[{id:'b1',status:'not_fixed'}],digestUnchanged:false,newRejectedIds:[],openHistoryPrev:h,handoffReason:null,cap:lc.PLAN_CAP});
  return [g(2,[1]).outcome,g(3,[1,1]).outcome,g(3,[1,1]).open.items.map(x=>x.id)];
})()")"
assert_eq "$OUT" '["continue","diverging",["b1"]]' "NC3 g3 with open(3)>=open(2) is diverging"

# build_case <name> <block-mutation-js> <policy_reason>: a g3 plan artifact with a convergence block.
build_case() {
  local name="$1" mutate="$2" reason="$3"
  printf '%s\n' "# Plan $name" >"$TEST_TMP/$name.plan.md"; printf '%s\n' "# Rubric $name" >"$TEST_TMP/$name.rubric.md"
  timeout 60 node - "$TEST_TMP/$name" "$mutate" "$reason" "$LC" <<'JS'
const fs = require('fs'); const crypto = require('crypto');
const [base, mutate, reason, lcPath] = process.argv.slice(2);
const lc = require(lcPath);
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const L1 = lc.planLocusKey('R1', 'scope');
const input = { generation: 3, findings: [], priorBlockers: [{ id: 'b1', locus_key: L1, kind: 'accepted', status: 'open' }],
  changedLocusKeys: [L1], priorCheckResults: [{ id: 'b1', status: 'not_fixed' }], digestUnchanged: false,
  newRejectedIds: [], openHistoryPrev: [1, 1], handoffReason: null, cap: lc.PLAN_CAP };
const d = lc.deriveGeneration(input);
const block = { policy_version: 2, generation: 3, prior_blockers: input.priorBlockers, findings: [], changed_loci: [L1],
  prior_checks: input.priorCheckResults, digest_unchanged: false, new_rejected_ids: [], open_history: d.open_history,
  open: d.open, handoff_reason: null, outcome: d.outcome,
  prior_check_evidence: { plan_sha256: sha(base + '.plan.md'), seat: { seat_id: 'seat-x', family: 'openai' }, roster: [{ seat_id: 'seat-x', family: 'openai' }], excluded_seats: [],
    raw: JSON.stringify({ results: [{ id: 'b1', status: 'not_fixed', reason: 'still broken at the scope heading' }] }) } };
new Function('block', mutate)(block);
fs.writeFileSync(base + '.artifact.json', JSON.stringify({ artifact_type: 'plan_review_artifact', policy_version: 2, logical_plan_id: 'plan-conv', generation: 3,
  plan_sha256: sha(base + '.plan.md'), rubric_sha256: sha(base + '.rubric.md'), findings: [],
  reviewer_verdicts: [{ seat_id: 'seat-x', runner: 'codex', model: 'gpt-fixture' }],
  seat_selection: { mode: 'single', chosen_seat: 'seat-x', reason: 'rotate_cross_family', seats: [{ id: 'seat-x', family: 'openai' }, { id: 'seat-y', family: 'google' }], prior_critical_seat_ids: [], depth0_family: 'anthropic' },
  policy_reason: reason, convergence: block }));
fs.writeFileSync(base + '.disp.json', JSON.stringify({ logical_plan_id: 'plan-conv', generation: 3, findings: [] }));
JS
}
check_case() {
  local name="$1"; shift
  timeout 120 node "$CHK" --plan-artifact "$TEST_TMP/$name.artifact.json" --dispositions "$TEST_TMP/$name.disp.json" \
    --plan-file "$TEST_TMP/$name.plan.md" --rubric-file "$TEST_TMP/$name.rubric.md" "$@" 2>&1
}
PM_ID="01M90J6910MMBQKXJQD3EPBDWT"
tampered='block.open={items:[],count:0}; block.outcome="converged"; block.open_history=[1,1,0];'

build_case nc3 '' diverging
SHA="$(sha256sum "$TEST_TMP/nc3.plan.md" | cut -d' ' -f1)"
OUT="$(check_case nc3 --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "0" "NC3 checker accepts a g3 diverging freeze that re-derives ($OUT)"
# Reverse probe: a g3 plan artifact without seat_selection is refused.
build_case nc3s '' diverging
node -e 'const fs=require("fs");const f=process.argv[1];const a=JSON.parse(fs.readFileSync(f));delete a.seat_selection;fs.writeFileSync(f,JSON.stringify(a));' "$TEST_TMP/nc3s.artifact.json"
SHA="$(sha256sum "$TEST_TMP/nc3s.plan.md" | cut -d' ' -f1)"
OUT="$(check_case nc3s --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "g3 plan artifact without seat_selection is refused"
assert_contains "$OUT" "needs seat_selection" "the refusal names seat_selection"
build_case nc3b "$tampered" diverging
SHA="$(sha256sum "$TEST_TMP/nc3b.plan.md" | cut -d' ' -f1)"
OUT="$(check_case nc3b --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "NC3 a claimed diverging reason on a tampered block is refused"

# --- NC6 ---------------------------------------------------------------------------------------------------------
build_case nc6a "$tampered" diverging
OUT="$(check_case nc6a)"; RC=$?
assert_exit_code "$RC" "1" "NC6 hand-edited open[]/outcome fails the checker"
assert_contains "$OUT" "does not re-derive" "NC6 names the re-derivation failure"
build_case nc6b 'block.outcome="converged";' diverging
OUT="$(check_case nc6b)"; RC=$?
assert_exit_code "$RC" "1" "NC6 hand-edited outcome alone fails the checker"
build_case nc6c 'block.findings=[{id:"x",locus_key:"k",severity:"blocking",failure_scenario:"s",introduced_by_change:false,cites_changed:false,class:"new"}];' diverging
OUT="$(check_case nc6c)"; RC=$?
assert_exit_code "$RC" "1" "NC6 hand-edited class fails the checker"
build_case nc6d '' generation_cap_with_accepted_blockers
OUT="$(check_case nc6d)"; RC=$?
assert_exit_code "$RC" "0" "NC6 control: the unedited block passes ($OUT)"

# finding 3/9: the prior checks must come from recorded evidence, and a freeze must match the frozen policy version
build_case nc9a 'delete block.prior_check_evidence;' diverging
SHA="$(sha256sum "$TEST_TMP/nc9a.plan.md" | cut -d' ' -f1)"
OUT="$(check_case nc9a --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "NC3 block without prior_check_evidence is refused"
assert_contains "$OUT" "rederive_input_missing" "NC3 names rederive_input_missing"
build_case nc9b 'block.prior_checks=[{id:"b1",status:"fixed"}];' diverging
OUT="$(check_case nc9b)"; RC=$?
assert_exit_code "$RC" "1" "NC3 a forged fixed row against a not_fixed raw answer fails the checker"
build_case nc9c 'block.prior_check_evidence.seat.family="anthropic";' diverging
OUT="$(check_case nc9c)"; RC=$?
assert_exit_code "$RC" "1" "NC3 evidence from the implementer family fails the checker"
# version-2 freeze at g2 with a derived outcome of continue is refused (9)
build_case nc9d '' continue
SHA="$(sha256sum "$TEST_TMP/nc9d.plan.md" | cut -d' ' -f1)"
OUT="$(check_case nc9d --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "NC9 v2 freeze whose reason does not match the derived outcome is refused"
assert_contains "$OUT" "only allowed at the frozen policy version" "NC9 names the policy refusal"
build_case nc9e '' generation_cap_with_accepted_blockers
SHA="$(sha256sum "$TEST_TMP/nc9e.plan.md" | cut -d' ' -f1)"
OUT="$(check_case nc9e --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "NC9 a cap reason at g3 (derived diverging) is refused for v2"

# --- review fix-ups M1/M2/M3 -------------------------------------------------------------------------------------
# M1: a v2 artifact that claims READY must carry a block that re-derives to converged (negative control: g3 diverging block + READY).
patch_artifact() { timeout 30 node -e 'const fs=require("fs");const f=process.argv[1];const a=JSON.parse(fs.readFileSync(f));new Function("a",process.argv[2])(a);fs.writeFileSync(f,JSON.stringify(a));' "$TEST_TMP/$1.artifact.json" "$2"; }
build_case m1a '' diverging
patch_artifact m1a 'a.verdict="READY"; a.policy_reason="converged_no_open_blockers";'
OUT="$(check_case m1a)"; RC=$?
assert_exit_code "$RC" "1" "M1 v2 READY with a diverging convergence block is refused ($OUT)"
assert_contains "$OUT" "not converged" "M1 names the non-converged outcome"
build_case m1b '' diverging
patch_artifact m1b 'a.verdict="READY";'
OUT="$(check_case m1b)"; RC=$?
assert_exit_code "$RC" "1" "M1 v2 verdict READY alone (any policy_reason) is refused"
build_case m1c '' diverging
patch_artifact m1c 'a.verdict="CONDITIONAL";'
OUT="$(check_case m1c)"; RC=$?
assert_exit_code "$RC" "0" "M1 control: a non-READY v2 artifact with the same block still passes ($OUT)"

# M2: the v1 repair-recheck freeze is only valid at generation 2 exactly.
build_case m2a '' generation_cap_repair_recheck_passed
patch_artifact m2a 'delete a.policy_version; delete a.convergence; a.recheck={status:"passed"};'
SHA="$(sha256sum "$TEST_TMP/m2a.plan.md" | cut -d' ' -f1)"
OUT="$(check_case m2a --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "M2 v1 recheck-passed freeze at generation 3 is refused ($OUT)"
assert_contains "$OUT" "only allowed at the frozen policy version" "M2 names the policy refusal"
build_case m2b '' generation_cap_repair_recheck_passed
patch_artifact m2b 'delete a.policy_version; delete a.convergence; a.recheck={status:"passed"}; a.generation=2;'
sed -i 's/"generation":3/"generation":2/' "$TEST_TMP/m2b.disp.json"
SHA="$(sha256sum "$TEST_TMP/m2b.plan.md" | cut -d' ' -f1)"
OUT="$(check_case m2b --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "0" "M2 control: the same freeze at generation 2 passes ($OUT)"

# M3: a caller ceiling below the hard cap is a handoff (cap), never a continue that cannot freeze.
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const input={generation:2,findings:[],priorBlockers:prior,changedLocusKeys:[L1],priorCheckResults:[{id:'b1',status:'not_fixed'}],digestUnchanged:false,newRejectedIds:[],openHistoryPrev:[1],cap:lc.PLAN_CAP};
  const plain=lc.deriveGeneration({...input,handoffReason:null});
  const d=lc.deriveGeneration({...input,handoffReason:'caller_generation_cap'});
  const block={generation:2,prior_blockers:prior,findings:[],changed_loci:[L1],prior_checks:input.priorCheckResults,digest_unchanged:false,new_rejected_ids:[],open_history:d.open_history,open:d.open,handoff_reason:d.handoff_reason,outcome:d.outcome,handoff_threshold:{max_generations:2}};
  return [plain.outcome,d.outcome,d.handoff_reason,lc.verifyConvergenceBlock(block,{loopKind:'plan'}).ok];
})()")"
assert_eq "$OUT" '["continue","cap","caller_generation_cap",true]' "M3 caller_generation_cap turns continue into a re-derivable cap handoff"

# #9: the verifier tests the recorded thresholds itself; a bare reason (or an unreached threshold) never verifies.
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const input={generation:2,findings:[],priorBlockers:prior,changedLocusKeys:[L1],priorCheckResults:[{id:'b1',status:'not_fixed'}],digestUnchanged:false,newRejectedIds:[],openHistoryPrev:[1],cap:lc.PLAN_CAP};
  const d=lc.deriveGeneration({...input,handoffReason:'caller_generation_cap'});
  const mk=(t)=>({generation:2,prior_blockers:prior,findings:[],changed_loci:[L1],prior_checks:input.priorCheckResults,digest_unchanged:false,new_rejected_ids:[],open_history:d.open_history,open:d.open,handoff_reason:d.handoff_reason,outcome:d.outcome,...(t?{handoff_threshold:t}:{})});
  const ok=(t)=>lc.verifyConvergenceBlock(mk(t),{loopKind:'plan'}).ok;
  return [ok(null),ok({max_generations:3}),ok({max_generations:5}),ok({max_generations:2})];
})()")"
assert_eq "$OUT" '[false,false,false,true]' "#9 caller_generation_cap verifies only with a recorded ceiling the generation has reached"
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const input={generation:2,findings:[],priorBlockers:prior,changedLocusKeys:[],priorCheckResults:null,digestUnchanged:false,newRejectedIds:[],openHistoryPrev:[1],handoffReason:'plan_growth_hard_stop'};
  const d=lc.deriveGeneration(input);
  const mk=(t)=>({generation:2,prior_blockers:prior,findings:[],changed_loci:[],prior_checks:null,digest_unchanged:false,new_rejected_ids:[],open_history:d.open_history,open:d.open,handoff_reason:d.handoff_reason,outcome:d.outcome,...(t?{handoff_threshold:t}:{})});
  const ok=(t)=>lc.verifyConvergenceBlock(mk(t)).ok;
  return [ok(null),ok({growth_ratio:{numerator:3,denominator:2},growth_stop_ratio:1.5}),ok({growth_ratio:{numerator:16,denominator:10},growth_stop_ratio:1.5}),ok({growth_ratio:{numerator:16,denominator:10},growth_stop_ratio:2})];
})()")"
assert_eq "$OUT" '[false,false,true,false]' "#9 plan_growth_hard_stop verifies only when the recorded ratio exceeds a stop ratio within the 1.5 ceiling"

# --- NC4 ---------------------------------------------------------------------------------------------------------
OUT="$(probe "[rr.GENERATION_CAP, rr.generationCapFor(1), rr.generationCapFor(undefined), rr.generationCapFor(2), lc.computeOutcome({generation:2,openHistory:[3,0]}), lc.computeOutcome({generation:2,openHistory:[3,1]})]")"
assert_eq "$OUT" '[2,2,2,2,"converged","cap"]' "NC4 cap 2 (M1b), version 1 keeps 2, g2 converged/cap"
# M1b: from generation 3 on the code loop dispatches no repair round — g3 is refused, and a would-be
# g3 continue is instead the cap handoff at g2 that needs depth-0 adjudication.
OUT="$(probe "lc.computeOutcome({generation:3,openHistory:[1,1,1]})")"
assert_contains "$OUT" "ERR:RangeError" "NC4 code-loop generation 3 is refused: no repair round past the cap"
OUT="$(probe "lc.computeOutcome({generation:2,openHistory:[1,1]})")"
assert_eq "$OUT" '"cap"' "NC4 g2 still open is the cap handoff (needs depth-0 ruling), not a g3 repair"
OUT="$(probe "lc.computeOutcome({generation:2,openHistory:[1,1],handoffReason:'prior_checks_unanswered'})")"
assert_eq "$OUT" '"cap"' "NC4 g2 with unanswered prior_checks is cap with a handoff reason"
# (gate v1/v2 cap acceptance is asserted in scripts/lib/new-mechanism-gate.test.js)

# --- NC5 ---------------------------------------------------------------------------------------------------------
OUT="$(probe "(() => { const ch={anchors:['scope'],paths:['scripts/lib/cap.js']};
  return [lc.citesChangedLocus('breaks because #scope now says x',ch), lc.citesChangedLocus('see \`scripts/lib/cap.js:12\` edit relies on it',ch), lc.citesChangedLocus('the scope heading word in prose',ch)]; })()")"
assert_eq "$OUT" '[true,true,false]' "NC5 only fixed-form citations of a changed locus count"

# --- review follow-ups -------------------------------------------------------------------------------------------
OUT="$(probe "lc.reRaisedIdsOf([{class:'re_raised',severity:'blocking',joins:'b1'},{class:'re_raised',severity:'note',joins:'b2'},{class:'new',severity:'blocking',joins:'b3'}])")"
assert_eq "$OUT" '["b1"]' "follow-up: reRaisedIds only from blocking re_raised findings"
OUT="$(probe "lc.evaluatePriorChecks({priorBlockers:[{id:'x',kind:'weird',locus_key:'k'}],results:null,digestUnchanged:false})")"
assert_contains "$OUT" "ERR:RangeError" "follow-up: unknown blocker.kind is an explicit RangeError"

# --- review generation 2: caller cap never masks a converged or derived outcome ----------------------------------------
OUT="$(probe "(() => { $PRE
  const prior=[{id:'b1',locus_key:L1,kind:'accepted',status:'open'}];
  const base={generation:2,findings:[],priorBlockers:prior,changedLocusKeys:[L1],digestUnchanged:false,newRejectedIds:[],openHistoryPrev:[1],handoffReason:'caller_generation_cap'};
  const a=lc.deriveGeneration({...base,priorCheckResults:[{id:'b1',status:'fixed'}]});
  const b=lc.deriveGeneration({...base,priorCheckResults:null});
  const c=lc.deriveGeneration({...base,priorBlockers:[{id:'b1',locus_key:L1,kind:'refuted',status:'open'}],priorCheckResults:[{id:'b1',status:'refutation_fails'}]});
  return [a.outcome,a.handoff_reason,b.outcome,b.handoff_reason,c.handoff_reason];
})()")"
assert_eq "$OUT" '["converged",null,"cap","prior_checks_unanswered","refutation_fails"]' "R2-1 caller cap keeps converged and the derived prior-check reasons"

build_case r2c '' diverging
node -e 'const fs=require("fs");const f=process.argv[1];const a=JSON.parse(fs.readFileSync(f));a.convergence.prior_checks=[];a.convergence.open.items.forEach(i=>{i.reason="open"});fs.writeFileSync(f,JSON.stringify(a))' "$TEST_TMP/r2c.artifact.json"
OUT="$(check_case r2c)"; RC=$?
assert_exit_code "$RC" "1" "R2-3 a block whose prior_checks omit an answered blocker fails the checker"
assert_contains "$OUT" "cover" "R2-3 names the incomplete coverage"

# --- R3 #10/#11/#12 ---------------------------------------------------------------------------------------------------
build_case r3a 'block.prior_blockers.push({id:"b2",locus_key:"locus-b",kind:"accepted",status:"open"});' diverging
OUT="$(check_case r3a)"; RC=$?
assert_exit_code "$RC" "1" "R3#10 prior_checks that omit a prior blocker are refused ($OUT)"
build_case r3b '' policy_stop
patch_artifact r3b 'delete a.convergence; a.transport_status="policy_stop"; a.verdict="READY";'
OUT="$(check_case r3b)"; RC=$?
assert_exit_code "$RC" "1" "R3#11 a v2 READY artifact cannot skip its convergence block through policy_stop ($OUT)"
build_case r3c '' diverging
patch_artifact r3c 'delete a.policy_version;'
SHA="$(sha256sum "$TEST_TMP/r3c.plan.md" | cut -d' ' -f1)"
OUT="$(check_case r3c --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "0" "R3#12 with the outer policy_version removed a v2 block is still frozen by v2 rules ($OUT)"
build_case r3d 'block.generation=2; block.open_history=[1,1];' diverging
patch_artifact r3d 'delete a.policy_version; a.generation=2;'
SHA="$(sha256sum "$TEST_TMP/r3d.plan.md" | cut -d' ' -f1)"
OUT="$(check_case r3d --pm-freeze "$PM_ID:$SHA")"; RC=$?
assert_exit_code "$RC" "1" "R3#12 a g2 v2 block cannot take the v1 freeze branch ($OUT)"


# --- gen-2 review #8: Mode B reconciles the block with the artifact's findings and the dispositions ---------------------------
# rejected_case <name> <variant>: candidate r1 is rejected in the dispositions; the block either accounts for it or not.
rejected_case() {
  local name="$1" variant="$2"
  build_case "$name" '' diverging
  timeout 60 node - "$TEST_TMP/$name" "$variant" "$LC" <<'JS'
const fs = require('fs'); const [base, variant, lcPath] = process.argv.slice(2); const lc = require(lcPath);
const art = JSON.parse(fs.readFileSync(base + '.artifact.json')); const disp = JSON.parse(fs.readFileSync(base + '.disp.json'));
const L1 = lc.planLocusKey('R1', 'scope');
const finding = { fingerprint: 'r1', candidate_blocker: true, disposition: null, rubric_id: 'R1', affected_surface: 'Scope' };
art.findings = [finding]; disp.findings = [{ fingerprint: 'r1', candidate_blocker: true, disposition: 'rejected', rationale: 'not a defect' }];
const row = { id: 'r1', locus_key: L1, severity: 'note', failure_scenario: 'x', introduced_by_change: false, cites_changed: false, disposition: variant === 'accounted' ? 'rejected' : null };
const input = { generation: 3, findings: variant === 'dropped' ? [] : [row], priorBlockers: art.convergence.prior_blockers, changedLocusKeys: [L1],
  priorCheckResults: art.convergence.prior_checks, digestUnchanged: false, newRejectedIds: variant === 'accounted' ? ['r1'] : [], openHistoryPrev: [1, 1], handoffReason: null,
  pendingIds: [], cap: lc.PLAN_CAP };
const d = lc.deriveGeneration(input);
Object.assign(art.convergence, { findings: d.classified, new_rejected_ids: input.newRejectedIds, pending_ids: [], open_history: d.open_history, open: d.open, outcome: d.outcome, handoff_reason: d.handoff_reason });
fs.writeFileSync(base + '.artifact.json', JSON.stringify(art)); fs.writeFileSync(base + '.disp.json', JSON.stringify(disp));
JS
}
rejected_case g8a accounted
OUT="$(check_case g8a)"; RC=$?
assert_exit_code "$RC" "0" "gen2#8 control: a rejected candidate the block accounts for reconciles ($OUT)"
rejected_case g8b dropped
OUT="$(check_case g8b)"; RC=$?
assert_exit_code "$RC" "1" "gen2#8 a finding the block drops fails the reconciliation"
assert_contains "$OUT" "does not reconcile" "gen2#8 names the reconciliation failure"
rejected_case g8c unlisted
OUT="$(check_case g8c)"; RC=$?
assert_exit_code "$RC" "1" "gen2#8 a rejected candidate in neither new_rejected_ids nor pending_ids blocks"
assert_contains "$OUT" "neither new_rejected_ids nor pending_ids" "gen2#8 names the missing rejected id"

# --- conv-wire g3 F1: a valid v2 artifact whose accepted candidate re-raises a prior blocker (joins) passes Mode B ----------
reraise_case() {
  local name="$1" sev="${2:-blocking}"
  build_case "$name" '' diverging
  timeout 60 node - "$TEST_TMP/$name" "$LC" "$sev" <<'JS'
const fs = require('fs'); const [base, lcPath, sev] = process.argv.slice(2); const lc = require(lcPath);
const art = JSON.parse(fs.readFileSync(base + '.artifact.json')); const disp = JSON.parse(fs.readFileSync(base + '.disp.json'));
const L1 = lc.planLocusKey('R1', 'scope');
art.findings = [{ fingerprint: 'rr1', candidate_blocker: true, disposition: null, rubric_id: 'R1', affected_surface: 'Scope' }];
disp.findings = [{ fingerprint: 'rr1', candidate_blocker: true, disposition: 'accepted_blocker', rationale: 'still broken' }];
const row = { id: 'rr1', locus_key: L1, severity: sev, failure_scenario: 'x', introduced_by_change: false, cites_changed: false, disposition: 'accepted_blocker' };
const input = { generation: 3, findings: [row], priorBlockers: art.convergence.prior_blockers, changedLocusKeys: [L1],
  priorCheckResults: art.convergence.prior_checks, digestUnchanged: false, newRejectedIds: [], openHistoryPrev: [1, 1], handoffReason: null, pendingIds: [], cap: lc.PLAN_CAP };
const d = lc.deriveGeneration(input);
Object.assign(art.convergence, { findings: d.classified, new_rejected_ids: [], pending_ids: [], open_history: d.open_history, open: d.open, outcome: d.outcome, handoff_reason: d.handoff_reason });
fs.writeFileSync(base + '.artifact.json', JSON.stringify(art)); fs.writeFileSync(base + '.disp.json', JSON.stringify(disp));
JS
}
reraise_case cw1
OUT="$(check_case cw1)"; RC=$?
assert_exit_code "$RC" "0" "conv-wire g3 F1 an accepted re_raised candidate joining an open prior blocker reconciles ($OUT)"

# --- conv-wire g3 F2a: with policy_version removed, a block that does not converge cannot back a READY claim --------------
build_case cw2 '' diverging
patch_artifact cw2 'delete a.policy_version; a.verdict="READY";'
OUT="$(check_case cw2)"; RC=$?
assert_exit_code "$RC" "1" "conv-wire g3 F2a v2 READY with policy_version deleted and a diverging block is refused ($OUT)"
assert_contains "$OUT" "not converged" "conv-wire g3 F2a names the non-converged outcome"

# --- conv-wire g3 71427de3: an accepted candidate must be marked blocking in the block; negative control + mutant ---------
reraise_case cw3 note
OUT="$(check_case cw3)"; RC=$?
assert_exit_code "$RC" "1" "conv-wire g3 71427de3 an accepted candidate downgraded to note in the block is refused ($OUT)"
assert_contains "$OUT" "not marked blocking" "conv-wire g3 71427de3 names the severity mismatch"
MUT="$TEST_TMP/mut_sev"; mkdir -p "$MUT" && cp -r "$REPO_ROOT/scripts" "$MUT/"
timeout 30 node -e 'const fs=require("fs");const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,"utf8").split("\n").filter(l=>!l.includes("is not marked blocking")).join("\n"))' "$MUT/scripts/check-phase-review-receipt.js"
OUT="$(CHK="$MUT/scripts/check-phase-review-receipt.js" check_case cw3)"; RC=$?
assert_exit_code "$RC" "0" "conv-wire g3 71427de3 mutant without the severity check lets the downgraded block through ($OUT)"

finalize_test
