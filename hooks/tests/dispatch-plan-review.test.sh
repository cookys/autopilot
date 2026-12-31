#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
export AUTOPILOT_KIMI_LOCAL_ALLOW=1  # Test-only: this suite uses fake Kimi binaries.
# Durable heterogeneous plan-review session controller: P1-P4 contract.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: seam suites with Chinese-family fixture seats
export AUTOPILOT_FLEET_TASK=01M8F07CXPHRPDVC4JMFJDB8GM  # plan-review dispatches require a Fleet-Task id; fixture value
. "$(dirname "$0")/lib.sh"

# This suite is about the plan-review contract, not the outer non-Claude home deny sandbox; the
# deny gate has its own suites (nonclaude-home-deny*.test.sh). The fake seats must write into this
# test's own directories (the fake codex below records its stderr path under $TEST_TMP), and under
# the deny sandbox a seat is wrapped in a read-only outer sandbox: that write fails, the error line
# clobbers the codex banner, the product answers "codex transport chrome frame missing" and the
# dispatch returns 4. Set the override unconditionally — gating it on a bwrap probe still breaks
# the suite on hosts where bwrap does start and would wrap the seats.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# G9 leak guard: lib.sh ceilings GIT_CEILING_DIRECTORIES at ${TMPDIR:-/tmp} and $HOOK_TMPDIR, but
# a plain directory directly under $TEST_TMP (e.g. not-a-git-repo) still walks up into the repo
# that encloses the sandbox and discovers it. Ceiling at $TEST_TMP itself so the invalid-git
# binding test below fails as intended. Precedent: advisory-relay.test.sh, codex-plugin-package.test.sh.
export GIT_CEILING_DIRECTORIES="${GIT_CEILING_DIRECTORIES:+$GIT_CEILING_DIRECTORIES:}$TEST_TMP"

# The suite's private dirs (panel manifests, runs) go through scripts/lib/runtime-paths.js, which
# refuses any chain below a parent not owned by this user or root. Some sandboxes make the whole
# ambient TMPDIR chain unusable (the panel manifest then never lands — the best-effort writer only
# warns); pick the first candidate the check accepts, exactly like dispatch-kimi.test.sh, so the
# suite runs in both places.
REAL_NODE_PROBE="$(command -v node)"
plan_review_private_ok() { # $1 = candidate base dir
  "$REAL_NODE_PROBE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    const r = rp.evaluateRunsDir(env);
    process.exit(r.decision === "refuse" ? 1 : 0);
  ' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
PLAN_REVIEW_PRIVATE_BASE=""
for _cand in "${TMPDIR:-/tmp}" /dev/shm "$HOME"; do
  [ -n "$_cand" ] && [ -d "$_cand" ] && [ -w "$_cand" ] || continue
  if plan_review_private_ok "$_cand/plan-review-probe"; then PLAN_REVIEW_PRIVATE_BASE="$_cand"; break; fi
done
if [ -z "$PLAN_REVIEW_PRIVATE_BASE" ]; then
  echo "FAIL [dispatch-plan-review] no usable private-dir base (runs/manifests) found" >&2
  exit 1
fi
unset _cand
PLAN_REVIEW_PRIVATE_RUNS="$(mktemp -d "$PLAN_REVIEW_PRIVATE_BASE/plan-review-runs-XXXXXX")" \
  || { echo "FAIL [dispatch-plan-review] cannot create the runs base under $PLAN_REVIEW_PRIVATE_BASE" >&2; exit 1; }
TMPDIR="$(mktemp -d "$PLAN_REVIEW_PRIVATE_BASE/plan-review-tmp-XXXXXX")" \
  || { echo "FAIL [dispatch-plan-review] cannot create the scratch TMPDIR under $PLAN_REVIEW_PRIVATE_BASE" >&2; exit 1; }
export TMPDIR AUTOPILOT_DISPATCH_RUNS_DIR="$PLAN_REVIEW_PRIVATE_RUNS"
# Chain lib.sh's EXIT trap: the runs base and the scratch TMPDIR may live outside TEST_TMP
# (e.g. /dev/shm when the ambient chain is refused here); clean both up, then hand back to
# the standard TEST_TMP cleanup.
cleanup_plan_review_private() {
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then
    rm -rf "$PLAN_REVIEW_PRIVATE_RUNS" 2>/dev/null || true
    case "${TMPDIR:-}" in "$PLAN_REVIEW_PRIVATE_BASE"/plan-review-tmp-*) rm -rf "$TMPDIR" 2>/dev/null || true ;; esac
  fi
  cleanup_test_tmp
}
trap cleanup_plan_review_private EXIT

SCRIPT="$REPO_ROOT/scripts/dispatch-plan-review.js"
SCHEMA_CHECK="$REPO_ROOT/scripts/validate-json-schema.js"
ARTIFACT_SCHEMA="$REPO_ROOT/schemas/plan-review-artifact.schema.json"
FIXTURES="$REPO_ROOT/hooks/tests/fixtures/plan-review"
PLAN_REPO="$TEST_TMP/repo"
STATE_DIR="$TEST_TMP/state"
PLAN_FILE="$PLAN_REPO/plan.md"
RUBRIC_FILE="$PLAN_REPO/rubric.md"
MANIFEST="$TEST_TMP/manifest.json"
ARTIFACT_SCHEMA_INDEX=0

mkdir -p "$PLAN_REPO"
git -C "$PLAN_REPO" init -q
printf '%s\n' '# Plan' 'Build the next vertical slice.' >"$PLAN_FILE"
printf '%s\n' '# Rubric' '- R1: next-slice readiness' '- R2: immediate integrity' >"$RUBRIC_FILE"

cat >"$MANIFEST" <<'JSON'
{
  "schema_version": 1,
  "artifact_type": "plan_review_manifest",
  "logical_plan_id": "prs-fixture-plan",
  "minimum_distinct_families": 3,
  "max_attempts_per_seat": 2,
  "seats": [
    {
      "id": "architect", "runner": "codex", "model": "gpt-fixture",
      "effort": "high", "endpoint": "default", "role": "architecture",
      "family": "openai", "readiness_status": "ready",
      "qualification_status": "qualified", "required": true,
      "excluded_families": [], "fallbacks": []
    },
    {
      "id": "operations", "runner": "grok", "model": "grok-fixture",
      "effort": "high", "endpoint": "default", "role": "operations",
      "family": "xai", "readiness_status": "ready",
      "qualification_status": "qualified", "required": true,
      "excluded_families": ["xai"],
      "fallbacks": [{
        "id": "operations_fallback", "runner": "claude-native",
        "model": "claude-fixture", "effort": "high", "endpoint": "default",
        "role": "operations", "family": "anthropic",
        "readiness_status": "ready", "qualification_status": "qualified"
      }]
    },
    {
      "id": "skeptic", "runner": "cc-shim", "model": "qwen-fixture",
      "effort": "high", "endpoint": "default", "role": "skeptic",
      "family": "qwen", "readiness_status": "ready",
      "qualification_status": "qualified", "required": true,
      "excluded_families": [], "fallbacks": []
    },
    {
      "id": "product", "runner": "agy", "model": "gemini-fixture",
      "effort": "high", "endpoint": "default", "role": "product",
      "family": "google", "readiness_status": "ready",
      "qualification_status": "qualified", "required": false,
      "excluded_families": [], "fallbacks": []
    }
  ]
}
JSON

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

json_length() {
  node -e '
const value = JSON.parse(process.argv[1]);
let selected = value;
for (const part of process.argv[2].split(".")) selected = selected[part];
if (!Array.isArray(selected)) process.exit(2);
process.stdout.write(String(selected.length));
' "$1" "$2"
}

assert_artifact_schema() {
  local artifact="$1" message="$2"
  ARTIFACT_SCHEMA_INDEX=$((ARTIFACT_SCHEMA_INDEX + 1))
  local artifact_file="$TEST_TMP/artifact-$ARTIFACT_SCHEMA_INDEX.json"
  printf '%s\n' "$artifact" >"$artifact_file"
  local schema_out
  schema_out="$(node "$SCHEMA_CHECK" --schema "$ARTIFACT_SCHEMA" --document "$artifact_file" 2>&1)"
  assert_exit_code "$?" "0" "$message: $schema_out"
}

sequence() {
  node -e '
const entries = process.argv.slice(1);
const out = {};
for (const entry of entries) {
  const [seat, ...files] = entry.split("=");
  out[seat] = files.join("=").split(",");
}
process.stdout.write(JSON.stringify(out));
' "$@"
}

run_manifest() {
  local ticket="$1" generation="$2" manifest="$3" responses="$4"
  local disposition="${5:-}" now="${6:-}"
  local args=(
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE"
    --ticket "$ticket" --session-id "session-$generation" --generation "$generation"
    --manifest-file "$manifest" --state-dir "$STATE_DIR"
    --timeout "${PLAN_REVIEW_TEST_TIMEOUT:-10s}"
  )
  [ -z "$disposition" ] || args+=(--disposition-file "$disposition")
  [ -z "$now" ] || args+=(--now "$now")
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$responses" \
    node "$SCRIPT" "${args[@]}"
}

run_manifest_options() {
  local ticket="$1" generation="$2" manifest="$3" responses="$4"
  shift 4
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$responses" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket "$ticket" --session-id "session-$generation" --generation "$generation" \
      --manifest-file "$manifest" --state-dir "$STATE_DIR" \
      --timeout "${PLAN_REVIEW_TEST_TIMEOUT:-10s}" "$@"
}

copy_manifest() {
  local logical_id="$1" output="$2"
  node - "$MANIFEST" "$output" "$logical_id" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = process.argv[4];
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
}

READY="$FIXTURES/ready.json"
BLOCKER="$FIXTURES/blocker.json"
# Soft duplicate of blocker.json: same fingerprint fields, non-blocking admission.
# Generated under TEST_TMP so it stays outside sealed plan-review output_paths.
BLOCKER_SOFT="$TEST_TMP/blocker-soft.json"
node - "$BLOCKER" "$BLOCKER_SOFT" <<'NODE'
const fs = require('fs');
const hard = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const soft = {
  verdict: 'CONDITIONAL',
  findings: hard.findings.map((finding) => ({
    ...finding,
    severity: 'non-blocking',
    evidence: 'section 2 could later gain a durable authority boundary',
    repair: 'consider binding the logical plan later',
    blocks_next_slice_or_immediate_integrity: false,
    cannot_defer_to_spike: false,
  })),
};
fs.writeFileSync(process.argv[3], `${JSON.stringify(soft)}\n`);
NODE
SUGGESTION="$FIXTURES/suggestion.json"
PROSE="$FIXTURES/prose-ready.txt"
AMBIGUOUS="$FIXTURES/ambiguous.txt"
ALL_READY="$(sequence \
  "architect=$READY" "operations=$READY" "skeptic=$READY" "product=$READY")"

# The real dispatch path is intercepted in-process so this regression observes the
# dispatch-author child contract without invoking any runner or spending model tokens.
AUTHOR_PROBE_PRELOAD="$TEST_TMP/author-probe.cjs"
AUTHOR_PROBE_LOG="$TEST_TMP/author-probe.log"
AUTHOR_PROBE_RAW="$TEST_TMP/author-probe-raw.json"
cat >"$AUTHOR_PROBE_PRELOAD" <<'NODE'
'use strict';
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const originalSpawnSync = childProcess.spawnSync;

function argValue(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
}

childProcess.spawnSync = function authorProbe(command, args, options) {
  if (path.resolve(String(command)) !== path.resolve(process.env.PLAN_REVIEW_PROBE_AUTHOR)) {
    return originalSpawnSync.call(this, command, args, options);
  }
  const prompt = argValue(args, '--prompt-file');
  const cwd = fs.realpathSync(options.cwd);
  fs.appendFileSync(process.env.PLAN_REVIEW_PROBE_LOG, `${JSON.stringify({
    cwd,
    repo_root: argValue(args, '--repo-root'),
    runner: argValue(args, '--runner'),
    timeout: argValue(args, '--timeout'),
    prompt_dir: fs.realpathSync(path.dirname(prompt)),
    prompt_dir_mode: (fs.statSync(path.dirname(prompt)).mode & 0o777).toString(8),
    prompt_mode: (fs.statSync(prompt).mode & 0o777).toString(8),
    prompt_text: fs.readFileSync(prompt, 'utf8'),
  })}\n`);
  fs.copyFileSync(process.env.PLAN_REVIEW_PROBE_RESPONSE, process.env.PLAN_REVIEW_PROBE_RAW);
  fs.chmodSync(process.env.PLAN_REVIEW_PROBE_RAW, 0o600);
  return {
    status: 0,
    signal: null,
    error: null,
    stdout: `${JSON.stringify({
      runner: argValue(args, '--runner'),
      model: argValue(args, '--model'),
      status: 'authored',
      raw_log: process.env.PLAN_REVIEW_PROBE_RAW,
    })}\n`,
    stderr: '',
  };
};
NODE

run_author_probe() {
  local repo="$1" ticket="$2" manifest="$3"
  PLAN_REVIEW_PROBE_AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh" \
  PLAN_REVIEW_PROBE_LOG="$AUTHOR_PROBE_LOG" \
  PLAN_REVIEW_PROBE_RAW="$AUTHOR_PROBE_RAW" \
  PLAN_REVIEW_PROBE_RESPONSE="$READY" \
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$AUTHOR_PROBE_PRELOAD" \
    node "$SCRIPT" \
      --repo-root "$repo" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket "$ticket" --session-id "$ticket" --generation 1 \
      --manifest-file "$manifest" --state-dir "$TEST_TMP/probe-state"
}

CODEX_PROBE_MANIFEST="$TEST_TMP/codex-probe-manifest.json"
GROK_PROBE_MANIFEST="$TEST_TMP/grok-probe-manifest.json"
node - "$MANIFEST" "$CODEX_PROBE_MANIFEST" "$GROK_PROBE_MANIFEST" <<'NODE'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const codex = { ...source, logical_plan_id: 'codex-cwd-probe', seats: [source.seats[0]], minimum_distinct_families: 1 };
const grokSeat = { ...source.seats[1], id: 'grok-probe', fallbacks: [] };
const grok = { ...source, logical_plan_id: 'grok-cwd-probe', seats: [grokSeat], minimum_distinct_families: 1 };
fs.writeFileSync(process.argv[3], `${JSON.stringify(codex, null, 2)}\n`);
fs.writeFileSync(process.argv[4], `${JSON.stringify(grok, null, 2)}\n`);
NODE

# Invalid repository bindings fail before the intercepted author runner starts.
rm -f "$AUTHOR_PROBE_LOG"
OUT="$(run_author_probe "$TEST_TMP/missing-repo" invalid-missing "$CODEX_PROBE_MANIFEST" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "2" "nonexistent repo binding is rejected pre-dispatch"
assert_contains "$OUT" "--repo-root is not readable" "nonexistent repo diagnosis is explicit"
assert_file_absent "$AUTHOR_PROBE_LOG" "nonexistent repo spends no runner attempt"

NOT_A_DIRECTORY="$TEST_TMP/not-a-directory"
printf '%s\n' 'not a directory' >"$NOT_A_DIRECTORY"
OUT="$(run_author_probe "$NOT_A_DIRECTORY" invalid-file "$CODEX_PROBE_MANIFEST" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "2" "regular-file repo binding is rejected pre-dispatch"
assert_contains "$OUT" "--repo-root must be a directory" "regular-file repo diagnosis is explicit"
assert_file_absent "$AUTHOR_PROBE_LOG" "regular-file repo spends no runner attempt"

NOT_A_GIT_REPO="$TEST_TMP/not-a-git-repo"
mkdir -p "$NOT_A_GIT_REPO"
OUT="$(run_author_probe "$NOT_A_GIT_REPO" invalid-git "$CODEX_PROBE_MANIFEST" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "2" "non-Git repo binding is rejected pre-dispatch"
assert_contains "$OUT" "--repo-root must be a git repository" "non-Git repo diagnosis is explicit"
assert_file_absent "$AUTHOR_PROBE_LOG" "non-Git repo spends no runner attempt"

# Codex receives one canonical repository binding for both child cwd and argv,
# while the prompt stays in its private temporary directory.
PLAN_REPO_ALIAS="$TEST_TMP/plan-repo-alias"
ln -s "$PLAN_REPO" "$PLAN_REPO_ALIAS"
CANONICAL_PLAN_REPO="$(cd "$PLAN_REPO" && pwd -P)"
OUT="$(run_author_probe "$PLAN_REPO_ALIAS" codex-probe "$CODEX_PROBE_MANIFEST")"; EXIT=$?
assert_exit_code "$EXIT" "0" "Codex author probe executes without a real runner"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_eq "$(json_field "$AUTHOR_RECORD" runner)" "codex" "Codex author probe selects Codex"
assert_eq "$(json_field "$AUTHOR_RECORD" cwd)" "$CANONICAL_PLAN_REPO" \
  "Codex author child cwd is the canonical reviewed repository"
assert_eq "$(json_field "$AUTHOR_RECORD" repo_root)" "$CANONICAL_PLAN_REPO" \
  "Codex author receives the same canonical --repo-root binding"
assert_neq "$(json_field "$AUTHOR_RECORD" prompt_dir)" "$CANONICAL_PLAN_REPO" \
  "Codex prompt stays outside the reviewed repository"
assert_eq "$(json_field "$AUTHOR_RECORD" prompt_dir_mode)" "700" \
  "Codex prompt directory remains private"
assert_eq "$(json_field "$AUTHOR_RECORD" prompt_mode)" "600" \
  "Codex prompt artifact remains private"
AUTHOR_PROMPT="$(json_field "$AUTHOR_RECORD" prompt_text)"
assert_contains "$AUTHOR_PROMPT" \
  'Allowed verdict values (exact strings): "READY", "CONDITIONAL", "STOP".' \
  "plan-review prompt enumerates the exact verdict vocabulary"
assert_contains "$AUTHOR_PROMPT" \
  'Allowed class values (exact strings): "decision-now", "implementation-spike", "future".' \
  "plan-review prompt enumerates the exact class vocabulary"
assert_contains "$AUTHOR_PROMPT" \
  'Allowed severity values (exact strings): "blocking", "non-blocking".' \
  "plan-review prompt enumerates the exact severity vocabulary"
assert_contains "$AUTHOR_PROMPT" \
  'Every finding must contain all ten keys (never omit a key and never use null)' \
  "plan-review prompt forbids omitted or null finding fields"
assert_contains "$AUTHOR_PROMPT" \
  'first eight keys' \
  "plan-review prompt enumerates finding string fields"
assert_contains "$AUTHOR_PROMPT" \
  'must be non-empty JSON strings' \
  "plan-review prompt requires non-empty finding strings"
assert_contains "$AUTHOR_PROMPT" \
  'last two keys must be JSON booleans' \
  "plan-review prompt binds finding boolean fields"
assert_contains "$AUTHOR_PROMPT" \
  'Never use null for evidence or repair.' \
  "plan-review prompt gives MiniMax an explicit non-null repair rule"
assert_contains "$AUTHOR_PROMPT" \
  'Every string value must be valid RFC 8259 JSON' \
  "plan-review prompt requires RFC 8259 string encoding"
assert_contains "$AUTHOR_PROMPT" \
  'ensure a strict JSON parse would succeed' \
  "plan-review prompt requires a strict JSON parse check"
assert_contains "$AUTHOR_PROMPT" \
  'never copy raw shell quoting into a string' \
  "plan-review prompt forbids unescaped shell quotes"
