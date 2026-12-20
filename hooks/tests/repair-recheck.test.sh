# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Plan-loop generation-cap repair recheck, generation-2 demotion, usage/duration fields.
# Stub runners only (the plan-review response-sequence seam); no real CLI, fleet or endpoint is called.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: fixture seats carry no data class
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-plan-review.js"
SCHEMA_CHECK="$REPO_ROOT/scripts/validate-json-schema.js"
ARTIFACT_SCHEMA="$REPO_ROOT/schemas/plan-review-artifact.schema.json"
FIX="$REPO_ROOT/hooks/tests/fixtures/repair-recheck"
PR_FIX="$REPO_ROOT/hooks/tests/fixtures/plan-review"
G2="$FIX/g2-artifact.json"
WORK="$TEST_TMP/work"
mkdir -p "$WORK/repo"
git -C "$WORK/repo" init -q
cp "$FIX/repaired-plan.md" "$WORK/repo/plan.md"
git -C "$WORK/repo" -c user.name=recheck -c user.email=recheck@example.com add plan.md
git -C "$WORK/repo" -c user.name=recheck -c user.email=recheck@example.com commit -q -m 'plan'
G2_SHA_BEFORE="$(sha256sum "$G2" | cut -d' ' -f1)"

json_field() {
  node -e '
let value = JSON.parse(process.argv[1]);
for (const part of process.argv[2].split(".")) {
  if (value === null || typeof value !== "object" || !(part in value)) process.exit(2);
  value = value[part];
}
process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
' "$1" "$2"
}

# manifest <out> <family:runner:effort>...  — one seat per spec, all ready and qualified.
make_manifest() {
  local out="$1"; shift
  node - "$out" "$@" <<'NODE'
const fs = require('fs');
const [out, ...specs] = process.argv.slice(2);
const seats = specs.map((spec, i) => {
  const [family, runner, effort] = spec.split(':');
  return {
    id: `seat${i}`, runner, model: `${family}-fixture`, effort, endpoint: 'default', role: 'review',
    family, readiness_status: 'ready', qualification_status: 'qualified', required: true,
    excluded_families: [], fallbacks: [],
  };
});
fs.writeFileSync(out, `${JSON.stringify({
  schema_version: 1, artifact_type: 'plan_review_manifest', logical_plan_id: 'rcap-fixture',
  minimum_distinct_families: 1, max_attempts_per_seat: 2, seats,
}, null, 2)}\n`);
NODE
}

# answers <mode> <out>: stub reviewer answer for the 18 blockers of the real generation-2 artifact.
make_answer() {
  node - "$G2" "$1" "$2" <<'NODE'
const fs = require('fs');
const [artifact, mode, out] = process.argv.slice(2);
const ids = JSON.parse(fs.readFileSync(artifact, 'utf8')).findings
  .filter((f) => f.candidate_blocker && f.disposition == null).map((f) => f.fingerprint);
const results = ids.map((id, i) => ({
  id,
  status: mode === 'two-not-fixed' && i < 2 ? 'not_fixed' : 'fixed',
  reason: mode === 'two-not-fixed' && i < 2 ? 'the repaired section still contradicts the claim' : 'the repaired section resolves the claim',
}));
const body = { results };
if (mode === 'extra-key') body.new_findings = [{ claim: 'something else' }];
if (mode === 'foreign-id') results.push({ id: 'f'.repeat(64), status: 'fixed', reason: 'not a blocker' });
if (mode === 'extra-result-key') results[0].severity = 'blocking';
fs.writeFileSync(out, `${JSON.stringify(body)}\n`);
NODE
}

# run_recheck <manifest> <family> <answer-file-or-descriptor-json> [out-name]  (stdout: artifact JSON; sets RC)
run_recheck() {
  local manifest="$1" family="$2" descriptor="$3" outname="${4:-out}"
  local seatid="${5:-recheck_seat0}"
  local seq
  # every recheck seat gets the stub answer, so no seat can ever fall through to a real runner
  seq="$(node -e 'const d = process.argv[1]; const v = d.startsWith("{") ? JSON.parse(d) : d; const o = {}; for (const i of [0, 1, 2]) o[`recheck_seat${i}`] = [v, v]; process.stdout.write(JSON.stringify(o));' "$descriptor")"
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$seq" \
    env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID \
    node "$SCRIPT" --repair-recheck "$G2" --plan-file "$WORK/repo/plan.md" --repo-root "$WORK/repo" \
      --manifest-file "$manifest" --implementer-family "$family" --out "$WORK/$outname.json" </dev/null 2>"$WORK/$outname.err"
}

MAN_MIXED="$WORK/manifest-mixed.json"   # anthropic (same family as implementer), openai, xai
make_manifest "$MAN_MIXED" anthropic:claude-native:low openai:codex:high xai:grok:xhigh

# ---- (a) all 18 blockers fixed -> READY / generation_cap_repair_recheck_passed ----
make_answer all-fixed "$WORK/ans-fixed.json"
OUT="$(run_recheck "$MAN_MIXED" anthropic "$WORK/ans-fixed.json" a recheck_seat1)"; RC=$?
assert_exit_code "$RC" "0" "(a) recheck all fixed exits 0"
assert_eq "$(json_field "$OUT" verdict)" "READY" "(a) all fixed -> READY"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_repair_recheck_passed" "(a) policy_reason"
assert_eq "$(json_field "$OUT" terminal)" "true" "(a) frozen (terminal)"
assert_eq "$(json_field "$OUT" recheck.status)" "passed" "(a) recheck status"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "18" "(a) 18 blockers rechecked"
assert_eq "$(json_field "$OUT" recheck.results | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).length))')" "18" "(a) 18 answers recorded"
assert_eq "$(json_field "$OUT" recheck.seat.family)" "openai" "(a) seat is cheapest eligible, never the implementer family (anthropic low seat skipped)"
assert_file_exists "$WORK/a.json" "(a) <out> artifact written"
assert_eq "$(sha256sum "$G2" | cut -d' ' -f1)" "$G2_SHA_BEFORE" "(a) generation-2 artifact stays immutable"
node "$SCHEMA_CHECK" --schema "$ARTIFACT_SCHEMA" --document "$WORK/a.json" >"$WORK/a.schema" 2>&1
assert_exit_code "$?" "0" "(a) recheck artifact matches the artifact schema: $(cat "$WORK/a.schema")"
HEAD_SHA="$(git -C "$WORK/repo" rev-parse HEAD)"
BLOB_SHA="$(git -C "$WORK/repo" hash-object "$WORK/repo/plan.md")"
assert_eq "$(json_field "$OUT" repo_head_sha)" "$HEAD_SHA" "(a) repo_head_sha is HEAD at recheck time"
assert_eq "$(json_field "$OUT" plan_git_blob_sha)" "$BLOB_SHA" "(a) plan_git_blob_sha is the reviewed plan blob"
assert_eq "$(json_field "$OUT" plan_path)" "plan.md" "(a) plan_path is plan.md"
assert_eq "$(json_field "$OUT" plan_dirty_vs_head)" "false" "(a) committed plan is clean vs HEAD"

# ---- (a2) inherited stale provenance is overwritten, not kept when the fields are already set ----
G2_STALE="$WORK/g2-stale-provenance.json"
node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const zeros = "0".repeat(40);
a.repo_head_sha = zeros;
a.plan_git_blob_sha = zeros;
a.plan_path = "old.md";
a.plan_dirty_vs_head = true;
fs.writeFileSync(process.argv[2], `${JSON.stringify(a)}\n`);
' "$G2" "$G2_STALE"
OUT="$(G2="$G2_STALE" run_recheck "$MAN_MIXED" anthropic "$WORK/ans-fixed.json" a2 recheck_seat1)"; RC=$?
assert_exit_code "$RC" "0" "(a2) stale provenance recheck exits 0"
assert_eq "$(json_field "$OUT" repo_head_sha)" "$HEAD_SHA" "(a2) stale repo_head_sha is replaced with HEAD"
assert_eq "$(json_field "$OUT" plan_git_blob_sha)" "$BLOB_SHA" "(a2) stale plan_git_blob_sha is replaced with the reviewed blob"
assert_eq "$(json_field "$OUT" plan_path)" "plan.md" "(a2) stale plan_path is replaced with plan.md"
assert_eq "$(json_field "$OUT" plan_dirty_vs_head)" "false" "(a2) stale plan_dirty_vs_head true becomes false"

# default output path: <plan stem>.g2-recheck.json
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="{\"recheck_seat0\":[\"$WORK/ans-fixed.json\"],\"recheck_seat1\":[\"$WORK/ans-fixed.json\"],\"recheck_seat2\":[\"$WORK/ans-fixed.json\"]}" \
  node "$SCRIPT" --repair-recheck "$G2" --plan-file "$WORK/repo/plan.md" --repo-root "$WORK/repo" \
    --manifest-file "$MAN_MIXED" --implementer-family anthropic </dev/null >/dev/null 2>&1
assert_file_exists "$WORK/repo/plan.g2-recheck.json" "(a) default path is <plan stem>.g2-recheck.json"

# ---- (b) two not_fixed -> CONDITIONAL, only those two listed ----
make_answer two-not-fixed "$WORK/ans-two.json"
OUT="$(run_recheck "$MAN_MIXED" anthropic "$WORK/ans-two.json" b recheck_seat1)"; RC=$?
assert_exit_code "$RC" "0" "(b) recheck with not_fixed exits 0"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "(b) not_fixed -> CONDITIONAL"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_requires_depth_0_adjudication" "(b) policy_reason"
assert_eq "$(json_field "$OUT" findings | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).length))')" "2" "(b) only the 2 not_fixed blockers are listed"
assert_eq "$(json_field "$OUT" recheck.not_fixed_ids | node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8"));const f=JSON.parse(process.argv[1]).findings.filter(x=>x.candidate_blocker).slice(0,2).map(x=>x.fingerprint);process.stdout.write(String(a.length===2&&f.every(x=>a.includes(x))))' "$(cat "$G2")")" "true" "(b) the listed ids are the two not_fixed ones"
assert_contains "$OUT" "still contradicts" "(b) the one-line reason travels with the blocker"

