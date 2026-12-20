# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# plan-review-lcb-gaps.test.sh — covers the 3 lc-b gaps ported to develop:
# 1. schemas/plan-review-artifact.schema.json generation 1..5 & next_generation 2..5|null (+ dropped_findings)
# 2. buildPrompt (anchor table, section_anchor/introduced_by_change, D5 rule, g2+ changed-sections only),
#    plan-review-normalize whitelist, plan-review-findings retention + bindSectionAnchors retry/drop
# 3. g2+ prior-check runs BEFORE panel dispatch; unanswered (no_seat / invalid / unavailable) writes
#    terminal cap/prior_checks_unanswered artifact with 0 review-seat stub calls.
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_DISPATCH_USAGE=off
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_FLEET_TASK=01M9CVE5BKX40Q0WTAW1CY99R1
# The Claude-home deny sandbox (bwrap) has its own suites (nonclaude-home-deny*.test.sh); this
# suite asserts the lc-b plan-review gaps, not the deny gate, and every codex seat here is a PATH
# stub under the sandbox HOME (lib.sh), so no worker ever touches real Claude-home material. On a
# host where bwrap cannot create a namespace (unprivileged userns blocked) the deny precondition
# kills every seat before the stub runs, so the suite pins the documented override — same pin and
# reasoning as bench-window-yield / dispatch-hetero-codex-readonly.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-plan-review.js"
SCHEMA_CHECK="$REPO_ROOT/scripts/validate-json-schema.js"
ARTIFACT_SCHEMA="$REPO_ROOT/schemas/plan-review-artifact.schema.json"
NORM_LIB="$REPO_ROOT/scripts/lib/plan-review-normalize.js"
FIND_LIB="$REPO_ROOT/scripts/lib/plan-review-findings.js"
LC_LIB="$REPO_ROOT/scripts/lib/loop-convergence.js"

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

assert_schema_ok() {
  local doc="$1" msg="$2"
  local out
  out="$(node "$SCHEMA_CHECK" --schema "$ARTIFACT_SCHEMA" --document "$doc" 2>&1)"
  assert_exit_code "$?" "0" "$msg: $out"
}

assert_schema_fail() {
  local doc="$1" msg="$2"
  local out
  out="$(node "$SCHEMA_CHECK" --schema "$ARTIFACT_SCHEMA" --document "$doc" 2>&1)"
  assert_neq "$?" "0" "$msg"
}

# ==============================================================================
# 1. Schema: generation 3..5 fixture passes schema + verifyConvergenceBlock; 6 fails
# ==============================================================================
GEN3_FIXTURE="$TEST_TMP/gen3-artifact-fixture.json"
GEN5_FIXTURE="$TEST_TMP/gen5-artifact-fixture.json"
GEN6_FIXTURE="$TEST_TMP/gen6-artifact-fixture.json"
NEXT6_FIXTURE="$TEST_TMP/next6-artifact-fixture.json"
node - "$LC_LIB" "$GEN3_FIXTURE" "$GEN5_FIXTURE" "$GEN6_FIXTURE" "$NEXT6_FIXTURE" <<'NODE'
const fs = require('fs');
const lc = require(process.argv[2]);
const sha = 'a'.repeat(64);
const locus = lc.planLocusKey('R1', 'beta');
const derived = lc.deriveGeneration({
  generation: 3,
  findings: [],
  priorBlockers: [{ id: sha, locus_key: locus, anchor: 'beta', kind: 'accepted', status: 'open' }],
  changedLocusKeys: [locus],
  priorCheckResults: [{ id: sha, status: 'not_fixed' }],
  digestUnchanged: false,
  newRejectedIds: [],
  openHistoryPrev: [2, 1],
  handoffReason: null,
  pendingIds: [],
  loopKind: 'plan',
});
const base = {
  schema_version: 1,
  artifact_type: 'plan_review_artifact',
  ticket: 'tk-gen3-fixture',
  logical_plan_id: 'plan-gen3-fixture',
  session_id: 'sess-g3',
  session_key: sha,
  generation: 3,
  verdict: 'CONDITIONAL',
  rubric_sha256: sha,
  manifest_sha256: sha,
  plan_sha256: sha,
  growth_ratio: { numerator: 1, denominator: 1 },
  growth_warning: false,
  transport_status: 'complete',
  semantic_verdict: 'CONDITIONAL',
  terminal: false,
  policy_reason: 'prior_blockers_unverified',
  policy_version: 2,
  convergence: {
    policy_version: 2,
    generation: 3,
    findings: derived.classified,
    prior_blockers: [{ id: sha, locus_key: locus, anchor: 'beta', kind: 'accepted', status: 'open' }],
    changed_loci: [locus],
    prior_checks: [{ id: sha, status: 'not_fixed' }],
    pending_ids: [],
    unresolved_loci: [],
    digest_unchanged: false,
    new_rejected_ids: [],
    open_history: derived.open_history,
    open: derived.open,
    outcome: derived.outcome,
    handoff_reason: derived.handoff_reason,
  },
  attempts: [],
  substitutions: [],
  reviewer_verdicts: [],
  findings: [],
  backlog_candidates: [],
  dropped_findings: [],
  accepted_blocker_count: 0,
  repair_authorized: true,
  next_generation: 4,
  reviewed_at: '2026-12-09T00:00:00.000Z',
};
fs.writeFileSync(process.argv[3], JSON.stringify(base, null, 2));
fs.writeFileSync(process.argv[4], JSON.stringify({ ...base, generation: 5, terminal: true, repair_authorized: false, next_generation: null }, null, 2));
fs.writeFileSync(process.argv[5], JSON.stringify({ ...base, generation: 6, next_generation: null }, null, 2));
fs.writeFileSync(process.argv[6], JSON.stringify({ ...base, generation: 5, next_generation: 6 }, null, 2));
NODE
assert_schema_ok "$GEN3_FIXTURE" "gen3 artifact fixture passes schema"
GEN3_CHECK="$(node -e '
const fs = require("fs"); const lc = require(process.argv[1]);
const doc = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const r = lc.verifyConvergenceBlock(doc.convergence, { loopKind: "plan" });
process.stdout.write(JSON.stringify([doc.generation, doc.next_generation, r.ok]));
' "$LC_LIB" "$GEN3_FIXTURE")"
assert_eq "$GEN3_CHECK" '[3,4,true]' "gen3 artifact fixture parses and convergence block re-derives"
assert_schema_ok "$GEN5_FIXTURE" "gen5 artifact fixture passes schema"
assert_schema_fail "$GEN6_FIXTURE" "NC: generation 6 is rejected by schema"
assert_schema_fail "$NEXT6_FIXTURE" "NC: next_generation 6 is rejected by schema"