assert_contains "$AUTHOR_PROMPT" \
  'A finding is a blocker candidate if and only if all of these hold: rubric_id is one of the frozen rubric IDs above; class is "decision-now"; severity is "blocking"; blocks_next_slice_or_immediate_integrity is true; cannot_defer_to_spike is true.' \
  "plan-review prompt states the complete blocker predicate"
assert_contains "$AUTHOR_PROMPT" \
  'READY is valid only when findings is empty; if any finding exists, use CONDITIONAL or STOP.' \
  "plan-review prompt states the READY relationship"

# Non-Codex authors retain their scratch dispatch posture and receive no repo binding.
rm -f "$AUTHOR_PROBE_LOG"
OUT="$(run_author_probe "$PLAN_REPO_ALIAS" grok-probe "$GROK_PROBE_MANIFEST")"; EXIT=$?
assert_exit_code "$EXIT" "0" "non-Codex author probe executes without a real runner"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_eq "$(json_field "$AUTHOR_RECORD" runner)" "grok" "non-Codex probe selects Grok"
assert_eq "$(json_field "$AUTHOR_RECORD" repo_root)" "null" \
  "non-Codex author receives no repository binding"
assert_neq "$(json_field "$AUTHOR_RECORD" cwd)" "$CANONICAL_PLAN_REPO" \
  "non-Codex author child keeps scratch cwd"
assert_eq "$(json_field "$AUTHOR_RECORD" cwd)" "$(json_field "$AUTHOR_RECORD" prompt_dir)" \
  "non-Codex author child cwd remains its private prompt directory"

# RUNNERS accepts kimi (308 request 2026-09-07): dispatch-review.sh already supports
# --runner kimi and dispatch-author.sh fully wires it (dispatch-author-kimi.js ->
# src/runners/kimi.js), but the plan-review manifest's RUNNERS allowlist omitted it,
# so any manifest seat pinned to kimi failed manifest normalization ("invalid exact
# tuple") before ever reaching a runner. A seat that clears normalization and reaches
# the intercepted author probe proves RUNNERS.has('kimi') now passes.
KIMI_PROBE_MANIFEST="$TEST_TMP/kimi-probe-manifest.json"
node - "$MANIFEST" "$KIMI_PROBE_MANIFEST" <<'NODE'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const kimiSeat = { ...source.seats[0], id: 'kimi-probe', runner: 'kimi', model: 'kimi-code/k3', family: 'moonshot', fallbacks: [] };
const kimi = { ...source, logical_plan_id: 'kimi-cwd-probe', seats: [kimiSeat], minimum_distinct_families: 1 };
fs.writeFileSync(process.argv[3], `${JSON.stringify(kimi, null, 2)}\n`);
NODE

rm -f "$AUTHOR_PROBE_LOG"
OUT="$(run_author_probe "$PLAN_REPO_ALIAS" kimi-probe "$KIMI_PROBE_MANIFEST")"; EXIT=$?
assert_exit_code "$EXIT" "0" "kimi-runner seat clears manifest normalization and dispatches"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_eq "$(json_field "$AUTHOR_RECORD" runner)" "kimi" "kimi-runner probe selects kimi"

# P1: the closed manifest schema and runtime accept 1/2/4 seats, reject five and duplicate IDs.
node "$SCHEMA_CHECK" --schema "$REPO_ROOT/schemas/plan-review-manifest.schema.json" \
  --document "$MANIFEST" >/dev/null
assert_exit_code "$?" "0" "four-seat manifest matches closed schema"

for width in 1 2; do
  SMALL="$TEST_TMP/manifest-$width.json"
  node - "$MANIFEST" "$SMALL" "$width" <<'NODE'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
source.logical_plan_id = `width-${process.argv[4]}`;
source.seats = source.seats.slice(0, Number(process.argv[4]));
source.minimum_distinct_families = Number(process.argv[4]);
fs.writeFileSync(process.argv[3], `${JSON.stringify(source, null, 2)}\n`);
NODE
  RESP="$(sequence "architect=$READY" "operations=$READY")"
  OUT="$(run_manifest "width-$width" 1 "$SMALL" "$RESP")"; EXIT=$?
  assert_exit_code "$EXIT" "0" "$width-seat manifest executes"
  assert_eq "$(json_field "$OUT" verdict)" "READY" "$width-seat manifest is READY"
  assert_artifact_schema "$OUT" "$width-seat READY artifact matches schema"
done

FIVE="$TEST_TMP/five.json"
node - "$MANIFEST" "$FIVE" <<'NODE'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
source.logical_plan_id = 'five';
source.seats.push({ ...source.seats[0], id: 'fifth', family: 'fifth-family' });
fs.writeFileSync(process.argv[3], `${JSON.stringify(source, null, 2)}\n`);
NODE
OUT="$(run_manifest five 1 "$FIVE" "$ALL_READY" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "2" "fifth seat is rejected"
assert_contains "$OUT" "manifest identity or limits" "fifth-seat rejection is explicit"

DUP="$TEST_TMP/duplicate.json"
node - "$MANIFEST" "$DUP" <<'NODE'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
source.logical_plan_id = 'duplicate';
source.seats[1].id = source.seats[0].id;
fs.writeFileSync(process.argv[3], `${JSON.stringify(source, null, 2)}\n`);
NODE
OUT="$(run_manifest duplicate 1 "$DUP" "$ALL_READY" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "2" "duplicate seat ID is rejected"
assert_contains "$OUT" "duplicate manifest seat id" "duplicate seat diagnosis is explicit"

# P2: one prose-wrapped object is semantic success in attempt 1.
PROSE_SEQUENCE="$(sequence \
  "architect=$PROSE" "operations=$READY" "skeptic=$READY" "product=$READY")"
PROSE_MANIFEST="$TEST_TMP/prose-manifest.json"
copy_manifest prose-plan "$PROSE_MANIFEST"
OUT="$(run_manifest prose 1 "$PROSE_MANIFEST" "$PROSE_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "0" "single prose-wrapped JSON recovers"
assert_eq "$(json_field "$OUT" attempts.0.parser_status)" "extracted" "normalizer records extraction"
assert_eq "$(json_field "$OUT" generation)" "1" "extraction does not consume generation 2"

# Ambiguous JSON retries once and terminates transport_exhausted, never semantic STOP.
AMBIGUOUS_SEQUENCE="$(sequence \
  "architect=$AMBIGUOUS,$AMBIGUOUS" "operations=$READY" "skeptic=$READY" "product=$READY")"
AMBIGUOUS_MANIFEST="$TEST_TMP/ambiguous-manifest.json"
copy_manifest ambiguous-plan "$AMBIGUOUS_MANIFEST"
OUT="$(run_manifest ambiguous 1 "$AMBIGUOUS_MANIFEST" "$AMBIGUOUS_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "4" "ambiguous response exhausts two attempts"
assert_eq "$(json_field "$OUT" transport_status)" "transport_exhausted" "transport exhaustion is explicit"
assert_eq "$(json_field "$OUT" semantic_verdict)" "null" "transport failure is not semantic STOP"
assert_eq "$(json_field "$OUT" attempts.1.attempt)" "2" "retry remains generation-1 attempt 2"
assert_artifact_schema "$OUT" "transport-exhausted artifact matches schema"

# RED at 15ae809f898104212d14dfb4cce1869c0dc17ed1: a dispatch-author exit-2
# precondition_failed envelope with empty raw_log classified as exit_failure,
# retried, and the artifact was transport_exhausted with policy_reason
# required_seat_transport_exhausted and no trace of
# "active session-mode=l5 blocks non-strict dispatch". Observed at base:
# attempts.0.transport_status=exit_failure attempts.length=2
# policy_reason=required_seat_transport_exhausted
# (reason absent from artifact JSON).
PREC_PRELOAD="$TEST_TMP/precondition-author.cjs"
cat >"$PREC_PRELOAD" <<'NODE'
'use strict';
const path = require('path');
const childProcess = require('child_process');
const originalSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = function preconditionAuthor(command, args, options) {
  if (path.resolve(String(command)) !== path.resolve(process.env.PLAN_REVIEW_PROBE_AUTHOR)) {
    return originalSpawnSync.call(this, command, args, options);
  }
  const error = 'active session-mode=l5 blocks non-strict dispatch (repo=fixture)';
  return {
    status: 2,
    signal: null,
    error: null,
    stdout: `${JSON.stringify({
      runner: args[args.indexOf('--runner') + 1],
      model: args[args.indexOf('--model') + 1],
      status: 'precondition_failed',
      error,
      raw_log: null,
    })}\n`,
    stderr: '',
  };
};
NODE
PREC_MANIFEST="$TEST_TMP/precondition-manifest.json"
copy_manifest precondition-l5-plan "$PREC_MANIFEST"
PREC_SEQUENCE="$(sequence "operations=$READY" "skeptic=$READY" "product=$READY")"
OUT="$(PLAN_REVIEW_PROBE_AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh" \
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$PREC_PRELOAD" \
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$PREC_SEQUENCE" \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
    --ticket precondition-l5 --session-id session-precondition-l5 --generation 1 \
    --manifest-file "$PREC_MANIFEST" --state-dir "$STATE_DIR")"; EXIT=$?
assert_exit_code "$EXIT" "4" "precondition_failed required seat still exits 4"
assert_eq "$(json_field "$OUT" transport_status)" "transport_exhausted" \
  "precondition_failed does not widen transport_status"
assert_eq "$(json_field "$OUT" attempts.0.transport_status)" "precondition_failed" \
  "seat outcome is precondition_failed not exit_failure"
assert_eq "$(json_length "$OUT" attempts)" "4" \
  "precondition_failed is not retried (one architect attempt + three READY seats)"
assert_contains "$(json_field "$OUT" attempts.0.error)" \
  "active session-mode=l5 blocks non-strict dispatch" \
  "seat record carries the author envelope error"
assert_contains "$(json_field "$OUT" policy_reason)" \
  "seat architect precondition_failed: active session-mode=l5 blocks non-strict dispatch" \
  "artifact policy_reason names the precondition"
assert_artifact_schema "$OUT" "precondition_failed artifact matches schema"
# BL-0296 (tightened): a precondition_failed is resumable only when every
# seat exhausted on precondition_failed. Here architect failed on the
# precondition but the other three seats completed READY reviews, so the
# logical id is spent: the artifact and the state stay terminal and a
# same-generation rerun is not offered.
assert_eq "$(json_field "$OUT" terminal)" "true" \
  "mixed panel with a completed seat is terminal despite one precondition_failed"
PREC_STATE="$(grep -rl '"logical_plan_id": "precondition-l5-plan"' "$STATE_DIR" --include=state.json)"
assert_eq "$(json_field "$(cat "$PREC_STATE")" terminal)" "true" \
  "mixed panel writes a terminal lock into state"

# BL-0296: all four seats exhausting on precondition_failed (no seat
# consumed review content) stays non-terminal on the same generation, and
# a same-generation rerun after the precondition clears reaches READY.
ALLPREC_MANIFEST="$TEST_TMP/precondition-all-manifest.json"
copy_manifest precondition-all-plan "$ALLPREC_MANIFEST"
OUT="$(PLAN_REVIEW_PROBE_AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh" \
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$PREC_PRELOAD" \
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE='{}' \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
    --ticket precondition-all --session-id session-precondition-all --generation 1 \
    --manifest-file "$ALLPREC_MANIFEST" --state-dir "$STATE_DIR")"; EXIT=$?
assert_exit_code "$EXIT" "4" "all-seat precondition_failed still exits 4"
assert_eq "$(json_length "$OUT" attempts)" "4" \
  "all four seats record a precondition_failed attempt"
for seat_index in 0 1 2 3; do
  assert_eq "$(json_field "$OUT" "attempts.$seat_index.transport_status")" "precondition_failed" \
    "seat attempt $seat_index is precondition_failed"
done
assert_eq "$(json_field "$OUT" terminal)" "false" \
  "all-precondition_failed panel is not terminal"
assert_eq "$(json_field "$OUT" next_generation)" "1" \
  "all-precondition_failed panel keeps the same generation resumable"
ALLPREC_STATE="$(grep -rl '"logical_plan_id": "precondition-all-plan"' "$STATE_DIR" --include=state.json)"
assert_eq "$(json_field "$(cat "$ALLPREC_STATE")" terminal)" "false" \
  "all-precondition_failed writes no terminal lock into state"
assert_eq "$(json_field "$(cat "$ALLPREC_STATE")" next_generation)" "1" \
  "all-precondition_failed leaves state on generation 1"
ALLPREC_RERUN_SEQ="$(sequence "architect=$READY" "operations=$READY" "skeptic=$READY" "product=$READY")"
OUT="$(run_manifest precondition-all 1 "$ALLPREC_MANIFEST" "$ALLPREC_RERUN_SEQ")"; EXIT=$?
assert_exit_code "$EXIT" "0" "same-generation rerun after all-seat precondition_failed succeeds"
assert_eq "$(json_field "$OUT" verdict)" "READY" "rerun after all-seat precondition_failed reaches the panel verdict"

# Fallback is allowed only from the frozen manifest and preserves family count.
FALLBACK_SEQUENCE="$(sequence \
  "architect=$READY" "operations=$AMBIGUOUS" \
  "operations_fallback=$READY" "skeptic=$READY" "product=$READY")"
FALLBACK_MANIFEST="$TEST_TMP/fallback-manifest.json"
copy_manifest fallback-plan "$FALLBACK_MANIFEST"
OUT="$(run_manifest fallback 1 "$FALLBACK_MANIFEST" "$FALLBACK_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "0" "declared qualified fallback recovers attempt 2"
assert_eq "$(json_field "$OUT" substitutions.0.to_id)" "operations_fallback" "substitution is recorded"
assert_eq "$(json_field "$OUT" attempts.2.attempt)" "2" "fallback consumes the second seat attempt"
assert_eq "$(json_field "$OUT" generation)" "1" "fallback does not create another generation"

# P3/P4: four seats, one retry and duplicate blocker reports produce one finding.
PANEL_SEQUENCE="$(sequence \
  "architect=$BLOCKER" "operations=$AMBIGUOUS" \
  "operations_fallback=$BLOCKER" "skeptic=$SUGGESTION" "product=$READY")"
PANEL_MANIFEST="$TEST_TMP/panel-manifest.json"
copy_manifest prs-fixture-plan "$PANEL_MANIFEST"
OUT="$(run_manifest panel 1 "$PANEL_MANIFEST" "$PANEL_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "0" "four-seat generation returns bounded adjudication request"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "blocker candidate is conditional"
assert_eq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" "depth-0 disposition is mandatory"
assert_eq "$(json_field "$OUT" findings.0.provenance.1.seat_id)" "operations" "duplicate provenance is retained"
assert_eq "$(json_field "$OUT" findings.0.duplicate_reports.0.disposition)" "duplicate" "duplicate report has disposition"
assert_eq "$(json_field "$OUT" accepted_blocker_count)" "0" "reviewer cannot self-accept blocker"
assert_eq "$(json_field "$OUT" repair_authorized)" "false" "unadjudicated blocker cannot authorize repair"
assert_eq "$(json_field "$OUT" backlog_candidates.0.disposition)" "null" "nonblocking suggestion is backlog-only"
assert_artifact_schema "$OUT" "adjudication artifact matches schema"

FINGERPRINT="$(json_field "$OUT" findings.0.fingerprint)"
DISPOSITION="$TEST_TMP/disposition.json"
cat >"$DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "prs-fixture-plan",
  "generation": 1,
  "findings": [{
    "fingerprint": "$FINGERPRINT",
    "disposition": "accepted_blocker",
    "rationale": "verified against frozen R1 and blocks the next slice"
  }]
}
JSON

GEN2_SEQUENCE="$(sequence \
  "architect=$READY" "operations=$READY" "skeptic=$READY" "product=$READY")"
OUT="$(run_manifest panel 2 "$PANEL_MANIFEST" "$GEN2_SEQUENCE" "$DISPOSITION")"; EXIT=$?
assert_exit_code "$EXIT" "0" "accepted blocker authorizes generation 2"
assert_eq "$(json_field "$OUT" generation)" "2" "repair review is generation 2"
assert_eq "$(json_field "$OUT" terminal)" "true" "generation 2 is terminal"
# v2: the generation-1 blocker is a prior blocker; with no prior-check answer the loop hands off instead of freezing READY
# (READY after a fixed prior check is covered by plan-loop-convergence.test.sh).
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "clean generation 2 without a prior-check answer is a CONDITIONAL handoff"
assert_artifact_schema "$OUT" "generation-2 artifact matches schema"
# gen-2 review #2: with no --prior-checks-file, generation 2 runs the bounded recheck on a cross-family seat and records
# the answering seat and its raw answer as evidence; an unusable file is a structured stderr line, never a stack trace.
RC_MANIFEST="$TEST_TMP/panel-rc-manifest.json"
copy_manifest prs-fixture-plan-rc "$RC_MANIFEST"
OUT="$(run_manifest panelrc 1 "$RC_MANIFEST" "$PANEL_SEQUENCE")"; EXIT=$?
RC_FP="$(json_field "$OUT" findings.0.fingerprint)"
RC_DISP="$TEST_TMP/disposition-rc.json"
sed -e "s/prs-fixture-plan/prs-fixture-plan-rc/" -e "s/$FINGERPRINT/$RC_FP/" "$DISPOSITION" >"$RC_DISP"
RC_ANSWER="$TEST_TMP/recheck-answer.json"
printf '{"results":[{"id":"%s","status":"not_fixed","reason":"the section is unchanged"}]}\n' "$RC_FP" >"$RC_ANSWER"
RC_SEQ="$(sequence "recheck_architect=$RC_ANSWER" "recheck_operations=$RC_ANSWER" "recheck_skeptic=$RC_ANSWER" "recheck_product=$RC_ANSWER" \
  "architect=$READY" "operations=$READY" "skeptic=$READY" "product=$READY")"
OUT="$(run_manifest_options panelrc 2 "$RC_MANIFEST" "$RC_SEQ" --disposition-file "$RC_DISP" --prior-checks-file "$TEST_TMP/missing-prior-checks.json" 2>"$TEST_TMP/rc.err")"; EXIT=$?
assert_eq "$(json_field "$OUT" convergence.prior_check_evidence.seat.seat_id | cut -c1-8)" "recheck_" "gen2#2 a bad prior-checks file falls back to the bounded recheck, which answers with evidence"
assert_contains "$(cat "$TEST_TMP/rc.err")" "prior_checks" "gen2#2 the unusable file is a structured stderr line"
case "$(cat "$TEST_TMP/rc.err")" in *"at "*".js:"*) fail "gen2#2 a bad file must not print a stack trace" ;; *) : ;; esac
OUT="$(run_manifest panel 2 "$PANEL_MANIFEST" "$GEN2_SEQUENCE" "$DISPOSITION" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "terminal logical plan cannot reacquire"
assert_contains "$OUT" "already terminal" "terminal cap is durable"
assert_contains "$OUT" "ticket_session_already_terminal: prs-fixture-plan CONDITIONAL" \
  "terminal reuse names the condition, logical id and old verdict (BL-0102)"
assert_contains "$OUT" "0 seat calls" "terminal reuse states that no seat was called (BL-0102)"

