#!/usr/bin/env bash
# Plan-loop cap 4, single seat from generation 3, final-generation language refusal.
# Sandbox HOME. No real seat is called.
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
REPO="$REPO_ROOT"
SCRIPT="$REPO/scripts/dispatch-plan-review.js"
CHECK="$REPO/scripts/check-phase-review-receipt.js"
TASK=01M9D0VQXAZAVBHX92JD0NH3VY

# --- language guard (negative, then a normal prompt) ---
# Do not assign this to LANG: that name is the process locale, and a JSON value segfaults the next node.
PHRASE="$(node -e '
const d = require(process.argv[1]);
let rejected = "";
try { d.assertNoFinalGenerationLanguage("指示：這是最後一代"); }
catch (e) { rejected = e.message; }
const prompt = d.buildPrompt(
  { id: "critic", role: "architecture" },
  Buffer.from("# Plan\n\n## Design\nalpha\n"),
  Buffer.from("# Rubric\n- R1: holds\n"),
  new Set(["R1"]),
  null,
  { generation: 2 });
const normalOk = prompt.includes("Delta review only") && prompt.includes("Do not schedule another review generation");
process.stdout.write(JSON.stringify({ rejected: rejected.includes("最後一代"), normalOk }));
' "$SCRIPT")"
assert_eq "$PHRASE" '{"rejected":true,"normalOk":true}' "final-generation phrase is rejected; a normal delta prompt is kept"

# --- pure: a non-blocking finding without a disposition still converges (base behaviour); code cap is 2 (M1b) ---
PURE="$(node -e '
const pc = require(process.argv[1]);
const rr = require(process.argv[2]);
const lc = require(process.argv[3]);
const plan = "# Plan\n\n## Design\nalpha\n";
const major = { fingerprint: "m1", rubric_id: "R1", class: "decision-now", severity: "non-blocking", affected_surface: "Design", candidate_blocker: false, failure_scenario: "n/a", claim: "c" };
const open = pc.derivePlanConvergence({ generation: 1, findings: [major], planText: plan, planSha256: "a", rubricIds: new Set(["R1"]), state: null });
const ruled = pc.derivePlanConvergence({ generation: 1, findings: [{ ...major, disposition: "accepted_nonblocking" }], planText: plan, planSha256: "a", rubricIds: new Set(["R1"]), state: null });
const ready = pc.derivePlanConvergence({ generation: 1, findings: [], planText: plan, planSha256: "a", rubricIds: new Set(["R1"]), state: null });
const seats = [{ id: "critic", family: "openai" }, { id: "other", family: "google" }];
const pick = pc.selectPlanReviewSeats({ generation: 3, seats, priorCriticalSeatIds: ["critic"], depth0Family: "anthropic" });
let g3code;
try { g3code = lc.computeOutcome({ generation: 3, openHistory: [1, 1, 1] }); } catch (e) { g3code = "ERR:" + e.constructor.name; }
process.stdout.write(JSON.stringify({
  majorOutcome: open.block.outcome,
  ruled: ruled.block.outcome,
  ready: ready.block.outcome,
  readyHasSeatSelection: Object.prototype.hasOwnProperty.call(ready.block, "seat_selection"),
  codeCap: rr.generationCapFor(2),
  codeCapNamed: rr.generationCapFor(2, "code"),
  planCap: rr.generationCapFor(2, "plan"),
  legacy: rr.generationCapFor(1, "plan"),
  g3code,
  pick: [pick.mode, pick.chosen_seat, pick.reason],
}));
' "$REPO/scripts/lib/plan-convergence.js" "$REPO/scripts/lib/repair-recheck.js" "$REPO/scripts/lib/loop-convergence.js")"
assert_eq "$PURE" '{"majorOutcome":"converged","ruled":"converged","ready":"converged","readyHasSeatSelection":false,"codeCap":2,"codeCapNamed":2,"planCap":4,"legacy":2,"g3code":"ERR:RangeError","pick":["single","critic","prior_critical_cross_family"]}' "non-blocking finding with no disposition still converges; code cap is 2 (M1b) so a g3 code outcome is refused; g3 picks the critical seat"

