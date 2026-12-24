# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"

# A host (or sandbox) that forbids non-privileged user namespaces makes the bwrap probe of the
# non-Claude home deny sandbox (scripts/lib/nonclaude-home-deny.sh) fail, and the codex seat —
# this suite's whole subject — would die_precondition before the stub ever runs. The documented
# override keeps the suite about the review-output contract; the deny gate has its own suites
# (nonclaude-home-deny*.test.sh). Probe first, exactly like dispatch-kimi.test.sh.
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

DIFF="$TEST_TMP/d.diff"
printf '+def f(): return x[::1]\n' > "$DIFF"

STUB_VERDICT="$TEST_TMP/eng-verdict"
cat > "$STUB_VERDICT" <<'EOF'
#!/usr/bin/env bash
read_prompt_arg() {
  local prompt=""
  local i=1
  while [ "$i" -le "$#" ]; do
    arg="${!i}"
    if [ "$arg" = "--prompt-file" ] || [ "$arg" = "-p" ]; then
      next_index=$((i + 1))
      next_arg="${!next_index}"
      if [ -n "$next_arg" ] && [ -f "$next_arg" ]; then
        prompt="$(cat "$next_arg")"
      else
        prompt="$next_arg"
      fi
      break
    fi
    i=$((i + 1))
  done
  if [ -z "$prompt" ]; then
    prompt="$(cat)"
  fi
  printf '%s' "$prompt"
}
extract_markers() {
  local prompt="$1"
  if [ -z "$prompt" ]; then
    return 1
  fi
  local begin end
  begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  if [ -z "$begin" ] || [ -z "$end" ]; then
    return 1
  fi
  printf '%s\n%s\n' "$begin" "$end"
}
PROMPT="$(read_prompt_arg "$@")"
if ! MARKERS="$(extract_markers "$PROMPT" 2>/dev/null)"; then
  exit 1
fi
BEGIN="$(printf '%s\n' "$MARKERS" | sed -n '1p')"
END="$(printf '%s\n' "$MARKERS" | sed -n '2p')"

echo "$BEGIN"
echo "VERDICT: FIX-THEN-SHIP"
echo "FINDINGS: parsed by JS runner"
echo "$END"
EOF
chmod +x "$STUB_VERDICT"

STUB_EMPTY="$TEST_TMP/eng-empty"
printf '#!/usr/bin/env bash\ncat >/dev/null 2>&1 || true\nexit 0\n' > "$STUB_EMPTY"
chmod +x "$STUB_EMPTY"

OUT="$(node - "$REPO_ROOT" "$DIFF" "$STUB_VERDICT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const diff = process.argv[3];
const stub = process.argv[4];
const { dispatchReviewJson } = require(path.join(root, 'src', 'runners', 'review'));
const run = dispatchReviewJson([
  '--runner', 'codex',
  '--model', 'gpt-5.5',
  '--diff-file', diff,
  '--bin', stub,
]);
console.log(`status=${run.status}`);
console.log(`parse=${run.parseError ? 'error' : 'ok'}`);
console.log(`result_status=${run.result && run.result.status}`);
console.log(`verdict=${run.result && run.result.verdict}`);
console.log(`findings=${run.result && run.result.findings}`);
console.log(`transport_artifact=${run.transportEnvelope.artifact_type}`);
console.log(`transport_outcome=${run.transportEnvelope.outcome.classification}`);
console.log(`transport_has_verdict=${Object.prototype.hasOwnProperty.call(
  run.transportEnvelope,
  'verdict',
)}`);
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review runner JS capture process exits 0"
assert_contains "$OUT" "status=0" "review runner preserves child exit 0"
assert_contains "$OUT" "parse=ok" "review runner parses JSON"
assert_contains "$OUT" "result_status=reviewed" "review runner captures reviewed status"
assert_contains "$OUT" "verdict=FIX-THEN-SHIP" "review runner captures verdict"
assert_contains "$OUT" "findings=parsed by JS runner" "review runner captures findings"
assert_contains "$OUT" "transport_artifact=runner_transport_envelope" \
  "review runner returns the shared mechanical transport envelope"
assert_contains "$OUT" "transport_outcome=success" \
  "review runner transport records the mechanical child outcome"
assert_contains "$OUT" "transport_has_verdict=false" \
  "review runner transport does not extract semantic verdict authority"