# Same logical plan under a new ticket returns the canonical ticket; no reset.
ALT="$TEST_TMP/alt-ticket.json"
node - "$PANEL_MANIFEST" "$ALT" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(run_manifest reset-attempt 1 "$ALT" "$ALL_READY" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "new ticket cannot reset logical plan"
assert_contains "$OUT" "canonical ticket panel" "reset rejection identifies canonical ticket"

# Manifest mutation after generation 1 is frozen drift evidence.
DRIFT="$TEST_TMP/drift.json"
node - "$MANIFEST" "$DRIFT" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'drift-plan';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
DRIFT_SEQUENCE="$(sequence \
  "architect=$BLOCKER" "operations=$READY" "skeptic=$READY" "product=$READY")"
OUT="$(run_manifest drift 1 "$DRIFT" "$DRIFT_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "0" "drift fixture opens generation 1"
node - "$DRIFT" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const value = JSON.parse(fs.readFileSync(file, 'utf8'));
value.seats[0].model = 'mutated-model';
fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(run_manifest drift 2 "$DRIFT" "$GEN2_SEQUENCE" "$DISPOSITION" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "post-freeze manifest mutation is rejected"
assert_contains "$OUT" "drifted" "manifest drift is diagnosed"

# Legacy chair/deep flags remain a compatibility translation.
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_FILE="$READY" \
  AUTOPILOT_PLAN_REVIEW_DEEP_RESPONSE_FILE="$READY" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket legacy --session-id legacy --generation 1 \
      --runner claude-native --model claude-fixture-1 --effort high \
      --deep-runner codex --deep-model gpt-fixture --deep-effort max \
      --state-dir "$STATE_DIR"
)"
EXIT=$?
assert_exit_code "$EXIT" "0" "legacy two-seat flags remain supported"
assert_eq "$(json_field "$OUT" verdict)" "READY" "legacy compatibility result is READY"

# Runtime validation stays at least as strict as the published manifest schema.
for mode in long-logical long-model excluded-type excluded-count excluded-long excluded-duplicate; do
  INVALID_MANIFEST="$TEST_TMP/invalid-$mode.json"
  node - "$MANIFEST" "$INVALID_MANIFEST" "$mode" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const mode = process.argv[4];
value.logical_plan_id = `invalid-${mode}`;
if (mode === 'long-logical') value.logical_plan_id = 'x'.repeat(257);
if (mode === 'long-model') value.seats[0].model = 'm'.repeat(257);
if (mode === 'excluded-type') value.seats[0].excluded_families = [42];
if (mode === 'excluded-count') {
  value.seats[0].excluded_families = Array.from({ length: 17 }, (_, index) => `f${index}`);
}
if (mode === 'excluded-long') value.seats[0].excluded_families = ['f'.repeat(129)];
if (mode === 'excluded-duplicate') value.seats[0].excluded_families = ['same', 'same'];
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
  SCHEMA_OUT="$(node "$SCHEMA_CHECK" \
    --schema "$REPO_ROOT/schemas/plan-review-manifest.schema.json" \
    --document "$INVALID_MANIFEST" 2>&1)"; SCHEMA_EXIT=$?
  assert_neq "$SCHEMA_EXIT" "0" "$mode is rejected by the manifest schema"
  OUT="$(run_manifest "invalid-$mode" 1 "$INVALID_MANIFEST" "$ALL_READY" 2>&1)"; EXIT=$?
  assert_exit_code "$EXIT" "2" "$mode is rejected by runtime validation"
done

# Empty/whitespace plans fail before any state, claim, or dispatch is created.
EMPTY_PLAN="$TEST_TMP/empty-plan.md"
EMPTY_STATE="$TEST_TMP/empty-state"
printf ' \n\t\n' >"$EMPTY_PLAN"
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$ALL_READY" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$EMPTY_PLAN" --rubric-file "$RUBRIC_FILE" \
      --ticket empty-plan --session-id empty-plan --generation 1 \
      --manifest-file "$MANIFEST" --state-dir "$EMPTY_STATE" 2>&1
)"
EXIT=$?
assert_exit_code "$EXIT" "2" "empty plan is rejected"
assert_contains "$OUT" "non-whitespace content" "empty-plan rejection is explicit"
assert_file_absent "$EMPTY_STATE" "empty plan spends no durable session state"

# Multiple substitutions coordinate against the actual panel, not the original primaries.
MULTI_FAMILY="$TEST_TMP/multi-family.json"
node - "$MANIFEST" "$MULTI_FAMILY" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'multi-family';
value.minimum_distinct_families = 4;
const fallback = (id, family) => ({
  id,
  runner: 'cc-shim',
  model: `${id}-model`,
  effort: 'high',
  endpoint: 'default',
  role: 'review',
  family,
  readiness_status: 'ready',
  qualification_status: 'qualified',
});
value.seats[0].readiness_status = 'unavailable';
value.seats[0].fallbacks = [fallback('architect_alt', 'anthropic')];
value.seats[1].readiness_status = 'unavailable';
value.seats[1].fallbacks = [
  fallback('operations_same', 'anthropic'),
  fallback('operations_alt', 'meta'),
];
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
MULTI_SEQUENCE="$(sequence \
  "architect_alt=$READY" "operations_alt=$READY" "skeptic=$READY" "product=$READY")"
OUT="$(run_manifest multi-family 1 "$MULTI_FAMILY" "$MULTI_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "0" "coordinated substitutions retain four families"
assert_eq "$(json_field "$OUT" substitutions.0.to_id)" "architect_alt" \
  "first unavailable seat uses its declared fallback"
assert_eq "$(json_field "$OUT" substitutions.1.to_id)" "operations_alt" \
  "second seat skips the now-correlated fallback"
assert_eq "$(json_field "$OUT" reviewer_verdicts.1.family)" "meta" \
  "artifact binds the actual family selected"
assert_eq "$(json_field "$OUT" verdict)" "READY" "family-safe replacement panel may be READY"
assert_artifact_schema "$OUT" "multi-substitution artifact matches schema"

# Optional exhaustion cannot produce READY when it drops the panel below its family floor.
OPTIONAL_FAMILY="$TEST_TMP/optional-family.json"
node - "$MANIFEST" "$OPTIONAL_FAMILY" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'optional-family';
value.seats = value.seats.slice(0, 3);
value.minimum_distinct_families = 3;
value.seats[2].required = false;
value.seats[2].readiness_status = 'unavailable';
value.seats[2].fallbacks = [];
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OPTIONAL_SEQUENCE="$(sequence "architect=$READY" "operations=$READY")"
OUT="$(run_manifest optional-family 1 "$OPTIONAL_FAMILY" "$OPTIONAL_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "4" "optional exhaustion below family floor is transport-terminal"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "optional exhaustion cannot publish READY"
assert_eq "$(json_field "$OUT" policy_reason)" "panel_family_diversity_exhausted" \
  "family-floor failure has a stable reason"
assert_eq "$(json_field "$OUT" transport_status)" "transport_exhausted" \
  "family-floor failure is transport exhaustion"
assert_eq "$(json_field "$OUT" semantic_verdict)" "null" \
  "transport exhaustion cannot publish a semantic verdict"
assert_artifact_schema "$OUT" "family-diversity exhaustion artifact matches schema"

# Duplicate fingerprints with conflicting blocker classifications must merge
# conservatively: seat order cannot downgrade a valid candidate_blocker.
DEDUP_SOFT_FIRST="$TEST_TMP/dedupe-soft-first.json"
DEDUP_HARD_FIRST="$TEST_TMP/dedupe-hard-first.json"
node - "$MANIFEST" "$DEDUP_SOFT_FIRST" "$DEDUP_HARD_FIRST" <<'NODE'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
source.seats = source.seats.slice(0, 2);
source.minimum_distinct_families = 2;
for (const [file, id] of [
  [process.argv[3], 'dedupe-soft-first'],
  [process.argv[4], 'dedupe-hard-first'],
]) {
  const value = { ...source, logical_plan_id: id, seats: source.seats.map((seat) => ({ ...seat })) };
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
NODE
# Soft (non-blocker) first, hard blocker second.
SOFT_FIRST="$(sequence "architect=$BLOCKER_SOFT" "operations=$BLOCKER")"
OUT="$(run_manifest dedupe-soft-first 1 "$DEDUP_SOFT_FIRST" "$SOFT_FIRST")"; EXIT=$?
assert_exit_code "$EXIT" "0" "soft-then-hard duplicate panel returns"
assert_eq "$(json_field "$OUT" findings.0.candidate_blocker)" "true" \
  "later blocker admission cannot be suppressed by earlier soft report"
assert_eq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "conservatively merged blocker still requires depth-0 adjudication"
assert_eq "$(json_length "$OUT" findings)" "1" "duplicate fingerprint remains one finding"
# Hard blocker first, soft second — same admission result (seat-order independent).
HARD_FIRST="$(sequence "architect=$BLOCKER" "operations=$BLOCKER_SOFT")"
OUT="$(run_manifest dedupe-hard-first 1 "$DEDUP_HARD_FIRST" "$HARD_FIRST")"; EXIT=$?
assert_exit_code "$EXIT" "0" "hard-then-soft duplicate panel returns"
assert_eq "$(json_field "$OUT" findings.0.candidate_blocker)" "true" \
  "earlier blocker admission survives a later soft report"
assert_eq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "seat-reversed merge still requires depth-0 adjudication"
assert_eq "$(json_length "$OUT" findings)" "1" "reversed seat order still dedupes once"

# One frozen wall deadline is recomputed before every seat and before READY publication.
DEADLINE_MANIFEST="$TEST_TMP/deadline.json"
copy_manifest deadline-plan "$DEADLINE_MANIFEST"
MUST_NOT_READ="$TEST_TMP/must-not-dispatch.json"
DEADLINE_SEQUENCE="$(node - "$READY" "$MUST_NOT_READ" <<'NODE'
const [ready, missing] = process.argv.slice(2);
process.stdout.write(JSON.stringify({
  architect: [{ file: ready, delay_ms: 2100 }],
  operations: [missing],
  skeptic: [missing],
  product: [missing],
}));
NODE
)"
OUT="$(run_manifest_options deadline 1 "$DEADLINE_MANIFEST" "$DEADLINE_SEQUENCE" \
  --max-wall-seconds 2 --timeout 2s)"; EXIT=$?
assert_exit_code "$EXIT" "3" "shared panel deadline is terminal"
assert_eq "$(json_field "$OUT" policy_reason)" "wall_clock_expired" \
  "deadline expiry cannot publish READY"
assert_eq "$(json_length "$OUT" attempts)" "1" \
  "later seats receive no multiplied wall allowance"
assert_artifact_schema "$OUT" "wall-clock policy artifact matches schema"

repo_identity() {
  node - "$PLAN_REPO" <<'NODE'
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const repo = process.argv[2];
const run = spawnSync('git', ['-C', repo, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
const raw = run.stdout.trim();
const common = path.isAbsolute(raw) ? raw : path.resolve(repo, raw);
process.stdout.write(`git-common-dir:${fs.realpathSync(common)}`);
NODE
}

logical_key() {
  node - "$1" "$2" <<'NODE'
const crypto = require('crypto');
process.stdout.write(crypto.createHash('sha256')
  .update(`${process.argv[2]}\0${process.argv[3]}`).digest('hex'));
NODE
}

session_key() {
  node - "$1" "$2" <<'NODE'
const crypto = require('crypto');
process.stdout.write(crypto.createHash('sha256')
  .update(`${process.argv[2]}\0${process.argv[3]}`).digest('hex'));
NODE
}

directory_inode() {
  node -e 'process.stdout.write(String(require("fs").lstatSync(process.argv[1]).ino))' "$1"
}

PROC_START="$(
  node - "$$" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const { spawnSync } = require('child_process');
const pid = process.argv[2];
if (fs.existsSync('/proc/self/stat')) {
  const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  process.stdout.write(raw.slice(raw.lastIndexOf(') ') + 2).trim().split(/\s+/)[19]);
} else {
  const observed = spawnSync('ps', ['-o', 'lstart=', '-p', pid], { encoding: 'utf8' });
  process.stdout.write(crypto.createHash('sha256')
    .update(`ps-lstart:${observed.stdout.trim()}`).digest('hex'));
}
NODE
)"
REPO_ID="$(repo_identity)"

# A live PID+start+nonce+inode lock is never reaped.
LIVE_LOCK_MANIFEST="$TEST_TMP/live-lock.json"
node - "$MANIFEST" "$LIVE_LOCK_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'live-lock';
value.seats = value.seats.slice(0, 1);
value.minimum_distinct_families = 1;
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
LIVE_KEY="$(logical_key "$REPO_ID" live-lock)"
LIVE_LOCK="$STATE_DIR/logical/$LIVE_KEY.lock"
mkdir -p "$LIVE_LOCK"
LIVE_INODE="$(directory_inode "$LIVE_LOCK")"
cat >"$LIVE_LOCK/owner.json" <<JSON
{"pid":$$,"process_start":"$PROC_START","nonce":"11111111111111111111111111111111","lock_inode":"$LIVE_INODE"}
JSON
OUT="$(run_manifest live-lock 1 "$LIVE_LOCK_MANIFEST" "$(sequence "architect=$READY")" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "3" "live durable lock blocks acquisition"
assert_contains "$OUT" "durable identity is busy" "live lock is not reaped"
assert_file_exists "$LIVE_LOCK/owner.json" "live lock remains owned"
rm -rf "$LIVE_LOCK"

# A correctly bound dead owner lock is reaped and the acquisition proceeds.
DEAD_LOCK_MANIFEST="$TEST_TMP/dead-lock.json"
node - "$LIVE_LOCK_MANIFEST" "$DEAD_LOCK_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'dead-lock';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
DEAD_KEY="$(logical_key "$REPO_ID" dead-lock)"
DEAD_LOCK="$STATE_DIR/logical/$DEAD_KEY.lock"
mkdir -p "$DEAD_LOCK"
DEAD_INODE="$(directory_inode "$DEAD_LOCK")"
cat >"$DEAD_LOCK/owner.json" <<JSON
{"pid":2147483647,"process_start":"1","nonce":"22222222222222222222222222222222","lock_inode":"$DEAD_INODE"}
JSON
OUT="$(run_manifest dead-lock 1 "$DEAD_LOCK_MANIFEST" "$(sequence "architect=$READY")")"
EXIT=$?
assert_exit_code "$EXIT" "0" "proven dead lock owner is recovered"
assert_file_absent "$DEAD_LOCK" "recovered lock is released after completion"
assert_artifact_schema "$OUT" "dead-lock recovery artifact matches schema"

# An unverifiable lock owner (inode mismatch / unprovable identity) is never reaped.
UNVERIFIABLE_LOCK_MANIFEST="$TEST_TMP/unverifiable-lock.json"
node - "$LIVE_LOCK_MANIFEST" "$UNVERIFIABLE_LOCK_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'unverifiable-lock';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
UNVERIFIABLE_KEY="$(logical_key "$REPO_ID" unverifiable-lock)"
UNVERIFIABLE_LOCK="$STATE_DIR/logical/$UNVERIFIABLE_KEY.lock"
mkdir -p "$UNVERIFIABLE_LOCK"
cat >"$UNVERIFIABLE_LOCK/owner.json" <<JSON
{"pid":2147483647,"process_start":"1","nonce":"33333333333333333333333333333333","lock_inode":"0"}
JSON
OUT="$(run_manifest unverifiable-lock 1 "$UNVERIFIABLE_LOCK_MANIFEST" "$(sequence "architect=$READY")" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "3" "unverifiable lock owner blocks acquisition"
assert_contains "$OUT" "unverifiable" "unverifiable lock is diagnosed"
assert_file_exists "$UNVERIFIABLE_LOCK/owner.json" "unverifiable lock is not reaped"
rm -rf "$UNVERIFIABLE_LOCK"

# A crash after durable claim acquisition never redispatches; recovery terminally
# exhausts the exact claim while retaining the original clock and claim journal.
CLAIM_MANIFEST="$TEST_TMP/claim-crash.json"
node - "$LIVE_LOCK_MANIFEST" "$CLAIM_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'claim-crash';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
CLAIM_SEQUENCE="$(sequence "architect=$READY")"
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_TEST_PLAN_REVIEW_CRASH_AT=after_claim \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$CLAIM_SEQUENCE" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket claim-crash --session-id claim-crash-1 --generation 1 \
      --manifest-file "$CLAIM_MANIFEST" --state-dir "$STATE_DIR" 2>&1
)"
EXIT=$?
assert_exit_code "$EXIT" "86" "test seam crashes after the durable claim"
CLAIM_STATE="$STATE_DIR/$(session_key "$REPO_ID" claim-crash)/state.json"
CLAIM_DEADLINE_BEFORE="$(json_field "$(cat "$CLAIM_STATE")" deadline_at)"
NO_REDISPATCH="$(sequence "architect=$MUST_NOT_READ")"
OUT="$(run_manifest claim-crash 1 "$CLAIM_MANIFEST" "$NO_REDISPATCH")"; EXIT=$?
assert_exit_code "$EXIT" "4" "dead active claim recovers as transport exhaustion"
assert_eq "$(json_field "$OUT" policy_reason)" "orphaned_active_claim_transport_exhausted" \
  "orphan claim has a stable terminal reason"
assert_eq "$(json_length "$OUT" attempts)" "0" "orphan recovery performs no hidden redispatch"
assert_eq "$(json_length "$(cat "$CLAIM_STATE")" claims)" "1" \
  "crash recovery does not reset or duplicate claim attempts"
assert_eq "$(json_field "$(cat "$CLAIM_STATE")" claims.0.status)" "transport-exhausted" \
  "original claim is terminally journaled"
assert_eq "$(json_field "$(cat "$CLAIM_STATE")" claims.0.attempt_count)" "2" \
  "unknown in-flight work conservatively consumes the frozen seat attempt ceiling"
assert_eq "$(json_field "$(cat "$CLAIM_STATE")" deadline_at)" "$CLAIM_DEADLINE_BEFORE" \
  "crash recovery preserves the original absolute deadline"
assert_artifact_schema "$OUT" "orphaned-claim artifact matches schema"

# An active claim whose owner cannot be proven live or dead fails closed.
UNVERIFIABLE_CLAIM_MANIFEST="$TEST_TMP/unverifiable-claim.json"
node - "$LIVE_LOCK_MANIFEST" "$UNVERIFIABLE_CLAIM_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'unverifiable-claim';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_TEST_PLAN_REVIEW_CRASH_AT=after_claim \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$CLAIM_SEQUENCE" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket unverifiable-claim --session-id unverifiable-claim-1 --generation 1 \
      --manifest-file "$UNVERIFIABLE_CLAIM_MANIFEST" --state-dir "$STATE_DIR" 2>&1
)"
EXIT=$?
assert_exit_code "$EXIT" "86" "test seam crashes after unverifiable-claim fixture claim"
UNVERIFIABLE_CLAIM_STATE="$STATE_DIR/$(session_key "$REPO_ID" unverifiable-claim)/state.json"
node - "$UNVERIFIABLE_CLAIM_STATE" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
if (!state.active_claim || !state.active_claim.owner) process.exit(2);
// Corrupt the binding so liveness cannot be proven without silently reaping.
state.active_claim.owner.session_inode = '0';
fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
NODE
OUT="$(run_manifest unverifiable-claim 1 "$UNVERIFIABLE_CLAIM_MANIFEST" "$NO_REDISPATCH" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "3" "unverifiable active claim fails closed"
assert_contains "$OUT" "unverifiable" "unverifiable claim is diagnosed"
assert_eq "$(json_field "$(cat "$UNVERIFIABLE_CLAIM_STATE")" active_claim.owner.session_inode)" "0" \
  "unverifiable claim is not silently cleared"
assert_eq "$(json_field "$(cat "$UNVERIFIABLE_CLAIM_STATE")" terminal)" "false" \
  "unverifiable claim does not invent a terminal transport exhaustion"