# ---- (c) extra keys / foreign ids -> recheck_invalid, not frozen ----
for mode in extra-key foreign-id extra-result-key; do
  make_answer "$mode" "$WORK/ans-$mode.json"
  OUT="$(run_recheck "$MAN_MIXED" anthropic "$WORK/ans-$mode.json" "c-$mode" recheck_seat1)"; RC=$?
  assert_exit_code "$RC" "5" "(c) $mode exits 5"
  assert_eq "$(json_field "$OUT" recheck.status)" "invalid" "(c) $mode -> recheck invalid"
  assert_eq "$(json_field "$OUT" policy_reason)" "recheck_invalid" "(c) $mode policy_reason recheck_invalid"
  assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "(c) $mode is not frozen"
  assert_eq "$(json_field "$OUT" findings | node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).length))')" "18" "(c) $mode keeps all 18 blockers for the PM"
done

# ---- (d) never the implementer's family; only same-family seats -> fail closed to the PM ----
MAN_SAME="$WORK/manifest-same.json"
make_manifest "$MAN_SAME" anthropic:claude-native:low
OUT="$(run_recheck "$MAN_SAME" anthropic "$WORK/ans-fixed.json" d recheck_seat0)"; RC=$?
assert_exit_code "$RC" "5" "(d) only same-family seats exits 5"
assert_eq "$(json_field "$OUT" recheck.status)" "no_seat" "(d) no eligible seat"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "(d) fails closed (not READY)"
assert_eq "$(json_field "$OUT" recheck.attempts)" "[]" "(d) the same-family seat was never asked"

# ---- (d2) one seat only: transport failure cannot retreat to another eligible seat ----
OUT="$(run_recheck "$MAN_MIXED" anthropic "{\"file\":\"$WORK/ans-fixed.json\",\"classification\":\"unavailable\"}" d2 recheck_seat1)"; RC=$?
assert_exit_code "$RC" "5" "(d2) failed sole seat exits 5"
assert_eq "$(json_field "$OUT" recheck.status)" "unavailable" "(d2) unavailable seat fails closed"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "(d2) unavailable seat goes to PM adjudication"
assert_eq "$(json_field "$OUT" recheck.attempts.length)" "1" "(d2) no second seat dispatch"

# ---- (f) usage and duration: reported tokens, null (never 0) when the runner reports none ----
OUT="$(run_recheck "$MAN_MIXED" anthropic "{\"file\":\"$WORK/ans-fixed.json\",\"usage\":{\"input_tokens\":1200,\"output_tokens\":300}}" f1 recheck_seat1)"
assert_eq "$(json_field "$OUT" usage)" '{"input_tokens":1200,"output_tokens":300,"total_tokens":1500}' "(f) reported usage is summed with a total"
assert_eq "$(json_field "$OUT" recheck.attempts.0.usage.total_tokens)" "1500" "(f) per-attempt usage"
case "$(json_field "$OUT" duration_ms)" in ''|*[!0-9]*) fail "(f) duration_ms is not an integer" ;; *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;; esac
OUT="$(run_recheck "$MAN_MIXED" anthropic "$WORK/ans-fixed.json" f2 recheck_seat1)"
assert_eq "$(json_field "$OUT" usage)" "null" "(f) no usage from the runner -> null, not 0"
assert_eq "$(json_field "$OUT" recheck.attempts.0.usage)" "null" "(f) per-attempt usage null"
assert_exit_code "$(json_field "$OUT" recheck.attempts.0.duration_ms | node -e 'process.exit(Number.isInteger(JSON.parse(require("fs").readFileSync(0,"utf8")))?0:1)'; echo $?)" "0" "(f) per-attempt duration_ms present"

# ---- refusals ----
cp "$WORK/repo/plan.md" "$WORK/repo/plan-same.md"
node -e '
const fs=require("fs");const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
a.plan_sha256=require("crypto").createHash("sha256").update(fs.readFileSync(process.argv[2])).digest("hex");
fs.writeFileSync(process.argv[3],JSON.stringify(a));' "$G2" "$WORK/repo/plan.md" "$WORK/g2-same-plan.json"
node "$SCRIPT" --repair-recheck "$WORK/g2-same-plan.json" --plan-file "$WORK/repo/plan.md" --repo-root "$WORK/repo" \
  --manifest-file "$MAN_MIXED" --implementer-family anthropic </dev/null >/dev/null 2>"$WORK/same.err"; RC=$?
assert_exit_code "$RC" "3" "an unrepaired (byte-identical) plan is refused"
assert_contains "$(cat "$WORK/same.err")" "plan_unchanged" "the refusal names plan_unchanged"

