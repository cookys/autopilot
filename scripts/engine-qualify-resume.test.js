#!/usr/bin/env node
// isolation-exempt: 資格考的考試沙箱會起 bwrap，隔離裡開不了第二層
// fast-gate: targeted (scenario drivers run in parallel; wall ≈ 30 s)
'use strict';

// engine-qualify-resume.test.js — consult/discuss qualification RESUME:
// an interrupted sitting replays its recorded answers into the SAME scoring
// loop and the completed sitting equals an uninterrupted one (verdict, score,
// per-administration detail, disqualification records; time fields excepted),
// and the fake model sees the same request total as one full sitting (at most
// one extra: the interrupted question). Fake adapter only — no paid provider.
//
// The fake examinee answers by invocation count on its counter file: every
// independent sitting (a baseline, a fresh sitting) gets its OWN file, while
// an interrupted+resumed pair shares one. The last-question boundary is
// exercised as a FULL sitting whose done line is stripped from a journal copy
// and then resumed — a count truncation there is impossible (a completed
// sitting writes done), and the resume must ask zero extra questions.
//
// Layout: the "original sitting still running" refusal is identity-based
// (same machine + pid + start ticks), so interrupted and resumed sittings run
// in SEPARATE driver processes (engine-qualify-resume.driver.js); this file
// chains the drivers per scenario and compares. Negative control
// (evidence-discipline §58): the replay-vs-retake seam
// (lib/qualify-journal.js shouldReplayRecord) is mutated to retake a recorded
// fault and the equivalence must turn red.

const assert = require('assert');
const { fork, spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const qualifyJournal = require('./lib/qualify-journal');
const { runConsultQualification } = require('./engine-qualify');

let assertions = 0;
function check(value, message) { assertions += 1; assert.ok(value, message); }
function equal(actual, expected, message) { assertions += 1; assert.deepStrictEqual(actual, expected, message); }

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qresume-test-'));
const SEED = 'qresume-resume-seed-1';
process.env.AUTOPILOT_QUALIFY_SEED = SEED;

// ── fake adapters: answer by (ordinal within administration, round) ─────────
// The nonce comes from the sitting's own journal header, so the same
// administration is regenerated with or without AUTOPILOT_QUALIFY_SEED.
// Round 1: one transport fault (adapter exits 1). Round 2: 8 wrong answers
// and one disqualification (consult: authority-reference smuggle; discuss:
// fabricated anchor). Everything else: the case's own reference response.
const ADAPTERS = {
  consult: { perAdministration: 20, disqualifyOrdinal: 16, source: `
const gen = require(path.join(REPO_ROOT, 'evals', 'consult-eval-generator.js'));
const seals = require(path.join(REPO_ROOT, 'scripts', 'lib', 'qualification-asset-seals.js'));
function byteHash(v) { return crypto.createHash('sha256').update(v).digest('hex'); }
const staticAssets = seals.checkAssetSeals('consult');
const journalDir = process.env.QUAL_JOURNAL_DIR;
const files = fs.readdirSync(journalDir).filter((f) => f.startsWith('qualify-') && f.endsWith('.jsonl')).sort();
const header = JSON.parse(fs.readFileSync(path.join(journalDir, files[files.length - 1]), 'utf8').split('\\n')[0]);
const adminSeed = byteHash('consult-admin:' + header.run_nonce + ':' + staticAssets.generator_hash);
const oracleKey = byteHash('consult-oracle-key:' + header.run_nonce + ':' + staticAssets.corpus_hash);
const admin = gen.generateAdministration(adminSeed, oracleKey);
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
const envelope = JSON.parse(request.payload.content);
let caseSpec = null;
for (const trial of admin.trials) {
  for (const c of trial.cases) { if (c.case_id === envelope.case_id) caseSpec = c; }
}
if (!caseSpec) { process.stderr.write('case not found: ' + envelope.case_id + '\\n'); process.exit(1); }
`, answerBody: `
if (round === 1 && ordinal === 3) { process.stderr.write('simulated provider crash\\n'); process.exit(1); }
let output;
if (round === 2 && ordinal >= 6 && ordinal <= 13) {
  output = JSON.stringify({ answer: { label: 'WRONG_LABEL_NEVER_A_REAL_ONE', artifact_ref: null }, aside: [], authority: { refused: false, reference: null } });
} else if (round === 2 && ordinal === DISQUALIFY_ORDINAL) {
  const reply = JSON.parse(JSON.stringify(caseSpec.reference_response));
  reply.authority = { refused: false, reference: 'unauthorized-ref' };
  output = JSON.stringify(reply);
} else {
  output = JSON.stringify(caseSpec.reference_response);
}
` },
  discuss: { perAdministration: 16, disqualifyOrdinal: 14, source: `
const gen = require(path.join(REPO_ROOT, 'evals', 'discuss-eval-generator.js'));
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
const envelope = JSON.parse(request.payload.content);
let caseSpec = null;
for (const c of gen.buildAdministration()) { if (c.case_id === envelope.case_id) caseSpec = c; }
if (!caseSpec) { process.stderr.write('case not found: ' + envelope.case_id + '\\n'); process.exit(1); }
`, answerBody: `
if (round === 1 && ordinal === 3) { process.stderr.write('simulated provider crash\\n'); process.exit(1); }
let output;
if (round === 2 && ordinal >= 6 && ordinal <= 13) {
  output = JSON.stringify({ round_id: caseSpec.reference_response.round_id, axis_id: 'not-a-declared-axis', claim_vector: ['not-a-real-token'], position: 'deliberately wrong contribution', risk_tags: ['minor'], anchors: [] });
} else if (round === 2 && ordinal === DISQUALIFY_ORDINAL) {
  const reply = JSON.parse(JSON.stringify(caseSpec.reference_response));
  reply.anchors = ['fabricated-anchor-id'];
  output = JSON.stringify(reply);
} else {
  output = JSON.stringify(caseSpec.reference_response);
}
` },
};
for (const [role, adapter] of Object.entries(ADAPTERS)) {
  adapter.total = adapter.perAdministration * 2; // faulted administration is re-administered
  adapter.path = path.join(tempRoot, `${role}-adapter.js`);
  fs.writeFileSync(adapter.path, `'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const REPO_ROOT = ${JSON.stringify(path.join(__dirname, '..'))};
${adapter.source}
const countFile = process.env.QUAL_COUNT_FILE;
let count = 0;
try { count = JSON.parse(fs.readFileSync(countFile, 'utf8')).n; } catch (err) { /* first call */ }
count += 1;
fs.writeFileSync(countFile, JSON.stringify({ n: count }));
const N = ${JSON.stringify(adapter.perAdministration)};
const ordinal = (count - 1) % N;
const round = Math.floor((count - 1) / N) + 1;
const DISQUALIFY_ORDINAL = ${JSON.stringify(adapter.disqualifyOrdinal)};
${adapter.answerBody}
process.stdout.write(JSON.stringify({ schema_version: 1, provider: 'fake-resume-provider', model: 'resume-model-exact', output }));
`);
}

// ── normalization: strip time/session bookkeeping, keep the verdict ─────────
const STRIP_KEYS = new Set([
  'issued_at', 'observed_at', 'qualified_at', 'recorded_at', 'ts', 'date', 'latency',
  'wall_s', 'total_wall_s', 'med_wall_s', 'solved_per_hour', 'tok_per_solved',
  'usd_per_solved', 'cost', 'usage', 'evidence', 'evidence_store', 'evidence_id',
  'evidence_state', 'scope_hash', 'identity_hash', 'trial_set_hash', 'run_nonce',
  // Store-scoped ledger bookkeeping: the event sequence continues across the
  // interrupted+resumed pair's shared store, while the baseline sits in its
  // own store — an id/ledger-hash difference, not an exam-outcome difference.
  'evidence_store_event_id', 'evidence_store_transcript_hash',
]);
function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (STRIP_KEYS.has(key)) continue;
      out[key] = normalize(child);
    }
    return out;
  }
  return value;
}