# Controlled post-claim failures must abort the claim honestly so a retry is
# never misclassified as orphaned transport exhaustion.
POST_CLAIM_MANIFEST="$TEST_TMP/post-claim-error.json"
node - "$LIVE_LOCK_MANIFEST" "$POST_CLAIM_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'post-claim-error';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
MISSING_RAW="/no/such/plan-review-raw-log-$$.json"
POST_CLAIM_BAD="$(sequence "architect=$MISSING_RAW")"
OUT="$(run_manifest post-claim-error 1 "$POST_CLAIM_MANIFEST" "$POST_CLAIM_BAD" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "2" "unreadable post-claim raw-log is a controlled error"
assert_contains "$OUT" "not readable" "unreadable raw-log is diagnosed"
POST_CLAIM_STATE="$STATE_DIR/$(session_key "$REPO_ID" post-claim-error)/state.json"
assert_file_exists "$POST_CLAIM_STATE" "controlled failure still leaves durable state"
assert_eq "$(json_field "$(cat "$POST_CLAIM_STATE")" active_claim)" "null" \
  "controlled post-claim failure clears the active claim"
assert_eq "$(json_field "$(cat "$POST_CLAIM_STATE")" claims.0.status)" "aborted" \
  "controlled failure journals an aborted claim, not in-flight"
assert_eq "$(json_field "$(cat "$POST_CLAIM_STATE")" terminal)" "false" \
  "controlled input/transport path failure does not invent terminality"
OUT="$(run_manifest post-claim-error 1 "$POST_CLAIM_MANIFEST" "$(sequence "architect=$READY")")"
EXIT=$?
assert_exit_code "$EXIT" "0" "retry after controlled abort redispatches cleanly"
assert_eq "$(json_field "$OUT" verdict)" "READY" "retry is not false orphan transport exhaustion"
assert_neq "$(json_field "$OUT" policy_reason)" "orphaned_active_claim_transport_exhausted" \
  "retry must not publish orphaned transport exhaustion"
# Invalid disposition identity/shape fails closed and must not strand a claim either.
BAD_DISPOSITION="$TEST_TMP/bad-disposition.json"
cat >"$BAD_DISPOSITION" <<'JSON'
{
  "schema_version": 1,
  "logical_plan_id": "post-claim-error",
  "generation": 1,
  "findings": [{
    "fingerprint": "not-a-valid-sha256-fingerprint-value-xxxxxxxxxxxx",
    "disposition": "accepted_blocker",
    "rationale": "invalid fingerprint shape"
  }]
}
JSON
DISPOSITION_TICKET_MANIFEST="$TEST_TMP/disposition-abort.json"
node - "$LIVE_LOCK_MANIFEST" "$DISPOSITION_TICKET_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'disposition-abort';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
# Rewrite disposition to match this ticket's logical plan id for the shape-invalid case.
node - "$BAD_DISPOSITION" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const value = JSON.parse(fs.readFileSync(file, 'utf8'));
value.logical_plan_id = 'disposition-abort';
fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(run_manifest disposition-abort 1 "$DISPOSITION_TICKET_MANIFEST" \
  "$(sequence "architect=$READY")" "$BAD_DISPOSITION" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "2" "invalid disposition input is controlled failure"
assert_contains "$OUT" "disposition" "invalid disposition is diagnosed"
DISP_STATE="$STATE_DIR/$(session_key "$REPO_ID" disposition-abort)/state.json"
assert_file_exists "$DISP_STATE" "invalid disposition still leaves durable state"
assert_eq "$(json_field "$(cat "$DISP_STATE")" active_claim)" "null" \
  "invalid disposition does not leave an active claim"
assert_eq "$(json_field "$(cat "$DISP_STATE")" claims.0.status)" "aborted" \
  "invalid disposition aborts the claim instead of orphaning it"
assert_eq "$(json_field "$(cat "$DISP_STATE")" terminal)" "false" \
  "invalid disposition does not invent a terminal orphan"
OUT="$(run_manifest disposition-abort 1 "$DISPOSITION_TICKET_MANIFEST" \
  "$(sequence "architect=$READY")")"; EXIT=$?
assert_exit_code "$EXIT" "0" "retry after invalid disposition is not orphan exhaustion"
assert_eq "$(json_field "$OUT" verdict)" "READY" "clean retry after disposition abort succeeds"

# Initialization crash leaves a provable session identity, not a poisoned or
# stealable logical index. The canonical ticket alone can resume it.
ORPHAN_MANIFEST="$TEST_TMP/orphan-index.json"
node - "$LIVE_LOCK_MANIFEST" "$ORPHAN_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'orphan-index';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_TEST_PLAN_REVIEW_CRASH_AT=after_session_init \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$CLAIM_SEQUENCE" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket orphan-original --session-id orphan-1 --generation 1 \
      --manifest-file "$ORPHAN_MANIFEST" --state-dir "$STATE_DIR" 2>&1
)"
EXIT=$?
assert_exit_code "$EXIT" "86" "test seam crashes between session initialization and index commit"
ORPHAN_KEY="$(logical_key "$REPO_ID" orphan-index)"
assert_file_absent "$STATE_DIR/logical/$ORPHAN_KEY.json" \
  "crash point precedes logical index publication"
OUT="$(run_manifest orphan-steal 1 "$ORPHAN_MANIFEST" "$NO_REDISPATCH" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "new ticket cannot steal an orphaned initialized session"
assert_contains "$OUT" "canonical ticket orphan-original" \
  "orphan scan recovers the original canonical ticket"
assert_file_exists "$STATE_DIR/logical/$ORPHAN_KEY.json" \
  "proven orphan is durably rebound to its original ticket"
OUT="$(run_manifest orphan-original 1 "$ORPHAN_MANIFEST" "$CLAIM_SEQUENCE")"; EXIT=$?
assert_exit_code "$EXIT" "0" "original ticket resumes after orphan recovery"
assert_eq "$(json_field "$OUT" verdict)" "READY" "recovered original session completes"

SAME_TICKET_DIFFERENT_PLAN="$TEST_TMP/same-ticket-different-plan.json"
node - "$ORPHAN_MANIFEST" "$SAME_TICKET_DIFFERENT_PLAN" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'different-logical-plan';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(run_manifest orphan-original 1 "$SAME_TICKET_DIFFERENT_PLAN" "$NO_REDISPATCH" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "3" "one ticket cannot initialize a second logical plan"
assert_contains "$OUT" "logical plan already bound" \
  "same-ticket/different-plan conflict is explicit"
DIFFERENT_KEY="$(logical_key "$REPO_ID" different-logical-plan)"
assert_file_absent "$STATE_DIR/logical/$DIFFERENT_KEY.json" \
  "failed same-ticket binding does not poison a new logical index"

# Caller max-generations=1 is an irreversible tightening, not ignored metadata.
CAP_MANIFEST="$TEST_TMP/cap-one.json"
node - "$LIVE_LOCK_MANIFEST" "$CAP_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'cap-one';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
CAP_BLOCKER_SEQUENCE="$(sequence "architect=$BLOCKER")"
OUT="$(run_manifest_options cap-one 1 "$CAP_MANIFEST" "$CAP_BLOCKER_SEQUENCE" \
  --max-generations 1)"; EXIT=$?
assert_exit_code "$EXIT" "0" "unadjudicated blocker at caller cap is conditional"
assert_eq "$(json_field "$OUT" terminal)" "true" "caller generation cap is terminal"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "reviewer prose cannot become STOP authority at caller cap"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_requires_depth_0_adjudication" \
  "caller cap preserves depth-0 adjudication authority"
assert_eq "$(json_field "$OUT" next_generation)" "null" "caller cap cannot schedule generation 2"
assert_artifact_schema "$OUT" "caller-cap artifact matches schema"
CAP_FINGERPRINT="$(json_field "$OUT" findings.0.fingerprint)"

CAP_ACCEPT_MANIFEST="$TEST_TMP/cap-one-accepted.json"
node - "$CAP_MANIFEST" "$CAP_ACCEPT_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'cap-one-accepted';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
CAP_DISPOSITION="$TEST_TMP/cap-one-disposition.json"
cat >"$CAP_DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "cap-one-accepted",
  "generation": 1,
  "findings": [{
    "fingerprint": "$CAP_FINGERPRINT",
    "disposition": "accepted_blocker",
    "rationale": "depth-0 accepted the frozen-rubric blocker"
  }]
}
JSON
OUT="$(run_manifest_options cap-one-accepted 1 "$CAP_ACCEPT_MANIFEST" \
  "$CAP_BLOCKER_SEQUENCE" --max-generations 1 --disposition-file "$CAP_DISPOSITION")"
EXIT=$?
assert_exit_code "$EXIT" "3" "accepted blocker controls STOP at caller cap"
assert_eq "$(json_field "$OUT" verdict)" "STOP" "only adjudicated blocker gains STOP authority"
assert_eq "$(json_field "$OUT" policy_reason)" "generation_cap_with_accepted_blockers" \
  "accepted cap blocker has a stable reason"
assert_artifact_schema "$OUT" "accepted caller-cap artifact matches schema"

# A ceiling frozen at one cannot be broadened after an initialization crash.
CAP_FREEZE_MANIFEST="$TEST_TMP/cap-freeze.json"
node - "$CAP_MANIFEST" "$CAP_FREEZE_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'cap-freeze';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_TEST_PLAN_REVIEW_CRASH_AT=after_session_init \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$CLAIM_SEQUENCE" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket cap-freeze --session-id cap-freeze --generation 1 \
      --manifest-file "$CAP_FREEZE_MANIFEST" --state-dir "$STATE_DIR" \
      --max-generations 1 2>&1
)"
EXIT=$?
assert_exit_code "$EXIT" "86" "cap-freeze fixture crashes after initialization"
OUT="$(run_manifest_options cap-freeze 1 "$CAP_FREEZE_MANIFEST" "$NO_REDISPATCH" \
  --max-generations 2 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "resume cannot broaden frozen generation ceiling"
assert_contains "$OUT" "cannot broaden" "generation broadening rejection is explicit"
OUT="$(run_manifest_options cap-freeze 1 "$CAP_FREEZE_MANIFEST" "$CLAIM_SEQUENCE" \
  --max-generations 1)"; EXIT=$?
assert_exit_code "$EXIT" "0" "original tightened ceiling remains executable"

# Generation 2 is always terminal, but raw reviewer blockers remain candidates:
# they require depth-0 adjudication and cannot self-promote to STOP or generation 3.
GEN2_AUTH_MANIFEST="$TEST_TMP/gen2-authority.json"
node - "$CAP_MANIFEST" "$GEN2_AUTH_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'gen2-authority';
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
OUT="$(run_manifest gen2-authority 1 "$GEN2_AUTH_MANIFEST" "$CAP_BLOCKER_SEQUENCE")"
EXIT=$?
assert_exit_code "$EXIT" "0" "generation-1 blocker awaits adjudication"
GEN2_AUTH_FINGERPRINT="$(json_field "$OUT" findings.0.fingerprint)"
GEN2_AUTH_DISPOSITION="$TEST_TMP/gen2-authority-disposition.json"
cat >"$GEN2_AUTH_DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "gen2-authority",
  "generation": 1,
  "findings": [{
    "fingerprint": "$GEN2_AUTH_FINGERPRINT",
    "disposition": "accepted_blocker",
    "rationale": "authorizes one bounded repair generation"
  }]
}
JSON
cp "$PLAN_FILE" "$TEST_TMP/plan-before-gen2.md"
printf '%s\n' 'Small repair.' >>"$PLAN_FILE"
# A generation-2 blocker stays a blocker only when it names a reachable scenario (otherwise it is demoted
# to a note: hooks/tests/repair-recheck.test.sh covers the demotion).
GEN2_AUTH_BLOCKER="$TEST_TMP/gen2-authority-blocker.json"
node -e 'const fs=require("fs");const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));v.findings[0].failure_scenario="a second ticket resets the review budget, so the cap never binds";fs.writeFileSync(process.argv[2],JSON.stringify(v));' "$BLOCKER" "$GEN2_AUTH_BLOCKER"
OUT="$(run_manifest gen2-authority 2 "$GEN2_AUTH_MANIFEST" \
  "$(sequence "architect=$GEN2_AUTH_BLOCKER")" "$GEN2_AUTH_DISPOSITION")"; EXIT=$?
cp "$TEST_TMP/plan-before-gen2.md" "$PLAN_FILE"
assert_exit_code "$EXIT" "0" "raw generation-2 blocker is terminal conditional"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "generation-2 reviewer cannot self-authorize STOP"
assert_eq "$(json_field "$OUT" terminal)" "true" "generation 2 remains the hard terminal cap"
assert_eq "$(json_field "$OUT" policy_reason)" "prior_checks_unanswered" \
  "generation-2 candidate is handed to depth-0 under its v2 handoff reason"
assert_eq "$(json_field "$OUT" next_generation)" "null" "generation 3 is never scheduled"
assert_neq "$(json_field "$OUT" growth_ratio.numerator)" \
  "$(json_field "$OUT" growth_ratio.denominator)" \
  "non-integral plan growth is represented as a lossless rational"
assert_artifact_schema "$OUT" "generation-2 candidate artifact matches schema"

# v2 plan hard cap is 4 (v1 was 2; the code loop stays 5): generation 5 is rejected before any dispatch.
OUT="$(run_manifest_options impossible-generation 5 "$GEN2_AUTH_MANIFEST" "$NO_REDISPATCH" 2>&1)"
EXIT=$?
assert_exit_code "$EXIT" "3" "generation 5 is rejected before dispatch"
assert_contains "$OUT" "generation exceeds hard cap 4" "generation-5 rejection is explicit"

# partial-depth0-disposition: every blocker candidate needs a disposition.
# Mixed accepted + undispositioned must not authorize generation 2.
BLOCKER_B="$TEST_TMP/blocker-b.json"
node - "$BLOCKER" "$BLOCKER_B" <<'NODE'
const fs = require('fs');
const hard = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const second = {
  verdict: 'STOP',
  findings: hard.findings.map((finding) => ({
    ...finding,
    affected_surface: 'section 3 generation cap',
    claim: 'the next slice can schedule generation 3 by prose',
    evidence: 'section 3 omits a hard terminal generation cap',
    evidence_reference: 'plan:section-3',
    repair: 'bind generation 2 as the hard terminal cap',
  })),
};
fs.writeFileSync(process.argv[3], `${JSON.stringify(second)}\n`);
NODE
PARTIAL_MANIFEST="$TEST_TMP/partial-disposition.json"
copy_manifest partial-disposition "$PARTIAL_MANIFEST"
PARTIAL_SEQUENCE="$(sequence \
  "architect=$BLOCKER" "operations=$BLOCKER_B" "skeptic=$READY" "product=$READY")"
OUT="$(run_manifest partial-disposition 1 "$PARTIAL_MANIFEST" "$PARTIAL_SEQUENCE")"
EXIT=$?
assert_exit_code "$EXIT" "0" "two distinct blocker candidates open adjudication"
assert_eq "$(json_length "$OUT" findings)" "2" "two candidate blockers survive dedupe"
FP_A="$(json_field "$OUT" findings.0.fingerprint)"
FP_B="$(json_field "$OUT" findings.1.fingerprint)"
assert_neq "$FP_A" "$FP_B" "distinct blocker surfaces yield distinct fingerprints"
PARTIAL_ACCEPT_MANIFEST="$TEST_TMP/partial-disposition-accept.json"
copy_manifest partial-disposition-accept "$PARTIAL_ACCEPT_MANIFEST"
PARTIAL_DISPOSITION="$TEST_TMP/partial-disposition-decisions.json"
cat >"$PARTIAL_DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "partial-disposition-accept",
  "generation": 1,
  "findings": [{
    "fingerprint": "$FP_A",
    "disposition": "accepted_blocker",
    "rationale": "verified blocker for surface A only; B left undispositioned"
  }]
}
JSON
OUT="$(run_manifest partial-disposition-accept 1 "$PARTIAL_ACCEPT_MANIFEST" \
  "$PARTIAL_SEQUENCE" "$PARTIAL_DISPOSITION")"
EXIT=$?
assert_exit_code "$EXIT" "0" "partial disposition still returns a bounded artifact"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "partial disposition remains conditional"
assert_eq "$(json_field "$OUT" terminal)" "false" \
  "partial disposition is nonterminal pending remaining candidates"
assert_eq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "unresolved candidates still require depth-0 adjudication"
assert_eq "$(json_field "$OUT" repair_authorized)" "false" \
  "accepted-plus-undispositioned cannot authorize generation 2"
assert_eq "$(json_field "$OUT" accepted_blocker_count)" "1" \
  "accepted count records the dispositioned blocker only"
assert_artifact_schema "$OUT" "partial-disposition artifact matches schema"
# Gen2 with the same incomplete disposition must fail closed (not authorize).
OUT="$(run_manifest partial-disposition-accept 2 "$PARTIAL_ACCEPT_MANIFEST" \
  "$ALL_READY" "$PARTIAL_DISPOSITION" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "generation 2 rejects incomplete disposition set"
assert_contains "$OUT" "every blocker candidate" \
  "incomplete disposition diagnosis is explicit"

# All-rejected complete disposition terminates CONDITIONAL; no further adjudication.
REJECT_RUN_MANIFEST="$TEST_TMP/reject-all-run.json"
copy_manifest reject-all-run "$REJECT_RUN_MANIFEST"
REJECT_ALL_DISPOSITION="$TEST_TMP/reject-all-decisions.json"
cat >"$REJECT_ALL_DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "reject-all-run",
  "generation": 1,
  "findings": [
    {
      "fingerprint": "$FP_A",
      "disposition": "rejected",
      "rationale": "does not block next-slice integrity under frozen rubric"
    },
    {
      "fingerprint": "$FP_B",
      "disposition": "rejected",
      "rationale": "duplicate concern already out of scope for this slice"
    }
  ]
}
JSON
OUT="$(run_manifest reject-all-run 1 "$REJECT_RUN_MANIFEST" \
  "$PARTIAL_SEQUENCE" "$REJECT_ALL_DISPOSITION")"; EXIT=$?
assert_exit_code "$EXIT" "0" "complete all-rejected disposition executes"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "all-rejected complete disposition is conditional"
# v2: a rejection is unverified until a cross-family seat re-checks it, so generation 1 stays open for generation 2.
assert_eq "$(json_field "$OUT" terminal)" "false" \
  "all-rejected complete disposition stays open for the rejection recheck (v2)"
assert_neq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "fully dispositioned zero-accept does not request further adjudication"
assert_eq "$(json_field "$OUT" repair_authorized)" "true" \
  "all-rejected disposition authorizes generation 2 only to verify the rejections (v2)"
assert_eq "$(json_field "$OUT" accepted_blocker_count)" "0" \
  "all-rejected leaves zero accepted blockers"
assert_eq "$(json_field "$OUT" next_generation)" "2" \
  "all-rejected schedules generation 2 for the rejection recheck (v2)"
assert_artifact_schema "$OUT" "all-rejected disposition artifact matches schema"

# all-rejected-ready-leak: READY seat verdicts alongside blocker findings must not
# leak terminal READY after a complete zero-accept disposition. READY is reserved
# for runs that never produced blocker candidates.
READY_WITH_BLOCKER="$TEST_TMP/ready-with-blocker.json"
node - "$BLOCKER" "$READY_WITH_BLOCKER" <<'NODE'
const fs = require('fs');
const hard = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const readyBlocker = { ...hard, verdict: 'READY' };
fs.writeFileSync(process.argv[3], `${JSON.stringify(readyBlocker)}\n`);
NODE
READY_BLOCKER_SEQUENCE="$(sequence \
  "architect=$READY_WITH_BLOCKER" "operations=$READY" "skeptic=$READY" "product=$READY")"