# ---- (e) generation-2 demotion (plan loop, end to end through the response seam) ----
EPLAN="$WORK/eplan"; mkdir -p "$EPLAN"; git -C "$EPLAN" init -q
printf '%s\n' '# Plan' 'Build the next vertical slice.' >"$EPLAN/plan.md"
printf '%s\n' '# Rubric' '- R1: next-slice readiness' '- R2: immediate integrity' >"$EPLAN/rubric.md"
ESTATE="$WORK/estate"
BLOCKER="$PR_FIX/blocker.json"
BLOCKER_SCENARIO="$WORK/blocker-scenario.json"
node -e '
const fs=require("fs");const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
v.findings[0].failure_scenario="a second ticket opens a fresh review budget for the same plan, so the cap never binds";
fs.writeFileSync(process.argv[2],JSON.stringify(v));' "$BLOCKER" "$BLOCKER_SCENARIO"
make_single() { make_manifest "$1" openai:codex:high; node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));m.logical_plan_id=process.argv[2];m.seats[0].id="architect";fs.writeFileSync(process.argv[1],JSON.stringify(m));' "$1" "$2"; }
plan_run() { # <logical> <generation> <response-file> [extra args...]
  local logical="$1" gen="$2" resp="$3"; shift 3
  local seq="{\"architect\":[\"$resp\"]}"
  if [ "$gen" -ge 2 ] && [ -f "$WORK/recheck-e.json" ]; then
    seq="{\"architect\":[\"$resp\"],\"recheck_architect\":[\"$WORK/recheck-e.json\"]}"
  fi
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$seq" \
    env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID \
    node "$SCRIPT" --repo-root "$EPLAN" --plan-file "$EPLAN/plan.md" --rubric-file "$EPLAN/rubric.md" \
      --ticket "tk-$logical" --session-id "s-$logical-$gen" --generation "$gen" \
      --manifest-file "$WORK/m-$logical.json" --state-dir "$ESTATE" --no-topology-fallbacks --allow-unregistered "$@" </dev/null
}
# a fingerprint to disposition (the fingerprint does not depend on the logical plan)
make_single "$WORK/m-probe.json" probe
OUT="$(plan_run probe 1 "$BLOCKER" --max-generations 1)"
FP="$(json_field "$OUT" findings.0.fingerprint)"
assert_eq "$(json_field "$OUT" findings.0.candidate_blocker)" "true" "(e) probe finding is a blocker candidate"
printf '{"results":[{"id":"%s","status":"not_fixed","reason":"still present"}]}\n' "$FP" >"$WORK/recheck-e.json"
for variant in empty scenario; do
  make_single "$WORK/m-demo-$variant.json" "demo-$variant"
  cat >"$WORK/disp-$variant.json" <<JSON
{"schema_version":1,"logical_plan_id":"demo-$variant","generation":1,"findings":[{"fingerprint":"$FP","disposition":"accepted_blocker","rationale":"accepted at generation 1"}]}
JSON
  extra_cap=(); [ "$variant" = "scenario" ] && extra_cap=(--max-generations 2)
  OUT1="$(plan_run "demo-$variant" 1 "$BLOCKER" --disposition-file "$WORK/disp-$variant.json" "${extra_cap[@]}")"
  assert_eq "$(json_field "$OUT1" findings.0.candidate_blocker)" "true" "(e) generation 1 ($variant) is unchanged: still a blocker"
  assert_eq "$(json_field "$OUT1" findings.0.disposition)" "accepted_blocker" "(e) generation 1 ($variant) keeps the accepted disposition"
  assert_eq "$(json_field "$OUT1" policy_reason)" "accepted_blockers_authorize_generation_2" "(e) generation 1 ($variant) authorizes generation 2"
done
OUT2="$(plan_run demo-empty 2 "$BLOCKER")"
assert_eq "$(json_field "$OUT2" findings.0.candidate_blocker)" "false" "(e) gen 2 without failure_scenario is demoted"
assert_eq "$(json_field "$OUT2" findings.0.disposition_reason)" "no_reachable_scenario" "(e) disposition reason no_reachable_scenario"
assert_eq "$(json_field "$OUT2" findings.0.disposition)" "accepted_nonblocking" "(e) demoted to non-blocking"
assert_contains "$OUT2" "generation_2_demotion" "(e) the demotion is recorded in provenance"
assert_eq "$(json_field "$OUT2" accepted_blocker_count)" "0" "(e) no blocker left to adjudicate"
OUT3="$(plan_run demo-scenario 2 "$BLOCKER_SCENARIO" --max-generations 2)"
assert_eq "$(json_field "$OUT3" findings.0.candidate_blocker)" "true" "(e) gen 2 with a reachable scenario stays a blocker"
# With a caller cap of 2 and prior-check answered not_fixed, generation 2 hands the surviving blocker candidate to the PM.
assert_eq "$(json_field "$OUT3" policy_reason)" "generation_cap_requires_depth_0_adjudication" "(e) it still goes to the PM (cap handoff)"
assert_eq "$(json_field "$OUT3" verdict)" "CONDITIONAL" "(e) the handoff is a CONDITIONAL, never a self-authorized STOP"
assert_eq "$(json_field "$OUT3" terminal)" "true" "(e) the handoff is terminal"
node "$SCHEMA_CHECK" --schema "$ARTIFACT_SCHEMA" --document <(printf '%s' "$OUT2") >"$WORK/e.schema" 2>&1
assert_exit_code "$?" "0" "(e) demoted artifact matches the schema: $(cat "$WORK/e.schema")"
# (f) the normal path carries usage/duration too
assert_eq "$(json_field "$OUT2" usage)" "null" "(f) review artifact: no reported usage -> null"
assert_exit_code "$(json_field "$OUT2" duration_ms | node -e 'process.exit(Number.isInteger(JSON.parse(require("fs").readFileSync(0,"utf8")))?0:1)'; echo $?)" "0" "(f) review artifact duration_ms present"
assert_exit_code "$(json_field "$OUT2" attempts.0.duration_ms | node -e 'process.exit(Number.isInteger(JSON.parse(require("fs").readFileSync(0,"utf8")))?0:1)'; echo $?)" "0" "(f) review attempt duration_ms present"

# ---- (g) code loop: default ledger dir, usage/duration, recheck ----
CODE="$WORK/code"; STATE="$WORK/state"; mkdir -p "$CODE/scripts" "$STATE"
(
  cd "$CODE" || exit 1
  git init -q -b main; git config user.email t@example.com; git config user.name T
  printf 'l1\nl2\nl3\nl4\nl5\n' >src.txt; git add src.txt; git commit -q -m base
  git checkout -q -b work; printf 'l1\nl2\nBAD\nl4\nl5\n' >src.txt; git commit -q -am work
)
CBASE="$(git -C "$CODE" rev-parse main)"
cat >"$CODE/scripts/dispatch-review.sh" <<'STUB'
#!/usr/bin/env bash
if [ -n "$STUB_ANSWER_FILE" ]; then
  raw_answer=0
  [[ " $* " == *"--raw-answer"* ]] && raw_answer=1
  if [ -n "${STUB_PROMPT_FILE:-}" ]; then
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--spec-file" ]; then
        cp "$2" "$STUB_PROMPT_FILE"
        break
      fi
      shift
    done
  fi
  if [ "${STUB_TRANSPORT_FAIL:-0}" = "1" ]; then exit 1; fi
  if [ "$raw_answer" = 1 ]; then
    node -e 'const fs=require("fs");console.log(JSON.stringify({status:"reviewed",answer:fs.readFileSync(process.argv[1],"utf8"),usage:process.env.STUB_USAGE?JSON.parse(process.env.STUB_USAGE):null}))' "$STUB_ANSWER_FILE"
    exit 0
  fi
  node -e 'const fs=require("fs");const o={status:"reviewed",verdict:"SHIP-AS-IS",findings:fs.readFileSync(process.argv[1],"utf8"),no_finding_proof:null,usage:process.env.STUB_USAGE?JSON.parse(process.env.STUB_USAGE):null};console.log(JSON.stringify(o))' "$STUB_ANSWER_FILE"
  exit 0