# ==============================================================================
# 2. Normalizer whitelist & plan-review-findings retention + bindSectionAnchors
# ==============================================================================
NORM_OUT="$(node - "$NORM_LIB" "$FIND_LIB" <<'NODE'
const norm = require(process.argv[2]);
const find = require(process.argv[3]);
const raw = JSON.stringify({
  verdict: 'CONDITIONAL',
  findings: [{
    rubric_id: 'R1',
    class: 'decision-now',
    severity: 'blocking',
    affected_surface: 'Gamma section',
    claim: 'gamma breaks after beta edit',
    evidence: 'beta changed timeout',
    evidence_reference: 'plan:#gamma',
    repair: 'align gamma timeout with #beta',
    blocks_next_slice_or_immediate_integrity: true,
    cannot_defer_to_spike: true,
    failure_scenario: 'after #beta lowered timeout, gamma retries fail',
    section_anchor: 'gamma',
    introduced_by_change: true,
  }],
});
const parsed = norm.parsePurposeBoundPayload(raw);
let badAnchor = false;
try { norm.validateResponse({ verdict: 'CONDITIONAL', findings: [{ ...parsed.payload.findings[0], section_anchor: 42 }] }); } catch { badAnchor = true; }
let badIntro = false;
try { norm.validateResponse({ verdict: 'CONDITIONAL', findings: [{ ...parsed.payload.findings[0], introduced_by_change: 'yes' }] }); } catch { badIntro = true; }

// Dedupe + merge preserves introduced_by_change even when seat 1 omits it and seat 2 sets true
const fNoIntro = { ...parsed.payload.findings[0], introduced_by_change: false };
const fWithIntro = { ...parsed.payload.findings[0], introduced_by_change: true };
const deduped = find.normalizeAndDedupeFindings([
  { seat_id: 's1', runner: 'codex', model: 'm1', findings: [fNoIntro] },
  { seat_id: 's2', runner: 'grok', model: 'm2', findings: [fWithIntro] },
], new Set(['R1']));

// bindSectionAnchors: retry on attempt 1, drop on attempt 2
const b1 = find.bindSectionAnchors([{ claim: 'bad', rubric_id: 'R1', section_anchor: 'missing' }], ['alpha', 'beta'], 1, 2);
const b2 = find.bindSectionAnchors([{ claim: 'bad', rubric_id: 'R1', section_anchor: 'missing' }], ['alpha', 'beta'], 2, 2);
const bOk = find.bindSectionAnchors([{ claim: 'ok', rubric_id: 'R1', section_anchor: 'beta' }], ['alpha', 'beta'], 1, 2);

process.stdout.write(JSON.stringify({
  parser_status: parsed.parser_status,
  section_anchor: parsed.payload && parsed.payload.findings[0].section_anchor,
  introduced_by_change: parsed.payload && parsed.payload.findings[0].introduced_by_change,
  badAnchor,
  badIntro,
  deduped_anchor: deduped[0].section_anchor,
  deduped_intro: deduped[0].introduced_by_change,
  b1_retry: b1.retry,
  b2_retry: b2.retry,
  b2_dropped: b2.dropped.length,
  b2_reason: b2.dropped[0] && b2.dropped[0].reason,
  bOk_anchor: bOk.findings[0] && bOk.findings[0].section_anchor,
  bOk_locus: Boolean(bOk.findings[0] && bOk.findings[0].locus_key),
}));
NODE
)"
assert_eq "$NORM_OUT" '{"parser_status":"strict","section_anchor":"gamma","introduced_by_change":true,"badAnchor":true,"badIntro":true,"deduped_anchor":"gamma","deduped_intro":true,"b1_retry":true,"b2_retry":false,"b2_dropped":1,"b2_reason":"invalid_section_anchor","bOk_anchor":"beta","bOk_locus":true}' \
  "normalizer accepts section_anchor + introduced_by_change, findings preserves/merges them, bindSectionAnchors retries then drops"