READY_LEAK_MANIFEST="$TEST_TMP/ready-leak.json"
copy_manifest ready-leak "$READY_LEAK_MANIFEST"
OUT="$(run_manifest ready-leak 1 "$READY_LEAK_MANIFEST" "$READY_BLOCKER_SEQUENCE")"
EXIT=$?
assert_exit_code "$EXIT" "0" "ready-with-blocker panel opens adjudication"
assert_eq "$(json_field "$OUT" findings.0.candidate_blocker)" "true" \
  "ready-verdict seat still admits a blocker candidate"
FP_READY_LEAK="$(json_field "$OUT" findings.0.fingerprint)"
READY_LEAK_RUN_MANIFEST="$TEST_TMP/ready-leak-run.json"
copy_manifest ready-leak-run "$READY_LEAK_RUN_MANIFEST"
READY_LEAK_DISPOSITION="$TEST_TMP/ready-leak-decisions.json"
cat >"$READY_LEAK_DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "ready-leak-run",
  "generation": 1,
  "findings": [{
    "fingerprint": "$FP_READY_LEAK",
    "disposition": "rejected",
    "rationale": "does not block next-slice integrity under frozen rubric"
  }]
}
JSON
OUT="$(run_manifest ready-leak-run 1 "$READY_LEAK_RUN_MANIFEST" \
  "$READY_BLOCKER_SEQUENCE" "$READY_LEAK_DISPOSITION")"; EXIT=$?
assert_exit_code "$EXIT" "0" "all-rejected ready-with-blocker disposition executes"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "rejected blocker candidates never leak READY despite READY seat verdicts"
# v2: a rejection is unverified until a cross-family seat re-checks it, so generation 1 stays open for generation 2.
assert_eq "$(json_field "$OUT" terminal)" "false" \
  "zero-accept after blocker candidates stays open for the rejection recheck (v2)"
assert_neq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "complete zero-accept does not re-open depth-0 adjudication"
assert_eq "$(json_field "$OUT" repair_authorized)" "true" \
  "zero-accept after blockers authorizes generation 2 only to verify the rejections (v2)"
assert_eq "$(json_field "$OUT" accepted_blocker_count)" "0" \
  "ready-leak rejection leaves zero accepted blockers"
assert_eq "$(json_field "$OUT" next_generation)" "2" \
  "ready-leak rejection schedules generation 2 for the rejection recheck (v2)"
assert_artifact_schema "$OUT" "ready-leak disposition artifact matches schema"

# all-rejected-gen2-coverage: exercise the real post-generation-1 authorization
# gate. Gen1 without dispositions, then gen2 with complete rejections must
# terminate CONDITIONAL without dispatching generation-2 reviewers.
GEN2_REJECT_MANIFEST="$TEST_TMP/gen2-reject-gate.json"
copy_manifest gen2-reject-gate "$GEN2_REJECT_MANIFEST"
OUT="$(run_manifest gen2-reject-gate 1 "$GEN2_REJECT_MANIFEST" "$PARTIAL_SEQUENCE")"
EXIT=$?
assert_exit_code "$EXIT" "0" "generation 1 without disposition opens the gate path"
assert_eq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "generation 1 without disposition requires depth-0 adjudication"
assert_eq "$(json_field "$OUT" terminal)" "false" \
  "generation 1 without disposition is nonterminal"
assert_eq "$(json_field "$OUT" repair_authorized)" "false" \
  "generation 1 without disposition does not authorize repair"
assert_eq "$(json_field "$OUT" next_generation)" "2" \
  "generation 1 without disposition names generation 2 as next"
FP_GATE_A="$(json_field "$OUT" findings.0.fingerprint)"
FP_GATE_B="$(json_field "$OUT" findings.1.fingerprint)"
GEN2_REJECT_DISPOSITION="$TEST_TMP/gen2-reject-decisions.json"
cat >"$GEN2_REJECT_DISPOSITION" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "gen2-reject-gate",
  "generation": 1,
  "findings": [
    {
      "fingerprint": "$FP_GATE_A",
      "disposition": "rejected",
      "rationale": "does not block next-slice integrity under frozen rubric"
    },
    {
      "fingerprint": "$FP_GATE_B",
      "disposition": "rejected",
      "rationale": "duplicate concern already out of scope for this slice"
    }
  ]
}
JSON
# If generation 2 dispatched reviewers, the sequence would be consumed; an empty
# attempts array proves the zero-accept gate terminated before panel dispatch.
OUT="$(run_manifest gen2-reject-gate 2 "$GEN2_REJECT_MANIFEST" \
  "$ALL_READY" "$GEN2_REJECT_DISPOSITION")"; EXIT=$?
assert_exit_code "$EXIT" "0" "generation 2 with complete rejections executes"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" \
  "post-gen1 complete zero-accept terminates conditional"
assert_eq "$(json_field "$OUT" terminal)" "true" \
  "post-gen1 complete zero-accept is terminal"
assert_eq "$(json_field "$OUT" policy_reason)" "prior_checks_unanswered" \
  "post-gen1 zero-accept with unverified rejections hands off under its v2 reason"
assert_neq "$(json_field "$OUT" policy_reason)" "depth_0_adjudication_required" \
  "complete rejections do not re-open depth-0 adjudication at generation 2"
assert_eq "$(json_field "$OUT" repair_authorized)" "false" \
  "complete rejections do not authorize repair"
assert_eq "$(json_field "$OUT" accepted_blocker_count)" "0" \
  "generation-2 zero-accept gate leaves zero accepted blockers"
assert_eq "$(json_field "$OUT" next_generation)" "null" \
  "generation-2 zero-accept does not schedule another generation"
assert_eq "$(json_length "$OUT" attempts)" "0" \
  "generation 2 short-circuits before panel dispatch when prior checks are unanswered (v2)"
assert_artifact_schema "$OUT" "generation-2 zero-accept gate artifact matches schema"

# ── verdict-bytes preservation (v2.34.33): unratified salvage carry + aggregation
# retention. Frozen rules: plan R3 §3 + g2-adjudication #0/#4 — authority surfaces
# (semantic_verdict, exit 4, verdict CONDITIONAL) byte-identical; salvage lands only
# in attempts records and the non-semantic unratified_observations field. ──
VBP_STOP="$TEST_TMP/vbp-stop.json";   printf '{"verdict":"STOP","findings":[]}'  > "$VBP_STOP"
VBP_READY="$TEST_TMP/vbp-ready.json"; printf '{"verdict":"READY","findings":[]}' > "$VBP_READY"
VBP_EMPTY="$TEST_TMP/vbp-empty.raw";  : > "$VBP_EMPTY"

vbp_sequence() {
  node -e '
const [stopF, secondF, ready, secondClass] = process.argv.slice(1);
process.stdout.write(JSON.stringify({
  architect: [
    { file: stopF, classification: "timeout" },
    { file: secondF, classification: secondClass || "timeout" },
  ],
  operations: [ready], skeptic: [ready], product: [ready],
}));' "$@"
}

# Fixtures H+J: attempt-1 salvages STOP, attempt-2 empty (no salvage) → seat summary
# carries the single distinct payload; completed seats retained in the artifact.
VBP_MANIFEST="$TEST_TMP/vbp-manifest.json"
copy_manifest vbp-carry-plan "$VBP_MANIFEST"
OUT="$(run_manifest vbp-carry 1 "$VBP_MANIFEST" "$(vbp_sequence "$VBP_STOP" "$VBP_EMPTY" "$READY")")"; EXIT=$?
assert_exit_code "$EXIT" "4" "H/J: required-seat exhaustion still exits 4"
assert_eq "$(json_field "$OUT" transport_status)" "transport_exhausted" "H/J: transport exhaustion unchanged"
assert_eq "$(json_field "$OUT" semantic_verdict)" "null" "H/J: salvage never creates a semantic verdict"
assert_eq "$(json_field "$OUT" verdict)" "CONDITIONAL" "H/J: public verdict unchanged"
assert_eq "$(json_field "$OUT" attempts.0.unratified_semantic_status)" "available" \
  "H/J: attempt-1 salvage recorded available"
assert_eq "$(json_field "$OUT" attempts.0.unratified.payload.verdict)" "STOP" \
  "H/J: attempt-1 salvaged payload is the STOP"
assert_eq "$(json_field "$OUT" attempts.1.unratified_semantic_status)" "unavailable" \
  "H/J: empty attempt-2 capture salvages nothing"
VBP_OBS="$(json_field "$OUT" unratified_observations)"
assert_eq "$(node -e 'const o=JSON.parse(process.argv[1]);console.log(o.filter(x=>x.kind==="completed_seat_review").length)' "$VBP_OBS")" "3" \
  "H: three completed seats retained in unratified_observations"
assert_eq "$(node -e 'const o=JSON.parse(process.argv[1]);const s=o.find(x=>x.kind==="salvaged_payload");console.log(s?`${s.payload.verdict}:${s.attempt}:${s.parser_status}`:"none")' "$VBP_OBS")" "STOP:1:strict" \
  "J: seat summary carries the single distinct salvage with attempt-1 provenance"
assert_artifact_schema "$OUT" "H/J: exhaustion artifact with observations matches schema"

# Fixture I: two DISTINCT valid salvages → explicit conflict, no salvaged summary.
VBP_MANIFEST_I="$TEST_TMP/vbp-manifest-i.json"
copy_manifest vbp-conflict-plan "$VBP_MANIFEST_I"
OUT="$(run_manifest vbp-conflict 1 "$VBP_MANIFEST_I" "$(vbp_sequence "$VBP_STOP" "$VBP_READY" "$READY")")"; EXIT=$?
assert_exit_code "$EXIT" "4" "I: conflict still exits 4"
VBP_OBS="$(json_field "$OUT" unratified_observations)"
assert_eq "$(node -e 'const o=JSON.parse(process.argv[1]);console.log(o.some(x=>x.kind==="salvaged_payload"))' "$VBP_OBS")" "false" \
  "I: conflicting distinct payloads never produce a seat summary"
assert_eq "$(node -e 'const o=JSON.parse(process.argv[1]);const c=o.find(x=>x.kind==="salvage_conflict");console.log(c?c.distinct_count:"none")' "$VBP_OBS")" "2" \
  "I: conflict is explicit with the distinct count"
assert_artifact_schema "$OUT" "I: conflict artifact matches schema"

# Fixture L: attempt-2 reuses attempt-1's capture locator → stale bytes never salvage
# for attempt-2 (fresh-exclusive capture rule), while attempt-1's salvage still carries.
VBP_MANIFEST_L="$TEST_TMP/vbp-manifest-l.json"
copy_manifest vbp-stale-plan "$VBP_MANIFEST_L"
OUT="$(run_manifest vbp-stale 1 "$VBP_MANIFEST_L" "$(vbp_sequence "$VBP_STOP" "$VBP_STOP" "$READY")")"; EXIT=$?
assert_exit_code "$EXIT" "4" "L: stale-capture run still exits 4"
assert_eq "$(json_field "$OUT" attempts.0.unratified_semantic_status)" "available" \
  "L: attempt-1 fresh capture salvages"
assert_eq "$(json_field "$OUT" attempts.1.unratified_semantic_status)" "unavailable" \
  "L: attempt-2 reused locator is refused despite valid bytes"
VBP_OBS="$(json_field "$OUT" unratified_observations)"
assert_eq "$(node -e 'const o=JSON.parse(process.argv[1]);const s=o.find(x=>x.kind==="salvaged_payload");console.log(s?s.attempt:"none")' "$VBP_OBS")" "1" \
  "L: carry provenance is the fresh attempt"
assert_artifact_schema "$OUT" "L: stale-capture artifact matches schema"

# Panel manifest marker: the exhausted seat row records unratified availability;
# dispatch-status --panel surfaces it (display-only).
# Runs base: the private scratch directory (TEST_TMP may sit under a refused chain on this host — the
# best-effort panel writer then only warns and the manifest never lands).
VBP_PANEL_DIR="$TMPDIR/vbp-panels"
mkdir -p "$VBP_PANEL_DIR"
VBP_MANIFEST_P="$TEST_TMP/vbp-manifest-p.json"
copy_manifest vbp-panel-plan "$VBP_MANIFEST_P"
AUTOPILOT_DISPATCH_RUNS_DIR="$VBP_PANEL_DIR" \
OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$VBP_PANEL_DIR" run_manifest vbp-panel 1 "$VBP_MANIFEST_P" "$(vbp_sequence "$VBP_STOP" "$VBP_EMPTY" "$READY")")" || true
VBP_PANEL_FILE="$(ls "$VBP_PANEL_DIR"/panel-*.manifest.json 2>/dev/null | head -1)"
assert_neq "$VBP_PANEL_FILE" "" "panel manifest was written to the overridden runs dir"
assert_eq "$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const s=m.seats.find(x=>x.seat_id==="architect");console.log(s.unratified_available)' "$VBP_PANEL_FILE")" "true" \
  "panel manifest marks the exhausted seat's salvage availability"
STATUS_OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$VBP_PANEL_DIR" node "$REPO_ROOT/scripts/dispatch-status.js" --panel "$VBP_PANEL_FILE")"
assert_contains "$STATUS_OUT" '"unratified_available":true' \
  "dispatch-status --panel surfaces the salvage marker"
assert_contains "$STATUS_OUT" '"seats_unratified":1' \
  "dispatch-status --panel counts salvage-bearing seats"

# Production-path fixture (C-complete-timeout, g2-adjudication #1): a REAL
# dispatch-author spawn whose PATH-stubbed runner flushes one complete payload then
# hangs; the author's own timeout kills it (runner exited 124 → author rc 3,
# status runner_failed WITH raw_log). Frozen truth: this classifies exit_failure —
# the salvageable production class is author-survives/runner-killed. Provenance:
# evidence/2026-08-21-verdict-bytes-preservation/fixtures/.
VBP_STUB_DIR="$TEST_TMP/vbp-stub-bin"
mkdir -p "$VBP_STUB_DIR"
cat > "$VBP_STUB_DIR/grok" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' '{"verdict":"STOP","findings":[]}'
sleep 300
STUB
chmod +x "$VBP_STUB_DIR/grok"
VBP_MANIFEST_PROD="$TEST_TMP/vbp-manifest-prod.json"
copy_manifest vbp-prod-plan "$VBP_MANIFEST_PROD"
node - "$VBP_MANIFEST_PROD" <<'NODE'
const fs = require('fs');
const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
m.seats[0].runner = 'grok';
m.seats[0].model = 'grok-fixture';
// The family follows the runner now, so architect is xai; move operations off xai to keep the vote distinct.
m.seats[0].family = 'xai';
Object.assign(m.seats[1], { runner: 'claude-native', model: 'claude-fixture', family: 'anthropic', excluded_families: [], fallbacks: [] });
fs.writeFileSync(process.argv[2], `${JSON.stringify(m, null, 2)}\n`);
NODE
VBP_PROD_SEQ="$(node -e '
const ready = process.argv[1];
process.stdout.write(JSON.stringify({ operations: [ready], skeptic: [ready], product: [ready] }));' "$READY")"
OUT="$(PATH="$VBP_STUB_DIR:$PATH" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$VBP_PROD_SEQ" \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
    --ticket vbp-prod --session-id session-prod --generation 1 \
    --manifest-file "$VBP_MANIFEST_PROD" --state-dir "$STATE_DIR" --timeout 3s)"; EXIT=$?
assert_exit_code "$EXIT" "4" "prod: killed-runner seat exhausts, exit 4 unchanged"
assert_eq "$(json_field "$OUT" attempts.0.transport_status)" "exit_failure" \
  "prod: author-survives/runner-killed classifies exit_failure (frozen truth)"
assert_eq "$(json_field "$OUT" attempts.0.unratified_semantic_status)" "available" \
  "prod: flushed payload salvages through the REAL author path"
VBP_OBS="$(json_field "$OUT" unratified_observations)"
assert_eq "$(node -e 'const o=JSON.parse(process.argv[1]);const s=o.find(x=>x.kind==="salvaged_payload");console.log(s?s.payload.verdict:"none")' "$VBP_OBS")" "STOP" \
  "prod: production-path salvage carries the STOP payload"
assert_artifact_schema "$OUT" "prod: production-path artifact matches schema"

# --- legacy CLI path applies the same-runner-dual-seat guard (<host> item 4, 2026-09-13) ---
# The resolver refuses a reviewer-class seat written into config on the implementer's
# runner. The legacy --runner/--deep-runner path built its manifest without asking, so the
# guard had two implementations and only one fired. Fixture config pins the implementer
# runner so the assertion does not depend on this host's roster.
DUAL_CFG="$TEST_TMP/dual-seat-config.md"
cp "$REPO_ROOT/.claude/review-loop-config.md" "$DUAL_CFG"
python3 - "$DUAL_CFG" <<'PY2'
import sys,re
p=sys.argv[1]; s=open(p).read()
# the repo config may or may not carry an implementer override (dated blocks come and go): drop any, then add the pins as
# a dated override block (the resolver refuses seat fields outside one)
s=re.sub(r'^- override: implementer\b.*\n?','',s,flags=re.M)
s=re.sub(r'^- implementer_(engine|effort|runner|ladder):.*\n?','',s,flags=re.M)
s=re.sub(r'^- allow_same_runner_dual_seat:.*\n?','',s,flags=re.M)
pin='''## Settings

- override: implementer | until 2099-12-31 | test fixture pin
- implementer_engine: gpt-5.6-sol
- implementer_effort: high
- implementer_runner: codex
- implementer_ladder:
- allow_same_runner_dual_seat: off

'''
s,n=re.subn(r'^## Settings\n',lambda m:pin,s,count=1,flags=re.M)
assert n==1,'no Settings section to pin the implementer in'
open(p,'w').write(s)
PY2
# Legacy chair/deep response seams (same env names the legacy-compatibility case above uses):
# the guard assertions below are about the runner refusal/warning text, not about model output —
# without a seam these cases spawn REAL runner CLIs (real claude/agy), which on this host hang
# on auth and blow the suite's wall cap. The seam answers both seats without spending a token.
DUAL_SEAM_ENV=(AUTOPILOT_PLAN_REVIEW_RESPONSE_FILE="$READY" AUTOPILOT_PLAN_REVIEW_DEEP_RESPONSE_FILE="$READY")
DUAL_OUT="$(env "${DUAL_SEAM_ENV[@]}" REVIEW_LOOP_CONFIG_OVERRIDE="$DUAL_CFG" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  node "$SCRIPT" --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
  --ticket dual-1 --session-id s-dual --generation 1 --state-dir "$STATE_DIR" \
  --runner cc-shim --model MiniMax-M3 --effort high --timeout 5s \
  --deep-runner codex --deep-model gpt-5.5 --deep-effort high 2>&1)"; DUAL_RC=$?
assert_neq "0" "$DUAL_RC" "legacy CLI: --deep-runner on the implementer's runner is refused"
assert_contains "$DUAL_OUT" "runs on the implementer's own runner 'codex'" "legacy CLI: refusal names the runner"
assert_contains "$DUAL_OUT" "same rule resolve-review-loop.sh applies" "legacy CLI: refusal says it is the resolver's rule"
DUAL_OUT2="$(env "${DUAL_SEAM_ENV[@]}" REVIEW_LOOP_CONFIG_OVERRIDE="$DUAL_CFG" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  node "$SCRIPT" --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
  --ticket dual-2 --session-id s-dual2 --generation 1 --state-dir "$STATE_DIR" \
  --runner cc-shim --model MiniMax-M3 --effort high --timeout 5s \
  --deep-runner agy --deep-model gemini-3.8-flash-medium --deep-effort high 2>&1)"