fi
echo "$STUB_SEAT_RESPONSE"
STUB
chmod +x "$CODE/scripts/dispatch-review.sh"
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$CODE/scripts/dispatch-review.sh"
export DISPATCH_QUIET=1 AUTOPILOT_DISPATCH_MANIFEST=0 AUTOPILOT_CONTEXT_WINDOW_GATE=off
export AUTOPILOT_TEST_CN_GATE_OFF=1
CODE_LOOP="$REPO_ROOT/scripts/hetero-review-loop.js"
export AUTOPILOT_STATE_DIR="$STATE"
export STUB_SEAT_RESPONSE='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"Major: src.txt:3 BAD line breaks the parser\nthe value is wrong","no_finding_proof":null,"usage":{"input_tokens":50,"output_tokens":7}}'
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" collect --implementer-engine claude-sonnet-5 \
  --repo-root "$CODE" --phase guard --generation 1 --branch work --phase-base "$CBASE" \
  --seats "gpt-m1/low@codex,gpt-m2/high@codex" </dev/null >"$WORK/guard.out" 2>"$WORK/guard.err"; RC=$?
assert_eq "$RC:$(cat "$WORK/guard.err")" "2:ERROR: same_family_vote: gpt-m1@codex and gpt-m2@codex (openai)" "(g) same-family collect is refused without override"
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" collect --implementer-engine claude-sonnet-5 \
  --repo-root "$CODE" --phase p1 --generation 1 --branch work --phase-base "$CBASE" \
  --seats "gpt-m1/low@codex,gpt-m2/high@codex" --allow-same-family </dev/null >"$WORK/collect.out" 2>"$WORK/collect.err"
assert_exit_code "$?" "0" "(g) collect without --ledger exits 0: $(tail -2 "$WORK/collect.err")"
LD="$STATE/review-ledgers/code/work"
assert_file_exists "$LD/review-p1/chain.json" "(g) ledger lands under the fixed default dir"
assert_file_absent "$CODE/review-p1" "(g) nothing written beside the repo"
CH="$(cat "$LD/review-p1/chain.json")"
assert_eq "$(node -e 'const c=JSON.parse(process.argv[1])[0];process.stdout.write(JSON.stringify(c.usage))' "$CH")" '{"input_tokens":100,"output_tokens":14,"total_tokens":114}' "(g)(f) generation usage is the sum of the seats"
assert_eq "$(node -e 'const c=JSON.parse(process.argv[1])[0];process.stdout.write(String(Number.isInteger(c.duration_ms)&&c.seats.every(s=>Number.isInteger(s.duration_ms)&&s.attempts.length===1&&Number.isInteger(s.attempts[0].duration_ms))))' "$CH")" "true" "(g)(f) duration_ms per generation, seat and attempt"
assert_eq "$(node -e 'const c=JSON.parse(process.argv[1])[0];process.stdout.write(JSON.stringify(c.seats[0].usage))' "$CH")" '{"input_tokens":50,"output_tokens":7,"total_tokens":57}' "(g)(f) per-seat usage"
# a runner that reports no usage: null, never 0
export STUB_SEAT_RESPONSE='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"Major: src.txt:3 BAD line breaks the parser\nthe value is wrong","no_finding_proof":null}'
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" collect --implementer-engine claude-sonnet-5 \
  --repo-root "$CODE" --phase p2 --generation 1 --branch work --phase-base "$CBASE" \
  --seats "gpt-m1/low@codex" </dev/null >/dev/null 2>&1
assert_eq "$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1]))[0];process.stdout.write(JSON.stringify([c.usage,c.seats[0].usage,c.seats[0].attempts[0].usage]))' "$LD/review-p2/chain.json")" "[null,null,null]" "(g)(f) no usage reported -> null, not 0"

# the repair: change the flagged line
(cd "$CODE" && printf 'l1\nl2\nGOOD\nl4\nl5\n' >src.txt && git commit -q -am repair)
code_answer() { # <mode> <out>: answers for every finding of g1; not_fixed marks only the first
  node -e '
const fs=require("fs");const ids=JSON.parse(fs.readFileSync(process.argv[1])).findings.map(f=>f.id);
const mode=process.argv[2];
const results=ids.map((id,i)=>({id,status:mode==="notfixed"&&i===0?"not_fixed":"fixed",reason:mode==="notfixed"&&i===0?"the parser still rejects line 3":"line 3 no longer carries the bad value"}));
const body={results};if(mode==="extra")body.new_findings=[];
fs.writeFileSync(process.argv[3],JSON.stringify(body));' "$LD/review-p1/g1/findings.json" "$1" "$2"
}
code_answer fixed "$WORK/code-fixed.json"; code_answer notfixed "$WORK/code-notfixed.json"; code_answer extra "$WORK/code-extra.json"
FID="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1])).findings[0].id)' "$LD/review-p1/g1/findings.json")"
CHAIN_SHA="$(sha256sum "$LD/review-p1/chain.json" | cut -d' ' -f1)"
code_recheck() { # <answer-file> <seats> [transport-fail] [prompt-file]
  STUB_ANSWER_FILE="$1" STUB_USAGE='{"input_tokens":10,"output_tokens":2}' STUB_TRANSPORT_FAIL="${3:-0}" STUB_PROMPT_FILE="${4:-}" env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID \
    node "$CODE_LOOP" recheck --repo-root "$CODE" --phase p1 --generation 1 --branch work --seats "$2" </dev/null 2>"$WORK/recheck.err"
}
OUT="$(code_recheck "$WORK/code-fixed.json" "claude-haiku-5/low@claude,gpt-m1/high@codex")"; RC=$?
assert_exit_code "$RC" "0" "(g)(a) code recheck all fixed exits 0: $(tail -2 "$WORK/recheck.err")"
assert_eq "$(json_field "$OUT" verdict)" "SHIP-AS-IS" "(g)(a) all fixed -> frozen"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_repair_recheck_passed" "(g)(a) policy_reason"
assert_eq "$(json_field "$OUT" recheck.seat.family)" "openai" "(g)(d) the implementer's family seat is skipped"
assert_eq "$(json_field "$OUT" usage)" '{"input_tokens":10,"output_tokens":2,"total_tokens":12}' "(g)(f) recheck usage"
assert_file_exists "$LD/review-p1/recheck-g1.json" "(g) recheck artifact under the default ledger"
assert_contains "$(cat "$LD/review-p1/recheck-g1/question-s1.md")" "+GOOD" "(g) the finding's repair hunk is what the seat is asked about"
assert_eq "$(sha256sum "$LD/review-p1/chain.json" | cut -d' ' -f1)" "$CHAIN_SHA" "(g) the chain is not modified by recheck"
OUT="$(code_recheck "$WORK/code-notfixed.json" "gpt-m1/high@codex")"; RC=$?
assert_exit_code "$RC" "0" "(g)(b) not_fixed exits 0"
assert_eq "$(json_field "$OUT" verdict)" "FIX-THEN-SHIP" "(g)(b) not_fixed -> not frozen"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_requires_depth_0_adjudication" "(g)(b) policy_reason"
assert_eq "$(json_field "$OUT" findings.length)" "1" "(g)(b) only the not_fixed finding is listed"
assert_eq "$(json_field "$OUT" findings.0.id)" "$FID" "(g)(b) it is the right one"
OUT="$(code_recheck "$WORK/code-extra.json" "gpt-m1/high@codex")"; RC=$?
assert_exit_code "$RC" "5" "(g)(c) extra key exits 5"
assert_eq "$(json_field "$OUT" recheck.status)" "invalid" "(g)(c) extra key -> invalid, not frozen"
OUT="$(code_recheck "$WORK/code-fixed.json" "claude-haiku-5/low@claude")"; RC=$?
assert_exit_code "$RC" "5" "(g)(d) only the implementer's family: exits 5"
assert_eq "$(json_field "$OUT" recheck.status)" "no_seat" "(g)(d) fails closed to PM adjudication"