OUT="$(node - "$REPO_ROOT" "$DIFF" "$STUB_EMPTY" <<'NODE'
const path = require('path');
const root = process.argv[2];
const diff = process.argv[3];
const stub = process.argv[4];
const { dispatchReviewJson } = require(path.join(root, 'src', 'runners', 'review'));
const run = dispatchReviewJson([
  '--runner', 'codex',
  '--model', 'gpt-5.5',
  '--diff-file', diff,
  '--bin', stub,
]);
console.log(`status=${run.status}`);
console.log(`parse=${run.parseError ? 'error' : 'ok'}`);
console.log(`result_status=${run.result && run.result.status}`);
console.log(`verdict=${run.result && run.result.verdict}`);
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review runner no_verdict capture process exits 0"
assert_contains "$OUT" "status=1" "review runner preserves child exit 1"
assert_contains "$OUT" "parse=ok" "review runner parses fail-closed JSON"
assert_contains "$OUT" "result_status=no_verdict" "review runner captures no_verdict status"
assert_contains "$OUT" "verdict=null" "review runner captures null verdict"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
try {
  parseReviewOutput('not json\n');
  console.log('unexpected-ok');
} catch (err) {
  console.log('parse-error');
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parse-error process exits 0"
assert_contains "$OUT" "parse-error" "review output parser fails loud on missing JSON"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
const parsed = parseReviewOutput([
  '{not valid json}',
  '{"foo":1}',
  '{"runner":"codex","model":"gpt-5.5","status":"reviewed","verdict":"SHIP-AS-IS","findings":"none","no_finding_proof":"checked=fixture diff and acceptance contract; evidence=changed behavior is covered by the supplied regression test; conclusion=no concrete acceptance discrepancy remains","raw_log":"/tmp/log","error":null,"usage":null}',
].join('\n'));
console.log(parsed.status);
console.log(parsed.verdict);
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser skips invalid candidates"
assert_contains "$OUT" "reviewed" "review output parser finds valid later JSON"
assert_contains "$OUT" "SHIP-AS-IS" "review output parser preserves later verdict"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
const parsed = parseReviewOutput(JSON.stringify({
  runner: 'codex',
  model: 'gpt-5.5',
  status: 'reviewed',
  verdict: 'SHIP-AS-IS',
  findings: 'none',
  no_finding_proof: 'checked=fixture diff and acceptance contract; evidence=changed behavior is covered by the supplied regression test; conclusion=no concrete acceptance discrepancy remains',
  raw_log: '/tmp/log',
  error: null,
  usage: {
    total_tokens: 142,
    input_tokens: 101,
    output_tokens: 23,
    cache_read_tokens: 7,
    source: 'agy-json',
  },
}, null, 2));
console.log(parsed.status);
console.log(parsed.verdict);
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser accepts pretty JSON stdout"
assert_contains "$OUT" "reviewed" "review output parser pretty JSON status"
assert_contains "$OUT" "SHIP-AS-IS" "review output parser pretty JSON verdict"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
try {
  parseReviewOutput(JSON.stringify({
    runner: 'codex',
    model: 'gpt-5.5',
    status: 'reviewed',
    verdict: 'SHIP-AS-IS',
    findings: 'none',
    no_finding_proof: null,
    raw_log: '/tmp/log',
    error: null,
    usage: null,
  }));
  console.log('unexpected-ok');
} catch (err) {
  console.log('proof-required');
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output proof-validation process exits 0"
assert_contains "$OUT" "proof-required" "review runner rejects SHIP-AS-IS without proof"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
try {
  parseReviewOutput(JSON.stringify({
    runner: 'codex',
    model: 'gpt-5.5',
    status: 'done',
    verdict: 'SHIP-AS-IS',
    findings: 'none',
    no_finding_proof: 'checked=fixture diff and acceptance contract; evidence=changed behavior is covered by the supplied regression test; conclusion=no concrete acceptance discrepancy remains',
    raw_log: '/tmp/log',
    error: null,
    usage: null,
  }));
  console.log('unexpected-ok');
} catch (error) {
  console.log(error.message);
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser rejects invalid status process exits 0"
assert_contains "$OUT" "status must be one of" "review output parser rejects invalid status enum"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
try {
  parseReviewOutput(JSON.stringify({
    runner: 'codex',
    model: 'gpt-5.5',
    status: 'reviewed',
    verdict: 'PASS',
    findings: 'none',
    no_finding_proof: null,
    raw_log: '/tmp/log',
    error: null,
    usage: null,
  }));
  console.log('unexpected-ok');
} catch (error) {
  console.log(error.message);
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser rejects invalid verdict process exits 0"
assert_contains "$OUT" "verdict must be one of" "review output parser rejects invalid verdict enum"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
try {
  parseReviewOutput(JSON.stringify({
    runner: 'codex',
    model: 'gpt-5.5',
    status: 'reviewed',
    verdict: 'SHIP-AS-IS',
    findings: 'none',
    no_finding_proof: 'checked=fixture diff and acceptance contract; evidence=changed behavior is covered by the supplied regression test; conclusion=no concrete acceptance discrepancy remains',
    raw_log: '/tmp/log',
    error: null,
    usage: null,
    extra: true,
  }));
  console.log('unexpected-ok');
} catch (error) {
  console.log(error.message);
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser rejects unknown field process exits 0"
assert_contains "$OUT" "unknown field: extra" "review output parser rejects additionalProperties drift"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
const parsed = parseReviewOutput(JSON.stringify({
  runner: 'codex',
  model: 'gpt-5.5',
  status: 'reviewed',
  verdict: 'FIX-THEN-SHIP',
  findings: '- one\n- two',
  findings_list: ['- one', '- two'],
  no_finding_proof: null,
  raw_log: '/tmp/log',
  error: null,
  usage: null,
}));
console.log(Array.isArray(parsed.findings_list) && parsed.findings_list.length === 2 ? 'list-ok' : 'list-bad');
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser accepts findings_list process exits 0"
assert_contains "$OUT" "list-ok" "review output parser keeps findings_list"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
const base = {
  runner: 'codex',
  model: 'gpt-5.5',
  status: 'reviewed',
  verdict: 'FIX-THEN-SHIP',
  findings: 'fixture',
  no_finding_proof: null,
  raw_log: '/tmp/log',
  error: null,
  usage: null,
};
try {
  parseReviewOutput(JSON.stringify({ ...base, frame_closed_by: 'begin-marker' }));
  parseReviewOutput(JSON.stringify({ ...base, frame_closed_by: 'end-marker' }));
  console.log('frame-closed-ok');
} catch (error) {
  console.log(error.message);
}
try {
  parseReviewOutput(JSON.stringify({ ...base, frame_closed_by: 'bogus' }));
  console.log('unexpected-ok');
} catch (error) {
  console.log(error.message);
}
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review output parser frame_closed_by pin process exits 0"
assert_contains "$OUT" "frame-closed-ok" "review output parser admits frame_closed_by end-marker|begin-marker"
assert_contains "$OUT" "frame_closed_by must be end-marker or begin-marker" \
  "review output parser rejects bogus frame_closed_by"

OUT="$(node - "$REPO_ROOT" <<'NODE'
const path = require('path');
const root = process.argv[2];
const { parseReviewOutput } = require(path.join(root, 'src', 'runners', 'review'));
const base = {
  runner: 'agy',
  model: 'Gemini 3.6 Flash (High)',
  status: 'reviewed',
  verdict: 'FIX-THEN-SHIP',
  findings: 'fixture',
  no_finding_proof: null,
  raw_log: '/tmp/log',
  error: null,
  usage: {
    total_tokens: 142,
    input_tokens: 101,
    output_tokens: 23,
    cache_read_tokens: 7,
    source: 'agy-json',
  },
};
const valid = parseReviewOutput(JSON.stringify(base));
const invalid = [
  { ...base, usage: { ...base.usage, input_tokens: -1 } },
  { ...base, usage: { ...base.usage, output_tokens: 1.5 } },
  { ...base, usage: { ...base.usage, total_tokens: Number.MAX_SAFE_INTEGER + 1 } },
  { ...base, usage: { ...base.usage, extra: 1 } },
  { ...base, usage: { ...base.usage, source: '' } },
];
let rejected = 0;
for (const value of invalid) {
  try { parseReviewOutput(JSON.stringify(value)); } catch (_error) { rejected += 1; }
}
console.log(`source=${valid.usage.source}`);
console.log(`total=${valid.usage.total_tokens}`);
console.log(`rejected=${rejected}`);
NODE
)"; EXIT=$?
assert_eq "0" "$EXIT" "review usage consumer matrix process exits 0"
assert_contains "$OUT" "source=agy-json" "review consumer accepts closed native usage source"
assert_contains "$OUT" "total=142" "review consumer preserves native usage total"
assert_contains "$OUT" "rejected=5" "review consumer rejects invalid, overflow, and open usage"

# Shared vector table: bash battery vs Node parseReviewOutput (v2.36.57).
# RED at base 0e3ea3cc: Node rejected `.`/`,`/space/mixed rows with
# "review output JSON no_finding_proof must contain non-tautological checked,
# evidence, and conclusion fields"; bash accepted those rows. Shape and
# tautology shared that one Node message.
PROOF_STUB="$TEST_TMP/proof-stub"
cat > "$PROOF_STUB" <<'EOF'
#!/usr/bin/env bash
read_prompt_arg() {
  local prompt="" i=1
  while [ "$i" -le "$#" ]; do
    arg="${!i}"
    if [ "$arg" = "--prompt-file" ] || [ "$arg" = "-p" ]; then
      next_index=$((i + 1)); next_arg="${!next_index}"
      if [ -n "$next_arg" ] && [ -f "$next_arg" ]; then prompt="$(cat "$next_arg")"
      else prompt="$next_arg"; fi
      break
    fi
    i=$((i + 1))
  done
  [ -z "$prompt" ] && prompt="$(cat)"
  printf '%s' "$prompt"
}
extract_markers() {
  local prompt="$1" begin end
  begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  [ -n "$begin" ] && [ -n "$end" ] || return 1
  printf '%s\n%s\n' "$begin" "$end"
}
PROMPT="$(read_prompt_arg "$@")"
MARKERS="$(extract_markers "$PROMPT")" || exit 1
BEGIN="$(printf '%s\n' "$MARKERS" | sed -n '1p')"
END="$(printf '%s\n' "$MARKERS" | sed -n '2p')"
echo "$BEGIN"
echo "VERDICT: SHIP-AS-IS"
echo "FINDINGS: none"
echo "NO-FINDING-PROOF: ${STUB_PROOF}"
echo "$END"
EOF
chmod +x "$PROOF_STUB"

VECTOR_TABLE="$TEST_TMP/proof-vectors.txt"
cat > "$VECTOR_TABLE" <<'EOF'
checked=diff lines 1-40; evidence=ran the regression; conclusion=nothing blocking remains|ok
checked=diff lines 1-40. evidence=ran the regression. conclusion=nothing blocking remains|ok
checked=diff lines 1-40, evidence=ran the regression, conclusion=nothing blocking remains|ok
checked=diff lines 1-40 evidence=ran the regression conclusion=nothing blocking remains|ok
checked=diff lines 1-40.; evidence=ran the regression, conclusion=nothing blocking remains|ok
checked=field;with semicolon inside; evidence=ran the regression; conclusion=nothing blocking remains|ok
checked=diff lines 1-40; evidence=ran the regression|shape
evidence=ran the regression; checked=diff lines 1-40; conclusion=nothing blocking remains|shape
checked=diff lines 1-40|evidence=ran the regression|conclusion=nothing blocking remains|shape
checked=; evidence=ran the regression; conclusion=nothing blocking remains|shape
checked=diff lines 1-40; evidence=; conclusion=nothing blocking remains|shape
checked=diff lines 1-40; evidence=ran the regression; conclusion=;|shape
checked=none; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=no finding; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=no findings; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=no must-fix; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=no must-fix remains; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=n/a; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=na; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=checked; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=all passed; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=looks good; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=diff; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=tests; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=spec; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=code; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=acceptance criteria; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=requirements satisfied; evidence=ran the regression; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=none; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=no finding; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=no findings; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=no must-fix; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=no must-fix remains; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=n/a; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=na; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=checked; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=all passed; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=looks good; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=diff; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=tests; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=spec; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=code; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=acceptance criteria; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=requirements satisfied; conclusion=nothing blocking remains|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=none|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=no finding|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=no findings|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=no must-fix|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=no must-fix remains|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=n/a|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=na|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=checked|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=all passed|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=looks good|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=diff|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=tests|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=spec|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=code|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=acceptance criteria|tautology
checked=diff lines 1-40; evidence=ran the regression; conclusion=requirements satisfied|tautology
EOF

VECTOR_OUT="$(node - "$REPO_ROOT" "$DIFF" "$PROOF_STUB" "$VECTOR_TABLE" "$TEST_TMP" <<'NODE'
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const [root, diff, stub, tablePath, tmp] = process.argv.slice(2);
const { parseReviewOutput, isValidNoFindingProof } = require(path.join(root, 'src', 'runners', 'review'));
const script = path.join(root, 'scripts', 'dispatch-review.sh');
const SHAPE_MSG = 'review output JSON no_finding_proof must contain the ordered checked, evidence, and conclusion fields separated by space, \';\', \',\' or \'.\'';
const TAUT_MSG = 'review output JSON no_finding_proof contains a tautological checked, evidence, or conclusion value';
const BASE_MSG = 'review output JSON no_finding_proof must contain non-tautological checked, evidence, and conclusion fields';
const BASH_SHAPE = 'NO-FINDING-PROOF must contain non-empty checked, evidence, and conclusion fields';
const BASH_TAUT = 'NO-FINDING-PROOF contains a tautological checked, evidence, or conclusion value';

function bashClass(proof) {
  const run = spawnSync(script, [
    '--runner', 'codex', '--model', 'gpt-5.5', '--diff-file', diff, '--bin', stub,
  ], { encoding: 'utf8', env: { ...process.env, STUB_PROOF: proof } });
  let envelope;
  try { envelope = JSON.parse((run.stdout || '').trim().split('\n').filter(Boolean).at(-1)); }
  catch (_err) { throw new Error(`bash stdout not JSON for ${proof}: ${run.stdout}`); }
  if (envelope.status === 'reviewed') return { cls: 'ok', error: envelope.error };
  const err = String(envelope.error || '');
  if (err.includes(BASH_SHAPE)) return { cls: 'shape', error: err };
  if (err.includes(BASH_TAUT)) return { cls: 'tautology', error: err };
  throw new Error(`unclassified bash error for ${proof}: ${err}`);
}

function nodeClass(proof) {
  const envelope = JSON.stringify({
    runner: 'codex', model: 'gpt-5.5', status: 'reviewed', verdict: 'SHIP-AS-IS',
    findings: 'none', no_finding_proof: proof, raw_log: '/tmp/log', error: null, usage: null,
  });
  try {
    parseReviewOutput(envelope);
    return { cls: 'ok', error: null };
  } catch (error) {
    const msg = error.message || String(error);
    if (msg === SHAPE_MSG) return { cls: 'shape', error: msg };
    if (msg === TAUT_MSG) return { cls: 'tautology', error: msg };
    if (msg === BASE_MSG) return { cls: 'base-tautology-msg', error: msg };
    throw new Error(`unclassified node error for ${proof}: ${msg}`);
  }
}

const rows = fs.readFileSync(tablePath, 'utf8').split('\n').filter(Boolean).map((line) => {
  const cut = line.lastIndexOf('|');
  return { proof: line.slice(0, cut), expected: line.slice(cut + 1) };
});
for (const row of rows) {
  const bash = bashClass(row.proof);
  const node = nodeClass(row.proof);
  assert.strictEqual(bash.cls, row.expected, `bash ${row.proof}`);
  assert.strictEqual(node.cls, row.expected, `node ${row.proof}`);
  assert.strictEqual(isValidNoFindingProof(row.proof), row.expected, `classifier ${row.proof}`);
  // (preservation, green at base): a `;` inside a substantive field keeps the whole capture.
  if (row.proof.includes('field;with semicolon inside')) {
    const parsed = parseReviewOutput(JSON.stringify({
      runner: 'codex', model: 'gpt-5.5', status: 'reviewed', verdict: 'SHIP-AS-IS',
      findings: 'none', no_finding_proof: row.proof, raw_log: '/tmp/log', error: null, usage: null,
    }));
    assert.ok(parsed.no_finding_proof.includes('field;with semicolon inside'));
  }
}
console.log(`vector_rows=${rows.length}`);
console.log('vector_parity=true');

function dispatchLike(stdout, args) {
  const fake = path.join(tmp, 'fake-dispatch.sh');
  fs.writeFileSync(fake, `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(stdout)}\n`);
  fs.chmodSync(fake, 0o755);
  const { dispatchReviewJson } = require(path.join(root, 'src', 'runners', 'review'));
  return dispatchReviewJson(args, { scriptPath: fake });
}

// Salvage (plan §1.2, R3). RED at base 0e3ea3cc: dispatchReviewJson returned
// { result: null, parseError } with NO `salvaged` key — observed
// "salvaged.raw_log equals envelope path; runner/model from args: 'salvage_ok=true' not found",
// "malformed JSON salvages nothing … not found", "empty/non-string raw_log salvages nothing … not found".
const tautProof = 'checked=diff; evidence=tests; conclusion=looks good';
const goodEnvelope = {
  runner: 'liar-runner', model: 'liar-model', status: 'reviewed', verdict: 'SHIP-AS-IS',
  findings: 'none', no_finding_proof: tautProof, raw_log: '/tmp/salvaged.log',
  error: null, usage: null,
};
const salvaged = dispatchLike(JSON.stringify(goodEnvelope), [
  '--runner', 'arg-runner', '--model', 'arg-model', '--diff-file', diff,
]);
assert.strictEqual(salvaged.result, null);
assert.ok(salvaged.parseError);
assert.strictEqual(salvaged.salvaged.raw_log, '/tmp/salvaged.log');
assert.strictEqual(salvaged.salvaged.runner, 'arg-runner');
assert.strictEqual(salvaged.salvaged.model, 'arg-model');
assert.strictEqual(salvaged.result, null);
assert.ok(!Object.prototype.hasOwnProperty.call(salvaged, 'verdict'));
assert.ok(!JSON.stringify(salvaged.salvaged).includes('SHIP-AS-IS'));
assert.ok(!Object.prototype.hasOwnProperty.call(salvaged.salvaged, 'status'));
assert.ok(!Object.prototype.hasOwnProperty.call(salvaged.salvaged, 'findings'));
console.log('salvage_ok=true');

const malformed = dispatchLike('{not json', ['--runner', 'arg-runner', '--model', 'arg-model']);
assert.strictEqual(malformed.result, null);
assert.ok(malformed.parseError);
assert.ok(!Object.prototype.hasOwnProperty.call(malformed, 'salvaged'));
console.log('salvage_malformed=true');

const emptyLog = dispatchLike(JSON.stringify({ ...goodEnvelope, raw_log: '' }), [
  '--runner', 'arg-runner', '--model', 'arg-model',
]);
assert.ok(!Object.prototype.hasOwnProperty.call(emptyLog, 'salvaged'));
const nonString = dispatchLike(JSON.stringify({ ...goodEnvelope, raw_log: 12 }), [
  '--runner', 'arg-runner', '--model', 'arg-model',
]);
assert.ok(!Object.prototype.hasOwnProperty.call(nonString, 'salvaged'));
console.log('salvage_empty_nonstring=true');
NODE
)"
assert_eq "0" "$?" "proof vector + salvage process exits 0: $VECTOR_OUT"
assert_contains "$VECTOR_OUT" "vector_parity=true" "bash and Node agree on every vector row"
assert_contains "$VECTOR_OUT" "salvage_ok=true" "salvaged.raw_log equals envelope path; runner/model from args"
assert_contains "$VECTOR_OUT" "salvage_malformed=true" "malformed JSON salvages nothing"
assert_contains "$VECTOR_OUT" "salvage_empty_nonstring=true" "empty/non-string raw_log salvages nothing"

# Packet deny extras through the REAL builder (review.js spread is the only floor).
# RED at base 10c50297: dispatchReview does not pass denyList.
PKT_REPO="$TEST_TMP/pkt-repo"
git init --object-format=sha1 -q "$PKT_REPO"
git -C "$PKT_REPO" config user.email placeholder-id
git -C "$PKT_REPO" config user.name t
printf 'keep\n' > "$PKT_REPO/keep.txt"
mkdir -p "$PKT_REPO/secret"
printf 'leak\n' > "$PKT_REPO/secret/leak.txt"
git -C "$PKT_REPO" add keep.txt secret/leak.txt
git -C "$PKT_REPO" commit -q -m b
printf 'keep2\n' > "$PKT_REPO/keep.txt"
git -C "$PKT_REPO" add keep.txt
git -C "$PKT_REPO" commit -q -m c
PKT_BASE="$(git -C "$PKT_REPO" rev-parse HEAD^)"
PKT_CAND="$(git -C "$PKT_REPO" rev-parse HEAD)"
PKT_DIFF="$TEST_TMP/pkt.diff"
git -C "$PKT_REPO" diff --no-ext-diff --no-textconv "$PKT_BASE..$PKT_CAND" > "$PKT_DIFF"
PKT_SPEC="$TEST_TMP/pkt.spec.md"
printf 'spec\n' > "$PKT_SPEC"
PKT_STUB="$TEST_TMP/pkt-dispatch.sh"
cat > "$PKT_STUB" <<EOF
#!/usr/bin/env bash
set -euo pipefail
dest="\${AUTOPILOT_PACKET_KEEP:?}"
cp "\$AUTOPILOT_REVIEW_PACKET_DIR/MANIFEST.json" "\$dest"
printf 'ok\n'
EOF
chmod +x "$PKT_STUB"

PKT_OUT="$(node - "$REPO_ROOT" "$PKT_REPO" "$PKT_BASE" "$PKT_CAND" "$PKT_DIFF" "$PKT_SPEC" "$PKT_STUB" "$TEST_TMP" <<'NODE'
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const root = process.argv[2];
const repo = process.argv[3];
const base = process.argv[4];
const cand = process.argv[5];
const diff = process.argv[6];
const spec = process.argv[7];
const stub = process.argv[8];
const tmp = process.argv[9];
const { dispatchReviewJson } = require(path.join(root, 'src', 'runners', 'review'));
const { defaultDenyList } = require(path.join(root, 'src', 'runners', 'review-packet'));
const DEFAULT_PACKET_DENY_LIST = defaultDenyList(repo); // the repo under review is a fixture that is not this project: its own default list

function run(keep, extra) {
  const env = { ...process.env, AUTOPILOT_PACKET_KEEP: keep };
  return dispatchReviewJson([
    '--runner', 'codex',
    '--model', 'gpt-5.5',
    '--diff-file', diff,
    '--spec-file', spec,
    '--bin', stub,
  ], {
    scriptPath: stub,
    blindDiscovery: true,
    packet: { repo, baseSha: base, candidateSha: cand, denyExtra: extra },
    env,
  });
}

const extraKeep = path.join(tmp, 'manifest-extra.json');
const defaultKeep = path.join(tmp, 'manifest-default.json');
const extraRun = run(extraKeep, ['secret/**']);
const defaultRun = run(defaultKeep, []);
const extraManifest = JSON.parse(fs.readFileSync(extraKeep, 'utf8'));
const defaultManifest = JSON.parse(fs.readFileSync(defaultKeep, 'utf8'));
const deny = extraManifest.deny_list;
const missingDefaults = DEFAULT_PACKET_DENY_LIST.filter((p) => !deny.includes(p));
console.log(`missing_defaults=${missingDefaults.length}`);
console.log(`has_extra=${deny.includes('secret/**')}`);
const extraPaths = (extraManifest.entries || []).map((e) => e.path);
const defaultPaths = (defaultManifest.entries || []).map((e) => e.path);
const extraHas = extraPaths.some((p) => p === 'secret/leak.txt' || p.endsWith('/secret/leak.txt'));
const defaultHas = defaultPaths.some((p) => p === 'secret/leak.txt' || p.endsWith('/secret/leak.txt'));
console.log(`denied_secret=${!extraHas && defaultHas}`);
console.log(`hash_differs=${extraManifest.packet_hash !== defaultManifest.packet_hash}`);
console.log(`extra_hash=${extraRun.packet && extraRun.packet.packet_hash === extraManifest.packet_hash}`);

// Portable walk (no rg dependency — a missing tool must not make this assertion vacuous):
// every `buildReviewPacket(` in src/**/*.js must be the definition or the review.js call.
const lines = [];
(function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { walk(full); continue; }
    if (!ent.name.endsWith('.js')) continue;
    fs.readFileSync(full, 'utf8').split('\n').forEach((text, i) => {
      if (text.includes('buildReviewPacket(')) lines.push(`${full}:${i + 1}:${text}`);
    });
  }
}(path.join(root, 'src')));
const unexpected = lines.filter((line) => !line.includes(`${path.sep}runners${path.sep}review.js:`)
  && !line.includes(`${path.sep}runners${path.sep}review-packet.js:`));
console.log(`builder_callers=${lines.length}`);
console.log(`unexpected_callers=${unexpected.length}`);
if (unexpected.length) console.log(unexpected.join('\n'));
NODE
)"
assert_eq "0" "$?" "review-runner real-builder packet extras exit 0: $PKT_OUT"
assert_contains "$PKT_OUT" "missing_defaults=0" "MANIFEST deny_list contains all 8 defaults (RED at base 10c50297: denyList not passed)"
assert_contains "$PKT_OUT" "has_extra=true" "MANIFEST deny_list contains extras"
assert_contains "$PKT_OUT" "denied_secret=true" "extra pattern denies planted secret/leak.txt"
assert_contains "$PKT_OUT" "hash_differs=true" "packet_hash differs from default-list build"
assert_contains "$PKT_OUT" "unexpected_callers=0" "buildReviewPacket( is called only from review.js (definition in review-packet.js)"
assert_contains "$PKT_OUT" "builder_callers=2" "the walk saw both the definition and the review.js call (not vacuous)"