assert_not_contains "$DUAL_OUT2" "implementer's own runner" "legacy CLI: a different runner is not refused by the guard"
# the pin above writes the key off (the roster template sets it on); flip it for the lift cases
# (DUAL_OUT3 below is the negative control: with the key on, the refusal must disappear)
sed -i 's/^- allow_same_runner_dual_seat: off$/- allow_same_runner_dual_seat: on/' "$DUAL_CFG"
DUAL_OUT3="$(env "${DUAL_SEAM_ENV[@]}" REVIEW_LOOP_CONFIG_OVERRIDE="$DUAL_CFG" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  node "$SCRIPT" --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
  --ticket dual-3 --session-id s-dual3 --generation 1 --state-dir "$STATE_DIR" \
  --runner cc-shim --model MiniMax-M3 --effort high --timeout 5s \
  --deep-runner codex --deep-model gpt-5.5 --deep-effort high 2>&1)"
assert_not_contains "$DUAL_OUT3" "implementer's own runner 'codex':" "legacy CLI: allow_same_runner_dual_seat: on lifts the refusal"
assert_contains "$DUAL_OUT3" "allow_same_runner_dual_seat is ON" "legacy CLI: …but says so"

# --- plan_unregistered refusal (shares docs/projects/INDEX.md registry with
#     scripts/check-plan-graduation.js's own plan_unregistered gate) ---
REG_REPO="$TEST_TMP/reg-repo"
# the fixture is a scratch repo, NOT this project: plans and the projects index sit under the docs/ convention (fixture_path), whatever the live registry says
REG_PLANS="$(fixture_path plans_dir)"; REG_INDEX="$(fixture_path projects_index)"
mkdir -p "$REG_REPO/$REG_PLANS" "$REG_REPO/$(dirname "$REG_INDEX")"
git -C "$REG_REPO" init -q
REG_PLAN="$REG_REPO/$REG_PLANS/2026-01-01-widget.md"
printf '%s\n' '# Plan' 'Build the next vertical slice.' >"$REG_PLAN"

# No docs/projects/INDEX.md at all -> auto-allowed, no refusal.
# Legacy seat path (--runner/--model without --manifest-file) builds a chair seat; without a
# response seam these cases dispatch the REAL runner CLI (auth hang on this host). The seam
# answers the seat; the assertions stay about the registration refusal text. Same fix shape as
# the DUAL section below.
REG_CHAIR_SEAM=(AUTOPILOT_PLAN_REVIEW_RESPONSE_FILE="$READY")
NOIDX_OUT="$(env "${REG_CHAIR_SEAM[@]}" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 node "$SCRIPT" --repo-root "$REG_REPO" \
  --plan-file "$REG_PLAN" --rubric-file "$RUBRIC_FILE" --ticket reg-noidx --session-id s-reg-noidx \
  --generation 1 --state-dir "$STATE_DIR" --runner cc-shim --model MiniMax-M3 --effort high --timeout 5s 2>&1)"
assert_not_contains "$NOIDX_OUT" "plan_unregistered" \
  "no docs/projects/INDEX.md at all auto-allows (no plan_unregistered refusal)"

cat >"$REG_REPO/$REG_INDEX" <<'MD'
# Index

## 進行中 (In Progress)

| Date | Project | Version | Merge | Plan |
|------|---------|---------|-------|------|

## 已完成 (Completed)

| Date | Project | Version | Merge | Plan |
|------|---------|---------|-------|------|
MD

# INDEX.md exists, plan has no row at all -> refused, exit 2, row-to-paste in the message.
UNREG_OUT="$(AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 node "$SCRIPT" --repo-root "$REG_REPO" \
  --plan-file "$REG_PLAN" --rubric-file "$RUBRIC_FILE" --ticket reg-unreg --session-id s-reg-unreg \
  --generation 1 --state-dir "$STATE_DIR" --runner cc-shim --model MiniMax-M3 --effort high 2>&1)"; UNREG_RC=$?
assert_eq "$UNREG_RC" "2" "an unregistered plan under docs/plans/ is refused (exit 2)"
assert_contains "$UNREG_OUT" "plan_unregistered" "the refusal names plan_unregistered"
assert_contains "$UNREG_OUT" "| 2026-01-01 |" "the refusal shows the exact row to paste"

# --allow-unregistered lifts the refusal even with INDEX.md present and no row.
ALLOW_OUT="$(env "${REG_CHAIR_SEAM[@]}" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 node "$SCRIPT" --repo-root "$REG_REPO" \
  --plan-file "$REG_PLAN" --rubric-file "$RUBRIC_FILE" --ticket reg-allow --session-id s-reg-allow \
  --generation 1 --state-dir "$STATE_DIR" --runner cc-shim --model MiniMax-M3 --effort high --timeout 5s \
  --allow-unregistered 2>&1)"
assert_not_contains "$ALLOW_OUT" "plan_unregistered" "--allow-unregistered lifts the refusal"

# An active-registered plan passes without the flag.
python3 - "$REG_REPO/$REG_INDEX" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-01-01 | [widget](../plans/2026-01-01-widget.md) | active | — | [plan](../plans/2026-01-01-widget.md) |\n"
)
open(p, "w").write(s)
PY
REG_OUT="$(env "${REG_CHAIR_SEAM[@]}" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 node "$SCRIPT" --repo-root "$REG_REPO" \
  --plan-file "$REG_PLAN" --rubric-file "$RUBRIC_FILE" --ticket reg-ok --session-id s-reg-ok \
  --generation 1 --state-dir "$STATE_DIR" --runner cc-shim --model MiniMax-M3 --effort high --timeout 5s 2>&1)"
assert_not_contains "$REG_OUT" "plan_unregistered" "a plan with an active INDEX row is never refused"

# --- payload-scaled seat timeout, --timeout usage, and --rubric-file from --repo-root (2026-11-12) ---
TIMEOUT_UNIT="$(node - "$REPO_ROOT" <<'NODE'
const fs = require('fs');
const path = require('path');
const root = process.argv[2];
const mod = require(path.join(root, 'scripts/lib/plan-review-timeout.js'));
const { effortSeatTimeoutSeconds, EFFORT_DEFAULT_SECONDS } = mod;
const checks = [
  ['exports', Object.keys(mod).sort().join(','), 'EFFORT_DEFAULT_SECONDS,effortSeatTimeoutSeconds'],
  ['defaults', `${EFFORT_DEFAULT_SECONDS.max}:${EFFORT_DEFAULT_SECONDS.xhigh}:${EFFORT_DEFAULT_SECONDS.high}:${EFFORT_DEFAULT_SECONDS.default}`, '1200:1200:600:1200'],
  ['high_omitted', String(effortSeatTimeoutSeconds('high', null)), '600'],
  ['high_0', String(effortSeatTimeoutSeconds('high', null, 0)), '600'],
  ['max_0', String(effortSeatTimeoutSeconds('max', null, 0)), '1200'],
  ['low_0', String(effortSeatTimeoutSeconds('low', null, 0)), '300'],
  ['high_32k', String(effortSeatTimeoutSeconds('high', null, 32768)), '1200'],
  ['max_32k', String(effortSeatTimeoutSeconds('max', null, 32768)), '2400'],
  ['low_32k', String(effortSeatTimeoutSeconds('low', null, 32768)), '600'],
  ['high_64k', String(effortSeatTimeoutSeconds('high', null, 65536)), '1800'],
  ['max_64k', String(effortSeatTimeoutSeconds('max', null, 65536)), '3600'],
  ['low_64k', String(effortSeatTimeoutSeconds('low', null, 65536)), '900'],
  ['explicit_wins', String(effortSeatTimeoutSeconds('high', 120, 65536)), '120'],
  ['mirror_timeout', String(
    fs.readFileSync(path.join(root, 'scripts/lib/plan-review-timeout.js'))
      .equals(fs.readFileSync(path.join(root, 'platforms/codex/plugin/scripts/lib/plan-review-timeout.js'))),
  ), 'true'],
  ['mirror_dispatch', String(
    fs.readFileSync(path.join(root, 'scripts/dispatch-plan-review.js'))
      .equals(fs.readFileSync(path.join(root, 'platforms/codex/plugin/scripts/dispatch-plan-review.js'))),
  ), 'true'],
];
const bad = checks.filter(([, got, want]) => got !== want);
if (bad.length > 0) {
  process.stderr.write(`${JSON.stringify(bad)}\n`);
  process.exit(1);
}
process.stdout.write('ok');
NODE
)"; EXIT=$?
assert_exit_code "$EXIT" "0" "plan-review-timeout scales 0B / 32KiB / 64KiB payloads and preserves explicit timeout + codex mirrors"
assert_eq "$TIMEOUT_UNIT" "ok" "plan-review-timeout unit checks all pass"

HELP_OUT="$(node "$SCRIPT" --help 2>&1)"; HELP_RC=$?
assert_exit_code "$HELP_RC" "0" "dispatch-plan-review --help exits 0"
assert_contains "$HELP_OUT" "--timeout <Ns|Nm>" "usage lists --timeout <Ns|Nm>"
assert_contains "$HELP_OUT" "effort tier scaled by payload size" \
  "usage documents effort-tier timeout scaled by payload size"

SCALE_REPO="$TEST_TMP/scale-repo"
mkdir -p "$SCALE_REPO/src" "$SCALE_REPO/nested"
git -C "$SCALE_REPO" init -q
node - "$SCALE_REPO" "$MANIFEST" "$TEST_TMP" <<'NODE'
const fs = require('fs');
const path = require('path');
const [repo, manifestPath, tmp] = process.argv.slice(2);
const rubric = '# Rubric\n- R1: readiness\n'; // 25 bytes
const ctxHeader = 'const ready = true;\n';
const ctx = ctxHeader + '//'.padEnd(4096 - Buffer.byteLength(ctxHeader) - 1, 'x') + '\n'; // 4096 bytes
if (Buffer.byteLength(rubric) !== 25 || Buffer.byteLength(ctx) !== 4096) process.exit(2);
fs.writeFileSync(path.join(repo, 'rubric.md'), rubric);
fs.writeFileSync(path.join(repo, 'src/ctx.js'), ctx);
const makePlan = (totalBytes) => {
  const need = totalBytes - 25 - 4096;
  const head = '# Plan\n';
  const body = head + 'p'.repeat(need - Buffer.byteLength(head) - 1) + '\n';
  if (Buffer.byteLength(body) !== need) process.exit(2);
  return body;
};
fs.writeFileSync(path.join(repo, 'plan-32k.md'), makePlan(32768));
fs.writeFileSync(path.join(repo, 'plan-64k.md'), makePlan(65536));
fs.writeFileSync(path.join(repo, 'plan-small.md'), '# Plan\nVerify relative rubric resolution.\n');

const base = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const writeSingle = (id, outName) => {
  const m = {
    ...base,
    logical_plan_id: id,
    minimum_distinct_families: 1,
    seats: [{ ...base.seats[0], effort: 'high', fallbacks: [] }],
  };
  fs.writeFileSync(path.join(tmp, outName), `${JSON.stringify(m, null, 2)}\n`);
};
writeSingle('scale-32k-plan', 'scale-32k-manifest.json');
writeSingle('scale-64k-plan', 'scale-64k-manifest.json');
writeSingle('scale-cap-plan', 'scale-cap-manifest.json');
writeSingle('scale-explicit-low-plan', 'scale-explicit-low-manifest.json');
writeSingle('scale-explicit-eq-plan', 'scale-explicit-eq-manifest.json');
writeSingle('rubric-rel-plan', 'rubric-rel-manifest.json');
writeSingle('rubric-twin-plan', 'rubric-twin-manifest.json');
writeSingle('rubric-outside-plan', 'rubric-outside-manifest.json');
writeSingle('rubric-abs-plan', 'rubric-abs-manifest.json');
NODE
assert_exit_code "$?" "0" "scale/rubric fixture files constructed with exact byte counts"

run_scale_probe() {
  local ticket="$1" plan_arg="$2" rubric_arg="$3" manifest_file="$4" stderr_file="$5"
  shift 5
  PLAN_REVIEW_PROBE_AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh" \
  PLAN_REVIEW_PROBE_LOG="$AUTHOR_PROBE_LOG" \
  PLAN_REVIEW_PROBE_RAW="$AUTHOR_PROBE_RAW" \
  PLAN_REVIEW_PROBE_RESPONSE="$READY" \
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$AUTHOR_PROBE_PRELOAD" \
    node "$SCRIPT" \
      --repo-root "$SCALE_REPO" --plan-file "$plan_arg" --rubric-file "$rubric_arg" \
      --ticket "$ticket" --session-id "$ticket" --generation 1 \
      --manifest-file "$manifest_file" --state-dir "$TEST_TMP/scale-state" "$@" 2>"$stderr_file"
}

# 32 KiB total payload (plan + rubric + context = 32768 bytes) on effort=high (600s) -> 1200s.
rm -f "$AUTHOR_PROBE_LOG"
SCALE_ERR="$TEST_TMP/scale-32k.err"
OUT="$(run_scale_probe scale-32k plan-32k.md rubric.md "$TEST_TMP/scale-32k-manifest.json" "$SCALE_ERR" \
  --context-file src/ctx.js)"; EXIT=$?
assert_exit_code "$EXIT" "0" "32 KiB payload review succeeds"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_eq "$(json_field "$AUTHOR_RECORD" timeout)" "1200s" \
  "32 KiB payload (plan + rubric + context) scales high-effort seat timeout from 600s to 1200s"
assert_not_contains "$(cat "$SCALE_ERR")" "below the payload-scaled default" \
  "omitted --timeout emits no low-timeout warning"

# 64 KiB total payload (plan + rubric + context = 65536 bytes) on effort=high (600s) -> 1800s.
rm -f "$AUTHOR_PROBE_LOG"
SCALE_ERR="$TEST_TMP/scale-64k.err"
OUT="$(run_scale_probe scale-64k plan-64k.md rubric.md "$TEST_TMP/scale-64k-manifest.json" "$SCALE_ERR" \
  --context-file src/ctx.js)"; EXIT=$?
assert_exit_code "$EXIT" "0" "64 KiB payload review succeeds"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_eq "$(json_field "$AUTHOR_RECORD" timeout)" "1800s" \
  "64 KiB payload (plan + rubric + context) scales high-effort seat timeout from 600s to 1800s"

# Wall-clock cap still bounds the payload-scaled default.
rm -f "$AUTHOR_PROBE_LOG"
SCALE_ERR="$TEST_TMP/scale-cap.err"
OUT="$(run_scale_probe scale-cap plan-32k.md rubric.md "$TEST_TMP/scale-cap-manifest.json" "$SCALE_ERR" \
  --context-file src/ctx.js --max-wall-seconds 900)"; EXIT=$?
assert_exit_code "$EXIT" "0" "wall-capped scaled payload review succeeds"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
CAP_OK="$(node -e '
const raw = process.argv[1];
const m = /^(\d+)s$/.exec(raw);
const secs = m ? Number(m[1]) : -1;
process.stdout.write(secs >= 895 && secs <= 900 ? "capped" : `bad:${raw}`);
' "$(json_field "$AUTHOR_RECORD" timeout)")"
assert_eq "$CAP_OK" "capped" "payload-scaled default is still capped by remaining wall-clock budget"

# Explicit --timeout below scaled default keeps explicit value and prints one stderr warning.
rm -f "$AUTHOR_PROBE_LOG"
SCALE_ERR="$TEST_TMP/scale-explicit-low.err"
OUT="$(run_scale_probe scale-explicit-low plan-32k.md rubric.md "$TEST_TMP/scale-explicit-low-manifest.json" "$SCALE_ERR" \
  --context-file src/ctx.js --timeout 120s)"; EXIT=$?
assert_exit_code "$EXIT" "0" "explicit --timeout below scaled default still executes"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_eq "$(json_field "$AUTHOR_RECORD" timeout)" "120s" \
  "explicit --timeout is kept unchanged when below payload-scaled default"
assert_contains "$(cat "$SCALE_ERR")" \
  "dispatch-plan-review: warning: --timeout 120s is below the payload-scaled default 1200s for effort high (32768 bytes)" \
  "explicit --timeout below scaled default prints the exact stderr warning"

# Explicit --timeout at or above scaled default prints no warning.
rm -f "$AUTHOR_PROBE_LOG"
SCALE_ERR="$TEST_TMP/scale-explicit-eq.err"
OUT="$(run_scale_probe scale-explicit-eq plan-32k.md rubric.md "$TEST_TMP/scale-explicit-eq-manifest.json" "$SCALE_ERR" \
  --context-file src/ctx.js --timeout 1200s)"; EXIT=$?
assert_exit_code "$EXIT" "0" "explicit --timeout equal to scaled default succeeds"
assert_not_contains "$(cat "$SCALE_ERR")" "below the payload-scaled default" \
  "explicit --timeout equal to scaled default prints no warning"

# Relative --rubric-file resolves against --repo-root while cwd is elsewhere.
ELSEWHERE_CWD="$TEST_TMP/elsewhere-cwd"
mkdir -p "$ELSEWHERE_CWD/nested"
printf '%s\n' '# Repo Rubric' '- R1: repo-root-criterion' '- R2: repo-root-integrity' \
  >"$SCALE_REPO/nested/rubric.md"
EXPECTED_REPO_RUBRIC_SHA="$(node -e '
const crypto = require("crypto"), fs = require("fs");
process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$SCALE_REPO/nested/rubric.md")"

rm -f "$AUTHOR_PROBE_LOG"
RUBRIC_REL_ERR="$TEST_TMP/rubric-rel.err"
OUT="$(
  cd "$ELSEWHERE_CWD" && run_scale_probe rubric-rel plan-small.md nested/rubric.md \
    "$TEST_TMP/rubric-rel-manifest.json" "$RUBRIC_REL_ERR"
)"; EXIT=$?
assert_exit_code "$EXIT" "0" "relative --rubric-file resolves from --repo-root when cwd is elsewhere"
assert_eq "$(json_field "$OUT" rubric_sha256)" "$EXPECTED_REPO_RUBRIC_SHA" \
  "artifact binds the --repo-root rubric sha256"
AUTHOR_RECORD="$(tail -n 1 "$AUTHOR_PROBE_LOG")"
assert_contains "$(json_field "$AUTHOR_RECORD" prompt_text)" "- R1: repo-root-criterion" \
  "seat prompt receives the --repo-root rubric content"

# Cwd-twin warning for relative --rubric-file when cwd holds different bytes.
printf '%s\n' '# Stale CWD Rubric' '- R1: stale-cwd-copy' >"$ELSEWHERE_CWD/nested/rubric.md"
rm -f "$AUTHOR_PROBE_LOG"
RUBRIC_TWIN_ERR="$TEST_TMP/rubric-twin.err"
OUT="$(
  cd "$ELSEWHERE_CWD" && run_scale_probe rubric-twin plan-small.md nested/rubric.md \
    "$TEST_TMP/rubric-twin-manifest.json" "$RUBRIC_TWIN_ERR"
)"; EXIT=$?
assert_exit_code "$EXIT" "0" "relative --rubric-file with differing cwd twin still reviews --repo-root copy"
assert_eq "$(json_field "$OUT" rubric_sha256)" "$EXPECTED_REPO_RUBRIC_SHA" \
  "cwd twin never overrides --repo-root rubric bytes"