# ---- (g)(h) transport failure uses one seat, then fails closed to PM ----
OUT="$(code_recheck "$WORK/code-fixed.json" "gpt-m1/high@codex,grok-4/high@grok" 1)"; RC=$?
assert_exit_code "$RC" "5" "(g)(h) unavailable sole seat exits 5"
assert_eq "$(json_field "$OUT" recheck.status)" "unavailable" "(g)(h) transport failure adjudicates"
assert_eq "$(json_field "$OUT" recheck.attempts.length)" "1" "(g)(h) does not dispatch a second seat"

# ---- (g)(i) mixed evidence asks only about the repaired blocker and lists only the missing hunk for PM ----
cp "$LD/review-p1/g1/findings.json" "$WORK/findings-mixed.json"
node -e 'const fs=require("fs");const p=process.argv[1];const x=JSON.parse(fs.readFileSync(p));const hunk={...x.findings[0],id:"hunk-blocker",text:"Major: src.txt:3 repaired issue"};const missing={...x.findings[0],id:"missing-hunk",text:"Major: absent.txt:40 unrelated issue"};x.findings=[hunk,missing];fs.writeFileSync(p,JSON.stringify(x));' "$WORK/findings-mixed.json"
cp "$WORK/findings-mixed.json" "$LD/review-p1/g1/findings.json"
rm -f "$LD/review-p1/g1/dispositions.json"
printf '%s\n' '{"results":[{"id":"hunk-blocker","status":"fixed","reason":"the repaired line resolves the issue"}]}' >"$WORK/code-fixed-mixed.json"
OUT="$(code_recheck "$WORK/code-fixed-mixed.json" "gpt-m1/high@codex" 0 "$WORK/mixed-prompt.md")"; RC=$?
assert_exit_code "$RC" "0" "(g)(i) mixed-evidence recheck exits 0"
assert_eq "$(json_field "$OUT" verdict)" "FIX-THEN-SHIP" "(g)(i) mixed evidence remains conditional"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_requires_depth_0_adjudication" "(g)(i) generation-cap adjudication reason"
assert_eq "$(json_field "$OUT" recheck.results.0.id)" "hunk-blocker" "(g)(i) hunk blocker is recorded fixed"
assert_eq "$(json_field "$OUT" recheck.results.0.status)" "fixed" "(g)(i) hunk blocker result is fixed"
assert_eq "$(json_field "$OUT" recheck.results.1.id)" "missing-hunk" "(g)(i) only the no-hunk blocker remains for PM"
assert_eq "$(json_field "$OUT" recheck.results.1.reason)" "no_repair_hunk" "(g)(i) no-hunk reason names missing repair evidence"
assert_eq "$(json_field "$OUT" recheck.not_fixed_ids)" '["missing-hunk"]' "(g)(i) only no-hunk id is not fixed"
assert_eq "$(json_field "$OUT" findings.length)" "1" "(g)(i) one blocker is listed for PM"
assert_eq "$(json_field "$OUT" findings.0.id)" "missing-hunk" "(g)(i) PM list excludes the repaired blocker"
assert_contains "$(cat "$WORK/mixed-prompt.md")" "hunk-blocker" "(g)(i) seat is asked about hunk blocker"
assert_not_contains "$(cat "$WORK/mixed-prompt.md")" "missing-hunk" "(g)(i) seat prompt excludes no-hunk blocker id"
assert_eq "$(json_field "$OUT" recheck.attempts.length)" "1" "(g)(i) exactly one seat is asked"

# ---- (g)(j) multi-generation recheck: carries forward unresolved verified Critical/Major from g1..gN with from_generation ----
MCODE="$WORK/code-multi"; mkdir -p "$MCODE"
(
  cd "$MCODE" || exit 1
  git init -q -b main; git config user.email t@example.com; git config user.name T
  for f in f1.txt f2.txt f3.txt f4.txt f5.txt; do printf 'l1\nl2\nl3\nl4\nl5\n' >"$f"; done
  git add f1.txt f2.txt f3.txt f4.txt f5.txt; git commit -q -m base
  git checkout -q -b work
  printf 'l1\nl2\nBAD1\nl4\nl5\n' >f1.txt
  printf 'l1\nl2\nBAD3\nl4\nl5\n' >f3.txt
  printf 'l1\nl2\nBAD4\nl4\nl5\n' >f4.txt
  printf 'l1\nl2\nBAD5\nl4\nl5\n' >f5.txt
  git commit -q -am g1
)
MBASE="$(git -C "$MCODE" rev-parse main)"
MLD="$STATE/review-ledgers/code-multi/work"
export STUB_SEAT_RESPONSE='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"Major: f1.txt:3 BAD1 unresolved from g1\nMajor: f3.txt:3 BAD3 resolved in g2\nMajor: f4.txt:3 BAD4 refuted in g2\nMajor: f5.txt:3 BAD5 superseded in g2\nMinor: f1.txt:2 minor note\nMajor: f1.txt:4 false alarm in g1","no_finding_proof":null}'
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" collect --implementer-engine claude-sonnet-5 \
  --repo-root "$MCODE" --phase pmulti --generation 1 --branch work --phase-base "$MBASE" \
  --seats "gpt-m1/low@codex" </dev/null >/dev/null 2>"$WORK/multi-c1.err"
assert_exit_code "$?" "0" "(g)(j) collect g1 exits 0: $(tail -2 "$WORK/multi-c1.err")"
node - "$MLD/review-pmulti/g1/findings.json" "$WORK/multi-disp1.json" <<'NODE'
const fs = require('fs');
const [fPath, outPath] = process.argv.slice(2);
const fsList = JSON.parse(fs.readFileSync(fPath, 'utf8')).findings;
const findings = fsList.map((f) => {
  if (f.text.includes('false alarm in g1')) {
    return { id: f.id, disposition: 'refuted', refutation_kind: 'false_claim', evidence: 'f1.txt:4 is clean', rationale: 'false alarm' };
  }
  return { id: f.id, disposition: 'verified', rationale: 'reproduced in g1' };
});
fs.writeFileSync(outPath, `${JSON.stringify({ schema_version: 1, phase: 'pmulti', generation: 1, findings }, null, 2)}\n`);
NODE
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" finalize \
  --repo-root "$MCODE" --phase pmulti --generation 1 --branch work --dispositions "$WORK/multi-disp1.json" </dev/null >/dev/null 2>"$WORK/multi-f1.err"
assert_exit_code "$?" "0" "(g)(j) finalize g1 exits 0: $(tail -2 "$WORK/multi-f1.err")"

# g2 commit: fixes f3.txt (will be closed in g2 resolutions), introduces f2.txt BAD2
(
  cd "$MCODE" || exit 1
  printf 'l1\nl2\nGOOD3\nl4\nl5\n' >f3.txt
  printf 'l1\nl2\nBAD2\nl4\nl5\n' >f2.txt
  git commit -q -am g2
)
export STUB_SEAT_RESPONSE='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"Major: f2.txt:3 BAD2 introduced in g2\nMajor: f4.txt:3 BAD4 refuted in g2\nMajor: f5.txt:3 BAD5 superseded in g2","no_finding_proof":null}'
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" collect --implementer-engine claude-sonnet-5 \
  --repo-root "$MCODE" --phase pmulti --generation 2 --branch work --phase-base "$MBASE" \
  --seats "gpt-m1/low@codex" </dev/null >/dev/null 2>"$WORK/multi-c2.err"