# RED at base fd4ea3a6: missing=review.buildPacketOnce; three jobs each call buildReviewPacket
SHARED_OUT="$(node - "$REPO_ROOT" "$PKT_REPO" "$PKT_BASE" "$PKT_CAND" "$PKT_DIFF" "$PKT_SPEC" "$PKT_STUB" "$TEST_TMP" <<'NODE'
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = process.argv[2];
const repo = process.argv[3];
const base = process.argv[4];
const cand = process.argv[5];
const diff = process.argv[6];
const spec = process.argv[7];
const stub = process.argv[8];
const tmp = process.argv[9];
const review = require(path.join(root, 'src', 'runners', 'review'));
const rp = require(path.join(root, 'src', 'runners', 'review-packet'));
let builds = 0;
let hashes = 0;
const origBuild = rp.buildReviewPacket;
rp.buildReviewPacket = function wrappedBuild(...args) {
  builds += 1;
  return origBuild.apply(this, args);
};
const origHash = rp.hashPacketDir;
rp.hashPacketDir = function wrappedHash(...args) {
  hashes += 1;
  return origHash.apply(this, args);
};
const identity = { repo, baseSha: base, candidateSha: cand, diffFile: diff, specFile: spec, denyExtra: [] };
const shared = review.buildPacketOnce(identity);
hashes = 0;
rp.buildReviewPacket = function wrappedBuild(...args) {
  builds += 1;
  return origBuild.apply(this, args);
};
rp.hashPacketDir = function wrappedHash(...args) {
  hashes += 1;
  return origHash.apply(this, args);
};
const args = [
  '--runner', 'codex', '--model', 'gpt-5.5',
  '--diff-file', diff, '--spec-file', spec, '--bin', stub,
];
const prepared = [0, 1, 2].map(() => review.prepareReviewLaunch(args, {
  scriptPath: stub,
  blindDiscovery: true,
  packet: { repo, baseSha: base, candidateSha: cand, denyExtra: [] },
  sharedPacket: shared,
}));
const hashesEq = prepared.every((p) => !p.skipLaunch && p.launchEnv.AUTOPILOT_REVIEW_PACKET_HASH === shared.packet_hash);
const distinct = new Set(prepared.map((p) => p.launchEnv.AUTOPILOT_REVIEW_PACKET_DIR));
const noneShared = [...distinct].every((d) => path.resolve(d) !== path.resolve(shared.packet_dir));
console.log(`shared_hash_equal=${hashesEq}`);
console.log(`distinct_dirs=${distinct.size}`);
console.log(`none_shared_dir=${noneShared}`);
console.log(`build_count=${builds}`);
console.log(`hash_count=${hashes}`);
for (const p of prepared) {
  if (p.blindCwd) fs.rmSync(p.blindCwd, { recursive: true, force: true });
}
builds = 0;
const soloA = review.prepareReviewLaunch(args, {
  scriptPath: stub,
  blindDiscovery: true,
  packet: { repo, baseSha: base, candidateSha: cand, denyExtra: [] },
});
const keysA = Object.keys(soloA.launchEnv).filter((k) => k.startsWith('AUTOPILOT_REVIEW_PACKET')).sort().join(',');
const hashA = soloA.launchEnv.AUTOPILOT_REVIEW_PACKET_HASH;
const argsShapeA = soloA.launchArgs.map((a, i) => (String(a).includes(path.sep) ? `<path:${i}>` : a)).join(' ');
if (soloA.blindCwd) fs.rmSync(soloA.blindCwd, { recursive: true, force: true });
const soloB = review.prepareReviewLaunch(args, {
  scriptPath: stub,
  blindDiscovery: true,
  packet: { repo, baseSha: base, candidateSha: cand, denyExtra: [] },
});
const keysB = Object.keys(soloB.launchEnv).filter((k) => k.startsWith('AUTOPILOT_REVIEW_PACKET')).sort().join(',');
const hashB = soloB.launchEnv.AUTOPILOT_REVIEW_PACKET_HASH;
const argsShapeB = soloB.launchArgs.map((a, i) => (String(a).includes(path.sep) ? `<path:${i}>` : a)).join(' ');
if (soloB.blindCwd) fs.rmSync(soloB.blindCwd, { recursive: true, force: true });
console.log(`solo_hash_stable=${hashA === hashB && hashA === shared.packet_hash}`);
console.log(`solo_env_keys=${keysA === keysB && keysA === 'AUTOPILOT_REVIEW_PACKET_DIR,AUTOPILOT_REVIEW_PACKET_HASH'}`);
console.log(`solo_args_shape=${argsShapeA === argsShapeB}`);
const corruptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pkt-corrupt-'));
rp.materializePacket(shared.packet_dir, corruptRoot);
const victim = path.join(corruptRoot, 'tree', 'keep.txt');
fs.appendFileSync(victim, 'x');
const badShared = {
  packet_dir: corruptRoot,
  packet_hash: shared.packet_hash,
  manifest: shared.manifest,
  dispose() {},
};
const refused = review.prepareReviewLaunch(args, {
  scriptPath: stub,
  blindDiscovery: true,
  packet: { repo, baseSha: base, candidateSha: cand, denyExtra: [] },
  sharedPacket: badShared,
});
console.log(`skip_launch=${refused.skipLaunch === true}`);
console.log(`precondition=${refused.phase === 'precondition_failed' || String(refused.reason || refused.error && refused.error.message).includes('hash mismatch')}`);
shared.dispose();
fs.rmSync(corruptRoot, { recursive: true, force: true });
NODE
)"
assert_eq "0" "$?" "shared packet runner: $SHARED_OUT"
assert_contains "$SHARED_OUT" "shared_hash_equal=true" "three jobs one shared packet_hash (RED at base fd4ea3a6: per-seat builds)"
assert_contains "$SHARED_OUT" "distinct_dirs=3" "three distinct launch dirs"
assert_contains "$SHARED_OUT" "none_shared_dir=true" "launch dirs are not the shared dir"
assert_contains "$SHARED_OUT" "build_count=1" "exactly one buildReviewPacket for three shared jobs plus once from buildPacketOnce"
assert_contains "$SHARED_OUT" "hash_count=3" "N=3 hashPacketDir calls for three seats"
assert_contains "$SHARED_OUT" "solo_hash_stable=true" "batch of one without sharedPacket hash equals shared build"
assert_contains "$SHARED_OUT" "solo_env_keys=true" "batch of one env keys match"
assert_contains "$SHARED_OUT" "skip_launch=true" "mutated seat dir refused skipLaunch (RED at base fd4ea3a6: no skipLaunch on hash mismatch)"
assert_contains "$SHARED_OUT" "precondition=true" "mismatch is precondition_failed"