assert_contains "$(cat "$RUBRIC_TWIN_ERR")" \
  "dispatch-plan-review: warning: nested/rubric.md also exists under the cwd with different content; reviewing the --repo-root copy" \
  "differing cwd twin for relative --rubric-file prints warning"

# Containment: relative --rubric-file escaping --repo-root is refused; explicit absolute path is allowed.
OUTSIDE_RUBRIC="$TEST_TMP/outside-rubric.md"
printf '%s\n' '# Outside Rubric' '- R1: explicit-absolute-allowed' >"$OUTSIDE_RUBRIC"
rm -f "$AUTHOR_PROBE_LOG"
RUBRIC_OUT_ERR="$TEST_TMP/rubric-outside.err"
OUT="$(
  cd "$ELSEWHERE_CWD" && run_scale_probe rubric-outside plan-small.md ../outside-rubric.md \
    "$TEST_TMP/rubric-outside-manifest.json" "$RUBRIC_OUT_ERR"
)"; EXIT=$?
assert_exit_code "$EXIT" "2" "relative --rubric-file outside --repo-root is refused"
assert_contains "$(cat "$RUBRIC_OUT_ERR")" "--rubric-file must be inside --repo-root:" \
  "relative --rubric-file containment refusal names --rubric-file"
assert_file_absent "$AUTHOR_PROBE_LOG" "refused relative --rubric-file dispatches no seat"

RUBRIC_ABS_ERR="$TEST_TMP/rubric-abs.err"
OUT="$(
  cd "$ELSEWHERE_CWD" && run_scale_probe rubric-abs plan-small.md "$OUTSIDE_RUBRIC" \
    "$TEST_TMP/rubric-abs-manifest.json" "$RUBRIC_ABS_ERR"
)"; EXIT=$?
assert_exit_code "$EXIT" "0" "explicit absolute --rubric-file outside --repo-root remains allowed"

# --- Locator and absolute-path redaction (01M7K1NC) ---
# Unit check: redactLocators does not mutate the in-memory envelope, so readBoundRaw keeps reading raw bytes.
LOCATOR_UNIT_DIR="$TEST_TMP/locator-unit"
mkdir -p "$LOCATOR_UNIT_DIR"
LOCATOR_RAW_FILE="$LOCATOR_UNIT_DIR/stdout.raw"
printf '%s\n' '{"verdict":"READY","findings":[]}' >"$LOCATOR_RAW_FILE"
node - "$REPO_ROOT" "$LOCATOR_RAW_FILE" <<'NODE'
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const normalize = require(path.join(process.argv[2], 'scripts/lib/plan-review-normalize'));
const { createRunnerTransportEnvelope } = require(path.join(process.argv[2], 'src/transport/runner-envelope'));

const fictionalHome = path.posix.join('/', 'home', 'alice');
const fictionalTmp = `${fictionalHome}/my-tmp`;
const fictionalRuntime = path.posix.join('/', 'run', 'user', '1000');
const fictionalRawPath = `${fictionalTmp}/locator-unit/stdout.raw`;
const unitOpts = {
  tmpDirs: [path.posix.join('/', 'tmp'), fictionalTmp],
  runtimeDirs: [fictionalRuntime],
  homeDirs: [fictionalHome],
};

const rawPath = process.argv[3];
const rawBytes = fs.readFileSync(rawPath);
const rawDigest = crypto.createHash('sha256').update(rawBytes).digest('hex');

const boundEnvelope = createRunnerTransportEnvelope({
  runner: 'codex',
  model: 'gpt-fixture',
  operation: 'plan-review',
  argv: ['codex', '--prompt-file', `${fictionalTmp}/prompt.txt`],
  cwd: fictionalHome,
  child: { status: 0, signal: null, error: null, stdout: rawBytes, stderr: '' },
  privateRawReference: {
    kind: 'private-file',
    locator: rawPath,
    digest: rawDigest,
  },
});
normalize.redactLocators({ transport_envelope: boundEnvelope }, unitOpts);
assert.strictEqual(boundEnvelope.private_raw_reference.locator, rawPath);
assert.strictEqual(normalize.readBoundRaw(boundEnvelope).toString('utf8'), rawBytes.toString('utf8'));

const fictionalEnvelope = createRunnerTransportEnvelope({
  runner: 'codex',
  model: 'gpt-fixture',
  operation: 'plan-review',
  argv: ['codex', '--prompt-file', `${fictionalTmp}/prompt.txt`],
  cwd: fictionalHome,
  child: { status: 0, signal: null, error: null, stdout: rawBytes, stderr: '' },
  privateRawReference: {
    kind: 'private-file',
    locator: fictionalRawPath,
    digest: rawDigest,
  },
});

const redacted = normalize.redactLocators({
  transport_envelope: fictionalEnvelope,
  error: `failed reading ${fictionalRawPath} under ${fictionalHome}/work`,
  nested: ['/var/tmp/keep', `${fictionalHome}2/keep`],
}, unitOpts);

// In-memory envelope stays unmutated even when the redacted copy rewrites its locator.
assert.strictEqual(fictionalEnvelope.private_raw_reference.locator, fictionalRawPath);

// Redacted copy carries placeholders instead of temp, runtime, or home prefixes.
assert.strictEqual(redacted.transport_envelope.private_raw_reference.locator, '<tmp>/locator-unit/stdout.raw');
assert.strictEqual(redacted.error, 'failed reading <tmp>/locator-unit/stdout.raw under ~/work');
assert.deepStrictEqual(redacted.nested, ['/var/tmp/keep', `${fictionalHome}2/keep`]);

const runtimeRedacted = normalize.redactLocatorString(`${fictionalRuntime}/socket and /tmp/dispatch-author-x/stdout.raw`, {
  tmpDirs: [path.posix.join('/', 'tmp')],
  runtimeDirs: [fictionalRuntime],
  homeDirs: [fictionalHome],
});
assert.strictEqual(runtimeRedacted, '<runtime>/socket and <tmp>/dispatch-author-x/stdout.raw');

// Longest prefix wins when TMPDIR is nested under HOME.
const nestedTmpRedacted = normalize.redactLocatorString(`${fictionalTmp}/dispatch-author-AbC/stdout.raw`, {
  tmpDirs: [fictionalTmp],
  runtimeDirs: [],
  homeDirs: [fictionalHome],
});
assert.strictEqual(nestedTmpRedacted, '<tmp>/dispatch-author-AbC/stdout.raw');

// Path-boundary regression: punctuation (including comma, colon, semicolon, plus),
// Unicode, and alphanumeric suffixes must not redact, while "/", end-of-string,
// whitespace, quotes, and closing brackets still redact.
const boundaryOpts = {
  tmpDirs: [path.posix.join('/', 'tmp')],
  runtimeDirs: [],
  homeDirs: [],
};
for (const unchanged of [
  '/tmp+cache/report.json',
  '/tmp,cache/report.json',
  '/tmp:cache/x',
  '/tmp;x',
  '/tmp,',
  '/tmp:',
  '/tmp資料/x',
  '/tmpfoo/x',
  '/資料/tmp/x',
  '/foo+/tmp/x',
]) {
  assert.strictEqual(normalize.redactLocatorString(unchanged, boundaryOpts), unchanged);
}
assert.strictEqual(normalize.redactLocatorString('/tmp/x', boundaryOpts), '<tmp>/x');
assert.strictEqual(normalize.redactLocatorString('/tmp/x,y', boundaryOpts), '<tmp>/x,y');
assert.strictEqual(normalize.redactLocatorString('/tmp', boundaryOpts), '<tmp>');
assert.strictEqual(normalize.redactLocatorString('"/tmp"', boundaryOpts), '"<tmp>"');
assert.strictEqual(normalize.redactLocatorString('(/tmp)', boundaryOpts), '(<tmp>)');
assert.strictEqual(normalize.redactLocatorString('/tmp x', boundaryOpts), '<tmp> x');
assert.deepStrictEqual(
  normalize.redactLocators({ dir: '/tmp', sibling: '/tmp+cache/report.json' }, boundaryOpts),
  { dir: '<tmp>', sibling: '/tmp+cache/report.json' },
);
NODE
assert_exit_code "$?" "0" "redactLocators unit checks and in-memory readBoundRaw contract pass"

# End-to-end sentinel setup: place the sentinel raw file inside a dispatch-author-* subdir of TEST_TMP
# and invoke dispatch-plan-review with TMPDIR="$TEST_TMP" so redaction covers all TEST_TMP paths on any host.
LOCATOR_SENTINEL_DIR="$TEST_TMP/dispatch-author-sentinel-AbC123"
mkdir -p "$LOCATOR_SENTINEL_DIR"
LOCATOR_SENTINEL_RAW="$LOCATOR_SENTINEL_DIR/stdout.raw"
cp "$READY" "$LOCATOR_SENTINEL_RAW"
LOCATOR_ALL_READY="$(sequence \
  "architect=$LOCATOR_SENTINEL_RAW" "operations=$LOCATOR_SENTINEL_RAW" \
  "skeptic=$LOCATOR_SENTINEL_RAW" "product=$LOCATOR_SENTINEL_RAW")"
LOCATOR_MANIFEST="$TEST_TMP/locator-manifest.json"
copy_manifest "locator-redaction-plan" "$LOCATOR_MANIFEST"

check_no_abs_leak() {
  local json_file="$1"
  node - "$json_file" "$TMPDIR" "$TEST_TMP" "$HOME" "${XDG_RUNTIME_DIR:-}" <<'NODE'
const fs = require('fs');
const raw = fs.readFileSync(process.argv[2], 'utf8');
const needles = [process.argv[3], process.argv[4], process.argv[5], process.argv[6], '/tmp/'].filter(Boolean);
for (const needle of needles) {
  if (raw.includes(needle)) {
    process.stderr.write(`FOUND LEAK (${needle}) in ${process.argv[2]}\n`);
    process.exit(1);
  }
}
NODE
}

# Negative control: on pre-fix unredacted code (redactLocators turned into a no-op), the leak check goes RED.
LOCATOR_MUTANT_ROOT="$TEST_TMP/locator-mutant-root"
mkdir -p "$LOCATOR_MUTANT_ROOT"
cp -R "$REPO_ROOT/scripts" "$LOCATOR_MUTANT_ROOT/scripts"
ln -s "$REPO_ROOT/src" "$LOCATOR_MUTANT_ROOT/src"
ln -s "$REPO_ROOT/hooks" "$LOCATOR_MUTANT_ROOT/hooks"
ln -s "$REPO_ROOT/schemas" "$LOCATOR_MUTANT_ROOT/schemas"
node - "$LOCATOR_MUTANT_ROOT/scripts/lib/plan-review-normalize.js" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const src = fs.readFileSync(file, 'utf8');
const patched = src.replace('return walk(value);', 'return value;');
if (patched === src) throw new Error('negative control patch did not match');
fs.writeFileSync(file, patched);
NODE
LOCATOR_MUTANT_G1="$TEST_TMP/locator-mutant.g1.json"
TMPDIR="$TEST_TMP" \
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$LOCATOR_ALL_READY" \
  node "$LOCATOR_MUTANT_ROOT/scripts/dispatch-plan-review.js" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$OUTSIDE_RUBRIC" \
    --ticket "locator-mutant-1" --session-id "locator-mutant-s1" --generation 1 \
    --manifest-file "$LOCATOR_MANIFEST" --state-dir "$TEST_TMP/locator-mutant-state" \
  >"$LOCATOR_MUTANT_G1"; EXIT=$?
assert_exit_code "$EXIT" "0" "negative-control mutant run finishes"
check_no_abs_leak "$LOCATOR_MUTANT_G1" >/dev/null 2>&1; MUTANT_LEAK_EXIT=$?
assert_exit_code "$MUTANT_LEAK_EXIT" "1" "negative control: pre-fix unredacted artifact fails leak check"

# Positive test: real dispatch-plan-review redacts stdout artifact and every persisted JSON in state-dir.
LOCATOR_STATE="$TEST_TMP/locator-state"
LOCATOR_G1="$TEST_TMP/locator.g1-artifact.json"
TMPDIR="$TEST_TMP" \
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$LOCATOR_ALL_READY" \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$OUTSIDE_RUBRIC" \
    --ticket "locator-redaction-1" --session-id "locator-session-1" --generation 1 \
    --manifest-file "$LOCATOR_MANIFEST" --state-dir "$LOCATOR_STATE" \
  >"$LOCATOR_G1"; EXIT=$?
assert_exit_code "$EXIT" "0" "sentinel plan-review g1 succeeds with redaction enabled"
assert_artifact_schema "$(cat "$LOCATOR_G1")" "redacted g1 artifact satisfies schema"

check_no_abs_leak "$LOCATOR_G1"
assert_exit_code "$?" "0" "persisted g1 artifact contains no TMPDIR, TEST_TMP, /tmp/, HOME, or XDG_RUNTIME_DIR paths"

G1_LOCATOR="$(node -e '
const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
process.stdout.write(a.attempts[0].transport_envelope.private_raw_reference.locator);
' "$LOCATOR_G1")"
assert_eq "$G1_LOCATOR" "<tmp>/dispatch-author-sentinel-AbC123/stdout.raw" \
  "g1 artifact locator starts with <tmp>/ placeholder"

LOCATOR_SESSION_KEY="$(json_field "$(cat "$LOCATOR_G1")" session_key)"
check_no_abs_leak "$LOCATOR_STATE/$LOCATOR_SESSION_KEY/generation-01.json"
assert_exit_code "$?" "0" "state generation-01.json contains no raw temp or home paths"
check_no_abs_leak "$LOCATOR_STATE/$LOCATOR_SESSION_KEY/rubric-seal.json"
assert_exit_code "$?" "0" "state rubric-seal.json redacts spec_path"
check_no_abs_leak "$LOCATOR_STATE/$LOCATOR_SESSION_KEY/manifest-seal.json"
assert_exit_code "$?" "0" "state manifest-seal.json redacts spec_path"

node - "$LOCATOR_STATE/$LOCATOR_SESSION_KEY/state.json" "$TMPDIR" "$TEST_TMP" "$HOME" <<'NODE'
const assert = require('assert');
const fs = require('fs');
const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const needles = [process.argv[3], process.argv[4], process.argv[5], '/tmp/'].filter(Boolean);
const joined = JSON.stringify({ artifacts: state.artifacts, claims: state.claims });
for (const n of needles) {
  assert(!joined.includes(n), `state.json leaked ${n}: ${joined}`);
}
assert(Array.isArray(state.artifacts) && state.artifacts.length === 1);
assert(!state.artifacts[0].startsWith('/'), `expected redacted artifact path, got ${state.artifacts[0]}`);
NODE
assert_exit_code "$?" "0" "state.json redacts artifacts and claims paths without breaking repo_identity"

# Mode B receipt validation and generation-2 resume keep working on redacted persisted artifacts.
LOCATOR_DISP="$TEST_TMP/locator-mode-b-disp.json"
node - "$LOCATOR_G1" "$LOCATOR_DISP" <<'NODE'
const fs = require('fs');
const art = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.writeFileSync(process.argv[3], `${JSON.stringify({
  schema_version: 1,
  logical_plan_id: art.logical_plan_id,
  generation: art.generation,
  findings: [],
}, null, 2)}\n`);
NODE
node "$REPO_ROOT/scripts/check-phase-review-receipt.js" \
  --plan-artifact "$LOCATOR_G1" \
  --dispositions "$LOCATOR_DISP" \
  --plan "$PLAN_FILE" \
  --rubric "$OUTSIDE_RUBRIC" \
  --repo-root "$PLAN_REPO"
assert_exit_code "$?" "0" "Mode B check-phase-review-receipt accepts redacted g1 artifact"

# Generation 1 blocker -> Generation 2 resume verifies redacted generation-01.json + seals do not break resume.
LOCATOR_RESUME_MANIFEST="$TEST_TMP/locator-resume-manifest.json"
copy_manifest "locator-resume-plan" "$LOCATOR_RESUME_MANIFEST"
LOCATOR_BLOCKER_SEQ="$(sequence \
  "architect=$BLOCKER" "operations=$READY" "skeptic=$READY" "product=$READY")"
LOCATOR_RESUME_G1="$TEST_TMP/locator-resume.g1.json"
TMPDIR="$TEST_TMP" \
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$LOCATOR_BLOCKER_SEQ" \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$OUTSIDE_RUBRIC" \
    --ticket "locator-resume-1" --session-id "locator-resume-s1" --generation 1 \
    --manifest-file "$LOCATOR_RESUME_MANIFEST" --state-dir "$LOCATOR_STATE" \
  >"$LOCATOR_RESUME_G1"; EXIT=$?
assert_exit_code "$EXIT" "0" "blocker generation-1 run succeeds for resume check"
LOCATOR_RESUME_DISP="$TEST_TMP/locator-resume-disp.json"
node - "$LOCATOR_RESUME_G1" "$LOCATOR_RESUME_DISP" <<'NODE'
const fs = require('fs');
const g1 = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const findings = g1.findings
  .filter((f) => f.candidate_blocker)
  .map((f) => ({ fingerprint: f.fingerprint, disposition: 'accepted_blocker', rationale: 'fix in g2' }));
fs.writeFileSync(process.argv[3], `${JSON.stringify({
  schema_version: 1,
  logical_plan_id: g1.logical_plan_id,
  generation: 1,
  findings,
}, null, 2)}\n`);
NODE
LOCATOR_RESUME_G2="$TEST_TMP/locator-resume.g2.json"
TMPDIR="$TEST_TMP" \
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$LOCATOR_ALL_READY" \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$OUTSIDE_RUBRIC" \
    --ticket "locator-resume-1" --session-id "locator-resume-s2" --generation 2 \
    --disposition-file "$LOCATOR_RESUME_DISP" \
    --manifest-file "$LOCATOR_RESUME_MANIFEST" --state-dir "$LOCATOR_STATE" \
  >"$LOCATOR_RESUME_G2"; EXIT=$?
assert_exit_code "$EXIT" "0" "generation-2 resume succeeds after reading redacted generation-01.json and rubric-seal.json"
check_no_abs_leak "$LOCATOR_RESUME_G2"
assert_exit_code "$?" "0" "persisted g2 artifact contains no raw temp or home paths"

# --- Codex plan-review seat records output_digests.stderr_sha256 of actual codex stderr file (01M7QW3FG7KTM0X1GB1HRDE43B) ---
CODEX_SHA_DIR="$TEST_TMP/codex-stderr-digest"
CODEX_SHA_BIN="$CODEX_SHA_DIR/bin"
CODEX_SHA_TMP="$CODEX_SHA_DIR/tmp"
CODEX_SHA_STDERR_PATH_FILE="$CODEX_SHA_DIR/stderr-path"
mkdir -p "$CODEX_SHA_BIN" "$CODEX_SHA_TMP"
cat > "$CODEX_SHA_BIN/codex" <<'CODEX_SHA_FAKE'
#!/usr/bin/env bash
set -uo pipefail
dir="${0%/*}/.."
if [ "${1:-}" = "--version" ]; then
  printf '%s\n' "OpenAI Codex v0.166.0"
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "--help" ]; then
    printf '%s\n' "Usage: codex exec [--output-last-message PATH]"
    exit 0
  fi
