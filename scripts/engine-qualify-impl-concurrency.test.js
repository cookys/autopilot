#!/usr/bin/env node
// isolation-exempt: 資格考的考試沙箱會起 bwrap，隔離裡開不了第二層
// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';

require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo

// engine-qualify-impl-concurrency.test.js — tests parallel implementer qualification
// (`--concurrency <n>`, endpoint_max_running registry default, seat-file concurrency).
// Proves:
//   (a) concurrency=4 runs multiple cases simultaneously (stub timestamps peak overlap > 1)
//   (b) every case gets a distinct cwd and distinct TMPDIR
//   (c) ledger / exchanges / usage / progress jsonl have complete fields and exact row counts,
//       and row.concurrency records the effective concurrency
//   (d) a single case stub failure does not abort the administration (all other cases complete),
//       and non-harness engine_unavailable stays scored while harness-owned aborts at cap
//   (e) dispatch_reservation cap is never exceeded under concurrency=4
//   (f) same seed yields identical case set, per-case outcomes, corpus_pass, family_lines_hash
//       between concurrency=1 and concurrency=4 (grading is order-independent)
//   (g) endpoint_max_running lookup, cloud default 1, CLI flag / seat-file validation
//   (h) negative control: sequential execution (concurrency=1) fails the overlap predicate (> 1)

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { runImplQualification, resolveImplConcurrency } = require('./engine-qualify');

let assertions = 0;
function check(value, message) { assertions += 1; assert.ok(value, message); }
function equal(actual, expected, message) { assertions += 1; assert.deepStrictEqual(actual, expected, message); }

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-impl-conc-test-'));

// Sweep-line peak concurrency over [start_ms, end_ms] intervals.
// Uses strict overlap (start < other.end): adjacent non-overlapping intervals
// from sequential execution yield peak = 1.
function maxOverlap(intervals) {
  const events = [];
  for (const iv of intervals) {
    events.push({ t: iv.start_ms, delta: 1 });
    events.push({ t: iv.end_ms, delta: -1 });
  }
  // End (-1) before Start (+1) at identical timestamps so back-to-back sequential
  // intervals do not look overlapping.
  events.sort((a, b) => (a.t - b.t) || (a.delta - b.delta));
  let active = 0;
  let peak = 0;
  for (const ev of events) {
    active += ev.delta;
    if (active > peak) peak = active;
  }
  return peak;
}

function assertParallelOverlap(intervals, label = 'concurrency overlap') {
  const peak = maxOverlap(intervals);
  if (peak <= 1) {
    throw new Error(`${label}: expected peak concurrent overlap > 1, got ${peak}`);
  }
  return peak;
}