# BL-0524: a packet identity whose candidateSha is a full lowercase hex is passed as --head-sha.
# RED before the review.js append: appended=false.
HEAD_OUT="$(node - "$REPO_ROOT" "$PKT_REPO" "$PKT_BASE" "$PKT_CAND" "$PKT_DIFF" "$PKT_SPEC" "$PKT_STUB" <<'NODE'
const fs = require('fs');
const path = require('path');
const root = process.argv[2];
const repo = process.argv[3];
const base = process.argv[4];
const cand = process.argv[5];
const diff = process.argv[6];
const spec = process.argv[7];
const stub = process.argv[8];
const review = require(path.join(root, 'src', 'runners', 'review'));
const baseArgs = [
  '--runner', 'codex', '--model', 'gpt-5.5',
  '--diff-file', diff, '--spec-file', spec, '--bin', stub,
];
function launch(args, options) {
  const prepared = review.prepareReviewLaunch(args, {
    scriptPath: stub,
    blindDiscovery: true,
    ...options,
  });
  if (prepared.blindCwd) fs.rmSync(prepared.blindCwd, { recursive: true, force: true });
  return prepared.launchArgs || [];
}
function headValue(argv) {
  const i = argv.indexOf('--head-sha');
  return i < 0 ? '' : argv[i + 1];
}
const caller = baseArgs.slice();
const appended = launch(caller, {
  packet: { repo, baseSha: base, candidateSha: cand, denyExtra: [] },
});
const supplied = 'b'.repeat(40);
const withFlag = [...baseArgs, '--head-sha', supplied];
const kept = launch(withFlag, {
  packet: { repo, baseSha: base, candidateSha: cand, denyExtra: [] },
});
const noPacketCaller = baseArgs.slice();
const noPacket = launch(noPacketCaller, {});
const refCaller = baseArgs.slice();
const refName = launch(refCaller, {
  packet: { repo, baseSha: base, candidateSha: 'HEAD', denyExtra: [] },
});
console.log(`appended=${headValue(appended) === cand && appended.filter((a) => a === '--head-sha').length === 1}`);
console.log(`caller_untouched=${!caller.includes('--head-sha')}`);
console.log(`not_duplicated=${kept.filter((a) => a === '--head-sha').length === 1 && headValue(kept) === supplied}`);
console.log(`absent_no_packet=${!noPacket.includes('--head-sha') && !noPacketCaller.includes('--head-sha')}`);
console.log(`ref_unchanged=${!refName.includes('--head-sha') && !refCaller.includes('--head-sha')}`);
NODE
)"
assert_eq "0" "$?" "packet head_sha launch: $HEAD_OUT"
assert_contains "$HEAD_OUT" "appended=true" "packet candidateSha is appended as --head-sha (RED before review.js append)"
assert_contains "$HEAD_OUT" "caller_untouched=true" "the caller's args array is not mutated"
assert_contains "$HEAD_OUT" "not_duplicated=true" "a caller-supplied --head-sha is kept and not duplicated"
assert_contains "$HEAD_OUT" "absent_no_packet=true" "no packet option leaves args without --head-sha"
assert_contains "$HEAD_OUT" "ref_unchanged=true" "a non-hex candidateSha is not passed as --head-sha"