# ==============================================================================
# 3. End-to-end with real codex stub: prompt anchor table, g2 changed-sections only,
#    D5 classification, invalid anchor retry/drop, and prior_checks_unanswered = 0 calls
# ==============================================================================
WORK="$TEST_TMP/work"
REPO="$WORK/repo"
STATE="$WORK/state"
BIN_DIR="$WORK/bin"
PROMPTS="$WORK/prompts"
mkdir -p "$REPO" "$STATE" "$BIN_DIR" "$PROMPTS"
git -C "$REPO" init -q
cat >"$REPO/plan.md" <<'MD'
# Alpha
alpha body unchanged with baseline specification text for section alpha

# Beta
beta body v1 with initial retry specification text for section beta

# Gamma
gamma body unchanged with baseline specification text for section gamma
MD
printf '%s\n' '# Rubric' '- R1: next-slice readiness' '- R2: immediate integrity' >"$REPO/rubric.md"
git -C "$REPO" -c user.name=t -c user.email=t@example.com add plan.md rubric.md
git -C "$REPO" -c user.name=t -c user.email=t@example.com commit -q -m init

# Real codex stub on PATH: separates recheck calls from review-seat calls, records prompts & counts.
# Reads config from $WORK/stub.env so dispatch-author env scrubbing never strips stub paths.
cat >"$BIN_DIR/codex" <<'SHIM'
#!/usr/bin/env bash
dir="${0%/*}/.."
[ -r "$dir/stub.env" ] && . "$dir/stub.env"
[ "${1:-}" = "--version" ] && { echo "OpenAI Codex v0.166.0"; exit 0; }
for a in "$@"; do [ "$a" = "--help" ] && { echo "Usage: codex exec [--output-last-message PATH]"; exit 0; }; done
sidecar=""
args=("$@")
i=0
while [ "$i" -lt "${#args[@]}" ]; do
  if [ "${args[$i]}" = "--output-last-message" ]; then
    i=$((i + 1))
    [ "$i" -lt "${#args[@]}" ] && sidecar="${args[$i]}"
  fi
  i=$((i + 1))
done
prompt="$(cat)"
emit_chrome() {
  printf '%s\n' \
    "Reading prompt from stdin..." \
    "OpenAI Codex v0.166.0" \
    "--------" \
    "model: gpt-fixture" \
    "session id: 11111111-1111-4111-8111-111111111111" \
    "--------" >&2
}
if printf '%s' "$prompt" | grep -q 'frozen plan-review generation'; then
  echo review >>"$dir/review-calls"
  n="$(wc -l <"$dir/review-calls" | tr -d ' ')"
  printf '%s' "$prompt" >"$dir/prompts/review-$n.txt"
  emit_chrome
  resp="${STUB_REVIEW_RESP:-}"
  if [ -n "${STUB_REVIEW_RESP_2:-}" ] && [ "$n" -ge 2 ]; then
    resp="$STUB_REVIEW_RESP_2"
  fi
  [ -n "$sidecar" ] && cat "$resp" >"$sidecar"
  cat "$resp"
  exit 0
else
  echo recheck >>"$dir/recheck-calls"
  n="$(wc -l <"$dir/recheck-calls" | tr -d ' ')"
  printf '%s' "$prompt" >"$dir/prompts/recheck-$n.txt"
  if [ "${STUB_RECHECK_EXIT:-0}" != "0" ]; then
    echo "stub recheck unavailable" >&2
    exit "$STUB_RECHECK_EXIT"
  fi
  emit_chrome
  [ -n "$sidecar" ] && cat "$STUB_RECHECK_RESP" >"$sidecar"
  cat "$STUB_RECHECK_RESP"
  exit 0
fi
SHIM
chmod +x "$BIN_DIR/codex"

set_stub_env() { # key=val ...
  : >"$WORK/stub.env"
  for kv in "$@"; do printf '%s\n' "$kv" >>"$WORK/stub.env"; done
}

make_manifest() { # <path> <logical_id> [family] [runner]
  local fam="${3:-openai}" runner="${4:-codex}"
  cat >"$1" <<JSON
{
  "schema_version": 1,
  "artifact_type": "plan_review_manifest",
  "logical_plan_id": "$2",
  "minimum_distinct_families": 1,
  "max_attempts_per_seat": 2,
  "seats": [{
    "id": "architect",
    "runner": "$runner",
    "model": "gpt-fixture",
    "effort": "low",
    "endpoint": "default",
    "role": "architecture",
    "family": "$fam",
    "readiness_status": "ready",
    "qualification_status": "qualified",
    "required": true,
    "excluded_families": [],
    "fallbacks": []
  }]
}
JSON
}