done
stderr_record="${CODEX_SHA_STDERR_PATH_FILE:-$dir/stderr-path}"
readlink "/proc/$$/fd/2" > "$stderr_record" 2>/dev/null || : > "$stderr_record"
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
cat > /dev/null
printf '%s\n' \
  "Reading prompt from stdin..." \
  "OpenAI Codex v0.166.0" \
  "--------" \
  "model: gpt-5.5" \
  "session id: 11111111-1111-4111-8111-111111111111" \
  "--------" \
  "codex stderr body bytes" >&2
payload='{"verdict":"READY","findings":[]}'
[ -n "$sidecar" ] && printf '%s' "$payload" > "$sidecar"
printf '%s\n' "$payload"
exit 0
CODEX_SHA_FAKE
chmod +x "$CODEX_SHA_BIN/codex"
CODEX_SHA_MANIFEST="$CODEX_SHA_DIR/manifest.json"
cat > "$CODEX_SHA_MANIFEST" <<'JSON'
{
  "schema_version": 1,
  "artifact_type": "plan_review_manifest",
  "logical_plan_id": "codex-stderr-digest-plan",
  "minimum_distinct_families": 1,
  "max_attempts_per_seat": 2,
  "seats": [
    {
      "id": "architect",
      "runner": "codex",
      "model": "gpt-5.5",
      "effort": "high",
      "endpoint": "default",
      "role": "architecture",
      "family": "openai",
      "readiness_status": "ready",
      "qualification_status": "qualified",
      "required": true,
      "excluded_families": [],
      "fallbacks": []
    }
  ]
}
JSON
node "$SCHEMA_CHECK" --schema "$REPO_ROOT/schemas/plan-review-manifest.schema.json" \
  --document "$CODEX_SHA_MANIFEST" >/dev/null
assert_exit_code "$?" "0" "codex stderr_sha256 fixture manifest matches closed schema"
CODEX_SHA_OUT="$CODEX_SHA_DIR/out.json"
CODEX_SHA_EMPTY_DIGEST="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
CODEX_SHA_STDERR_PATH_FILE="$CODEX_SHA_STDERR_PATH_FILE" \
TMPDIR="$CODEX_SHA_TMP" PATH="$CODEX_SHA_BIN:$PATH" WORKER_MOUNT_FORCE_MODE=no_root \
AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_EMPTY_GRACE_MS=0 AUTOPILOT_STABLE_POLLS=1 \
  node "$SCRIPT" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
    --ticket "codex-stderr-digest-1" --session-id "codex-stderr-digest-s1" --generation 1 \
    --manifest-file "$CODEX_SHA_MANIFEST" --state-dir "$CODEX_SHA_DIR/state" --timeout 30s \
    --no-topology-fallbacks --allow-unregistered \
  > "$CODEX_SHA_OUT"; EXIT=$?
assert_exit_code "$EXIT" "0" "codex seat review succeeds for stderr_sha256 check"
assert_artifact_schema "$(cat "$CODEX_SHA_OUT")" "codex stderr_sha256 artifact matches schema"
CODEX_SHA_STDERR_FILE="$(cat "$CODEX_SHA_STDERR_PATH_FILE" 2>/dev/null || true)"
assert_neq "$CODEX_SHA_STDERR_FILE" "" "codex stderr path recorded by fake binary"
assert_file_exists "$CODEX_SHA_STDERR_FILE" "codex private stderr file captured"
CODEX_SHA_EXPECTED="$(
  [ -f "$CODEX_SHA_STDERR_FILE" ] && node -e '
const crypto = require("crypto"), fs = require("fs");
process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$CODEX_SHA_STDERR_FILE" || printf 'missing-expected-stderr-file'
)"
CODEX_SHA_ACTUAL="$(json_field "$(cat "$CODEX_SHA_OUT")" attempts.0.transport_envelope.output_digests.stderr_sha256 2>/dev/null || printf 'missing-actual-stderr-sha256')"
assert_neq "$CODEX_SHA_EXPECTED" "$CODEX_SHA_EMPTY_DIGEST" \
  "captured codex stderr bytes are non-empty"
assert_neq "$CODEX_SHA_ACTUAL" "$CODEX_SHA_EMPTY_DIGEST" \
  "codex attempt envelope stderr_sha256 is not the empty-string sha256"
assert_eq "$CODEX_SHA_ACTUAL" "$CODEX_SHA_EXPECTED" \
  "codex attempt envelope stderr_sha256 equals sha256 of actual codex stderr file bytes"

# Negative control: reverting the codex stderr read falls back to the wrapper's own stderr and no longer matches actual codex stderr.
# Capture the wrapper stderr used by the mutant: it can be empty or contain a deny-gate warning.
CODEX_SHA_MUTANT_TREE="$CODEX_SHA_DIR/mutant-tree"
node - "$REPO_ROOT" "$CODEX_SHA_MUTANT_TREE" <<'NODE'
const fs = require('fs');
const path = require('path');
const [repoRoot, mutantRoot] = process.argv.slice(2);
fs.mkdirSync(path.join(mutantRoot, 'scripts'), { recursive: true });
for (const name of fs.readdirSync(repoRoot)) {
  if (name === 'scripts' || name === '.git') continue;
  fs.symlinkSync(path.join(repoRoot, name), path.join(mutantRoot, name));
}
for (const name of fs.readdirSync(path.join(repoRoot, 'scripts'))) {
  if (name === 'dispatch-plan-review.js') continue;
  fs.symlinkSync(path.join(repoRoot, 'scripts', name), path.join(mutantRoot, 'scripts', name));
}
NODE
sed_mutant "$SCRIPT" "$CODEX_SHA_MUTANT_TREE/scripts/dispatch-plan-review.js" \
  's/stderr = fs\.readFileSync(codexStderrPath);/fs.writeFileSync(process.env.CODEX_SHA_WRAPPER_STDERR, stderr);/'
CODEX_SHA_MUTANT_MANIFEST="$CODEX_SHA_DIR/mutant-manifest.json"
node - "$CODEX_SHA_MANIFEST" "$CODEX_SHA_MUTANT_MANIFEST" <<'NODE'
const fs = require('fs');
const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
m.logical_plan_id = 'codex-stderr-digest-mutant-plan';
fs.writeFileSync(process.argv[3], `${JSON.stringify(m, null, 2)}\n`);
NODE
CODEX_SHA_MUTANT_OUT="$CODEX_SHA_DIR/mutant-out.json"
CODEX_SHA_MUTANT_STDERR_PATH_FILE="$CODEX_SHA_DIR/mutant-stderr-path"
CODEX_SHA_STDERR_PATH_FILE="$CODEX_SHA_MUTANT_STDERR_PATH_FILE" \
CODEX_SHA_WRAPPER_STDERR="$CODEX_SHA_DIR/wrapper-stderr" \
TMPDIR="$CODEX_SHA_TMP" PATH="$CODEX_SHA_BIN:$PATH" WORKER_MOUNT_FORCE_MODE=no_root \
AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_EMPTY_GRACE_MS=0 AUTOPILOT_STABLE_POLLS=1 \
  node "$CODEX_SHA_MUTANT_TREE/scripts/dispatch-plan-review.js" \
    --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
    --ticket "codex-stderr-digest-mutant-1" --session-id "codex-stderr-digest-mutant-s1" --generation 1 \
    --manifest-file "$CODEX_SHA_MUTANT_MANIFEST" --state-dir "$CODEX_SHA_DIR/mutant-state" --timeout 30s \
    --no-topology-fallbacks --allow-unregistered \
  > "$CODEX_SHA_MUTANT_OUT"; EXIT=$?
assert_exit_code "$EXIT" "0" "negative-control mutant codex seat review finishes"
CODEX_SHA_MUTANT_ACTUAL="$(json_field "$(cat "$CODEX_SHA_MUTANT_OUT")" attempts.0.transport_envelope.output_digests.stderr_sha256 2>/dev/null || printf 'missing-mutant-stderr-sha256')"
CODEX_SHA_WRAPPER_EXPECTED="$(
  node -e 'const crypto = require("crypto"), fs = require("fs");
process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' \
    "$CODEX_SHA_DIR/wrapper-stderr" || printf 'missing-wrapper-stderr'
)"
assert_eq "$CODEX_SHA_MUTANT_ACTUAL" "$CODEX_SHA_WRAPPER_EXPECTED" \
  "negative control: stderr_sha256 equals sha256 of wrapper stderr bytes"
assert_neq "$CODEX_SHA_MUTANT_ACTUAL" "$CODEX_SHA_EXPECTED" \
  "negative control: without codex stderr read, stderr_sha256 fails the actual-stderr digest equality check"

# ─── Fleet-Task dispatch on a PM-console repo still succeeds (the admission gate was removed
#     on PM ruling 2026-12-19, 01MA7Q5280E081C83MCY7SBA7E; the open-task path must not regress) ───
PR_PM_DIR="$TEST_TMP/pr-pm-console"
PR_PM_REPO="$PR_PM_DIR/repo"
PR_PM_TASK="01M7R609WK44HJP629E6C93Q9N"
mkdir -p "$PR_PM_REPO"
git -C "$PR_PM_REPO" init -q
git -C "$PR_PM_REPO" config user.email "t@t"; git -C "$PR_PM_REPO" config user.name "t"
cp "$PLAN_FILE" "$PR_PM_REPO/plan.md"
cp "$RUBRIC_FILE" "$PR_PM_REPO/rubric.md"
git -C "$PR_PM_REPO" add plan.md rubric.md
git -C "$PR_PM_REPO" commit -q -m "seed plan"
mkdir -p "$PR_PM_REPO/.claude"
printf '{"schema":"autopilot.console/1","mode":"program"}\n' > "$PR_PM_REPO/.claude/console.json"

PR_FLEET_OPEN="$PR_PM_DIR/fleet-open"
printf '#!/usr/bin/env bash\nprintf '\''{"status":"open"}\\n'\''\n' > "$PR_FLEET_OPEN"
chmod +x "$PR_FLEET_OPEN"

TMPDIR="$CODEX_SHA_TMP" PATH="$CODEX_SHA_BIN:$PATH" WORKER_MOUNT_FORCE_MODE=no_root \
AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_EMPTY_GRACE_MS=0 AUTOPILOT_STABLE_POLLS=1 \
FLEET_BIN="$PR_FLEET_OPEN" \
  node "$SCRIPT" \
    --repo-root "$PR_PM_REPO" --plan-file "$PR_PM_REPO/plan.md" --rubric-file "$PR_PM_REPO/rubric.md" \
    --ticket "pm-open-1" --session-id "pm-s4" --generation 1 \
    --manifest-file "$CODEX_SHA_MANIFEST" --state-dir "$PR_PM_DIR/state4" --timeout 30s \
    --fleet-task "$PR_PM_TASK" --no-topology-fallbacks --allow-unregistered \
  > "$PR_PM_DIR/open-out.json" 2> "$PR_PM_DIR/open.err"; PR_RC=$?
assert_exit_code "$PR_RC" "0" "plan-review PM open Fleet-Task allows and succeeds (exits 0)"

# --confirm-growth (PM ruling A, Fleet-Task 01M9E7214EB4450HE5XH3CGBDT): a plan_growth_hard_stop is
# depth-0's call, not a terminal lock. Over the stop ratio without the flag the round refuses with
# ZERO seats and NO terminal lock (the session stays resumable and prints a resume command); with
# the flag the same round proceeds and records the reason and the growth ratio; a session that
# already holds a real semantic verdict stays closed even with the flag.
GROWTH_MANIFEST="$TEST_TMP/growth-confirm.json"
node - "$MANIFEST" "$GROWTH_MANIFEST" <<'NODE'
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
value.logical_plan_id = 'growth-confirm';
value.minimum_distinct_families = 1;
value.seats = value.seats.slice(0, 1);
fs.writeFileSync(process.argv[3], `${JSON.stringify(value, null, 2)}\n`);
NODE
GROWTH_SESSION_DIR="$STATE_DIR/$(session_key "$REPO_ID" growth-confirm)"
GROWTH_STATE="$GROWTH_SESSION_DIR/state.json"
GROWTH_BACKUP="$TEST_TMP/plan-before-growth.md"
cp "$PLAN_FILE" "$GROWTH_BACKUP"
# Freeze the session against the small plan, then crash before any seat runs.
OUT="$(
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_TEST_PLAN_REVIEW_CRASH_AT=after_session_init \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$(sequence "architect=$READY")" \
    node "$SCRIPT" \
      --repo-root "$PLAN_REPO" --plan-file "$PLAN_FILE" --rubric-file "$RUBRIC_FILE" \
      --ticket growth-confirm --session-id growth-1 --generation 1 \
      --manifest-file "$GROWTH_MANIFEST" --state-dir "$STATE_DIR" 2>&1
)"
EXIT=$?
assert_exit_code "$EXIT" "86" "growth-confirm fixture crashes after initialization"
# Grow the plan past the 1.5x stop ratio versus the frozen baseline.
node -e 'const fs=require("fs");fs.appendFileSync(process.argv[1],"\n".repeat(30)+"folded blocker fixes and a deliberately confirmed scope growth push the plan past one and a half times the frozen baseline byte count\n".repeat(4))' "$PLAN_FILE"
GROWTH_BASELINE="$(json_field "$(cat "$GROWTH_STATE")" baseline_plan_bytes)"
GROWTH_NOW="$(json_field "$(cat "$GROWTH_STATE")" started_at)"
# Negative control: without the flag the round must refuse, not dispatch.
# --timeout 2s keeps the one dispatched seat (confirmed growth proceeds) inside the suite's 300s cap:
# the effort-scaled default would be ~1200s per seat on a host where the seat actually waits.
OUT="$(run_manifest_options growth-confirm 1 "$GROWTH_MANIFEST" "$(sequence "architect=$MUST_NOT_READ")" \
  --now "$GROWTH_NOW" --timeout 2s 2>"$TEST_TMP/growth-refuse.err")"; EXIT=$?
assert_exit_code "$EXIT" "2" "growth stop without --confirm-growth refuses with exit 2"
assert_eq "$(json_field "$OUT" policy_reason)" "plan_growth_hard_stop" "growth refusal names the policy reason"
assert_eq "$(json_field "$OUT" terminal)" "false" "growth refusal is not terminal"
assert_eq "$(json_length "$OUT" attempts)" "0" "growth refusal dispatches zero seats"
assert_eq "$(node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(a.growth_confirmation===null?"null":"set")' <<<"$OUT")" "null" \
  "refused round records no growth confirmation"
assert_artifact_schema "$OUT" "growth refusal artifact matches schema"
assert_contains "$(cat "$TEST_TMP/growth-refuse.err")" "--confirm-growth" \
  "growth refusal prints the resume command carrying --confirm-growth"
# The resume line replays the COMPLETE argv, every token single-quote shell-escaped, on its OWN
# line ending with the --confirm-growth placeholder — pasting it (with <reason> replaced) re-runs
# this exact round. The old line dropped every option that was not ticket/session/generation,
# left <reason> unquoted (a shell read it as redirection) and glued a period onto the command.
GROWTH_RESUME_LINE="$(grep -m1 "^'node' 'scripts/dispatch-plan-review\.js' " "$TEST_TMP/growth-refuse.err")"
assert_contains "$GROWTH_RESUME_LINE" "'--plan-file'" \
  "growth resume line carries --plan-file (the complete argv, not just ticket/session/generation)"
assert_contains "$GROWTH_RESUME_LINE" "'--repo-root'" \
  "growth resume line carries --repo-root"
case "$GROWTH_RESUME_LINE" in
  *"'--confirm-growth' '<reason>'") __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "growth resume line must end with --confirm-growth '<reason>': $GROWTH_RESUME_LINE" ;;
esac
GROWTH_RESUME_REPLACED="${GROWTH_RESUME_LINE//<reason>/scope grew to fold the generation-1 blocker fixes}"
printf '%s\n' "$GROWTH_RESUME_REPLACED" | bash -n
assert_eq "$?" "0" \
  "growth resume line parses as shell once <reason> is replaced with an actual reason"
assert_file_absent "$GROWTH_SESSION_DIR/terminal-plan_growth_hard_stop.json" \
  "growth refusal writes no terminal lock artifact"
assert_eq "$(json_field "$(cat "$GROWTH_STATE")" terminal)" "false" \
  "growth refusal writes no terminal lock into state"
assert_eq "$(json_length "$(cat "$GROWTH_STATE")" claims)" "0" \
  "growth refusal acquires no claim"
# --timeout 2s keeps this four-seat round inside the suite's 300s cap; the effort-scaled seat
# default (~1200s) would outlive it on any host where a seat actually waits on the timeout.
OUT="$(run_manifest_options growth-confirm 1 "$GROWTH_MANIFEST" \
  "$(sequence "architect=$READY")" --now "$GROWTH_NOW" --timeout 2s \
  --confirm-growth "scope grew to fold the generation-1 blocker fixes" 2>"$TEST_TMP/growth-confirm.err")"; EXIT=$?
assert_exit_code "$EXIT" "0" "confirmed growth round proceeds normally"
assert_eq "$(json_field "$OUT" verdict)" "READY" "confirmed growth round reaches the panel verdict"
assert_eq "$(json_field "$OUT" growth_confirmation.reason)" "scope grew to fold the generation-1 blocker fixes" \
  "confirmed round records the depth-0 reason verbatim"
assert_eq "$(json_field "$OUT" growth_confirmation.growth_ratio.numerator | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const n=Number(s),b=Number(process.argv[1]);process.stdout.write(n>b?"ok":"no")})' "$GROWTH_BASELINE")" "ok" \
  "confirmed round records a growth ratio past the baseline"
assert_artifact_schema "$OUT" "confirmed growth artifact matches schema"
cp "$GROWTH_BACKUP" "$PLAN_FILE"
# A terminal session with a real semantic verdict stays closed even with the flag.
TERMG_MANIFEST="$TEST_TMP/growth-terminal.json"
copy_manifest growth-terminal "$TERMG_MANIFEST"
TERMG_SESSION_DIR="$STATE_DIR/$(session_key "$REPO_ID" growth-terminal)"
TERMG_STATE="$TERMG_SESSION_DIR/state.json"
TERMG_DISP="$TEST_TMP/growth-terminal-disposition.json"
OUT="$(run_manifest growth-terminal 1 "$TERMG_MANIFEST" "$PANEL_SEQUENCE")"
assert_exit_code "$?" "0" "growth-terminal fixture reaches generation 1"
TERMG_FINGERPRINT="$(json_field "$OUT" findings.0.fingerprint)"
cat >"$TERMG_DISP" <<JSON
{
  "schema_version": 1,
  "logical_plan_id": "growth-terminal",
  "generation": 1,
  "findings": [{
    "fingerprint": "$TERMG_FINGERPRINT",
    "disposition": "accepted_blocker",
    "rationale": "verified against frozen R1 and blocks the next slice"
  }]
}
JSON
OUT="$(run_manifest growth-terminal 2 "$TERMG_MANIFEST" "$GEN2_SEQUENCE" "$TERMG_DISP")"; EXIT=$?
assert_exit_code "$EXIT" "0" "growth-terminal fixture reaches a terminal generation-2 verdict"
assert_eq "$(json_field "$(cat "$TERMG_STATE")" terminal)" "true" "growth-terminal session is terminal"
OUT="$(run_manifest_options growth-terminal 2 "$TERMG_MANIFEST" "$(sequence "architect=$MUST_NOT_READ")" \
  --confirm-growth "trying to reopen a real verdict" 2>&1)"; EXIT=$?
assert_exit_code "$EXIT" "3" "terminal session stays closed even with --confirm-growth"
assert_contains "$OUT" "already terminal" "terminal reuse names the durable verdict"
assert_contains "$OUT" "0 seat calls" "terminal reuse with the flag still calls no seat"

finalize_test