assert_exit_code "$?" "0" "(g)(j) collect g2 exits 0: $(tail -2 "$WORK/multi-c2.err")"
node - "$MLD/review-pmulti/g1/findings.json" "$MLD/review-pmulti/g2/findings.json" "$WORK/multi-disp2.json" "$WORK/multi-ids.json" <<'NODE'
const fs = require('fs');
const [g1Path, g2Path, outPath, idsPath] = process.argv.slice(2);
const g1 = JSON.parse(fs.readFileSync(g1Path, 'utf8')).findings;
const g2 = JSON.parse(fs.readFileSync(g2Path, 'utf8')).findings;
const byText = (list, needle) => list.find((f) => f.text.includes(needle)).id;
const ids = {
  f1_unres: byText(g1, 'BAD1 unresolved from g1'),
  f3_res: byText(g1, 'BAD3 resolved in g2'),
  f4_ref_g2: byText(g2, 'BAD4 refuted in g2'),
  f5_sup_g2: byText(g2, 'BAD5 superseded in g2'),
  f1_minor: byText(g1, 'minor note'),
  f1_ref_g1: byText(g1, 'false alarm in g1'),
  f2_new: byText(g2, 'BAD2 introduced in g2'),
};
const findings = g2.map((f) => {
  if (f.id === ids.f4_ref_g2) {
    return { id: f.id, disposition: 'refuted', refutation_kind: 'false_claim', evidence: 'f4.txt:3 is unreachable', rationale: 'refuted in g2' };
  }
  return { id: f.id, disposition: 'verified', rationale: 'reproduced in g2' };
});
const resolutions = [{ id: ids.f3_res, rationale: 'fixed in g2 commit' }];
fs.writeFileSync(outPath, `${JSON.stringify({ schema_version: 1, phase: 'pmulti', generation: 2, findings, resolutions }, null, 2)}\n`);
fs.writeFileSync(idsPath, `${JSON.stringify(ids)}\n`);
NODE
env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID node "$CODE_LOOP" finalize \
  --repo-root "$MCODE" --phase pmulti --generation 2 --branch work --dispositions "$WORK/multi-disp2.json" </dev/null >/dev/null 2>"$WORK/multi-f2.err"
assert_exit_code "$?" "0" "(g)(j) finalize g2 exits 0: $(tail -2 "$WORK/multi-f2.err")"

# Repair commit fixes f1.txt (g1), f2.txt (g2), f5.txt (superseded in g2)
(
  cd "$MCODE" || exit 1
  printf 'l1\nl2\nGOOD1\nl4\nl5\n' >f1.txt
  printf 'l1\nl2\nGOOD2\nl4\nl5\n' >f2.txt
  printf 'l1\nl2\nGOOD5\nl4\nl5\n' >f5.txt
  git commit -q -am repair
)
F1_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f1_unres)"
F2_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f2_new)"
F3_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f3_res)"
F4_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f4_ref_g2)"
F5_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f5_sup_g2)"
F1_MINOR_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f1_minor)"
F1_REF_ID="$(json_field "$(cat "$WORK/multi-ids.json")" f1_ref_g1)"
MCHAIN_SHA="$(sha256sum "$MLD/review-pmulti/chain.json" | cut -d' ' -f1)"
MRECEIPT_SHA="$(sha256sum "$MLD/receipt-pmulti.json" | cut -d' ' -f1)"

printf '{"results":[{"id":"%s","status":"fixed","reason":"f1 repaired"},{"id":"%s","status":"fixed","reason":"f2 repaired"},{"id":"%s","status":"fixed","reason":"f5 repaired"}]}\n' \
  "$F1_ID" "$F2_ID" "$F5_ID" >"$WORK/multi-ans-all-fixed.json"
printf '{"results":[{"id":"%s","status":"not_fixed","reason":"f1 still broken"},{"id":"%s","status":"fixed","reason":"f2 repaired"},{"id":"%s","status":"fixed","reason":"f5 repaired"}]}\n' \
  "$F1_ID" "$F2_ID" "$F5_ID" >"$WORK/multi-ans-g1-notfixed.json"

multi_recheck() { # <answer-file> <seats> [prompt-file]
  STUB_ANSWER_FILE="$1" STUB_USAGE='{"input_tokens":10,"output_tokens":2}' STUB_PROMPT_FILE="${3:-}" env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID \
    node "$CODE_LOOP" recheck --repo-root "$MCODE" --phase pmulti --generation 2 --branch work --seats "$2" </dev/null 2>"$WORK/multi-recheck.err"
}

OUT="$(multi_recheck "$WORK/multi-ans-all-fixed.json" "gpt-m1/high@codex" "$WORK/multi-prompt.md")"; RC=$?
assert_exit_code "$RC" "0" "(g)(j) multi-gen recheck all fixed exits 0: $(tail -2 "$WORK/multi-recheck.err")"
assert_eq "$(json_field "$OUT" verdict)" "SHIP-AS-IS" "(g)(j) all g1+g2 open blockers fixed -> SHIP-AS-IS"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_repair_recheck_passed" "(g)(j) policy_reason passed"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "3" "(g)(j) blocker_count includes g1 unresolved + g2 new + g2 superseded (excludes resolved/refuted/minor)"
assert_contains "$(cat "$WORK/multi-prompt.md")" "$F1_ID" "(g)(j) prompt includes g1 unresolved Major"
assert_contains "$(cat "$WORK/multi-prompt.md")" "$F2_ID" "(g)(j) prompt includes g2 Major"
assert_contains "$(cat "$WORK/multi-prompt.md")" "$F5_ID" "(g)(j) prompt includes g2 superseded Major"
assert_not_contains "$(cat "$WORK/multi-prompt.md")" "$F3_ID" "(g)(j) prompt excludes g1 Major resolved in g2"
assert_not_contains "$(cat "$WORK/multi-prompt.md")" "$F4_ID" "(g)(j) prompt excludes g1 Major refuted in g2"
assert_not_contains "$(cat "$WORK/multi-prompt.md")" "$F1_MINOR_ID" "(g)(j) prompt excludes g1 Minor"
assert_not_contains "$(cat "$WORK/multi-prompt.md")" "$F1_REF_ID" "(g)(j) prompt excludes g1 refuted Major"
assert_eq "$(node -e 'const r=JSON.parse(process.argv[1]).recheck.results;const m=Object.fromEntries(r.map(x=>[x.id,x.from_generation]));process.stdout.write(JSON.stringify([m[process.argv[2]],m[process.argv[3]],m[process.argv[4]]]))' "$OUT" "$F1_ID" "$F2_ID" "$F5_ID")" "[1,2,2]" "(g)(j) recheck.results carries from_generation for g1 and g2"
assert_eq "$(sha256sum "$MLD/review-pmulti/chain.json" | cut -d' ' -f1)" "$MCHAIN_SHA" "(g)(j) chain.json untouched by recheck"
assert_eq "$(sha256sum "$MLD/receipt-pmulti.json" | cut -d' ' -f1)" "$MRECEIPT_SHA" "(g)(j) receipt untouched by recheck"