# --- synthetic dispatch: g2 still open, g3 one seat, g4 cap, no g5 ---
WORK="$TEST_TMP/loop"
mkdir -p "$WORK/repo"
git -C "$WORK/repo" init -q
printf '%s\n' '# Plan' '' '## Design' 'alpha' > "$WORK/repo/plan.md"
printf '%s\n' '# Rubric' '- R1: design holds' > "$WORK/repo/rubric.md"
git -C "$WORK/repo" add plan.md rubric.md
git -C "$WORK/repo" -c user.email=t@local -c user.name=t commit -qm plan
cat > "$WORK/manifest.json" << 'JSON'
{
  "schema_version": 1,
  "artifact_type": "plan_review_manifest",
  "logical_plan_id": "cap-loop",
  "minimum_distinct_families": 2,
  "max_attempts_per_seat": 2,
  "seats": [
    {"id":"critic","runner":"codex","model":"gpt-fixture","effort":"high","endpoint":"default","role":"architecture","family":"openai","readiness_status":"ready","qualification_status":"qualified","required":true,"excluded_families":[],"fallbacks":[]},
    {"id":"other","runner":"agy","model":"gemini-fixture","effort":"high","endpoint":"default","role":"security","family":"google","readiness_status":"ready","qualification_status":"qualified","required":true,"excluded_families":[],"fallbacks":[]}
  ]
}
JSON
finding() {
  local claim="$1" surface="$2"
  cat > "$WORK/one.json" << JSON
{"verdict":"STOP","findings":[{"rubric_id":"R1","class":"decision-now","severity":"blocking","affected_surface":"$surface","section_anchor":"design","claim":"$claim","evidence":"ev","evidence_reference":"plan.md:1","repair":"rewrite","blocks_next_slice_or_immediate_integrity":true,"cannot_defer_to_spike":true,"failure_scenario":"input x yields the wrong result"}]}
JSON
}
empty() { printf '%s\n' '{"verdict":"CONDITIONAL","findings":[]}' > "$WORK/empty.json"; }
empty
run_gen() {
  local gen="$1" text="$2" seq="$3"
  shift 3
  printf '%s\n' '# Plan' '' '## Design' "$text" > "$WORK/repo/plan.md"
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_TEST_CN_GATE_OFF=1 \
    AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$seq" \
    node "$SCRIPT" --repo-root "$WORK/repo" --plan-file plan.md --rubric-file "$WORK/repo/rubric.md" \
      --ticket cap-loop --session-id cap-loop --generation "$gen" \
      --manifest-file "$WORK/manifest.json" --state-dir "$WORK/state" --fleet-task "$TASK" \
      "$@" >"$WORK/g${gen}.out" 2>"$WORK/g${gen}.err"
  return $?
}
disp_for() {
  local gen="$1" src="$2"
  node -e '
const fs = require("fs");
const art = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const findings = (art.findings || []).filter((f) => f.candidate_blocker).map((f) => ({ fingerprint: f.fingerprint, disposition: "accepted_blocker", rationale: "fold it" }));
fs.writeFileSync(process.argv[3], JSON.stringify({ schema_version: 1, logical_plan_id: "cap-loop", generation: Number(process.argv[2]), findings }, null, 2));
' "$src" "$gen" "$WORK/d${gen}.json"
}
checks_for() {
  local src="$1" dest="$2" mode="$3"
  node -e '
const fs = require("fs");
const art = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const prior = ((art.convergence && art.convergence.prior_blockers) || []).map((b) => b.id);
const openIds = ((art.convergence && art.convergence.open && art.convergence.open.items) || []).map((i) => i.id);
const joined = ((art.convergence && art.convergence.findings) || []).map((r) => r.joins).filter(Boolean);
const ids = [...new Set([...openIds, ...joined])].length ? [...new Set([...openIds, ...joined])] : (prior.length ? prior : (art.findings || []).filter((f) => f.candidate_blocker).map((f) => f.fingerprint));
const fixed = Number(process.argv[3] || "0");
const results = ids.map((id, i) => ({ id, status: i < fixed ? "fixed" : "not_fixed", reason: i < fixed ? "section rewritten" : "still open" }));
fs.writeFileSync(process.argv[2], JSON.stringify({ results }));
' "$src" "$dest" "$mode"
}