run_live_stub() { # <ticket> <gen> <manifest> [extra...]
  local tk="$1" gen="$2" man="$3"; shift 3
  PATH="$BIN_DIR:$PATH" \
  DISPATCH_QUIET=1 \
    env -u AUTOPILOT_TOKEN_SEAT -u AUTOPILOT_SESSION_ID -u AUTOPILOT_PARENT_SESSION_ID -u AUTOPILOT_PARENT_RUN_ID \
    node "$SCRIPT" --repo-root "$REPO" --plan-file "$REPO/plan.md" --rubric-file "$REPO/rubric.md" \
      --ticket "$tk" --session-id "s-$tk-$gen" --generation "$gen" \
      --manifest-file "$man" --state-dir "$STATE" --no-topology-fallbacks --allow-unregistered "$@" </dev/null
}

# --- 3a: Prompt check (g1 full + anchor table, g2 changed-sections only + D5) & D5 classification & g3 schema ---
MAN_D5="$WORK/m-d5.json"
make_manifest "$MAN_D5" "plan-d5"

cat >"$WORK/g1-beta-blocker.json" <<'JSON'
{
  "verdict": "CONDITIONAL",
  "findings": [{
    "rubric_id": "R1",
    "class": "decision-now",
    "severity": "blocking",
    "affected_surface": "Beta",
    "claim": "beta lacks retry limit",
    "evidence": "beta body v1 omits max retries",
    "evidence_reference": "plan:#beta",
    "repair": "add max retries in Beta",
    "blocks_next_slice_or_immediate_integrity": true,
    "cannot_defer_to_spike": true,
    "failure_scenario": "timeout loops forever in beta",
    "section_anchor": "beta",
    "introduced_by_change": false
  }]
}
JSON

: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/g1-beta-blocker.json"
OUT_G1="$(run_live_stub tk-d5 1 "$MAN_D5")"; RC=$?
assert_exit_code "$RC" "0" "g1 with section_anchor + introduced_by_change exits 0"
assert_eq "$(json_field "$OUT_G1" findings.0.section_anchor)" "beta" "g1 finding retains section_anchor"
assert_eq "$(json_field "$OUT_G1" findings.0.introduced_by_change)" "false" "g1 finding retains introduced_by_change"
G1_PROMPT="$(cat "$PROMPTS/review-1.txt")"
assert_contains "$G1_PROMPT" "Heading anchors (use section_anchor exactly):" "g1 prompt attaches heading anchor table"
assert_contains "$G1_PROMPT" $'alpha\tAlpha' "g1 anchor table lists alpha"
assert_contains "$G1_PROMPT" $'beta\tBeta' "g1 anchor table lists beta"
assert_contains "$G1_PROMPT" "section_anchor" "g1 prompt requires section_anchor"
assert_contains "$G1_PROMPT" "introduced_by_change" "g1 prompt mentions introduced_by_change"
assert_contains "$G1_PROMPT" "alpha body unchanged" "g1 prompt includes full plan"

FP_G1="$(json_field "$OUT_G1" findings.0.fingerprint)"
cat >"$WORK/d5-disp-g1.json" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "plan-d5",
  "generation": 1,
  "findings": [{
    "fingerprint": "$FP_G1",
    "disposition": "accepted_blocker",
    "rationale": "accept beta blocker for g2"
  }]
}
JSON

# Modify ONLY # Beta for generation 2
cat >"$REPO/plan.md" <<'MD'
# Alpha
alpha body unchanged with baseline specification text for section alpha

# Beta
beta body v2 with max retries = 3

# Gamma
gamma body unchanged with baseline specification text for section gamma
MD

cat >"$WORK/recheck-not-fixed.json" <<JSON
{"results":[{"id":"$FP_G1","status":"not_fixed","reason":"still missing backoff"}]}
JSON
cat >"$WORK/g2-d5-findings.json" <<'JSON'
{
  "verdict": "CONDITIONAL",
  "findings": [
    {
      "rubric_id": "R2",
      "class": "decision-now",
      "severity": "blocking",
      "affected_surface": "Gamma",
      "claim": "gamma breaks when beta caps retries at 3",
      "evidence": "gamma assumes infinite retries",
      "evidence_reference": "plan:#gamma",
      "repair": "update gamma error handling",
      "blocks_next_slice_or_immediate_integrity": true,
      "cannot_defer_to_spike": true,
      "failure_scenario": "after #beta set retries=3, gamma crashes on 4th attempt",
      "section_anchor": "gamma",
      "introduced_by_change": true
    },
    {
      "rubric_id": "R2",
      "class": "decision-now",
      "severity": "blocking",
      "affected_surface": "Alpha",
      "claim": "alpha style nit",
      "evidence": "alpha wording unclear",
      "evidence_reference": "plan:#alpha",
      "repair": "reword alpha",
      "blocks_next_slice_or_immediate_integrity": true,
      "cannot_defer_to_spike": true,
      "failure_scenario": "reader misreads alpha",
      "section_anchor": "alpha",
      "introduced_by_change": false
    }
  ]
}
JSON