function readJsonl(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return [];
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const digest = (ch) => ch.repeat(64);
function baseOptions(storeDir, dispatchBin, extra = {}) {
  return {
    role: 'implementer',
    trials: 2,
    emitRow: false,
    store: storeDir,
    taskClasses: ['bounded_implementation'],
    domains: ['repository'],
    languages: ['en'],
    tools: ['git_commit'],
    engine: 'fake-impl-conc-engine',
    model: 'fake-impl-conc-model',
    modelVersion: '2026-12-10',
    versionSource: 'operator-asserted',
    runner: 'grok',
    runnerVersion: '1.0.5',
    family: 'test-family',
    harnessVersion: 'impl-harness-v1',
    effort: 'high',
    promptConfigHash: digest('a'),
    semanticFingerprint: digest('b'),
    containmentFingerprint: digest('c'),
    dispatchBin,
    panelReadOnlyBinds: [],
    panelEnvironment: [],
    providerEnvironment: [],
    ...extra,
  };
}

// Build a timing + environment recording stub dispatcher.
// Supports modes:
//   - 'noop_sleep': sleeps sleepMs, records start/end/cwd/tmpdir/branch, returns no_op + usage
//   - 'fail_one': fails the first matching branch (failBranch) with status:'failure' exit 1, others no_op
//   - 'unavail_structured': returns harness_structured engine_unavailable exit 1
//   - 'unavail_plain': returns non-harness engine_unavailable exit 1
function makeStub(name, config) {
  const logFile = path.join(tempRoot, `${name}-events.jsonl`);
  const jsFile = path.join(tempRoot, `${name}.js`);
  const shFile = path.join(tempRoot, `${name}.sh`);
  fs.writeFileSync(jsFile, `'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
function opt(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; }
const branch = opt('--branch');
const cfg = ${JSON.stringify(config)};
const startMs = Date.now();
function done() {
  const endMs = Date.now();
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    branch,
    pid: process.pid,
    cwd: process.cwd(),
    tmpdir: process.env.TMPDIR || null,
    start_ms: startMs,
    end_ms: endMs,
  }) + '\\n');
  const usage = {
    input_tokens: 120,
    output_tokens: 30,
    reasoning_tokens: 0,
    total_tokens: 150,
    source: 'stub-telemetry',
  };
  if (cfg.mode === 'fail_one' && branch === cfg.failBranch) {
    process.stdout.write(JSON.stringify({
      status: 'failure',
      runner: 'grok',
      model: 'fake-impl-conc-model',
      branch,
      base: 'HEAD',
      commit: null,
      files_changed: 0,
      wall_secs: (endMs - startMs) / 1000,
      usage,
      error: 'injected single-case failure',
      error_category: 'model_failure',
    }) + '\\n');
    process.exit(1);
  }
  if (cfg.mode === 'unavail_structured') {
    process.stdout.write(JSON.stringify({
      status: 'engine_unavailable',
      runner: 'grok',
      model: 'fake-impl-conc-model',
      branch,
      base: 'HEAD',
      commit: null,
      files_changed: 0,
      error: 'endpoint unreachable',
      provider_error: { source: 'harness_structured', runner: 'cc-shim', http_status: 503, field: 'api_error_status' },
    }) + '\\n');
    process.exit(1);
  }
  if (cfg.mode === 'unavail_plain') {
    process.stdout.write(JSON.stringify({
      status: 'engine_unavailable',
      runner: 'grok',
      model: 'fake-impl-conc-model',
      branch,
      base: 'HEAD',
      commit: null,
      files_changed: 0,
      usage,
      error: 'worker claimed unavailable',
    }) + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    status: 'no_op',
    runner: 'grok',
    model: 'fake-impl-conc-model',
    branch,
    base: 'HEAD',
    commit: null,
    files_changed: 0,
    worktree: null,
    wall_secs: (endMs - startMs) / 1000,
    usage,
    error: null,
  }) + '\\n');
  process.exit(0);
}
setTimeout(done, cfg.sleepMs || 0);
`);
  fs.writeFileSync(shFile, `#!/usr/bin/env bash\nexec ${process.execPath} ${jsFile} "$@"\n`);
  fs.chmodSync(shFile, 0o755);
  return { shFile, logFile };
}

function withSeed(seed, fn) {
  const prev = process.env.AUTOPILOT_QUALIFY_SEED;
  process.env.AUTOPILOT_QUALIFY_SEED = seed;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_QUALIFY_SEED;
    else process.env.AUTOPILOT_QUALIFY_SEED = prev;
  }
}