finding "first hole" Design
finding "second hole" Design
node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
a.findings.push({ ...a.findings[0], claim: "second hole", evidence_reference: "plan.md:2" });
fs.writeFileSync(process.argv[2], JSON.stringify(a));
' "$WORK/one.json" "$WORK/g1-critic.json"
SEQ1="$(node -e 'process.stdout.write(JSON.stringify({critic:[process.argv[1]],other:[process.argv[2]]}))' "$WORK/g1-critic.json" "$WORK/empty.json")"
run_gen 1 alpha "$SEQ1" || fail "g1 dispatch failed: $(cat "$WORK/g1.err")"
disp_for 1 "$WORK/g1.out"
G1_TERM="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(a.terminal)+","+a.reviewer_verdicts.length+","+a.seat_selection.mode)' "$WORK/g1.out")"
assert_eq "$G1_TERM" "false,2,full" "g1 is not frozen and still uses the full panel"

checks_for "$WORK/g1.out" "$WORK/recheck-g2.json" 0
finding "new hole at g2" Design
SEQ2="$(node -e 'process.stdout.write(JSON.stringify({critic:[process.argv[1]],other:[process.argv[2]],recheck_critic:[process.argv[3]],recheck_other:[process.argv[3]]}))' "$WORK/one.json" "$WORK/empty.json" "$WORK/recheck-g2.json")"
run_gen 2 beta "$SEQ2" --disposition-file "$WORK/d1.json" || fail "g2 dispatch failed: $(cat "$WORK/g2.err")"
G2="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write([a.terminal,a.reviewer_verdicts.length,a.convergence.outcome,a.convergence.open.count].join(","))' "$WORK/g2.out")"
assert_eq "$G2" "false,2,continue,2" "g2 still has an open Critical and does not freeze"

disp_for 2 "$WORK/g2.out"
checks_for "$WORK/g2.out" "$WORK/recheck-g3.json" 2
finding "new hole at g3" Design
SEQ3="$(node -e 'process.stdout.write(JSON.stringify({critic:[process.argv[1]],recheck_critic:[process.argv[2]],recheck_other:[process.argv[2]]}))' "$WORK/one.json" "$WORK/recheck-g3.json")"
run_gen 3 gamma "$SEQ3" --disposition-file "$WORK/d2.json" || fail "g3 dispatch failed: $(cat "$WORK/g3.err")"
G3="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write([a.terminal,a.reviewer_verdicts.map(v=>v.seat_id).join("+"),a.seat_selection.mode,a.seat_selection.chosen_seat,a.seat_selection.reason,a.convergence.outcome].join(","))' "$WORK/g3.out")"
assert_eq "$G3" "false,critic,single,critic,prior_critical_cross_family,continue" "g3 sends only the seat that raised the Critical"

disp_for 3 "$WORK/g3.out"
checks_for "$WORK/g3.out" "$WORK/recheck-g4.json" 0
finding "still new at g4" Design
SEQ4="$(node -e 'process.stdout.write(JSON.stringify({critic:[process.argv[1]],recheck_critic:[process.argv[2]],recheck_other:[process.argv[2]]}))' "$WORK/one.json" "$WORK/recheck-g4.json")"
set +e
run_gen 4 delta "$SEQ4" --disposition-file "$WORK/d3.json"
G4_RC=$?
set -e

G4="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write([a.terminal,a.convergence.outcome,a.cap_action,String(a.next_generation),a.reviewer_verdicts.length].join(","))' "$WORK/g4.out")"
assert_eq "$G4" "true,cap,split_or_rewrite,null,1" "g4 is cap with split_or_rewrite and does not open g5 (rc $G4_RC)"

# A plan receipt that still has an undisposed Critical after two generations fails the checker.
node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
fs.writeFileSync(process.argv[2], JSON.stringify({ schema_version: 1, logical_plan_id: "cap-loop", generation: 2, findings: [] }));
' "$WORK/g2.out" "$WORK/d-empty.json"
set +e
printf '%s\n' '# Plan' '' '## Design' 'beta' > "$WORK/repo/plan.md"
node "$CHECK" --plan-artifact "$WORK/g2.out" --dispositions "$WORK/d-empty.json" \
  --plan-file "$WORK/repo/plan.md" --rubric-file "$WORK/repo/rubric.md" >"$WORK/check.out" 2>"$WORK/check.err"
CHECK_RC=$?
set -e
assert_neq "$CHECK_RC" "0" "a plan receipt with an undisposed Critical is rejected"
assert_contains "$(cat "$WORK/check.err")" "disposition" "the rejection names the missing disposition"