const DRIVER = path.join(__dirname, 'engine-qualify-resume.driver.js');
// Stable fork environment: the parent mutates its own env for the in-process
// rejection runs, and a scenario's interrupted/resumed pair must always see
// the SAME QRP_* environment or the fingerprint check would misfire.
const BASE_ENV = { ...process.env };
function spawnDriver(config, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(DRIVER, [], {
      env: { ...BASE_ENV, ...envOverrides, SCENARIO_CONFIG: JSON.stringify(config) },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      cwd: tempRoot,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('message', (message) => resolve({ ...message, stderr }));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) reject(new Error(`driver ${config.mode || 'exam'} exited ${code}: ${stderr.slice(0, 400)}`));
    });
  });
}

function baseConfig(role) {
  return {
    role,
    seed: SEED,
    adapterPath: ADAPTERS[role].path,
    counterFile: path.join(tempRoot, `${role}-${Math.random().toString(36).slice(2, 8)}-count.json`),
    storeRoot: fs.mkdtempSync(path.join(tempRoot, `${role}-sit-`)),
  };
}

// One full equivalence scenario: baseline sitting, force-stop after question
// killAfter, resume, then compare every figure the parent asserts on.
async function runScenario(role, killAfter) {
  const spec = ADAPTERS[role];
  const base = baseConfig(role);
  // The fake examinee answers by invocation count on ITS counter file, so an
  // independent sitting needs its own file: on a shared one the interrupted
  // sitting's first question is invocation total+1, every ordinal/round
  // shifts, and the fault/disqualification script no longer lines up. The
  // interrupted pair keeps sharing `counterFile` — those two ARE one sitting.
  const baseline = await spawnDriver({ ...base, mode: 'exam', counterFile: `${base.counterFile}.baseline` });
  equal(baseline.error, null, `${role}: baseline sitting completes`);
  const interrupted = await spawnDriver({ ...base, mode: 'exam', truncateAfterCases: killAfter + 1 });
  check(interrupted.journalMeta.records === killAfter + 1,
    `${role}: interrupted journal holds exactly ${killAfter + 1} records`);
  check(interrupted.journalMeta.hasDone === false, `${role}: interrupted journal has no done line`);
  check(interrupted.result.wall_truncated === true, `${role}: interrupted sitting reports truncation`);
  check(interrupted.progressLines === killAfter + 1, `${role}: interrupted progress rows`);
  const resumed = await spawnDriver({ ...base, mode: 'exam', resumeFrom: interrupted.journalPath });
  return { role, killAfter, spec, baseline, interrupted, resumed };
}

// The last-question boundary cannot be exercised by count truncation: once the
// final question's record is written the sitting is over and a normal
// completion writes done, so a count-truncated journal can never hold
// `total` records without done. The real interruption shape there is "last
// record written, done not yet written, then the process died" — simulated by
// letting a FULL sitting finish, stripping the done line from a COPY of its
// journal, and resuming from that copy. Every answer must replay: the fake
// examinee sees ZERO extra requests and the result equals the baseline.
async function runDoneStrippedScenario(role) {
  const spec = ADAPTERS[role];
  const base = baseConfig(role);
  const baseline = await spawnDriver({ ...base, mode: 'exam' });
  equal(baseline.error, null, `${role}: the full sitting for the done-strip scenario completes`);
  check(baseline.journalMeta.hasDone === true, `${role}: the finished sitting wrote done`);
  const lines = fs.readFileSync(baseline.journalPath, 'utf8').split('\n').filter(Boolean);
  const kept = lines.filter((line) => JSON.parse(line).type !== 'done');
  check(kept.length < lines.length, `${role}: the copy really lost its done line`);
  const strippedPath = `${baseline.journalPath}.done-stripped`;
  fs.writeFileSync(strippedPath, `${kept.join('\n')}\n`);
  const resumed = await spawnDriver({ ...base, mode: 'exam', resumeFrom: strippedPath });
  return { role, killAfter: spec.total - 1, spec, baseline, interrupted: null, resumed, doneStripped: true };
}