: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/g2-d5-findings.json" "STUB_RECHECK_RESP=$WORK/recheck-not-fixed.json"
OUT_G2="$(run_live_stub tk-d5 2 "$MAN_D5" --disposition-file "$WORK/d5-disp-g1.json")"; RC=$?
assert_exit_code "$RC" "0" "g2 with D5 findings exits 0"
G2_PROMPT="$(cat "$PROMPTS/review-1.txt")"
assert_contains "$G2_PROMPT" "D5:" "g2 prompt includes D5 rule"
assert_contains "$G2_PROMPT" "introduced_by_change" "g2 prompt includes introduced_by_change rule"
assert_contains "$G2_PROMPT" "#<anchor>" "g2 prompt specifies #<anchor> citation rule"
assert_contains "$G2_PROMPT" "beta body v2 with max retries = 3" "g2 prompt sends changed section Beta"
assert_contains "$G2_PROMPT" "Partial plan view: changed sections only." "g2 partial prompt states changed sections only"
assert_contains "$G2_PROMPT" "Unchanged sections not shown: alpha, gamma." "g2 partial prompt lists unseen unchanged anchors"
assert_not_contains "$G2_PROMPT" "alpha body unchanged" "g2 prompt omits unchanged section Alpha body"
assert_not_contains "$G2_PROMPT" "gamma body unchanged" "g2 prompt omits unchanged section Gamma body"
assert_eq "$(json_field "$OUT_G2" convergence.findings.0.introduced_by_change)" "true" "g2 gamma finding carries introduced_by_change=true"
assert_eq "$(json_field "$OUT_G2" convergence.findings.0.cites_changed)" "true" "g2 gamma finding cites changed #beta"
assert_eq "$(json_field "$OUT_G2" convergence.findings.0.class)" "new" "g2 D5 unchanged section with introduced_by_change+citation is new (blocking)"
assert_eq "$(json_field "$OUT_G2" convergence.findings.1.class)" "out_of_scope" "g2 D5 unchanged section without introduced_by_change is out_of_scope"
printf '%s\n' "$OUT_G2" >"$WORK/out-g2.json"
assert_schema_ok "$WORK/out-g2.json" "g2 artifact with next_generation=3 passes schema"
assert_eq "$(json_field "$OUT_G2" next_generation)" "3" "g2 schedules generation 3"

# Advance to generation 3 -> READY, verify generation 3 artifact passes schema
FP_G2_GAMMA="$(json_field "$OUT_G2" findings.0.fingerprint)"
FP_G2_ALPHA="$(json_field "$OUT_G2" findings.1.fingerprint)"
cat >"$WORK/d5-disp-g2.json" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "plan-d5",
  "generation": 2,
  "findings": [
    {"fingerprint": "$FP_G2_GAMMA", "disposition": "accepted_nonblocking", "rationale": "addressed in slice 2"},
    {"fingerprint": "$FP_G2_ALPHA", "disposition": "accepted_nonblocking", "rationale": "out of scope nit"}
  ]
}
JSON
cat >"$REPO/plan.md" <<'MD'
# Alpha
alpha body unchanged with baseline specification text for section alpha

# Beta
beta body v3 with max retries = 3 and exponential backoff

# Gamma
gamma body unchanged with baseline specification text for section gamma
MD
cat >"$WORK/recheck-fixed.json" <<JSON
{"results":[{"id":"$FP_G1","status":"fixed","reason":"backoff added in Beta"}]}
JSON
cat >"$WORK/ready.json" <<'JSON'
{"verdict":"READY","findings":[]}
JSON
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/ready.json" "STUB_RECHECK_RESP=$WORK/recheck-fixed.json"
OUT_G3="$(run_live_stub tk-d5 3 "$MAN_D5" --disposition-file "$WORK/d5-disp-g2.json")"; RC=$?
assert_exit_code "$RC" "0" "g3 converged run exits 0"
assert_eq "$(json_field "$OUT_G3" generation)" "3" "g3 artifact has generation 3"
assert_eq "$(json_field "$OUT_G3" verdict)" "READY" "g3 converged verdict is READY"
assert_eq "$(json_field "$OUT_G3" convergence.outcome)" "converged" "g3 convergence outcome is converged"
printf '%s\n' "$OUT_G3" >"$WORK/out-g3.json"
assert_schema_ok "$WORK/out-g3.json" "g3 live artifact passes schema"