# Reverse probe: a plan receipt at generation 5 is past the plan cap (4) and is refused by the checker.
node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
a.generation = 5;
fs.writeFileSync(process.argv[2], JSON.stringify(a));
' "$WORK/g4.out" "$WORK/g5.out"
disp_for 5 "$WORK/g5.out"
printf '%s\n' '# Plan' '' '## Design' 'delta' > "$WORK/repo/plan.md"
set +e
node "$CHECK" --plan-artifact "$WORK/g5.out" --dispositions "$WORK/d5.json" \
  --plan-file "$WORK/repo/plan.md" --rubric-file "$WORK/repo/rubric.md" >"$WORK/check5.out" 2>"$WORK/check5.err"
CHECK5_RC=$?
set -e
assert_neq "$CHECK5_RC" "0" "a plan receipt at generation 5 is rejected"

assert_contains "$(cat "$WORK/check5.err")" "exceeds the plan cap" "the rejection names the plan cap"

# --- review fixes: the caller picks the loop kind, never the receipt ---
KIND="$(node -e '
const lc = require(process.argv[1]);
const L = lc.planLocusKey("R1", "scope");
const mk = (loopKind, cap, handoffReason, mutate, generation) => {
  const gen = generation == null ? 4 : generation;
  const input = { generation: gen, findings: [], priorBlockers: [{ id: "b1", locus_key: L, kind: "accepted", status: "open" }],
    changedLocusKeys: [L], priorCheckResults: [{ id: "b1", status: "not_fixed" }], digestUnchanged: false,
    newRejectedIds: [], openHistoryPrev: Array.from({ length: gen - 1 }, () => 1), handoffReason, loopKind, cap };
  const d = lc.deriveGeneration(input);
  const block = { policy_version: 2, generation: gen, prior_blockers: input.priorBlockers, findings: [], changed_loci: [L],
    prior_checks: input.priorCheckResults, digest_unchanged: false, new_rejected_ids: [], open_history: d.open_history,
    open: d.open, handoff_reason: d.handoff_reason, outcome: d.outcome,
    ...(handoffReason ? { handoff_threshold: { max_generations: 4 } } : {}) };
  if (mutate) mutate(block);
  return block;
};
// A code-cap block that dresses a plan g4 up as a caller handoff, with the loop_kind removed or set to code.
// The explicit cap (5, the pre-M1b code cap) records what the block author believed; the verifier
// re-derives at the REAL cap of the loop kind the caller names, which is where the forgery is caught.
const forgedNoKind = mk("code", 5, "caller_generation_cap");
const forgedCode = mk("code", 5, "caller_generation_cap", (b) => { b.loop_kind = "code"; });
// A legitimate plan block at its own cap, written without loop_kind.
const legit = mk("plan", 4, null);
const codePlanClaim = mk("code", 5, null, (b) => { b.loop_kind = "plan"; });
// A legitimate code-loop block at the live code cap (lc.CAP = 2), with no loop_kind recorded.
// Generation must equal the cap: a code block at generation 4 is outside 1..2 and deriveGeneration refuses it.
const legitCode = mk("code", lc.CAP, null, null, 2);
process.stdout.write(JSON.stringify({
  forgedNoKind: lc.verifyConvergenceBlock(forgedNoKind, { loopKind: "plan" }).ok,
  forgedCode: lc.verifyConvergenceBlock(forgedCode, { loopKind: "plan" }).ok,
  legitPlan: lc.verifyConvergenceBlock(legit, { loopKind: "plan" }).ok,
  codeClaimsPlan: lc.verifyConvergenceBlock(codePlanClaim, { loopKind: "code" }).ok,
  codeStillCode: lc.verifyConvergenceBlock(legitCode, { loopKind: "code" }).ok,
}));
' "$REPO/scripts/lib/loop-convergence.js")"
assert_eq "$KIND" '{"forgedNoKind":false,"forgedCode":false,"legitPlan":true,"codeClaimsPlan":false,"codeStillCode":true}' "the caller's loop kind picks the cap; a forged or missing loop_kind cannot; a legitimate code block at the live code cap still verifies"