# RED at base 7f5d6ee8: no scripts/lib/review-fanout.js (ENOENT)
FANOUT="$REPO_ROOT/scripts/lib/review-fanout.js"
test -x "$FANOUT"
assert_eq "0" "$?" "review-fanout.js is executable"
STUB_DIR="$TEST_TMP/fanout-stubs"
mkdir -p "$STUB_DIR"
for pair in 2:a 3:b 4:c; do
  secs="${pair%%:*}"
  id="${pair##*:}"
  cat > "$STUB_DIR/dispatch-$id.sh" <<STUB
#!/usr/bin/env bash
sleep $secs
printf '{"runner":"stub","model":"%s","status":"reviewed","verdict":"SHIP-AS-IS","findings":"","no_finding_proof":"none","raw_log":"ok","error":null}\\n' "$id"
STUB
  chmod +x "$STUB_DIR/dispatch-$id.sh"
done
cat > "$STUB_DIR/hang.sh" <<'STUB'
#!/usr/bin/env bash
exec sleep 30
STUB
chmod +x "$STUB_DIR/hang.sh"
cat > "$STUB_DIR/ok.sh" <<'STUB'
#!/usr/bin/env bash
printf '{"runner":"stub","model":"ok","status":"reviewed","verdict":"SHIP-AS-IS","findings":"","no_finding_proof":"none","raw_log":"ok","error":null}\n'
STUB
chmod +x "$STUB_DIR/ok.sh"