OUT="$(multi_recheck "$WORK/multi-ans-g1-notfixed.json" "gpt-m1/high@codex")"; RC=$?
assert_exit_code "$RC" "0" "(g)(j) g1 blocker not_fixed exits 0"
assert_eq "$(json_field "$OUT" verdict)" "FIX-THEN-SHIP" "(g)(j) g1 blocker not_fixed -> FIX-THEN-SHIP"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_requires_depth_0_adjudication" "(g)(j) policy_reason adjudication"
assert_eq "$(json_field "$OUT" findings.length)" "1" "(g)(j) only the unfixed g1 blocker is listed"
assert_eq "$(json_field "$OUT" findings.0.id)" "$F1_ID" "(g)(j) unfixed finding is g1 blocker"
assert_eq "$(json_field "$OUT" findings.0.from_generation)" "1" "(g)(j) unfixed g1 finding carries from_generation=1"

OUT="$(multi_recheck "$WORK/multi-ans-all-fixed.json" "claude-haiku-5/low@claude")"; RC=$?
assert_exit_code "$RC" "5" "(g)(j) no_seat exits 5"
assert_eq "$(json_field "$OUT" findings.length)" "3" "(g)(j) no_seat lists all 3 open blockers across g1..g2"
assert_eq "$(node -e 'const r=JSON.parse(process.argv[1]).findings;const m=Object.fromEntries(r.map(x=>[x.id,x.from_generation]));process.stdout.write(JSON.stringify([m[process.argv[2]],m[process.argv[3]],m[process.argv[4]]]))' "$OUT" "$F1_ID" "$F2_ID" "$F5_ID")" "[1,2,2]" "(g)(j) findings carries from_generation for every open blocker"

multi_recheck_ledger() { # <ledger> <answer-file> <seats> [prompt-file] [err-file]
  STUB_ANSWER_FILE="$2" STUB_USAGE='{"input_tokens":10,"output_tokens":2}' STUB_PROMPT_FILE="${4:-}" env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID \
    node "$CODE_LOOP" recheck --repo-root "$MCODE" --ledger "$1" --phase pmulti --generation 2 --branch work --seats "$3" </dev/null 2>"${5:-$WORK/multi-recheck.err}"
}

# ---- (g)(k) unverified Major whose disposition fails rule A is NOT admitted as a blocker ----
cp -r "$MLD" "$WORK/ledger-k"
node - "$WORK/ledger-k/review-pmulti/g2/dispositions.json" "$F4_ID" <<'NODE'
const fs = require('fs');
const [p, f4Id] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
d.findings = d.findings.map((x) => x.id === f4Id ? { id: f4Id, disposition: 'deferred', rationale: 'fails rule A and never verified' } : x);
fs.writeFileSync(p, `${JSON.stringify(d, null, 2)}\n`);
NODE
OUT="$(multi_recheck_ledger "$WORK/ledger-k" "$WORK/multi-ans-all-fixed.json" "gpt-m1/high@codex" "$WORK/k-prompt.md" "$WORK/k.err")"; RC=$?
assert_exit_code "$RC" "0" "(g)(k) unverified Major failing rule A exits 0: $(tail -2 "$WORK/k.err")"
assert_eq "$(json_field "$OUT" verdict)" "SHIP-AS-IS" "(g)(k) all verified blockers fixed -> SHIP-AS-IS (unverified Major does not force adjudication)"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_repair_recheck_passed" "(g)(k) policy_reason passed"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "3" "(g)(k) blocker_count excludes unverified Major"
assert_not_contains "$(cat "$WORK/k-prompt.md")" "$F4_ID" "(g)(k) prompt excludes unverified Major"

# ---- (g)(l) malformed non-array findings in earlier generation is rejected before dispatch ----
cp -r "$MLD" "$WORK/ledger-l"
printf '{"schema_version":1,"findings":"not-an-array"}\n' >"$WORK/ledger-l/review-pmulti/g1/findings.json"
printf '{"results":[{"id":"%s","status":"fixed","reason":"f2 repaired"},{"id":"%s","status":"fixed","reason":"f5 repaired"}]}\n' \
  "$F2_ID" "$F5_ID" >"$WORK/l-ans-g2-only.json"
rm -f "$WORK/l-prompt.md"
OUT="$(multi_recheck_ledger "$WORK/ledger-l" "$WORK/l-ans-g2-only.json" "gpt-m1/high@codex" "$WORK/l-prompt.md" "$WORK/l.err")"; RC=$?
assert_exit_code "$RC" "1" "(g)(l) non-array g1 findings.json exits 1 instead of false pass"
assert_contains "$(cat "$WORK/l.err")" "g1/findings.json" "(g)(l) error names malformed g1/findings.json"
assert_file_absent "$WORK/l-prompt.md" "(g)(l) seat is never dispatched on malformed findings.json"

# ---- (g)(m) unreadable/unparsable dispositions for requested generation falls back to retaining all Critical/Major candidates alongside earlier open blockers ----
printf '{"results":[{"id":"%s","status":"fixed","reason":"f1 repaired"},{"id":"%s","status":"fixed","reason":"f2 repaired"},{"id":"%s","status":"fixed","reason":"f3 repaired"},{"id":"%s","status":"fixed","reason":"f5 repaired"}]}\n' \
  "$F1_ID" "$F2_ID" "$F3_ID" "$F5_ID" >"$WORK/m-ans-4fixed.json"
# finalized target generation with unparsable dispositions.json
cp -r "$MLD" "$WORK/ledger-m-fin"
printf '{broken-json\n' >"$WORK/ledger-m-fin/review-pmulti/g2/dispositions.json"
OUT="$(multi_recheck_ledger "$WORK/ledger-m-fin" "$WORK/m-ans-4fixed.json" "gpt-m1/high@codex" "$WORK/m-fin-prompt.md" "$WORK/m-fin.err")"; RC=$?
assert_exit_code "$RC" "0" "(g)(m) finalized target gen with unparsable dispositions falls back (exits 0): $(tail -2 "$WORK/m-fin.err")"
assert_eq "$(json_field "$OUT" verdict)" "FIX-THEN-SHIP" "(g)(m) finalized fallback returns normal recheck outcome"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_requires_depth_0_adjudication" "(g)(m) finalized fallback adjudicates unrepaired candidate"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "5" "(g)(m) finalized fallback retains all g2 Critical/Major candidates alongside earlier g1 open blockers"
assert_eq "$(json_field "$OUT" findings.0.id)" "$F4_ID" "(g)(m) finalized fallback includes g2 candidate F4"
assert_contains "$(cat "$WORK/m-fin-prompt.md")" "$F1_ID" "(g)(m) finalized fallback retains earlier g1 open blocker F1"
assert_contains "$(cat "$WORK/m-fin-prompt.md")" "$F2_ID" "(g)(m) finalized fallback retains g2 candidate F2"
# non-finalized (collected) target generation with unparsable dispositions.json
cp -r "$MLD" "$WORK/ledger-m-col"
node - "$WORK/ledger-m-col/review-pmulti/chain.json" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
const ch = JSON.parse(fs.readFileSync(p, 'utf8'));
ch[1].status = 'collected';
delete ch[1].dispositions_path;
fs.writeFileSync(p, `${JSON.stringify(ch, null, 2)}\n`);
NODE
printf '{broken-json\n' >"$WORK/ledger-m-col/review-pmulti/g2/dispositions.json"
OUT="$(multi_recheck_ledger "$WORK/ledger-m-col" "$WORK/m-ans-4fixed.json" "gpt-m1/high@codex" "$WORK/m-col-prompt.md" "$WORK/m-col.err")"; RC=$?
assert_exit_code "$RC" "0" "(g)(m) collected target gen with unparsable dispositions falls back (exits 0): $(tail -2 "$WORK/m-col.err")"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "5" "(g)(m) collected fallback retains all g2 Critical/Major candidates alongside earlier g1 open blockers"
assert_contains "$(cat "$WORK/m-col-prompt.md")" "$F1_ID" "(g)(m) collected fallback retains earlier g1 open blocker F1"