# --- review fixes: seat_selection inputs come from the checker ---
SEL="$(node -e '
const pc = require(process.argv[1]);
const seats = [{ id: "critic", family: "openai" }, { id: "other", family: "google" }];
const art = (over, verdicts) => ({ generation: 3, verdict: "CONDITIONAL", policy_reason: "continue", transport_status: "complete",
  reviewer_verdicts: verdicts, seat_selection: { mode: "single", chosen_seat: "other", reason: "prior_critical_cross_family", seats, prior_critical_seat_ids: ["other"], depth0_family: "anthropic", ...over } });
const ok = art({}, [{ seat_id: "other" }]);
// depth0_family tampered to steer the pick away from the prior Critical seat
const steered = art({ depth0_family: "google", chosen_seat: "critic", reason: "prior_critical_same_family_rotated" }, [{ seat_id: "critic" }]);
// no seat at all: chosen_seat null matched by a null seat_id
const nullSeat = art({ seats: [], chosen_seat: null, reason: "no_cross_family_seat", prior_critical_seat_ids: [] }, [{ seat_id: null }]);
const handoff = { ...art({}, []), policy_reason: "prior_checks_unanswered" };
const readyNoReview = { ...art({}, []), verdict: "READY", policy_reason: "converged_no_open_blockers" };
const opts = { depth0Family: "anthropic" };
process.stdout.write(JSON.stringify({
  ok: pc.verifySeatSelection(ok, opts),
  steered: pc.verifySeatSelection(steered, opts) !== null,
  nullSeat: pc.verifySeatSelection(nullSeat, opts) !== null,
  handoffNoReview: pc.verifySeatSelection(handoff, opts),
  readyNoReview: pc.verifySeatSelection(readyNoReview, opts) !== null,
}));
' "$REPO/scripts/lib/plan-convergence.js")"
assert_eq "$SEL" '{"ok":null,"steered":true,"nullSeat":true,"handoffNoReview":null,"readyNoReview":true}' "seat_selection: checker depth0 family, no null seat, unanswered-check handoff may carry no verdict"

# --- review fixes: g4 --pm-freeze needs and records cap_action + cap_ruling ---
disp_for 4 "$WORK/g4.out"
printf '%s\n' '# Plan' '' '## Design' 'delta' > "$WORK/repo/plan.md"
PLAN_SHA="$(sha256sum "$WORK/repo/plan.md" | cut -d' ' -f1)"
PM_MSG=01M90J6910MMBQKXJQD3EPBDWT
freeze_case() {
  local name="$1" ruling="$2"
  node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const r = process.argv[3];
if (r) a.cap_ruling = JSON.parse(r);
fs.writeFileSync(process.argv[2], JSON.stringify(a));
' "$WORK/g4.out" "$WORK/$name.json" "$ruling"
  set +e
  node "$CHECK" --plan-artifact "$WORK/$name.json" --dispositions "$WORK/d4.json" \
    --plan-file "$WORK/repo/plan.md" --rubric-file "$WORK/repo/rubric.md" \
    --pm-freeze "$PM_MSG:$PLAN_SHA" --receipt-out "$WORK/$name.receipt.json" >"$WORK/$name.out" 2>"$WORK/$name.err"
  FREEZE_RC=$?
  set -e
}
freeze_case fz-none ""
assert_neq "$FREEZE_RC" "0" "g4 freeze without cap_ruling is refused"
assert_contains "$(cat "$WORK/fz-none.err")" "cap_ruling" "the refusal names cap_ruling"
freeze_case fz-bad '{"action":"ignore","reason":"x"}'
assert_neq "$FREEZE_RC" "0" "g4 freeze with an unknown cap_ruling action is refused"
freeze_case fz-empty '{"action":"split_plan","reason":"  "}'
assert_neq "$FREEZE_RC" "0" "g4 freeze with an empty cap_ruling reason is refused"
freeze_case fz-ok '{"action":"split_plan","reason":"two independent scopes"}'
assert_eq "$FREEZE_RC" "0" "g4 freeze with split_plan is accepted ($(cat "$WORK/fz-ok.err"))"
FZ="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write([r.cap_action,r.cap_ruling.action,r.cap_ruling.reason].join("|"))' "$WORK/fz-ok.receipt.json")"
assert_eq "$FZ" "split_or_rewrite|split_plan|two independent scopes" "the freeze receipt records cap_action and cap_ruling"
freeze_case fz-rewrite '{"action":"rewrite_plan","reason":"scope too wide"}'
assert_eq "$FREEZE_RC" "0" "g4 freeze with rewrite_plan is accepted"

finalize_test