FAN_OUT="$(FANOUT="$FANOUT" STUB_DIR="$STUB_DIR" python3 - <<'PY'
import json, os, subprocess, time
root = os.environ["FANOUT"]
stubs = os.environ["STUB_DIR"]
jobs = {
  "jobs": [
    {"id": "a", "argv": [os.path.join(stubs, "dispatch-a.sh")], "cwd": stubs, "env": dict(os.environ), "stdin_file": None, "timeout_seconds": 20},
    {"id": "b", "argv": [os.path.join(stubs, "dispatch-b.sh")], "cwd": stubs, "env": dict(os.environ), "stdin_file": None, "timeout_seconds": 20},
    {"id": "c", "argv": [os.path.join(stubs, "dispatch-c.sh")], "cwd": stubs, "env": dict(os.environ), "stdin_file": None, "timeout_seconds": 20},
  ]
}
t0 = time.time()
p = subprocess.run(["node", root], input=json.dumps(jobs), text=True, capture_output=True)
elapsed = time.time() - t0
rows = json.loads(p.stdout.strip())
print(f"exit={p.returncode}")
print(f"order={','.join(r['id'] for r in rows)}")
starts = [r['started_at'] for r in rows]
ends = [r['ended_at'] for r in rows]
print(f"overlap={'true' if max(starts) < min(ends) else 'false'}")
print(f"wall_lt_sum={'true' if elapsed < (2+3+4)-1 else 'false'}")
PY
)"
assert_contains "$FAN_OUT" "exit=0" "fanout three-job helper exits 0"
assert_contains "$FAN_OUT" "order=a,b,c" "fanout returns rows in job order"
assert_contains "$FAN_OUT" "overlap=true" "fanout jobs overlap in wall time"
assert_contains "$FAN_OUT" "wall_lt_sum=true" "fanout wall is less than sequential sum minus 1s"