# --- 3b: Invalid section_anchor retries once, then drops into dropped_findings ---
MAN_DROP="$WORK/m-drop.json"
make_manifest "$MAN_DROP" "plan-drop"
cat >"$WORK/bad-anchor.json" <<'JSON'
{
  "verdict": "CONDITIONAL",
  "findings": [{
    "rubric_id": "R1",
    "class": "decision-now",
    "severity": "blocking",
    "affected_surface": "Ghost",
    "claim": "ghost section is wrong",
    "evidence": "ghost missing",
    "evidence_reference": "plan:#ghost",
    "repair": "fix ghost",
    "blocks_next_slice_or_immediate_integrity": true,
    "cannot_defer_to_spike": true,
    "failure_scenario": "ghost crashes",
    "section_anchor": "nonexistent-anchor"
  }]
}
JSON
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/bad-anchor.json"
OUT_DROP="$(run_live_stub tk-drop 1 "$MAN_DROP")"; RC=$?
assert_exit_code "$RC" "0" "invalid anchor run completes after retry+drop"
assert_eq "$(wc -l <"$WORK/review-calls" | tr -d ' ')" "2" "invalid anchor retries review seat once (2 calls total)"
assert_eq "$(json_field "$OUT_DROP" attempts.0.parser_status)" "invalid_section_anchor" "attempt 1 records invalid_section_anchor"
assert_eq "$(json_field "$OUT_DROP" findings.length)" "1" "invalid anchor blocking finding is retained as unresolved-locus finding"
assert_neq "$(json_field "$OUT_DROP" convergence.outcome)" "converged" "dropped blocking finding must not yield converged"
assert_eq "$(json_field "$OUT_DROP" convergence.outcome)" "continue" "invalid anchor blocking finding yields continue for depth-0 adjudication"
assert_eq "$(json_field "$OUT_DROP" convergence.unresolved_loci.length)" "1" "unresolved_loci tracks retained invalid-anchor blocking finding"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.length)" "1" "invalid anchor finding is recorded in dropped_findings"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.reason)" "invalid_section_anchor" "dropped_findings records invalid_section_anchor reason"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.severity)" "blocking" "dropped_findings[0] preserves severity"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.rubric_id)" "R1" "dropped_findings[0] preserves rubric_id"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.class)" "decision-now" "dropped_findings[0] preserves class"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.candidate_blocker)" "true" "dropped_findings[0] preserves candidate_blocker"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.failure_scenario)" "ghost crashes" "dropped_findings[0] preserves failure_scenario"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.evidence)" "ghost missing" "dropped_findings[0] preserves evidence"
assert_eq "$(json_field "$OUT_DROP" dropped_findings.0.repair)" "fix ghost" "dropped_findings[0] preserves repair"
printf '%s\n' "$OUT_DROP" >"$WORK/out-drop.json"
assert_schema_ok "$WORK/out-drop.json" "artifact with dropped_findings passes schema"
assert_eq "$(node -e 'const fs=require("fs"),lc=require(process.argv[1]);process.stdout.write(String(lc.verifyConvergenceBlock(JSON.parse(fs.readFileSync(process.argv[2],"utf8")).convergence).ok))' "$LC_LIB" "$WORK/out-drop.json")" "true" \
  "invalid anchor blocking convergence block re-derives cleanly"

# Non-blocking invalid anchor still drops from findings while keeping full dropped_findings entry
MAN_DROP_NB="$WORK/m-drop-nb.json"
make_manifest "$MAN_DROP_NB" "plan-drop-nb"
cat >"$WORK/bad-anchor-nb.json" <<'JSON'
{
  "verdict": "CONDITIONAL",
  "findings": [{
    "rubric_id": "R1",
    "class": "future",
    "severity": "non-blocking",
    "affected_surface": "Ghost",
    "claim": "ghost minor note",
    "evidence": "ghost note evidence",
    "evidence_reference": "plan:#ghost",
    "repair": "No current change; follow-up only.",
    "blocks_next_slice_or_immediate_integrity": false,
    "cannot_defer_to_spike": false,
    "failure_scenario": "",
    "section_anchor": "nonexistent-anchor"
  }]
}
JSON
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/bad-anchor-nb.json"
OUT_DROP_NB="$(run_live_stub tk-drop-nb 1 "$MAN_DROP_NB")"; RC=$?
assert_exit_code "$RC" "0" "non-blocking invalid anchor run completes after retry+drop"
assert_eq "$(json_field "$OUT_DROP_NB" findings.length)" "0" "non-blocking invalid anchor finding is dropped from findings"
assert_eq "$(json_field "$OUT_DROP_NB" dropped_findings.length)" "1" "non-blocking invalid anchor recorded in dropped_findings"
assert_eq "$(json_field "$OUT_DROP_NB" dropped_findings.0.severity)" "non-blocking" "non-blocking dropped_findings[0] preserves severity"
assert_eq "$(json_field "$OUT_DROP_NB" dropped_findings.0.rubric_id)" "R1" "non-blocking dropped_findings[0] preserves rubric_id"
assert_eq "$(json_field "$OUT_DROP_NB" convergence.outcome)" "converged" "non-blocking invalid anchor still converges"