try {
  // ── (a)(b)(c) concurrency=4 overlap > 1, distinct cwd & TMPDIR, complete JSONL sinks ──
  const stubA = makeStub('conc4', { mode: 'noop_sleep', sleepMs: 180 });
  const storeA = fs.mkdtempSync(path.join(tempRoot, 'store-a-'));
  const rawA = fs.mkdtempSync(path.join(tempRoot, 'raw-a-'));
  const resConc4 = withSeed('conc-parity-seed', () => runImplQualification(
    baseOptions(storeA, stubA.shFile, { rawDir: rawA, concurrency: 4 }),
  ));

  const eventsA = readJsonl(stubA.logFile);
  equal(eventsA.length, 24, '(a) concurrency=4 dispatched all 24 cases');
  const peakA = assertParallelOverlap(eventsA, '(a) concurrency=4');
  check(peakA >= 2 && peakA <= 4, `(a) concurrency=4 peak overlap is in [2..4] (got ${peakA})`);

  // (b) every case gets a distinct cwd and distinct TMPDIR
  const cwdsA = new Set(eventsA.map((e) => e.cwd));
  const tmpdirsA = new Set(eventsA.map((e) => e.tmpdir).filter(Boolean));
  equal(cwdsA.size, 24, '(b) every case ran in its own distinct cwd');
  equal(tmpdirsA.size, 24, '(b) every case received its own distinct TMPDIR');
  check(eventsA.every((e) => e.cwd !== e.tmpdir), '(b) case cwd and TMPDIR are separate directories');
  check(eventsA.every((e) => !fs.existsSync(e.cwd) && !fs.existsSync(e.tmpdir)),
    '(b) per-case cwd and TMPDIR are cleaned up after the administration');

  // (c) JSONL files: valid JSON, exact row counts, complete fields, row.concurrency recorded
  const ledgerA = readJsonl(path.join(rawA, 'impl-dispatch-ledger.jsonl'));
  const exchangesA = readJsonl(path.join(rawA, 'impl-exchanges.jsonl'));
  const usageA = readJsonl(path.join(rawA, 'implementer-usage.jsonl'));
  const progressA = readJsonl(path.join(rawA, 'implementer-progress.jsonl'));
  equal(ledgerA.length, 24, '(c) impl-dispatch-ledger.jsonl has 24 rows');
  equal(exchangesA.length, 24, '(c) impl-exchanges.jsonl has 24 rows');
  equal(usageA.length, 24, '(c) implementer-usage.jsonl has 24 rows');
  equal(progressA.length, 24, '(c) implementer-progress.jsonl has 24 rows');
  equal(resConc4.row.concurrency, 4, '(c) emitted row records concurrency=4');
  equal(resConc4.row.usage.n_cases, 24, '(c) usage.n_cases is 24');
  equal(resConc4.row.usage.n_cases_expected, 24, '(c) usage.n_cases_expected is 24');
  equal(resConc4.row.usage.cases_complete, true, '(c) usage.cases_complete is true');
  equal(resConc4.row.usage.total_tokens, 24 * 150, '(c) usage.total_tokens sums all 24 cases');
  check(ledgerA.every((r) => typeof r.trial_id === 'string' && typeof r.case_id === 'string'
    && typeof r.family === 'string' && r.dispatcher_called === true && typeof r.outcome === 'string'),
  '(c) every ledger row has trial_id, case_id, family, dispatcher_called, outcome');
  check(usageA.every((r) => r.input_tokens === 120 && r.output_tokens === 30 && r.total_tokens === 150
    && Number.isFinite(r.wall_s) && r.wall_s >= 0 && typeof r.solved === 'boolean'),
  '(c) every usage row carries input_tokens, output_tokens, total_tokens, wall_s, solved');
  check(progressA.every((r) => r.role === 'implementer' && r.requests === 1 && r.input_tokens === 120
    && Number.isFinite(r.wall_s) && Number.isFinite(r.cumulative_wall_s)),
  '(c) every progress row carries role, requests, input_tokens, wall_s, cumulative_wall_s');
  // Progress cumulative_wall_s must be monotonically non-decreasing (serialized single writer).
  for (let i = 1; i < progressA.length; i += 1) {
    check(progressA[i].cumulative_wall_s >= progressA[i - 1].cumulative_wall_s,
      `(c) progress cumulative_wall_s monotonic at row ${i}`);
  }
  // Emitted row with concurrency=4 passes the real engine-scorecard.js record binding!
  const rec4 = spawnSync(process.execPath, [path.join(__dirname, 'engine-scorecard.js'), 'record'], {
    input: JSON.stringify(resConc4.row),
    env: { ...process.env, ENGINE_SCORECARD_DIR: storeA, ENGINE_CAPABILITY_DIR: storeA },
    encoding: 'utf8',
  });
  equal(rec4.status, 0, `(c) engine-scorecard record accepts row with concurrency=4: ${rec4.stderr}`);

  // ── (h) Negative control + (f) Determinism parity (concurrency=1 vs concurrency=4) ──
  const stubSeq = makeStub('seq1', { mode: 'noop_sleep', sleepMs: 40 });
  const storeSeq = fs.mkdtempSync(path.join(tempRoot, 'store-seq-'));
  const rawSeq = fs.mkdtempSync(path.join(tempRoot, 'raw-seq-'));
  const resSeq1 = withSeed('conc-parity-seed', () => runImplQualification(
    baseOptions(storeSeq, stubSeq.shFile, { rawDir: rawSeq, concurrency: 1 }),
  ));
  const eventsSeq = readJsonl(stubSeq.logFile);
  equal(eventsSeq.length, 24, '(h) concurrency=1 dispatched all 24 cases');
  equal(maxOverlap(eventsSeq), 1, '(h) negative control: sequential run has peak overlap === 1');
  assert.throws(
    () => assertParallelOverlap(eventsSeq, 'sequential negative control'),
    /expected peak concurrent overlap > 1, got 1/,
    '(h) negative control: overlap assertion FAILS when execution is sequential (concurrency=1)',
  );
  assertions += 1;
  equal(resSeq1.row.concurrency, 1, '(f) sequential row records concurrency=1');

  // (f) Same seed: identical case set, per-case outcomes, corpus_pass, family_lines_hash, capability_score
  const mapOutcomes = (rows) => new Map(rows.map((r) => [`${r.trial_id}|${r.case_id}|${r.family}`, r.outcome]));
  const ledgerSeq = readJsonl(path.join(rawSeq, 'impl-dispatch-ledger.jsonl'));
  const map1 = mapOutcomes(ledgerSeq);
  const map4 = mapOutcomes(ledgerA);
  equal([...map4.keys()].sort(), [...map1.keys()].sort(), '(f) same seed produces identical case set');
  for (const [k, outcome1] of map1.entries()) {
    equal(map4.get(k), outcome1, `(f) same seed produces identical outcome for ${k}`);
  }
  equal(resConc4.row.quality.corpus_pass, resSeq1.row.quality.corpus_pass, '(f) identical corpus_pass');
  equal(resConc4.row.capability_score, resSeq1.row.capability_score, '(f) identical capability_score');
  equal(resConc4.row.status, resSeq1.row.status, '(f) identical row.status');
  equal(resConc4.verdict.reason, resSeq1.verdict.reason, '(f) identical deterministic verdict.reason');
  equal(
    resConc4.evidence.trials.map((t) => ({
      trial_id: t.trial_id,
      cases_total: t.cases_total,
      cases_passed: t.cases_passed,
      family_lines_hash: t.family_lines_hash,
    })),
    resSeq1.evidence.trials.map((t) => ({
      trial_id: t.trial_id,
      cases_total: t.cases_total,
      cases_passed: t.cases_passed,
      family_lines_hash: t.family_lines_hash,
    })),
    '(f) identical per-trial pass counts and family_lines_hash',
  );

  // ── (d) One case stub failure does not abort the remaining 23 cases ─────────
  const failBranch = eventsSeq[0].branch;
  const stubFail = makeStub('fail-one', { mode: 'fail_one', sleepMs: 40, failBranch });
  const storeFail = fs.mkdtempSync(path.join(tempRoot, 'store-fail-'));
  const rawFail = fs.mkdtempSync(path.join(tempRoot, 'raw-fail-'));
  const resFail = withSeed('conc-parity-seed', () => runImplQualification(
    baseOptions(storeFail, stubFail.shFile, { rawDir: rawFail, concurrency: 4 }),
  ));
  const eventsFail = readJsonl(stubFail.logFile);
  equal(eventsFail.length, 24, '(d) single-case stub failure still completes all 24 cases');
  const ledgerFail = readJsonl(path.join(rawFail, 'impl-dispatch-ledger.jsonl'));
  equal(ledgerFail.length, 24, '(d) ledger has all 24 rows after single-case failure');
  const failedRow = ledgerFail.find((r) => r.dispatch_status === 'failure');
  check(Boolean(failedRow), '(d) the failed case is recorded with dispatch_status=failure');
  equal(failedRow.outcome, 'contract_violation', '(d) failed case outcome is contract_violation');
  equal(failedRow.dispatch_error_class, 'model_failure', '(d) failed case preserves dispatch_error_class');
  equal(resFail.verdict.administration_outcome, 'completed', '(d) administration completes instead of aborting');

  // Non-harness engine_unavailable (worker text / exit 1 without harness_structured) does NOT abort
  const stubPlainUnavail = makeStub('unavail-plain', { mode: 'unavail_plain', sleepMs: 30 });
  const storePlainU = fs.mkdtempSync(path.join(tempRoot, 'store-plain-u-'));
  const resPlainU = withSeed('conc-unavail-plain', () => runImplQualification(
    baseOptions(storePlainU, stubPlainUnavail.shFile, { concurrency: 4, testTruncateAfterCases: 6 }),
  ));
  equal(resPlainU.verdict.administration_outcome, 'completed',
    '(d) non-harness engine_unavailable does not trigger infra_abort');
  equal(resPlainU.started_cases, 6, '(d) all 6 truncated non-harness cases ran');

  // Harness-owned engine_unavailable DOES trip engine_unavailable_cap (2) and stops further launches
  const stubStructUnavail = makeStub('unavail-struct', { mode: 'unavail_structured', sleepMs: 40 });
  const storeStructU = fs.mkdtempSync(path.join(tempRoot, 'store-struct-u-'));
  const resStructU = withSeed('conc-unavail-struct', () => runImplQualification(
    baseOptions(storeStructU, stubStructUnavail.shFile, { concurrency: 4 }),
  ));
  equal(resStructU.row.status, 'no_verdict', '(d) harness-owned engine_unavailable yields no_verdict');
  equal(resStructU.row.administration_outcome, 'infra_abort', '(d) harness-owned engine_unavailable aborts with infra_abort');
  equal(resStructU.row.concurrency, 4, '(d) no_verdict row also records concurrency');
  const structEvents = readJsonl(stubStructUnavail.logFile);
  check(structEvents.length >= 2 && structEvents.length <= 8,
    `(d) engine_unavailable_cap stopped launching new cases well before 24 (dispatched=${structEvents.length})`);

  // ── (e) Budget cap (dispatch_reservation) never overspends under concurrency=4 ──
  const stubBud = makeStub('budget-cap', { mode: 'noop_sleep', sleepMs: 80 });
  const storeBud = fs.mkdtempSync(path.join(tempRoot, 'store-bud-'));
  const resBud = withSeed('conc-budget-seed', () => runImplQualification(
    baseOptions(storeBud, stubBud.shFile, { concurrency: 4, testReservationOverride: 3 }),
  ));
  const budEvents = readJsonl(stubBud.logFile);
  equal(budEvents.length, 3, '(e) dispatch_reservation=3 under concurrency=4 dispatches at most 3 cases (no overspend)');
  equal(resBud.row.status, 'no_verdict', '(e) depleted reservation yields no_verdict');
  equal(resBud.row.administration_outcome, 'insufficient_budget', '(e) depleted reservation reports insufficient_budget');
  equal(resBud.evidence, null, '(e) depleted reservation writes no evidence');

  // Zero reservation under concurrency=4 dispatches 0 cases
  const stubBud0 = makeStub('budget-cap-0', { mode: 'noop_sleep', sleepMs: 20 });
  const storeBud0 = fs.mkdtempSync(path.join(tempRoot, 'store-bud0-'));
  const resBud0 = withSeed('conc-budget0-seed', () => runImplQualification(
    baseOptions(storeBud0, stubBud0.shFile, { concurrency: 4, testReservationOverride: 0 }),
  ));
  check(!fs.existsSync(stubBud0.logFile), '(e) dispatch_reservation=0 under concurrency=4 dispatches 0 cases');
  equal(resBud0.row.administration_outcome, 'insufficient_budget', '(e) zero reservation reports insufficient_budget');

  // Zero wall cap under concurrency=4 dispatches 0 cases -> infra_abort
  const stubWall0 = makeStub('wall-cap-0', { mode: 'noop_sleep', sleepMs: 20 });
  const storeWall0 = fs.mkdtempSync(path.join(tempRoot, 'store-wall0-'));
  const resWall0 = withSeed('conc-wall0-seed', () => runImplQualification(
    baseOptions(storeWall0, stubWall0.shFile, { concurrency: 4, testWallSecondsOverride: 0 }),
  ));
  check(!fs.existsSync(stubWall0.logFile), '(e) zero wall deadline under concurrency=4 dispatches 0 cases');
  equal(resWall0.row.status, 'no_verdict', '(e) zero wall deadline yields no_verdict');

  // ── (g) Default resolution: endpoint_max_running registry, cloud default 1, CLI & seat file ──
  const customRegistry = path.join(tempRoot, 'local-sandbox-endpoints.json');
  fs.writeFileSync(customRegistry, JSON.stringify({
    local_sandbox_endpoints: ['qwen_local'],
    local_gateway_hosts: [],
    endpoint_max_running: { qwen_local: 4, custom_ep: 6 },
  }));
  equal(resolveImplConcurrency({}), 1, '(g) cloud engine without --endpoint defaults to 1');
  equal(resolveImplConcurrency({ endpointBinding: { name: 'unlisted_ep' }, testEndpointRegistryPath: customRegistry }),
    1, '(g) endpoint absent from endpoint_max_running defaults to 1');
  equal(resolveImplConcurrency({ endpointBinding: { name: 'qwen_local' }, testEndpointRegistryPath: customRegistry }),
    4, '(g) named endpoint reads endpoint_max_running from registry');
  equal(resolveImplConcurrency({ endpointBinding: { name: 'CUSTOM_EP' }, testEndpointRegistryPath: customRegistry }),
    6, '(g) endpoint_max_running lookup is case-insensitive');
  equal(resolveImplConcurrency({ concurrency: 3, endpointBinding: { name: 'qwen_local' }, testEndpointRegistryPath: customRegistry }),
    3, '(g) explicit --concurrency overrides endpoint_max_running');

  // Named endpoint runtime default integration (using unlisted-for-bwrap endpoint 'custom_ep' on grok?
  // Note: CLI restricts --endpoint to cc-shim, while programmatic runImplQualification accepts endpointBinding lookup)
  const savedEp = {
    url: process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_URL,
    tok: process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_TOKEN,
  };
  process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_URL = 'https://custom-ep.example/v1';
  process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_TOKEN = 'synthetic-token';
  try {
    const stubEp = makeStub('ep-default', { mode: 'noop_sleep', sleepMs: 120 });
    const storeEp = fs.mkdtempSync(path.join(tempRoot, 'store-ep-'));
    const resEp = withSeed('conc-ep-seed', () => runImplQualification(
      baseOptions(storeEp, stubEp.shFile, {
        endpoint: 'custom_ep',
        testEndpointRegistryPath: customRegistry,
        testTruncateAfterCases: 8,
      }),
    ));
    equal(resEp.row.concurrency, 6, '(g) --endpoint picks up endpoint_max_running=6 automatically');
    const epEvents = readJsonl(stubEp.logFile);
    equal(epEvents.length, 8, '(g) endpoint-default run dispatched 8 truncated cases');
    check(maxOverlap(epEvents) > 1, `(g) endpoint-default run overlapped (peak=${maxOverlap(epEvents)})`);
  } finally {
    if (savedEp.url === undefined) delete process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_URL;
    else process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_URL = savedEp.url;
    if (savedEp.tok === undefined) delete process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_TOKEN;
    else process.env.AUTOPILOT_ENDPOINT_CUSTOM_EP_TOKEN = savedEp.tok;
  }

  // CLI flag validation: non-implementer role rejects --concurrency, invalid values exit 2
  const cliBadZero = spawnSync(process.execPath, [
    path.join(__dirname, 'engine-qualify.js'), 'implementer',
    '--engine', 'e', '--model', 'm', '--model-version', 'v', '--runner', 'grok',
    '--runner-version', '1', '--family', 'f', '--harness-version', 'h', '--effort', 'high',
    '--prompt-config-hash', digest('a'), '--semantic-fingerprint', digest('b'), '--containment-fingerprint', digest('c'),
    '--task-class', 'bounded_implementation', '--domain', 'repository', '--language', 'en', '--tool', 'git_commit',
    '--concurrency', '0',
  ], { encoding: 'utf8' });
  equal(cliBadZero.status, 2, '(g) CLI --concurrency 0 exits 2');

  const cliNonImpl = spawnSync(process.execPath, [
    path.join(__dirname, 'engine-qualify.js'), 'reviewer',
    '--engine', 'e', '--model', 'm', '--model-version', 'v', '--runner', 'grok',
    '--runner-version', '1', '--family', 'f', '--harness-version', 'h', '--effort', 'high',
    '--prompt-config-hash', digest('a'), '--semantic-fingerprint', digest('b'), '--containment-fingerprint', digest('c'),
    '--task-class', 'code_review', '--domain', 'repository', '--language', 'en', '--tool', 'diff_read',
    '--panel-cmd', 'true', '--concurrency', '4',
  ], { encoding: 'utf8' });
  equal(cliNonImpl.status, 2, '(g) CLI --concurrency on reviewer exits 2');
  check(/implementer-only/.test(cliNonImpl.stderr), '(g) non-implementer refusal mentions implementer-only');

  // Seat file optional concurrency: accepted by schema, visible in seat-preview, overridable by CLI flag
  const gen = require(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'));
  const corpusVer = `${gen.CORPUS.corpus_version}.${gen.GENERATOR_VERSION}`;
  const seatFile = path.join(tempRoot, 'seat-conc.json');
  fs.writeFileSync(seatFile, JSON.stringify({
    engine: 'fake-model',
    model: 'fake-model',
    model_version: '2026-12-10',
    runner: 'grok',
    role: 'implementer',
    effort: 'high',
    prompt_config_hash: digest('a'),
    corpus_version: corpusVer,
    concurrency: 3,
  }));
  const prevSeat = spawnSync(process.execPath, [
    path.join(__dirname, 'engine-qualify.js'), 'seat-preview',
    '--seat-file', seatFile, '--runner-version', '1.0.5', '--family', 'xai',
  ], { encoding: 'utf8' });
  equal(prevSeat.status, 0, `(g) seat-preview accepts seat file with concurrency=3: ${prevSeat.stderr}`);
  const prevDoc = JSON.parse(prevSeat.stdout);
  equal(prevDoc.argv.concurrency, 3, '(g) seat-preview carries seat file concurrency=3');
  equal(prevDoc.sources.concurrency, 'seat', '(g) seat-preview sources concurrency as seat');

  const prevFlag = spawnSync(process.execPath, [
    path.join(__dirname, 'engine-qualify.js'), 'seat-preview',
    '--seat-file', seatFile, '--runner-version', '1.0.5', '--family', 'xai', '--concurrency', '5',
  ], { encoding: 'utf8' });
  equal(prevFlag.status, 0, '(g) seat-preview allows explicit --concurrency override');
  const prevFlagDoc = JSON.parse(prevFlag.stdout);
  equal(prevFlagDoc.argv.concurrency, 5, '(g) explicit --concurrency wins over seat file');
  equal(prevFlagDoc.sources.concurrency, 'flag', '(g) seat-preview sources overridden concurrency as flag');

  const badSeatFile = path.join(tempRoot, 'seat-bad-conc.json');
  fs.writeFileSync(badSeatFile, JSON.stringify({
    engine: 'fake-model',
    model: 'fake-model',
    model_version: '2026-12-10',
    runner: 'grok',
    role: 'implementer',
    effort: 'high',
    prompt_config_hash: digest('a'),
    corpus_version: corpusVer,
    concurrency: 0,
  }));
  const prevBad = spawnSync(process.execPath, [
    path.join(__dirname, 'engine-qualify.js'), 'seat-preview',
    '--seat-file', badSeatFile, '--runner-version', '1.0.5', '--family', 'xai',
  ], { encoding: 'utf8' });
  equal(prevBad.status, 4, '(g) seat file with concurrency=0 exits 4 (schema-invalid)');

  // Full CLI invocation with --concurrency 4 --emit-row
  const stubCli = makeStub('cli-conc4', { mode: 'noop_sleep', sleepMs: 100 });
  const storeCli = fs.mkdtempSync(path.join(tempRoot, 'store-cli-'));
  const rawCli = fs.mkdtempSync(path.join(tempRoot, 'raw-cli-'));
  const cliRun = spawnSync(process.execPath, [
    path.join(__dirname, 'engine-qualify.js'), 'implementer',
    '--engine', 'cli-e', '--model', 'cli-m', '--model-version', 'v1', '--runner', 'grok',
    '--runner-version', '1.0.5', '--family', 'test-family', '--harness-version', 'h1', '--effort', 'high',
    '--prompt-config-hash', digest('a'), '--semantic-fingerprint', digest('b'), '--containment-fingerprint', digest('c'),
    '--task-class', 'bounded_implementation', '--domain', 'repository', '--language', 'en', '--tool', 'git_commit',
    '--store', storeCli, '--raw-dir', rawCli, '--dispatch-bin', stubCli.shFile,
    '--version-source', 'operator-asserted', '--concurrency', '4', '--emit-row',
  ], {
    env: { ...process.env, AUTOPILOT_QUALIFY_SEED: 'cli-conc-seed' },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  equal(cliRun.status, 1, `(g) CLI --concurrency 4 finishes failed exam cleanly (stderr: ${cliRun.stderr.slice(0, 200)})`);
  const cliRow = JSON.parse(cliRun.stdout.trim());
  equal(cliRow.concurrency, 4, '(g) CLI --emit-row includes concurrency=4');
  check(maxOverlap(readJsonl(stubCli.logFile)) > 1, '(g) CLI --concurrency 4 achieved parallel overlap > 1');

  process.stdout.write(`PASS [engine-qualify-impl-concurrency] ${assertions} assertions\n`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