TO_OUT="$(FANOUT="$FANOUT" STUB_DIR="$STUB_DIR" python3 - <<'PY'
import json, os, subprocess
root = os.environ["FANOUT"]
stubs = os.environ["STUB_DIR"]
jobs = {
  "jobs": [
    {"id": "hang", "argv": [os.path.join(stubs, "hang.sh")], "cwd": stubs, "env": dict(os.environ), "stdin_file": None, "timeout_seconds": 1},
    {"id": "ok", "argv": [os.path.join(stubs, "ok.sh")], "cwd": stubs, "env": dict(os.environ), "stdin_file": None, "timeout_seconds": 10},
  ]
}
p = subprocess.run(["node", root], input=json.dumps(jobs), text=True, capture_output=True)
rows = json.loads(p.stdout.strip())
print(f"exit={p.returncode}")
print(f"hang_signal={rows[0].get('signal')}")
print(f"ok_status={rows[1].get('status')}")
PY
)"
assert_contains "$TO_OUT" "exit=0" "timed-out job still yields an array at exit 0"
assert_contains "$TO_OUT" "hang_signal=SIG" "timed-out job reports a signal"
assert_contains "$TO_OUT" "ok_status=0" "sibling job still completes"

# Host dogfood 2026-09-18 (claude-native seat on the helper itself) + depth-0 repro: three helper
# defects, each RED at 30b69a1a. (1) a child that exits before draining stdin made the pending
# write EPIPE an uncaught exception — the whole fan-out died and EVERY sibling's result was lost;
# (2) per-chunk toString split multibyte sequences at 64 KiB pipe boundaries (U+FFFD);
# (3) process.stdout.write + process.exit truncated any result array past ~64 KiB.
HELPER_OUT="$(FANOUT="$FANOUT" TEST_TMP="$TEST_TMP" node - <<'NODE'
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const fanout = process.env.FANOUT;
const tmp = process.env.TEST_TMP;
const big = path.join(tmp, 'fanout-big-stdin.txt');
fs.writeFileSync(big, 'x'.repeat(8 * 1024 * 1024));
const run = (jobs) => spawnSync(process.execPath, [fanout], { input: JSON.stringify({ jobs }), maxBuffer: 64 * 1024 * 1024 });
// (1) fast exit before stdin drains, with a sibling
const r1 = run([
  { id: 'a', argv: ['/bin/sh', '-c', 'head -c 10 >/dev/null; exit 3'], cwd: '/tmp', env: {}, stdin_file: big, timeout_seconds: 10 },
  { id: 'b', argv: ['/bin/echo', 'ok'], cwd: '/tmp', env: {}, timeout_seconds: 10 },
]);
let rows1 = null; try { rows1 = JSON.parse(r1.stdout.toString('utf8')); } catch (_e) { rows1 = null; }
console.log(`epipe_array=${Array.isArray(rows1) && rows1.length === 2 && rows1[0].status === 3 && rows1[1].status === 0 && rows1[1].stdout === 'ok\n'}`);
// (2)+(3) 300k multibyte characters (≈900 KB) come back exact, in one parseable array
const text = '\u00e9\u4e2d'.repeat(150000);
const r2 = run([{ id: 'u', argv: [process.execPath, '-e', 'process.stdout.write("\\u00e9\\u4e2d".repeat(150000))'], cwd: '/tmp', env: {}, timeout_seconds: 20 }]);
let rows2 = null; try { rows2 = JSON.parse(r2.stdout.toString('utf8')); } catch (_e) { rows2 = null; }
console.log(`utf8_exact=${Array.isArray(rows2) && rows2[0].status === 0 && rows2[0].stdout === text && !rows2[0].stdout.includes('\uFFFD')}`);
NODE
)"
assert_contains "$HELPER_OUT" "epipe_array=true" "a child exiting before stdin drains does not kill the fan-out (RED at 30b69a1a: uncaught EPIPE, no array)"
assert_contains "$HELPER_OUT" "utf8_exact=true" "300k multibyte chars across pipe chunks come back exact in a >64 KiB array (RED at 30b69a1a: U+FFFD / truncated)"