unset AUTOPILOT_DISPATCH_REVIEW_SCRIPT AUTOPILOT_STATE_DIR STUB_SEAT_RESPONSE

# Submitted generation-2 dispositions select blockers for repair recheck.
printf '%s\n' '# Recheck rubric' >"$WORK/recheck-rubric.md"
node - "$G2" "$WORK/g2-accepted.json" "$WORK/g2-dispositions.json" "$WORK/recheck-rubric.md" <<'NODE'
const fs = require('fs');
const crypto = require('crypto');
const [source, artifact, dispositions, rubric] = process.argv.slice(2);
const a = JSON.parse(fs.readFileSync(source));
a.policy_reason = 'generation_cap_with_accepted_blockers';
a.rubric_sha256 = crypto.createHash('sha256').update(fs.readFileSync(rubric)).digest('hex');
a.reviewer_verdicts = [{ seat_id: 's', runner: 'agy', model: 'gemini-fixture' }];
const findings = a.findings.filter((f) => f.candidate_blocker).map((f) => {
  f.disposition = 'accepted_blocker';
  return { fingerprint: f.fingerprint, disposition: 'accepted_blocker', rationale: 'requires repair' };
});
fs.writeFileSync(artifact, JSON.stringify(a));
fs.writeFileSync(dispositions, JSON.stringify({ schema_version: 1, logical_plan_id: a.logical_plan_id, generation: 2, findings }));
NODE
run_submitted_recheck() {
  local descriptor="$1" outname="$2"; shift 2
  local seq
  seq="$(node -e 'const o = {}; for (const i of [0, 1, 2]) o[`recheck_seat${i}`] = [process.argv[1], process.argv[1]]; process.stdout.write(JSON.stringify(o));' "$descriptor")"
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$seq" \
    env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID \
    node "$SCRIPT" --repair-recheck "$WORK/g2-accepted.json" --plan-file "$WORK/repo/plan.md" --repo-root "$WORK/repo" \
      --manifest-file "$MAN_MIXED" --implementer-family anthropic --out "$WORK/$outname.json" "$@" </dev/null 2>"$WORK/$outname.err"
}
make_answer all-fixed "$WORK/submitted-answer.json"
OUT="$(run_submitted_recheck "$WORK/submitted-answer.json" submitted-no-decisions)"; RC=$?
assert_exit_code "$RC" "3" "auto-accepted blockers without submitted dispositions are refused"
OUT="$(run_submitted_recheck "$WORK/submitted-answer.json" submitted-all --dispositions "$WORK/g2-dispositions.json")"; RC=$?
assert_exit_code "$RC" "0" "submitted accepted blockers recheck successfully"
assert_eq "$(json_field "$OUT" verdict)" "READY" "submitted recheck is READY"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_repair_recheck_passed" "submitted recheck policy"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "18" "submitted recheck covers 18 blockers"
node - "$WORK/g2-accepted.json" "$WORK/empty-mode-b.json" <<'NODE'
const fs = require('fs');
const a = JSON.parse(fs.readFileSync(process.argv[2]));
fs.writeFileSync(process.argv[3], JSON.stringify({ logical_plan_id: a.logical_plan_id, generation: 2, findings: [] }));
NODE
node "$REPO_ROOT/scripts/check-phase-review-receipt.js" --plan-artifact "$WORK/submitted-all.json" \
  --dispositions "$WORK/empty-mode-b.json" --plan-file "$WORK/repo/plan.md" --rubric-file "$WORK/recheck-rubric.md" >"$WORK/submitted-check.log" 2>&1
assert_exit_code "$?" "0" "passed recheck artifact passes Mode B: $(cat "$WORK/submitted-check.log")"
node - "$WORK/g2-dispositions.json" "$WORK/missing-decision.json" "$WORK/wrong-generation.json" "$WORK/rejected-decision.json" "$WORK/submitted-answer.json" "$WORK/answer-17.json" <<'NODE'
const fs = require('fs');
const [input, missing, wrong, rejected, answer, answer17] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(input));
fs.writeFileSync(missing, JSON.stringify({ ...d, findings: d.findings.slice(1) }));
fs.writeFileSync(wrong, JSON.stringify({ ...d, generation: 1 }));
const first = d.findings[0];
first.disposition = 'rejected';
first.rationale = 'not a blocker';
fs.writeFileSync(rejected, JSON.stringify(d));
const a = JSON.parse(fs.readFileSync(answer));
a.results = a.results.filter((r) => r.id !== first.fingerprint);
fs.writeFileSync(answer17, JSON.stringify(a));
NODE
OUT="$(run_submitted_recheck "$WORK/submitted-answer.json" submitted-missing --dispositions "$WORK/missing-decision.json")"; RC=$?
assert_exit_code "$RC" "3" "missing submitted decision is refused"
OUT="$(run_submitted_recheck "$WORK/submitted-answer.json" submitted-wrong-generation --dispositions "$WORK/wrong-generation.json")"; RC=$?
assert_exit_code "$RC" "3" "wrong disposition generation is refused"
OUT="$(run_submitted_recheck "$WORK/answer-17.json" submitted-rejected --dispositions "$WORK/rejected-decision.json")"; RC=$?
assert_exit_code "$RC" "0" "rejected blocker is excluded from recheck"
assert_eq "$(json_field "$OUT" recheck.blocker_count)" "17" "17 accepted blockers rechecked"

# The real dispatcher returns pure JSON in raw-answer mode instead of applying its
# ordinary verdict/findings-format parser. The strict recheck validator owns schema checks.
RAW_FIXTURE_TMP="$TEST_TMP/raw-review"; mkdir -p "$RAW_FIXTURE_TMP"
RAW_DIFF="$RAW_FIXTURE_TMP/diff"; printf '+fixture\n' >"$RAW_DIFF"
RAW_STUB="$RAW_FIXTURE_TMP/codex"
cat >"$RAW_STUB" <<'STUB'
#!/usr/bin/env bash
prompt="$(cat)"
marker="$(printf '%s' "$prompt" | sed -n 's/^<<<AUTOPILOT-REVIEW-\(.*\)>>>$/\1/p')"
printf '%s\n' '{"results":[{"id":"fixture-blocker","status":"fixed","reason":"repair is present"}]}'
STUB
chmod +x "$RAW_STUB"
RAW_BINDIR="$RAW_FIXTURE_TMP/bin"; mkdir -p "$RAW_BINDIR"
cp "$RAW_STUB" "$RAW_BINDIR/codex"; printf 'host\n' >"$RAW_BINDIR/codex-code-mode-host"
RAW_OUT="$(AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 AUTOPILOT_DISPATCH_USAGE=off "$REPO_ROOT/scripts/dispatch-review.sh" \
  --runner codex --model gpt-5.5 --diff-file "$RAW_DIFF" --bin "$RAW_BINDIR/codex" --raw-answer 2>&1)"; RC=$?
assert_exit_code "$RC" "0" "raw recheck JSON traverses the real dispatch-review path"
assert_eq "$(json_field "$RAW_OUT" answer)" '{"results":[{"id":"fixture-blocker","status":"fixed","reason":"repair is present"}]}' \
  "pure JSON is returned intact for recheck validation"

finalize_test