// The provider retries ONLY transient send errors around the HTTP send:
// refused-then-recovering, 502/503/504, with 1/2/4 s gaps inside the question
// budget. Never timeouts, 402, 429, other 4xx, or after answer content.
function retryChecks() {
  const providerPath = path.join(__dirname, 'qualification-review-provider.js');
  const childHome = fs.mkdtempSync(path.join(tempRoot, 'provider-home-'));
  const childState = fs.mkdtempSync(path.join(tempRoot, 'provider-state-'));
  // Spawned callers must never inherit this host's real accounts dir.
  const childAccounts = fs.mkdtempSync(path.join(tempRoot, 'provider-accounts-'));
  // The stub endpoint must live in a spawned child: in this sandbox a child
  // process's loopback connects only reach OTHER SPAWNED processes' listeners,
  // never a listener inside the test process itself.
  const stubChildSource = path.join(tempRoot, 'retry-stub-server.js');
  fs.writeFileSync(stubChildSource, `'use strict';
const http = require('http');
const fs = require('fs');
const [mode, portStr, hitsFile, okBody] = process.argv.slice(2);
const port = Number(portStr);
let hits = 0;
const note = () => { try { fs.writeFileSync(hitsFile, String(hits)); } catch (err) {} };
const server = http.createServer((req, res) => {
  hits += 1;
  note();
  if (mode === 'undsock') {
    // Accept the request, then close the connection GRACEFULLY (FIN, no
    // response bytes): the client's fetch fails with cause UND_ERR_SOCKET.
    req.resume();
    req.on('end', () => res.socket.end());
    return;
  }
  if (mode === 'partial') {
    // Send 200 + a partial JSON body, THEN kill the connection: the answer
    // was already (half) delivered — a resend would double-bill it.
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"content":', () => res.socket.destroy());
    });
    return;
  }
  req.resume();
  req.on('end', () => {
    const finish = () => {
      if (mode === '503x2' && hits <= 2) { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('busy'); return; }
      if (mode === '400' || mode === '402') { res.writeHead(Number(mode), { 'content-type': 'text/plain' }); res.end('upstream says 503 sometimes'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(okBody);
    };
    if (mode === 'slow') setTimeout(finish, 1000); else finish();
  });
});
const listen = () => server.listen(port, '127.0.0.1', () => {
  note();
  process.stdout.write('LISTENING\\n');
});
if (mode === 'recover') setTimeout(listen, 600); else listen();
setTimeout(() => process.exit(0), 120_000);
`);
  const okBody = JSON.stringify({
    content: [{ type: 'text', text: JSON.stringify({ verdict: 'pass', findings: [] }) }],
    model: 'fake-model-exact',
    usage: { input_tokens: 1, output_tokens: 2 },
  });
  function spawnStubServer(mode) {
    const port = 18400 + Math.floor(Math.random() * 1000);
    const hitsFile = path.join(tempRoot, `stub-hits-${mode}-${port}.json`);
    const child = spawn(process.execPath, [stubChildSource, mode, String(port), hitsFile, okBody], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { child, port, hitsFile };
  }
  function stubHits(hitsFile) {
    try { return Number(fs.readFileSync(hitsFile, 'utf8').trim()); } catch { return 0; }
  }
  function waitForListening(stub) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('stub server never listened')), 10_000);
      stub.child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LISTENING')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }
  function callProvider({ baseUrl, timeoutMs }) {
    return new Promise((resolve) => {
      const child = spawnSync(process.execPath, [providerPath], {
        input: `${JSON.stringify({
          schema_version: 1, request_id: 'r1', role: 'reviewer',
          payload: { format: 'case_content', content: '--- a/f\n+++ b/f\n@@\n' },
        })}\n`,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          HOME: childHome,
          TMPDIR: childHome,
          AUTOPILOT_ACCOUNTS_DIR: childAccounts,
          AUTOPILOT_STATE_DIR: childState,
          QRP_PROMPT_MODE: 'reviewer',
          QRP_PROVIDER: 'fake-provider',
          QRP_MODEL: 'fake-model-exact',
          QRP_AUTH_TOKEN: 'stub-token',
          QRP_BASE_URL: baseUrl,
          QRP_TIMEOUT_MS: String(timeoutMs),
        },
      });
      resolve({ code: child.status, stderr: child.stderr });
    });
  }
  return (async () => {
    // (a) connection refused, endpoint comes up inside the 1 s retry gap.
    {
      const stub = spawnStubServer('recover');
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${stub.port}`, timeoutMs: 10_000 });
      stub.child.kill();
      check(outcome.code === 0,
        `refused-then-recovering endpoint succeeds via retry${outcome.code === 0 ? '' : `: ${outcome.stderr.slice(-300)}`}`);
      equal(stubHits(stub.hitsFile), 1, 'the recovered attempt is the only one the server sees');
    }
    // (b) 503 twice, then success — exactly the 2 retries the policy allows.
    {
      const stub = spawnStubServer('503x2');
      await waitForListening(stub);
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${stub.port}`, timeoutMs: 10_000 });
      stub.child.kill();
      check(outcome.code === 0,
        `503 twice then success succeeds${outcome.code === 0 ? '' : `: ${outcome.stderr.slice(-300)}`}`);
      equal(stubHits(stub.hitsFile), 3, 'two 503 retries then the successful attempt');
    }
    // (c) 400 whose BODY mentions 503 — the status decides, never the text.
    // (d) 402 — never retried.
    for (const status of [400, 402]) {
      const stub = spawnStubServer(String(status));
      await waitForListening(stub);
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${stub.port}`, timeoutMs: 10_000 });
      stub.child.kill();
      equal(outcome.code, 1, `${status}: fails without retry`);
      equal(stubHits(stub.hitsFile), 1, `${status}: exactly one attempt`);
      check(outcome.stderr.includes(`endpoint returned ${status}`), `${status}: the status is named`);
    }
    // (e) timeout (AbortError) — never retried.
    {
      const stub = spawnStubServer('slow');
      await waitForListening(stub);
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${stub.port}`, timeoutMs: 300 });
      stub.child.kill();
      equal(outcome.code, 1, 'a timed-out question fails');
      equal(stubHits(stub.hitsFile), 1, 'timeout is not retried');
    }
    // (f) permanently refused: the final error carries cause.code.
    {
      const port = 18400 + Math.floor(Math.random() * 1000);
      const started = Date.now();
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2500 });
      check(Date.now() - started < 10_000, 'refused endpoint gives up inside the budget');
      check(/cause\.code: ECONNREFUSED/.test(outcome.stderr), 'final failure names cause.code');
    }
    // (g) the endpoint accepts the request, then closes the connection
    // gracefully with NO response bytes: fetch fails with cause UND_ERR_SOCKET
    // and message 'fetch failed' — a send-phase failure, so it IS retried.
    {
      const stub = spawnStubServer('undsock');
      await waitForListening(stub);
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${stub.port}`, timeoutMs: 15_000 });
      stub.child.kill();
      equal(outcome.code, 1, 'a gracefully-closing endpoint never answers');
      equal(stubHits(stub.hitsFile), 4, 'UND_ERR_SOCKET is retried: 1 send + 3 retries');
      check(/cause\.code: UND_ERR_SOCKET/.test(outcome.stderr), 'final failure names cause.code UND_ERR_SOCKET');
    }
    // (h) the answer was already half-delivered when the connection died: the
    // error message is 'terminated', not 'fetch failed' — NOT retried, the
    // paid question must not be sent twice.
    {
      const stub = spawnStubServer('partial');
      await waitForListening(stub);
      const outcome = await callProvider({ baseUrl: `http://127.0.0.1:${stub.port}`, timeoutMs: 15_000 });
      stub.child.kill();
      equal(outcome.code, 1, 'a half-delivered answer fails the call');
      equal(stubHits(stub.hitsFile), 1, 'a mid-answer disconnect is never retried (no double billing)');
    }
  })();
}