# --- 3c: Prior-check unanswered (invalid / unavailable / no_seat) => 0 review-seat stub calls ---
setup_unanswered_case() { # <case_name> [family] [runner]
  local name="$1" fam="${2:-openai}" runner="${3:-codex}"
  local man="$WORK/m-$name.json"
  make_manifest "$man" "plan-$name" "$fam" "$runner"
  : >"$WORK/review-calls"; : >"$WORK/recheck-calls"
  local g1
  if [ "$runner" = "codex" ]; then
    set_stub_env "STUB_REVIEW_RESP=$WORK/g1-beta-blocker.json"
    g1="$(run_live_stub "tk-$name" 1 "$man")"
  else
    # For no_seat (anthropic family), use seam for g1 so no external claude binary is needed
    g1="$(AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
      AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="{\"architect\":[\"$WORK/g1-beta-blocker.json\"]}" \
      run_live_stub "tk-$name" 1 "$man")"
  fi
  local fp
  fp="$(json_field "$g1" findings.0.fingerprint)"
  cat >"$WORK/disp-$name.json" <<JSON
{"schema_version":1,"logical_plan_id":"plan-$name","generation":1,"findings":[{"fingerprint":"$fp","disposition":"accepted_blocker","rationale":"fix in g2"}]}
JSON
}

# Case (i): invalid prior-check answer
setup_unanswered_case "unans-invalid"
printf 'not valid json at all\n' >"$WORK/bad-recheck.txt"
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/ready.json" "STUB_RECHECK_RESP=$WORK/bad-recheck.txt"
OUT_INV="$(run_live_stub tk-unans-invalid 2 "$WORK/m-unans-invalid.json" --disposition-file "$WORK/disp-unans-invalid.json")"; RC=$?
assert_exit_code "$RC" "0" "prior-check invalid exits 0 with terminal cap artifact"
assert_eq "$(wc -l <"$WORK/review-calls" | tr -d ' ')" "0" "prior-check invalid: review seat stub call count is 0"
assert_eq "$(json_field "$OUT_INV" attempts.length)" "0" "prior-check invalid: attempts is empty"
assert_eq "$(json_field "$OUT_INV" verdict)" "CONDITIONAL" "prior-check invalid: verdict is CONDITIONAL"
assert_eq "$(json_field "$OUT_INV" terminal)" "true" "prior-check invalid: terminal is true"
assert_eq "$(json_field "$OUT_INV" policy_reason)" "prior_checks_unanswered" "prior-check invalid: policy_reason is prior_checks_unanswered"
assert_eq "$(json_field "$OUT_INV" convergence.outcome)" "cap" "prior-check invalid: convergence.outcome is cap"
assert_eq "$(json_field "$OUT_INV" convergence.handoff_reason)" "prior_checks_unanswered" "prior-check invalid: handoff_reason is prior_checks_unanswered"
printf '%s\n' "$OUT_INV" >"$WORK/out-inv.json"
assert_schema_ok "$WORK/out-inv.json" "prior-check invalid artifact passes schema"
assert_eq "$(node -e 'const fs=require("fs"),lc=require(process.argv[1]);process.stdout.write(String(lc.verifyConvergenceBlock(JSON.parse(fs.readFileSync(process.argv[2],"utf8")).convergence).ok))' "$LC_LIB" "$WORK/out-inv.json")" "true" \
  "prior-check invalid convergence block re-derives cleanly"

# Case (ii): unavailable prior-check seat (exits 1)
setup_unanswered_case "unans-unavail"
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/ready.json" "STUB_RECHECK_EXIT=1"
OUT_UNAV="$(run_live_stub tk-unans-unavail 2 "$WORK/m-unans-unavail.json" --disposition-file "$WORK/disp-unans-unavail.json")"; RC=$?
assert_exit_code "$RC" "0" "prior-check unavailable exits 0 with terminal cap artifact"
assert_eq "$(wc -l <"$WORK/review-calls" | tr -d ' ')" "0" "prior-check unavailable: review seat stub call count is 0"
assert_eq "$(json_field "$OUT_UNAV" attempts.length)" "0" "prior-check unavailable: attempts is empty"
assert_eq "$(json_field "$OUT_UNAV" convergence.outcome)" "cap" "prior-check unavailable: convergence.outcome is cap"
assert_eq "$(json_field "$OUT_UNAV" convergence.handoff_reason)" "prior_checks_unanswered" "prior-check unavailable: handoff_reason is prior_checks_unanswered"
printf '%s\n' "$OUT_UNAV" >"$WORK/out-unav.json"
assert_schema_ok "$WORK/out-unav.json" "prior-check unavailable artifact passes schema"