IDENT_OUT="$(node - "$REPO_ROOT" "$DIFF" "$STUB_VERDICT" <<'NODE'
const path = require('path');
const assert = require('assert');
const root = process.argv[2];
const diff = process.argv[3];
const stub = process.argv[4];
const { dispatchReviewJson, dispatchReviewJsonBatch } = require(path.join(root, 'src', 'runners', 'review'));
const args = ['--runner', 'codex', '--model', 'gpt-5.5', '--diff-file', diff, '--bin', stub];
const single = dispatchReviewJson(args);
const batch = dispatchReviewJsonBatch([{ args }])[0];
// Field-by-field identity of the WHOLE object (result JSON, envelope, packet fields): the
// batch of one and the single dispatch share one launch path, so nothing may differ.
// (second review 🟡 batch-identity-weak: the earlier check compared four fields only.)
// Per-run nonces (dispatch run id, mktemp raw-log suffix) differ by construction on every
// dispatch, and the envelope digests are functions of the text that carries them — those are
// normalized; every other field of the whole object must be strictly equal.
const norm = (o) => JSON.parse(JSON.stringify(o, (k, v) => {
  if (k === 'error' && v instanceof Error) return String(v);
  if (k === 'output_digests' || k === 'receipt_digest') return '<digest-of-normalized-text>';
  if (typeof v === 'string') {
    return v
      .replace(/dispatch-review-log-[A-Za-z0-9]{6}/g, 'dispatch-review-log-NONCE')
      .replace(/review-\d+-\d+-[0-9a-f]{4}/g, 'review-NONCE');
  }
  return v;
}));
assert.deepStrictEqual(norm(batch), norm(single));
console.log('batch_of_one_identity=true');
NODE
)"
assert_contains "$IDENT_OUT" "batch_of_one_identity=true" "batch of one matches dispatchReviewJson field-by-field"

finalize_test