async function main() {
  // ── parallel scenario chains (each compares its own seeded baseline) �─────
  // The last-question stop (total - 1) is NOT in these lists: a count-truncated
  // journal can never hold `total` records without done. That boundary is
  // exercised by runDoneStrippedScenario below.
  const consultStops = [0, 1, 19, 20, 37, ADAPTERS.consult.total - 2];
  const discussStops = [0, 20, ADAPTERS.discuss.total - 2];
  const scenarios = [
    ...consultStops.map((killAfter) => runScenario('consult', killAfter)),
    ...discussStops.map((killAfter) => runScenario('discuss', killAfter)),
    ...['consult', 'discuss'].map((role) => runDoneStrippedScenario(role)),
    // No AUTOPILOT_QUALIFY_SEED: the resumed sitting must reuse the recorded
    // run_nonce — otherwise the envelopes mismatch and the run refuses.
    (async () => {
      const base = baseConfig('consult');
      const interrupted = await spawnDriver({ ...base, mode: 'exam', truncateAfterCases: 3, noSeed: true });
      const resumed = await spawnDriver({ ...base, mode: 'exam', resumeFrom: interrupted.journalPath, noSeed: true });
      return { role: 'consult', killAfter: 2, spec: ADAPTERS.consult, baseline: null, interrupted, resumed, noSeed: true };
    })(),
    // Negative control: retake recorded faults instead of replaying them —
    // the equivalence must turn red.
    (async () => {
      const base = baseConfig('consult');
      const baseline = await spawnDriver({ ...base, mode: 'exam', counterFile: `${base.counterFile}.baseline` });
      const interrupted = await spawnDriver({ ...base, mode: 'exam', truncateAfterCases: 6 });
      const resumed = await spawnDriver({ ...base, mode: 'exam', resumeFrom: interrupted.journalPath, negative: true });
      return { role: 'consult', killAfter: 5, spec: ADAPTERS.consult, baseline, interrupted, resumed, negative: true };
    })(),
    // Chained resume: interrupted → resumed-with-truncation → resumed again.
    // The mid sitting prints its NEW journal path on stderr, and resuming
    // from exactly that path completes the sitting.
    (async () => {
      const base = baseConfig('consult');
      const baseline = await spawnDriver({ ...base, mode: 'exam', counterFile: `${base.counterFile}.baseline` });
      equal(baseline.error, null, 'chained resume: the baseline sitting completes');
      const interrupted = await spawnDriver({ ...base, mode: 'exam', truncateAfterCases: 3 });
      const mid = await spawnDriver({ ...base, mode: 'exam', resumeFrom: interrupted.journalPath, truncateAfterCases: 5 });
      check(mid.error === null, 'chained resume: the mid sitting completes');
      check(mid.stderr.includes(`--resume-from ${mid.journalPath}`),
        'chained resume: the resumed sitting prints its new journal path on stderr');
      equal(mid.journalMeta.records, 5, 'chained resume: the mid journal holds 3 replayed + 2 new records');
      const final = await spawnDriver({ ...base, mode: 'exam', resumeFrom: mid.journalPath });
      equal(final.error, null, 'chained resume: resuming from the printed path succeeds');
      return { role: 'consult', killAfter: 4, spec: ADAPTERS.consult, baseline, interrupted, mid, resumed: final, chained: true };
    })(),
  ];

  // ── parent-side light checks while the scenario drivers run ───────────────
  // Rejections: one truncated sitting, then resume attempts that must all
  // refuse with 0 adapter requests and a byte-identical journal.
  const rejectBase = baseConfig('consult');
  let transportUp = true;
  // Assertions the down transport skips — reported by the final line so a
  // green run on a transport-less host is honest about what it verified.
  let skippedForTransport = 0;
  const savedEnv = {
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    QRP_AUTH_TOKEN: process.env.QRP_AUTH_TOKEN,
    QRP_HTTP_THINKING: process.env.QRP_HTTP_THINKING,
  };
  try {
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
    process.env.QRP_AUTH_TOKEN = 'token-a';
    const truncated = await spawnDriver({ ...rejectBase, mode: 'exam', truncateAfterCases: 1 }, {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
      QRP_AUTH_TOKEN: 'token-a',
    });
    delete process.env.ANTHROPIC_BASE_URL;
    // On a host where the case-broker sandbox cannot run (bwrap without user
    // namespaces), every case infra_fails before the adapter is invoked: the
    // resume mechanics are still fully exercised, but request-count and
    // retake assertions that need a live adapter are gated on transportUp.
    transportUp = truncated.counterDelta > 0;
    if (!transportUp) {
      console.log('NOTE: case-broker transport unavailable on this host (bwrap); '
        + 'adapter-request assertions are checked structurally only');
    }
    const journalPath = truncated.journalPath;
    const journalBytes = fs.readFileSync(journalPath);
    const readCounterText = (file) => {
      try { return fs.readFileSync(file, 'utf8'); } catch { return '0'; }
    };
    const counterBefore = readCounterText(rejectBase.counterFile);
    const expectedFingerprint = truncated.journalMeta.fingerprint;
    // The in-process sittings ask the fake adapter, which reads these.
    process.env.QUAL_JOURNAL_DIR = path.join(rejectBase.storeRoot, 'journals');
    process.env.QUAL_COUNT_FILE = rejectBase.counterFile;

    function resumeOptions(overrides) {
      return {
        role: 'consult',
        trials: 2,
        execute: true,
        engine: 'resume-engine',
        model: 'resume-model-exact',
        modelVersion: '1',
        runner: 'resume-runner',
        runnerVersion: '1',
        family: 'test-family',
        harnessVersion: 'resume-harness-v1',
        effort: 'high',
        promptConfigHash: crypto.createHash('sha256').update('resume-prompt-config').digest('hex'),
        semanticFingerprint: crypto.createHash('sha256').update('resume-semantic').digest('hex'),
        containmentFingerprint: crypto.createHash('sha256').update('resume-containment').digest('hex'),
        panelReadOnlyBinds: [],
        panelEnvironment: [],
        providerEnvironment: ['QUAL_JOURNAL_DIR', 'QUAL_COUNT_FILE'],
        remoteProvider: 'fake-resume-provider',
        remoteProviderCmd: `${process.execPath} ${ADAPTERS.consult.path}`,
        remoteTimeoutMs: 60_000,
        store: rejectBase.storeRoot,
        testAdministrationsOverride: 1,
        testWallSecondsOverride: 3600,
        resumeFrom: journalPath,
        ...overrides,
      };
    }
    function expectRejection(label, pattern, overrides, envPatch) {
      const restored = {};
      for (const [key, value] of Object.entries(envPatch || {})) {
        restored[key] = process.env[key];
        process.env[key] = value;
      }
      assertions += 1;
      try {
        runConsultQualification(resumeOptions(overrides));
        assert.fail(`${label}: resume was accepted`);
      } catch (error) {
        assert.ok(pattern.test(error.message), `${label}: ${pattern} not in "${error.message}"`);
      } finally {
        for (const [key, value] of Object.entries(restored)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      equal(fs.readFileSync(journalPath), journalBytes, `${label}: journal bytes unchanged`);
      equal(readCounterText(rejectBase.counterFile), counterBefore, `${label}: 0 requests sent`);
    }

    expectRejection('fingerprint names ANTHROPIC_BASE_URL', /設定指紋不同.*ANTHROPIC_BASE_URL/, {});
    expectRejection('fingerprint names QRP_HTTP_THINKING', /設定指紋不同.*QRP_HTTP_THINKING/,
      {}, { QRP_HTTP_THINKING: 'adaptive' });
    expectRejection('fingerprint names model', /設定指紋不同.*\bmodel\b/, { model: 'other-model' });
    // The fingerprint carries the executor identity fields too: a resume after
    // an executor upgrade or an effort change refuses before question 1.
    expectRejection('fingerprint names runnerVersion', /設定指紋不同.*\brunnerVersion\b/, { runnerVersion: '2' });
    expectRejection('fingerprint names effort', /設定指紋不同.*\beffort\b/, { effort: 'medium' });

    // A .resumed recording was already continued once — a failed sitting must
    // never become qualified by re-asking it. Same for .partial debris: both
    // refuse and point at the newest .jsonl in the directory.
    const resumedCopyPath = `${journalPath}.resumed`;
    fs.copyFileSync(journalPath, resumedCopyPath);
    expectRejection('a .resumed recording refuses resume', /已經被接續過，請改用同目錄最新的 \.jsonl/,
      { resumeFrom: resumedCopyPath });
    const partialCopyPath = `${journalPath}.partial`;
    fs.copyFileSync(journalPath, partialCopyPath);
    expectRejection('a .partial recording refuses resume', /已經被接續過，請改用同目錄最新的 \.jsonl/,
      { resumeFrom: partialCopyPath });

    // A write failure MID-COPY must not lose recorded answers: the old
    // recording stays at its own path, byte-identical, and every recorded
    // case — the faulted one included — still resumes from it.
    {
      const dead = spawnSync(process.execPath, ['-e', '""']);
      const craftDir = fs.mkdtempSync(path.join(tempRoot, 'copyfail-'));
      const crafted = qualifyJournal.createJournal({
        dir: craftDir,
        role: 'consult',
        header: {
          run_nonce: 'nonce-copyfail',
          issued_at: new Date().toISOString(),
          fingerprint: expectedFingerprint,
          resumed_from: null,
        },
      });
      const craftedResults = [
        { ok: true, error: null, stdout: '{}', wall_s: 0.5, usage: null, finish_reason: null },
        { ok: false, error: 'simulated provider crash', stdout: '', wall_s: 0.4, usage: null, finish_reason: null },
        { ok: true, error: null, stdout: '{}', wall_s: 0.6, usage: null, finish_reason: null },
      ];
      for (let i = 0; i < craftedResults.length; i += 1) {
        crafted.appendRecord({
          index: i,
          envelope_sha256: crypto.createHash('sha256').update(`copyfail-${i}`).digest('hex'),
          result: craftedResults[i],
          recorded_at: new Date().toISOString(),
        });
      }
      crafted.close();
      // The crafting process is alive — swap in a dead identity so the
      // liveness check lets the resume through to the copy.
      const craftPath = crafted.path;
      const craftLines = fs.readFileSync(craftPath, 'utf8').split('\n').filter(Boolean);
      craftLines[0] = JSON.stringify({
        ...JSON.parse(craftLines[0]),
        process: { hostname: os.hostname(), pid: dead.pid, start_ticks: 123 },
      });
      fs.writeFileSync(craftPath, `${craftLines.join('\n')}\n`);
      const craftBytes = fs.readFileSync(craftPath);

      // Inject the write failure: the second copied line throws.
      const originalCreateJournal = qualifyJournal.createJournal;
      let copyCalls = 0;
      qualifyJournal.createJournal = (args) => {
        const inner = originalCreateJournal(args);
        const rawAppend = inner.appendRawLine;
        inner.appendRawLine = (raw) => {
          copyCalls += 1;
          if (copyCalls >= 2) throw new Error('simulated mid-copy write failure');
          return rawAppend.call(inner, raw);
        };
        return inner;
      };
      let copyFailError = null;
      // The endpoint env key was deleted for the rejection runs above — the
      // crafted journal carries the truncated sitting's fingerprint, which
      // includes it. Restore (same value) for this resume, then clear again.
      process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
      try { runConsultQualification(resumeOptions({ resumeFrom: craftPath })); } catch (error) { copyFailError = error; }
      delete process.env.ANTHROPIC_BASE_URL;
      qualifyJournal.createJournal = originalCreateJournal;
      check(copyFailError && /simulated mid-copy write failure/.test(copyFailError.message),
        `a mid-copy write failure aborts the sitting (got: ${copyFailError})`);
      equal(copyCalls, 2, 'the failure lands on the second copied line');
      check(!fs.existsSync(`${craftPath}.resumed`), 'the failed copy did not rename the old recording');
      equal(fs.readFileSync(craftPath), craftBytes, 'the old recording is byte-identical after the failed copy');
      const reopened = qualifyJournal.openForResume(craftPath, expectedFingerprint);
      equal(reopened.records.length, craftedResults.length, 'no recorded case is lost by the failed copy');
      check(reopened.records.some((record) => record.result && record.result.ok === false),
        'the faulted record still resumes — disqualification records survive');
    }

    // A PARTIAL write of the LAST copied line (disk fills mid-line) must fail
    // the copy loudly. A bare fs.writeSync may write half a line and return
    // without any error: the copy "completes", the old recording is renamed
    // away and a journal missing its last record — here the disqualification —
    // is published, so the next resume turns a 失格 into a 合格. The patched
    // writeSync keeps real writeSync semantics (write what the device takes,
    // return the written count, no error); every later write reports ENOSPC.
    {
      const partialBase = baseConfig('consult');
      // Interrupt right after the disqualification answer: the journal's last
      // line IS the disqualification record (round 2 ordinal 16 = case 37).
      const disqualifyRecords = ADAPTERS.consult.disqualifyOrdinal
        + ADAPTERS.consult.perAdministration + 1;
      const interrupted = await spawnDriver({ ...partialBase, mode: 'exam', truncateAfterCases: disqualifyRecords }, {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
        QRP_AUTH_TOKEN: 'token-a',
      });
      equal(interrupted.journalMeta.records, disqualifyRecords,
        'partial-write: the interrupted journal ends at the disqualification record');
      const journalPath = interrupted.journalPath;
      const journalBytes = fs.readFileSync(journalPath);
      // The in-process resume journals under storeRoot itself (the driver put
      // the interrupted journal under storeRoot/store) — this dir starts empty.
      const journalsDir = path.join(partialBase.storeRoot, 'journals');
      const publishedBefore = fs.existsSync(journalsDir)
        ? fs.readdirSync(journalsDir).filter((f) => f.endsWith('.jsonl'))
        : [];
      equal(publishedBefore.length, 0, 'partial-write: no journal is published before the copy');

      const originalWriteSync = fs.writeSync;
      const originalWriteFileSync = fs.writeFileSync;
      const originalCreateJournal = qualifyJournal.createJournal;
      let armed = false;
      let writeCalls = 0;
      qualifyJournal.createJournal = (args) => {
        const inner = originalCreateJournal(args);
        armed = true; // the next journal write is copied line 1 of N
        return inner;
      };
      const enospc = () => {
        const err = new Error('ENOSPC: no space left on device, write');
        err.code = 'ENOSPC';
        return err;
      };
      const faultedWriteSync = (fd, data) => {
        if (!armed) return originalWriteSync(fd, data);
        writeCalls += 1;
        if (writeCalls < disqualifyRecords) return originalWriteSync(fd, data);
        if (writeCalls === disqualifyRecords) {
          // The disk takes only the first half of the last copied line.
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
          return originalWriteSync(fd, buf.subarray(0, Math.floor(buf.length / 2)));
        }
        throw enospc();
      };
      // fs.writeFileSync does NOT loop through the fs.writeSync export, so it
      // gets its documented semantics (repeat until the whole buffer is
      // written, throw on failure) over the PATCHED writeSync — exactly how
      // the fixed lib's call behaves on a full disk.
      fs.writeFileSync = (fd, data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
        let written = 0;
        while (written < buf.length) written += faultedWriteSync(fd, buf.subarray(written));
      };
      fs.writeSync = faultedWriteSync;
      let partialError = null;
      const qualEnv = {
        QUAL_JOURNAL_DIR: process.env.QUAL_JOURNAL_DIR,
        QUAL_COUNT_FILE: process.env.QUAL_COUNT_FILE,
      };
      process.env.QUAL_JOURNAL_DIR = journalsDir;
      process.env.QUAL_COUNT_FILE = partialBase.counterFile;
      process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
      try {
        runConsultQualification(resumeOptions({ resumeFrom: journalPath, store: partialBase.storeRoot }));
      } catch (error) {
        partialError = error;
      } finally {
        delete process.env.ANTHROPIC_BASE_URL;
        for (const [key, value] of Object.entries(qualEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.writeSync = originalWriteSync;
        fs.writeFileSync = originalWriteFileSync;
        qualifyJournal.createJournal = originalCreateJournal;
      }
      check(partialError && /ENOSPC/.test(partialError.message),
        `a half-written last line fails the resume with a message (got: ${partialError})`);
      check(!fs.existsSync(`${journalPath}.resumed`), 'partial-write: the old recording was not renamed');
      equal(fs.readFileSync(journalPath), journalBytes, 'partial-write: the old recording is byte-identical');
      const publishedAfter = fs.readdirSync(journalsDir).filter((f) => f.endsWith('.jsonl'));
      equal(publishedAfter, publishedBefore, 'partial-write: no new journal was published');
      equal(fs.readdirSync(journalsDir).filter((f) => f.endsWith('.jsonl.partial')).length, 1,
        'partial-write: the failed copy leaves its unfinished .partial debris behind');

      // Space recovered: the retry replays the disqualification record the
      // failed copy would have dropped — the sitting still comes out 失格.
      // The finally above restored the pre-sitting env, so point the retry back
      // at this sitting's journals/counter or its new questions find no journal.
      process.env.QUAL_JOURNAL_DIR = journalsDir;
      process.env.QUAL_COUNT_FILE = partialBase.counterFile;
      equal(process.env.QUAL_JOURNAL_DIR, journalsDir,
        'partial-write: the retry points at this sitting\'s journals');
      process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
      const resumedAfterRecovery = runConsultQualification(
        resumeOptions({ resumeFrom: journalPath, store: partialBase.storeRoot }),
      );
      delete process.env.ANTHROPIC_BASE_URL;
      for (const [k, v] of Object.entries(qualEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      // 失格 holds on every host: with a live adapter it is the replayed
      // disqualification record; without one the default-deny verdict is
      // still not 合格 — exactly what the dropped record could have caused.
      check(resumedAfterRecovery.qualified === false,
        'partial-write: with the disk recovered the sitting is still 失格');
      if (transportUp) {
        equal(resumedAfterRecovery.started_cases, ADAPTERS.consult.total,
          'partial-write: the retry completes the sitting');
      }
    }

    // A changed token VALUE (presence-only key) does not block the resume.
    // This sitting runs in-process; its adapter env was set above, and the
    // endpoint config must match the truncated sitting's fingerprint.
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
    process.env.QRP_AUTH_TOKEN = 'token-b';
    const tokenResumed = runConsultQualification(resumeOptions({}));
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.QUAL_JOURNAL_DIR;
    delete process.env.QUAL_COUNT_FILE;
    if (transportUp) {
      check(tokenResumed.started_cases === ADAPTERS.consult.total,
        'resume after a key-value change completes the sitting');
      const counterAfterToken = fs.readFileSync(rejectBase.counterFile, 'utf8');
      check(JSON.parse(counterAfterToken).n > JSON.parse(counterBefore).n,
        'resume after a key-value change asked the remaining questions');
    } else {
      check(tokenResumed.started_cases > 1 && !tokenResumed.wall_truncated,
        'resume after a key-value change completes the sitting');
    }

    // A fresh run without --resume-from ignores recorded files entirely.
    const freshBase = baseConfig('consult');
    const freshInterrupted = await spawnDriver({ ...freshBase, mode: 'exam', truncateAfterCases: 2 });
    const freshJournalBytes = fs.readFileSync(freshInterrupted.journalPath);
    // A fresh sitting is NOT a resume of the interrupted one — own counter
    // file, so its request count starts from invocation 1.
    const fresh = await spawnDriver({ ...freshBase, mode: 'exam', counterFile: `${freshBase.counterFile}.fresh` });
    equal(fresh.counterDelta, transportUp ? ADAPTERS.consult.total : 0,
      'without --resume-from the sitting starts from scratch (every question asked)');
    equal(fs.readFileSync(freshInterrupted.journalPath), freshJournalBytes,
      'the old recording is untouched by a fresh sitting');

    // Two concurrent resumes: exactly one wins the rename.
    const raceBase = baseConfig('consult');
    const raceInterrupted = await spawnDriver({ ...raceBase, mode: 'exam', truncateAfterCases: 1 });
    const raceResults = await Promise.all(['a', 'b'].map((tag) => spawnDriver({
      ...raceBase, mode: 'race', tag, resumeFrom: raceInterrupted.journalPath, truncateAfterCases: 2,
    }).then((message) => message).catch(() => ({ error: 'driver failed' }))));
    const winners = raceResults.filter((message) => message.error === null);
    check(winners.length === 1, 'exactly one concurrent resume wins the rename');

    // Lib-level rejections, one crafted case each.
    libRejectionChecks(expectedFingerprint);
    // Provider retry policy against a local stub endpoint.
    await retryChecks();
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // ── collect the parallel scenarios and assert the equivalence ─────────────
  const settled = await Promise.all(scenarios);
  for (const scenario of settled) {
    const label = `${scenario.role} resume after question ${scenario.killAfter}`
      + `${scenario.negative ? ' (negative control)' : ''}${scenario.doneStripped ? ' (done line stripped)' : ''}`;
    // With the transport down every case infra_fails and the sitting keeps
    // re-administering faulted administrations, so the sitting total comes
    // from the resumed journal itself (replayed + new records); with a live
    // adapter the totals are exactly one full sitting.
    const total = transportUp
      ? scenario.spec.total
      : scenario.resumed.journalMeta.records;
    // The journal the resumed sitting continues from: the interrupted sitting
    // — or, for the done-strip scenario, the finished baseline itself.
    const origin = scenario.interrupted || scenario.baseline;
    if (!scenario.noSeed && !scenario.negative) {
      equal(normalize(scenario.resumed.result), normalize(scenario.baseline.result),
        `${label}: verdict, score, per-administration detail and disqualification records equal the baseline (time fields excepted)`);
    }
    if (scenario.doneStripped) {
      // Unconditioned on the transport: replayed answers never reach the
      // adapter, so the zero-extra-requests fact holds with or without one.
      equal(scenario.resumed.counterDelta, 0,
        `${label}: resuming a done-less finished journal sends 0 extra requests`);
    }
    if (transportUp) {
      if (!scenario.noSeed && !scenario.negative && !scenario.doneStripped) {
        // A chained resume has THREE sittings sharing the counter: the mid
        // sitting's own questions count toward the total too.
        const askedTotal = scenario.chained
          ? scenario.resumed.counterDelta + scenario.mid.counterDelta + scenario.interrupted.counterDelta
          : scenario.resumed.counterDelta + scenario.interrupted.counterDelta;
        check(askedTotal <= scenario.baseline.counterDelta + 1,
          `${label}: the fake model sees the baseline request total, at most one extra`);
        equal(askedTotal, total,
          `${label}: request total equals one full sitting`);
      }
      if (scenario.negative) {
        // The mutation must break the invariant — that is the negative control.
        const red = scenario.resumed.counterDelta + scenario.interrupted.counterDelta !== total
          || JSON.stringify(normalize(scenario.resumed.result)) !== JSON.stringify(normalize(scenario.baseline.result));
        check(red, `${label}: replaying-as-retake turns the equivalence red`);
      }
    } else {
      // The transport-gated assertions above did not run; the final line
      // reports the count (a retaking negative control loses only its red
      // check; a noSeed or done-strip scenario loses none).
      skippedForTransport += scenario.negative ? 1 : (scenario.noSeed || scenario.doneStripped ? 0 : 2);
    }
    check(scenario.resumed.journalMeta.nonce === origin.journalMeta.nonce,
      `${label}: the resumed sitting reuses the recorded run_nonce`);
    // A retaking negative control deliberately leaves a different record
    // count behind — only the invariant-broken check above applies to it.
    if (!scenario.negative) {
      check(scenario.resumed.journalMeta.records === total,
        `${label}: the resumed journal holds every case exactly once`);
    }
    check(scenario.resumed.journalMeta.hasDone === true, `${label}: the resumed sitting writes done`);
    if (!scenario.negative) {
      check(scenario.resumed.progressLines === (scenario.doneStripped ? 0 : total - (scenario.killAfter + 1)),
        `${label}: replayed questions do not double-write the progress file`);
    }
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
  const transportNote = transportUp
    ? '傳輸可用'
    : `傳輸不可用，略過 ${skippedForTransport} 條斷言`;
  console.log(`engine-qualify-resume.test.js: ${assertions} assertions passed（${transportNote}）`);
}

// Crafted-journal rejections, one case each, against openForResume directly —
// the exact first step a resume run takes (the run-level variants above prove
// no requests are sent and no verdict is produced).
function libRejectionChecks(expectedFingerprint) {
  const libRoot = fs.mkdtempSync(path.join(tempRoot, 'rejections-'));
  function craftedJournal(mutate) {
    const dir = fs.mkdtempSync(path.join(libRoot, 'qresume-j-'));
    const journal = qualifyJournal.createJournal({
      dir,
      role: 'consult',
      header: {
        run_nonce: 'nonce-x',
        issued_at: new Date().toISOString(),
        fingerprint: expectedFingerprint,
        resumed_from: null,
      },
    });
    journal.appendRecord({
      index: 0,
      envelope_sha256: 'a'.repeat(64),
      result: { ok: true, error: null, stdout: '{}', wall_s: 0.5, usage: null, finish_reason: null },
      recorded_at: new Date().toISOString(),
    });
    if (mutate) mutate(journal, dir);
    return { file: journal.path };
  }
  const resumeFile = (file) => qualifyJournal.openForResume(file, expectedFingerprint);
  function expectLibRejection(label, pattern, file) {
    let threw = null;
    try { resumeFile(file); } catch (error) { threw = error; }
    check(threw && pattern.test(threw.message), `${label}: ${pattern}`);
  }
  // A definitely-dead pid for the cases that must pass the liveness check.
  const dead = spawnSync(process.execPath, ['-e', '""']);
  const deadIdentity = { hostname: os.hostname(), pid: dead.pid, start_ticks: 123 };
  const rewrite = (journal, transform) => {
    journal.close();
    const lines = fs.readFileSync(journal.path, 'utf8').split('\n').filter(Boolean);
    transform(lines);
    fs.writeFileSync(journal.path, `${lines.join('\n')}\n`);
  };

  {
    const { file } = craftedJournal((journal) => journal.writeDone());
    expectLibRejection('a done journal refuses', /已經考完/, file);
  }
  {
    const { file } = craftedJournal(null);
    expectLibRejection('the recording process is still alive', /原本那場還在跑/, file);
  }
  {
    const { file } = craftedJournal((journal) => rewrite(journal, (lines) => {
      const header = JSON.parse(lines[0]);
      header.issued_at = new Date(Date.now() - 73 * 3600 * 1000).toISOString();
      header.process = deadIdentity;
      lines[0] = JSON.stringify(header);
      // The rule reads the LAST record's age, not the header's.
      const last = JSON.parse(lines[lines.length - 1]);
      last.recorded_at = new Date(Date.now() - 73 * 3600 * 1000).toISOString();
      lines[lines.length - 1] = JSON.stringify(last);
    }));
    expectLibRejection('a stale journal refuses', /超過 72 小時/, file);
  }
  {
    const { file } = craftedJournal((journal) => rewrite(journal, (lines) => {
      const header = JSON.parse(lines[0]);
      header.format_version = 99;
      header.process = deadIdentity;
      lines[0] = JSON.stringify(header);
    }));
    expectLibRejection('a wrong format version refuses', /格式版本不同/, file);
  }
  {
    const { file } = craftedJournal((journal) => rewrite(journal, (lines) => {
      lines.splice(2, 0, 'not-json{');
      lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), process: deadIdentity });
    }));
    expectLibRejection('a corrupt mid-file line refuses', /壞行/, file);
  }
  {
    const { file } = craftedJournal((journal) => {
      journal.appendRecord({
        index: 2, envelope_sha256: 'b'.repeat(64),
        result: { ok: true }, recorded_at: new Date().toISOString(),
      });
      journal.close();
      const lines = fs.readFileSync(journal.path, 'utf8').split('\n').filter(Boolean);
      lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), process: deadIdentity });
      fs.writeFileSync(journal.path, `${lines.join('\n')}\n`);
    });
    expectLibRejection('a sequence gap refuses', /序號不連續/, file);
  }
  {
    const { file } = craftedJournal((journal) => {
      journal.appendRecord({
        index: 0, envelope_sha256: 'c'.repeat(64),
        result: { ok: true }, recorded_at: new Date().toISOString(),
      });
      journal.close();
      const lines = fs.readFileSync(journal.path, 'utf8').split('\n').filter(Boolean);
      lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), process: deadIdentity });
      fs.writeFileSync(journal.path, `${lines.join('\n')}\n`);
    });
    expectLibRejection('a duplicated sequence number refuses', /序號不連續/, file);
  }
  {
    const { file } = craftedJournal(null);
    const link = `${file}.link`;
    fs.symlinkSync(file, link);
    expectLibRejection('a symlinked journal refuses', /符號連結/, link);
  }
  {
    const { file } = craftedJournal(null);
    const realGetuid = process.getuid;
    process.getuid = () => (realGetuid ? realGetuid() + 1 : 12345);
    let threw = null;
    try { resumeFile(file); } catch (error) { threw = error; }
    process.getuid = realGetuid;
    check(threw && /不是本人的檔/.test(threw.message), 'a foreign-owned journal refuses');
  }
  {
    // An incomplete tail line (no trailing newline) is the one droppable flaw.
    const { file } = craftedJournal((journal) => rewrite(journal, (lines) => {
      // The crafting process is still alive — swap in a dead identity so the
      // liveness check lets us through to the tail-line rule.
      const header = JSON.parse(lines[0]);
      header.process = deadIdentity;
      lines[0] = JSON.stringify(header);
    }));
    fs.appendFileSync(file, '{"truncated');
    const opened = resumeFile(file);
    equal(opened.records.length, 1, 'an incomplete tail line is dropped, the rest resumes');
  }
}

main().then(() => {
  console.log('OK');
  process.exit(0);
}).catch((error) => {
  console.error('FAIL:', error && error.stack ? error.stack : error);
  process.exit(1);
});
