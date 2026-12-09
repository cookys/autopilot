#!/usr/bin/env bash
# A single g3 seat (optional, not required) that fails transport leaves zero reviewed families: policy stop, never a verdict.
# Sandbox HOME. No real seat is called.
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
REPO="$REPO_ROOT"
SCRIPT="$REPO/scripts/dispatch-plan-review.js"
CHECK="$REPO/scripts/check-phase-review-receipt.js"
TASK=01M9D0VQXAZAVBHX92JD0NH3VY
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
    {"id":"critic","runner":"codex","model":"gpt-fixture","effort":"high","endpoint":"default","role":"architecture","family":"openai","readiness_status":"ready","qualification_status":"qualified","required":false,"excluded_families":[],"fallbacks":[]},
    {"id":"other","runner":"agy","model":"gemini-fixture","effort":"high","endpoint":"default","role":"security","family":"google","readiness_status":"ready","qualification_status":"qualified","required":false,"excluded_families":[],"fallbacks":[]}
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
printf '%s\n' '{"verdict":"CONDITIONAL","findings":[]}' > "$WORK/unavail.json"
SEQ3F="$(node -e 'const d={file:process.argv[1],classification:"unavailable"};process.stdout.write(JSON.stringify({critic:[d,d],recheck_critic:[process.argv[2]],recheck_other:[process.argv[2]]}))' "$WORK/unavail.json" "$WORK/recheck-g3.json")"
set +e
run_gen 3 gamma "$SEQ3F" --disposition-file "$WORK/d2.json"
G3F_RC=$?
set -e
G3F="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write([a.verdict,a.transport_status,a.terminal,a.reviewer_verdicts.length,a.semantic_verdict].join(","))' "$WORK/g3.out")"
assert_eq "$G3F" "CONDITIONAL,transport_exhausted,true,0," "a failed single g3 seat is a transport policy stop, not a verdict (rc $G3F_RC)"

finalize_test