# Case (iii): no_seat (only anthropic family in manifest -> excluded from recheck)
setup_unanswered_case "unans-noseat" "anthropic" "codex"
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/ready.json" "STUB_RECHECK_RESP=$WORK/recheck-fixed.json"
OUT_NOSEAT="$(run_live_stub tk-unans-noseat 2 "$WORK/m-unans-noseat.json" --disposition-file "$WORK/disp-unans-noseat.json")"; RC=$?
assert_exit_code "$RC" "0" "prior-check no_seat exits 0 with terminal cap artifact"
assert_eq "$(wc -l <"$WORK/recheck-calls" | tr -d ' ')" "0" "prior-check no_seat: recheck stub call count is 0"
assert_eq "$(wc -l <"$WORK/review-calls" | tr -d ' ')" "0" "prior-check no_seat: review seat stub call count is 0"
assert_eq "$(json_field "$OUT_NOSEAT" attempts.length)" "0" "prior-check no_seat: attempts is empty"
assert_eq "$(json_field "$OUT_NOSEAT" convergence.outcome)" "cap" "prior-check no_seat: convergence.outcome is cap"
assert_eq "$(json_field "$OUT_NOSEAT" convergence.handoff_reason)" "prior_checks_unanswered" "prior-check no_seat: handoff_reason is prior_checks_unanswered"
printf '%s\n' "$OUT_NOSEAT" >"$WORK/out-noseat.json"
assert_schema_ok "$WORK/out-noseat.json" "prior-check no_seat artifact passes schema"

# --- 3d: g>=2 with no changed sections (unchanged plan or deletion-only edit) sends full plan ---
# Case (i): identical plan at g2
MAN_UNCH="$WORK/m-unchanged.json"
make_manifest "$MAN_UNCH" "plan-unchanged"
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/g1-beta-blocker.json"
OUT_UNCH_G1="$(run_live_stub tk-unch 1 "$MAN_UNCH")"; RC=$?
assert_exit_code "$RC" "0" "unchanged-plan g1 exits 0"
FP_UNCH="$(json_field "$OUT_UNCH_G1" findings.0.fingerprint)"
cat >"$WORK/disp-unch.json" <<JSON
{"schema_version":1,"logical_plan_id":"plan-unchanged","generation":1,"findings":[{"fingerprint":"$FP_UNCH","disposition":"accepted_blocker","rationale":"check unchanged g2"}]}
JSON
cat >"$WORK/recheck-unch.json" <<JSON
{"results":[{"id":"$FP_UNCH","status":"not_fixed","reason":"plan unchanged"}]}
JSON
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/ready.json" "STUB_RECHECK_RESP=$WORK/recheck-unch.json"
OUT_UNCH_G2="$(run_live_stub tk-unch 2 "$MAN_UNCH" --disposition-file "$WORK/disp-unch.json")"; RC=$?
assert_exit_code "$RC" "0" "unchanged-plan g2 exits 0"
G2_UNCH_PROMPT="$(cat "$PROMPTS/review-1.txt")"
assert_contains "$G2_UNCH_PROMPT" "alpha body unchanged" "g2 unchanged plan sends full plan (Alpha present)"
assert_contains "$G2_UNCH_PROMPT" "beta body v3 with max retries = 3 and exponential backoff" "g2 unchanged plan sends full plan (Beta present)"
assert_contains "$G2_UNCH_PROMPT" "gamma body unchanged" "g2 unchanged plan sends full plan (Gamma present)"
assert_not_contains "$G2_UNCH_PROMPT" "Partial plan view: changed sections only." "g2 full-plan fallback omits partial-view notice"

# Case (ii): deletion-only edit at g2 (remove # Gamma, leave # Alpha and # Beta unchanged)
MAN_DEL="$WORK/m-delonly.json"
make_manifest "$MAN_DEL" "plan-delonly"
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/g1-beta-blocker.json"
OUT_DEL_G1="$(run_live_stub tk-delonly 1 "$MAN_DEL")"; RC=$?
assert_exit_code "$RC" "0" "deletion-only g1 exits 0"
FP_DEL="$(json_field "$OUT_DEL_G1" findings.0.fingerprint)"
cat >"$WORK/disp-del.json" <<JSON
{"schema_version":1,"logical_plan_id":"plan-delonly","generation":1,"findings":[{"fingerprint":"$FP_DEL","disposition":"accepted_blocker","rationale":"check deletion-only g2"}]}
JSON
cat >"$WORK/recheck-del.json" <<JSON
{"results":[{"id":"$FP_DEL","status":"not_fixed","reason":"still open after deletion"}]}
JSON
cat >"$REPO/plan.md" <<'MD'
# Alpha
alpha body unchanged with baseline specification text for section alpha

# Beta
beta body v3 with max retries = 3 and exponential backoff

MD
: >"$WORK/review-calls"; : >"$WORK/recheck-calls"
set_stub_env "STUB_REVIEW_RESP=$WORK/ready.json" "STUB_RECHECK_RESP=$WORK/recheck-del.json"
OUT_DEL_G2="$(run_live_stub tk-delonly 2 "$MAN_DEL" --disposition-file "$WORK/disp-del.json")"; RC=$?
assert_exit_code "$RC" "0" "deletion-only g2 exits 0"
G2_DEL_PROMPT="$(cat "$PROMPTS/review-1.txt")"
assert_contains "$G2_DEL_PROMPT" "alpha body unchanged" "g2 deletion-only edit sends full plan (Alpha present)"
assert_contains "$G2_DEL_PROMPT" "beta body v3 with max retries = 3 and exponential backoff" "g2 deletion-only edit sends full plan (Beta present)"

finalize_test
