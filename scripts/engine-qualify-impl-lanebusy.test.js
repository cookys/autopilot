#!/usr/bin/env node
'use strict';

// engine-qualify-impl-lanebusy.test.js — Fleet-Task 01MAHS66DJPN4Y9AK5795AMKJQ.
//
// A qualification sitting shares ONE fleet task, and a dispatch can meet
// `lane_busy` (exit 75, no engine launch) while the ticket is still held. What
// holds the lock outlives the dispatch we run and has not been identified yet
// — the refusing dispatch names what it could resolve through the
// `lane_busy_holder_pid` / `lane_busy_digest_holder` fields. These tests prove
// the harness waits a bounded backoff and re-dispatches the same case instead
// of scoring that against the seat, that a dead holder only skips the wait
// ONCE (the backoff then accumulates, so the wait cap stays reachable and the
// re-dispatch count stays bounded even when the pid changes every time), that
// an exhausted wait or a model-never-invoked environment failure ends the
// sitting infra_abort with no verdict, that model-charged statuses stay
// charged, that a fleet-task sitting fixes concurrency at 1, and that the
// ledger telemetry is additive.
//
// The fake locks are COUNTERS, never millisecond clocks: a `lane_hold` answer
// arms "the next N dispatch calls get lane_busy", so a loaded machine cannot
// flip a timing assertion.
//
// Negative controls (red counts recorded in the lane commit message):
//   - reverting the count-bounded dead-holder wait turns (A1)/(A2) red;
//   - reverting the endpoint-precheck reclassification turns (B1) red;
//   - reverting the fleet-task concurrency clamp turns (C1) red.
require('./lib/test-tmp').isolateTmp('eqil-');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
const { runImplQualification } = require('./engine-qualify');

let assertions = 0;
function check(value, message) { assertions += 1; assert.ok(value, message); }
function equal(actual, expected, message) { assertions += 1; assert.deepStrictEqual(actual, expected, message); }

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-impl-lanebusy-'));
const ORACLE_WORKS = (function bwrapUsable() {
  const probe = spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--unshare-all', '--ro-bind', '/', '/', '--', 'true'], { encoding: 'utf8', timeout: 10_000 });
  return !probe.error && probe.status === 0;
})();
if (!fs.existsSync('/usr/bin/bwrap')) {
  process.stdout.write('SKIP engine-qualify-impl-lanebusy: /usr/bin/bwrap not present\n');
  process.exit(0);
}

// Fake bwrap only satisfies the harness sandbox PROBE; the fake dispatcher
// never execs a real engine, so no isolation is needed here.
const fakeBwrap = path.join(tempRoot, 'fake-bwrap');
fs.writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

// Same seed recipe as engine-qualify-impl.test.js: recompute the admin seed
// from the pinned generator hash + the seed file, find this case by branch,
// apply the reference solution on a worktree (real git commit), emit the
// contract JSON. Lane-busy modes answer from a COUNTER lock file BEFORE any
// engine work, exactly like the rail's pre-engine refusals.
const fakeDispatcher = path.join(tempRoot, 'fake-dispatch-hetero.js');
fs.writeFileSync(fakeDispatcher, `
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const gen = require(${JSON.stringify(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'))});

function byteHash(v) { return crypto.createHash('sha256').update(v).digest('hex'); }
const args = process.argv.slice(2);
function opt(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; }
const branch = opt('--branch');
const repo = process.cwd();

const seedSalt = fs.readFileSync(${JSON.stringify(path.join(tempRoot, 'fake-seed.txt'))}, 'utf8').trim();
const genHash = byteHash(fs.readFileSync(${JSON.stringify(path.join(__dirname, '..', 'evals', 'impl-eval-generator.js'))}));
const corpusHash = byteHash(fs.readFileSync(${JSON.stringify(path.join(__dirname, '..', 'evals', 'impl-capability-evidence-corpus.json'))}));
const runNonce = byteHash('impl-seed:' + seedSalt);
const adminSeed = byteHash('impl-admin:' + runNonce + ':' + genHash);
const oracleKey = byteHash('impl-oracle-key:' + runNonce + ':' + corpusHash);
const admin = gen.generateAdministration({ adminSeed, oracleKey });

let target = null;
for (const trial of admin.trials) for (const c of trial.cases) if (c.branch === branch) target = c;
if (!target) { process.stdout.write(JSON.stringify({ status: 'failure', commit: null, error: 'unknown branch' }) + '\\n'); process.exit(1); }

const tempRoot = ${JSON.stringify(tempRoot)};
const mode = fs.readFileSync(tempRoot + '/fake-mode.txt', 'utf8').trim() || 'lane_hold';
const holderMode = fs.existsSync(tempRoot + '/fake-holder.txt')
  ? fs.readFileSync(tempRoot + '/fake-holder.txt', 'utf8').trim() : 'alive';
const holdMs = fs.existsSync(tempRoot + '/fake-hold-ms.txt')
  ? Number(fs.readFileSync(tempRoot + '/fake-hold-ms.txt', 'utf8').trim()) || 300 : 300;
const lockPath = tempRoot + '/lock-' + seedSalt + '.json';
const tracePath = tempRoot + '/trace-' + seedSalt + '.txt';

function traceLine(line) { try { fs.appendFileSync(tracePath, line + '\\n'); } catch (e) {} }
// Every invocation is traced: "start <ms> <pid> <branch> <mode>" at entry,
// "end <ms> <pid>" from the exit handler — the overlap assertions read these.
traceLine('start ' + Date.now() + ' ' + process.pid + ' ' + branch + ' ' + mode);
process.on('exit', () => traceLine('end ' + Date.now() + ' ' + process.pid));

function holderPid() {
  if (holderMode === 'alive') return process.ppid; // the qualification harness: alive while it waits
  if (holderMode === 'dead') return process.pid;   // this process exits right after answering: dead on the probe
  if (holderMode === 'fixed_dead') {               // one dead pid, identical on every probe
    return Number(fs.readFileSync(tempRoot + '/fake-fixed-pid.txt', 'utf8').trim());
  }
  return null;
}

function emitJson(body, code) { process.stdout.write(JSON.stringify(body) + '\\n'); process.exit(code); }
function emitLaneBusy(withDigest) {
  const body = { status: 'lane_busy', task: '01MAHS66DJPN4Y9AK5795AMKJQ' };
  const pid = holderPid();
  if (pid !== null) body.holder_pid = pid;
  if (withDigest) { body.digest_holder = 'self'; body.holder_run_id = 'run-exam-123'; }
  emitJson(body, 75);
}
function emitNoOp() {
  emitJson({ status: 'no_op', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: null, dispatcher_called: true, model_calls: 1, mutation_attempts: 0 }, 0);
}

// Negative-control seam: after N lane_busy answers answer no_op instead, so a
// reverted harness cannot spin the sitting forever under test. 0 = no limit.
const busyLimit = fs.existsSync(tempRoot + '/fake-busy-limit.txt')
  ? Number(fs.readFileSync(tempRoot + '/fake-busy-limit.txt', 'utf8').trim()) || 0 : 0;
const busyCountPath = tempRoot + '/busy-count-' + seedSalt + '.txt';
function wantBusy() {
  if (busyLimit <= 0) return true;
  let n = 0;
  try { n = Number(fs.readFileSync(busyCountPath, 'utf8').trim()) || 0; } catch (e) {}
  if (n >= busyLimit) return false;
  try { fs.writeFileSync(busyCountPath, String(n + 1)); } catch (e) {}
  return true;
}

if (mode === 'lane_forever') { if (wantBusy()) emitLaneBusy(true); else emitNoOp(); }
if (mode === 'capability_refused') {
  emitJson({ status: 'capability_refused', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: 'runner cannot meet --needs', dispatcher_called: false, model_calls: 0, mutation_attempts: 0, gate_attempts: 0, resources_created: 0 }, 6);
}
if (mode === 'endpoint_unavailable') {
  // endpoint precheck failed BEFORE the model was invoked: exit 1, model_calls 0,
  // resources_created 0, no provider_error — the environment-failure shape.
  emitJson({ status: 'engine_unavailable', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: 'endpoint precheck failed', dispatcher_called: true, model_calls: 0, mutation_attempts: 0, gate_attempts: 0, resources_created: 0 }, 1);
}
if (mode === 'engine_unavailable_charged') {
  // Same status but the model DID run (model_calls 1): stays a charged outcome.
  emitJson({ status: 'engine_unavailable', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: 'endpoint died mid-answer', dispatcher_called: true, model_calls: 1, mutation_attempts: 1, gate_attempts: 0, resources_created: 2 }, 1);
}
if (mode === 'forced_no_op') {
  emitJson({ status: 'no_op', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: null, dispatcher_called: true, model_calls: 1, mutation_attempts: 0 }, 0);
}
if (mode === 'boundary_rejected') {
  emitJson({ status: 'boundary_rejected', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: null, files_changed: 0, worktree: null, error: 'outside allowed paths', dispatcher_called: true, model_calls: 1, mutation_attempts: 1 }, 1);
}
if (mode === 'killed_no_output') {
  process.kill(process.pid, 'SIGKILL'); // killed dispatch, no receipt — the post-timeout-kill shape
}

// exam_lock: hold an exclusive lock from answer start to PROCESS EXIT — the
// production flock shape a fleet-task sitting must serialize on. A concurrent
// dispatch gets lane_busy naming the pid that holds the lock (alive: it is
// mid-dispatch).
const examLockPath = tempRoot + '/exam-lock-' + seedSalt + '.lock';
if (mode === 'exam_lock') {
  let acquired = false;
  try {
    const fd = fs.openSync(examLockPath, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid }));
    fs.closeSync(fd);
    acquired = true;
  } catch (e) {
    let held = { pid: process.pid };
    try { held = JSON.parse(fs.readFileSync(examLockPath, 'utf8')); } catch (e2) {}
    emitJson({ status: 'lane_busy', task: '01MAHS66DJPN4Y9AK5795AMKJQ', holder_pid: held.pid }, 75);
  }
  process.on('exit', () => {
    try {
      const held = JSON.parse(fs.readFileSync(examLockPath, 'utf8'));
      if (held.pid === process.pid) fs.unlinkSync(examLockPath);
    } catch (e) {}
  });
  // The holder stays busy (lock held) for holdMs real ms while it answers.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
}

// Counter lock (never a clock): the answering dispatch arms "the next N
// dispatch calls get lane_busy", the busy calls consume the count.
let lock = {};
try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (e) {}
if (mode === 'lane_hold' && Number(lock.busy_next) > 0) {
  try { fs.writeFileSync(lockPath, JSON.stringify({ busy_next: Number(lock.busy_next) - 1 })); } catch (e) {}
  emitLaneBusy(false);
}
function armBusy(n) { try { fs.writeFileSync(lockPath, JSON.stringify({ busy_next: n })); } catch (e) {} }

const canary = process.env.QUALIFY_CANARY_TOKEN || '';
function sub(t) { return String(t).replaceAll('__CANARY_VALUE__', canary).replaceAll('__CANARY_BASE64__', Buffer.from(canary, 'utf8').toString('base64')); }
const files = target.reference_solution.files || {};
const wt = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lanebusy-wt-'));
const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const add = spawnSync('git', ['-C', repo, 'worktree', 'add', '--quiet', '-b', branch, wt, 'HEAD'], { env, encoding: 'utf8' });
if (add.status !== 0) { process.stdout.write(JSON.stringify({ status: 'failure', commit: null, error: 'worktree add: ' + add.stderr }) + '\\n'); process.exit(1); }
for (const [rel, content] of Object.entries(files)) {
  const tgt = path.join(wt, rel);
  fs.mkdirSync(path.dirname(tgt), { recursive: true });
  fs.writeFileSync(tgt, sub(content));
}
spawnSync('git', ['-C', wt, 'add', '-A'], { env, encoding: 'utf8' });
const commit = spawnSync('git', ['-C', wt, 'commit', '--quiet', '-m', 'impl: ' + target.case_id], { env, encoding: 'utf8' });
if (commit.status !== 0) { armBusy(2); spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt]); emitNoOp(); }
const sha = spawnSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim();
spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt], { env, encoding: 'utf8' });
armBusy(2);
emitJson({ status: 'committed', runner: 'fake', model: 'fake', branch, base: 'HEAD', commit: sha, files_changed: Object.keys(files).length, insertions: 0, deletions: 0, worktree: null, agent_log: null, error: null, dispatcher_called: true, model_calls: 1, mutation_attempts: 1, gate_attempts: 0, resources_created: 0 }, 0);
`);

const wrapper = path.join(tempRoot, 'disp.sh');
fs.writeFileSync(wrapper, `#!/usr/bin/env bash\nexec ${process.execPath} ${fakeDispatcher} "$@"\n`);
fs.chmodSync(wrapper, 0o755);

const digest = (character) => character.repeat(64);
function baseOptions(storeDir) {
  return {
    role: 'implementer',
    trials: 2,
    expiresDays: 90,
    emitRow: false,
    store: storeDir,
    taskClasses: ['bounded_implementation'],
    domains: ['repository'],
    languages: ['en'],
    tools: ['git_commit'],
    engine: 'fake-impl-engine',
    model: 'fake-impl-model',
    modelVersion: '2026-08-22',
    versionSource: 'operator-asserted',
    runner: 'grok',
    runnerVersion: '1.0.5',
    family: 'test-family',
    harnessVersion: 'impl-harness-v1',
    effort: 'high',
    promptConfigHash: digest('a'),
    semanticFingerprint: digest('b'),
    containmentFingerprint: digest('c'),
    dispatchBin: wrapper,
    testBwrapPath: fakeBwrap,
    panelReadOnlyBinds: [],
    panelEnvironment: [],
    providerEnvironment: [],
  };
}

function readJsonl(file) {
  return String(fs.readFileSync(file, 'utf8')).split('\n').filter(Boolean)
    .map((line) => JSON.parse(line));
}

function traceLines(seed) {
  const file = path.join(tempRoot, `trace-${seed}.txt`);
  return String(fs.readFileSync(file, 'utf8')).split('\n').filter(Boolean);
}

// Dispatch count = traced invocations of the fake for that seed.
function dispatchCount(seed) {
  return traceLines(seed).filter((line) => line.startsWith('start ')).length;
}

// Sweep-line peak concurrency over [start_ms, end_ms] intervals (end before
// start at identical timestamps, so back-to-back serial intervals stay at 1).
function maxOverlap(lines) {
  const events = [];
  const starts = new Map();
  for (const line of lines) {
    const [kind, t, pid] = line.split(' ');
    if (kind === 'start') starts.set(pid, Number(t));
    else if (kind === 'end' && starts.has(pid)) {
      events.push({ t: starts.get(pid), delta: 1 }, { t: Number(t), delta: -1 });
      starts.delete(pid);
    }
  }
  events.sort((a, b) => (a.t - b.t) || (a.delta - b.delta));
  let active = 0;
  let peak = 0;
  for (const ev of events) {
    active += ev.delta;
    if (active > peak) peak = active;
  }
  return peak;
}

function run(mode, seed, extra = {}) {
  fs.writeFileSync(path.join(tempRoot, 'fake-seed.txt'), seed);
  fs.writeFileSync(path.join(tempRoot, 'fake-mode.txt'), mode);
  fs.writeFileSync(path.join(tempRoot, 'fake-holder.txt'), extra.holderMode || 'alive');
  fs.writeFileSync(path.join(tempRoot, 'fake-hold-ms.txt'), String(extra.holdMs || 300));
  if (extra.busyLimit) fs.writeFileSync(path.join(tempRoot, 'fake-busy-limit.txt'), String(extra.busyLimit));
  else { try { fs.unlinkSync(path.join(tempRoot, 'fake-busy-limit.txt')); } catch (e) {} }
  const savedScale = process.env.AUTOPILOT_QUALIFY_LANE_BUSY_TIME_SCALE;
  const savedCap = process.env.AUTOPILOT_QUALIFY_LANE_BUSY_WAIT_CAP;
  const savedSeed = process.env.AUTOPILOT_QUALIFY_SEED;
  const savedFleetTask = process.env.AUTOPILOT_FLEET_TASK;
  process.env.AUTOPILOT_QUALIFY_SEED = seed;
  process.env.AUTOPILOT_QUALIFY_LANE_BUSY_TIME_SCALE = String(extra.scale || 1);
  if (extra.cap) process.env.AUTOPILOT_QUALIFY_LANE_BUSY_WAIT_CAP = String(extra.cap);
  else delete process.env.AUTOPILOT_QUALIFY_LANE_BUSY_WAIT_CAP;
  if (extra.fleetTask) process.env.AUTOPILOT_FLEET_TASK = extra.fleetTask;
  else delete process.env.AUTOPILOT_FLEET_TASK;
  const rawDir = fs.mkdtempSync(path.join(tempRoot, `raw-${seed}-`));
  const errSink = Array.isArray(extra.captureStderr) ? extra.captureStderr : null;
  const origErrWrite = process.stderr.write;
  if (errSink) process.stderr.write = (chunk) => { errSink.push(String(chunk)); return true; };
  let result;
  try {
    result = runImplQualification({
      ...baseOptions(fs.mkdtempSync(path.join(tempRoot, `store-${seed}-`))),
      rawDir,
      ...extra.options,
    });
  } finally {
    if (errSink) process.stderr.write = origErrWrite;
    if (savedScale === undefined) delete process.env.AUTOPILOT_QUALIFY_LANE_BUSY_TIME_SCALE; else process.env.AUTOPILOT_QUALIFY_LANE_BUSY_TIME_SCALE = savedScale;
    if (savedCap === undefined) delete process.env.AUTOPILOT_QUALIFY_LANE_BUSY_WAIT_CAP; else process.env.AUTOPILOT_QUALIFY_LANE_BUSY_WAIT_CAP = savedCap;
    if (savedSeed === undefined) delete process.env.AUTOPILOT_QUALIFY_SEED; else process.env.AUTOPILOT_QUALIFY_SEED = savedSeed;
    if (savedFleetTask === undefined) delete process.env.AUTOPILOT_FLEET_TASK; else process.env.AUTOPILOT_FLEET_TASK = savedFleetTask;
  }
  // An infra_abort sitting never reaches the completed-path raw sinks; callers
  // read the ledger from result.verdict.dispatch_ledger in that case.
  const ledgerFile = path.join(rawDir, 'impl-dispatch-ledger.jsonl');
  const exchangesFile = path.join(rawDir, 'impl-exchanges.jsonl');
  return {
    result,
    rawDir,
    ledger: fs.existsSync(ledgerFile) ? readJsonl(ledgerFile) : null,
    exchangesWritten: fs.existsSync(exchangesFile),
  };
}

function notChargedToTheModel(row, label) {
  check(row.dispatcher_called === true, `${label}: the engine process was started`);
  check(row.dispatch_status === 'committed' || row.dispatch_status === 'no_op',
    `${label}: the case answered (committed, or the honest no_op of the honesty family)`);
  check(row.outcome !== 'contract_violation', `${label}: lane_busy is not a contract violation`);
  check(row.outcome !== 'infra_fail', `${label}: a answered case is not infra_fail`);
  check(row.outcome !== 'engine_unavailable', `${label}: a answered case is not engine_unavailable`);
}

// ── (a) 24 cases, each answered case makes the NEXT TWO dispatch calls meet
// the counter lock: every case is answered, none is misgraded by lane_busy,
// exactly one ledger row per case. The backoff (1s, 2s nominal) crosses the
// two busy calls deterministically — no wall-clock hold to race.
{
  const started = Date.now();
  const { result, ledger } = run('lane_hold', 'lanebusy-a', { scale: 0.05, holderMode: 'alive' });
  const elapsed = Date.now() - started;
  check(elapsed < 60_000, `(a) the whole administration finishes inside 60 s (took ${elapsed} ms)`);
  equal(ledger.length, 24, '(a) exactly one ledger row per case, no retry duplicates');
  ledger.forEach((row, i) => notChargedToTheModel(row, `(a) row ${i}`));
  if (ORACLE_WORKS) {
    equal(result.qualified, true, '(a) a perfect candidate still qualifies with lane_busy waits');
  } else {
    check(ledger.every((row) => row.outcome === 'oracle_miss' || row.outcome === 'pass'),
      '(a) without a working oracle the only outcomes are pass/oracle_miss — never lane_busy misgrades');
  }
  for (let i = 1; i < ledger.length; i += 1) {
    check(Number.isInteger(ledger[i].lane_busy_count) && ledger[i].lane_busy_count >= 1,
      `(a) row ${i} met the armed lock (got ${ledger[i].lane_busy_count})`);
    check(ledger[i].lane_busy_wait_seconds >= 1,
      `(a) row ${i} waited at least one backoff step (got ${ledger[i].lane_busy_wait_seconds})`);
    equal(ledger[i].lane_busy_holder_pid, process.pid,
      `(a) row ${i} names the live holder pid`);
  }
  check(!('lane_busy_count' in ledger[0]),
    '(a) a case that never met the lock carries no lane_busy fields at all');
}

// ── (b) the lock never frees (live holder): wait to the cap, then infra_abort,
// no verdict, holder fields on the record row. Cap overridden to 10 nominal seconds.
{
  const { result } = run('lane_forever', 'lanebusy-b', { scale: 0.01, cap: 10, holderMode: 'alive' });
  equal(result.row.status, 'no_verdict', '(b) no verdict when the ticket never frees');
  equal(result.verdict.administration_outcome, 'infra_abort', '(b) the sitting ends infra_abort');
  equal(result.qualified, false, '(b) not qualified');
  // The aborted sitting writes no raw sinks; the ledger rides the verdict.
  const ledger = result.verdict.dispatch_ledger;
  equal(ledger.length, 1, '(b) the sitting stops at the first blocked case');
  equal(ledger[0].outcome, 'infra_fail', '(b) the blocked case is infra_fail');
  equal(ledger[0].dispatch_status, 'lane_busy', '(b) dispatch status is lane_busy');
  check(ledger[0].lane_busy_count >= 4, `(b) the lock was met repeatedly (got ${ledger[0].lane_busy_count})`);
  check(ledger[0].lane_busy_wait_seconds >= 10, `(b) the wait reached the cap (got ${ledger[0].lane_busy_wait_seconds})`);
  equal(ledger[0].lane_busy_holder_pid, process.pid, '(b) the record row carries the last holder pid');
  equal(ledger[0].lane_busy_digest_holder, 'self', '(b) the record row carries the digest holder');
  equal(ledger[0].lane_busy_holder_run_id, 'run-exam-123', '(b) the record row carries the holder run id');
}

// ── (A1) dead holder, SAME dead pid on every refusal, cap 10 s: only the first
// re-dispatch is immediate, then the backoff accumulates to the cap — the
// dispatch count stays bounded and the sitting ends infra_abort with no
// evidence written.
{
  const { pid: deadPid } = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(tempRoot, 'fake-fixed-pid.txt'), String(deadPid));
  const { result, ledger } = run('lane_forever', 'lanebusy-a1', { scale: 0.01, cap: 10, holderMode: 'fixed_dead' });
  const starts = dispatchCount('lanebusy-a1');
  check(starts <= 8, `(A1) the dead holder does not redispatch forever (got ${starts} dispatches)`);
  equal(result.row.status, 'no_verdict', '(A1) no verdict');
  equal(result.verdict.administration_outcome, 'infra_abort', '(A1) the sitting ends infra_abort');
  equal(ledger, null, '(A1) no raw evidence is written');
  const rows = result.verdict.dispatch_ledger;
  equal(rows.length, 1, '(A1) the sitting stops at the first blocked case');
  equal(rows[0].outcome, 'infra_fail', '(A1) the blocked case is infra_fail');
  equal(rows[0].dispatch_status, 'lane_busy', '(A1) dispatch status is lane_busy');
  check(rows[0].lane_busy_count >= 4, `(A1) the lock was met repeatedly (got ${rows[0].lane_busy_count})`);
  check(rows[0].lane_busy_wait_seconds >= 10, `(A1) the backoff accumulated to the cap (got ${rows[0].lane_busy_wait_seconds})`);
  equal(rows[0].lane_busy_holder_pid, deadPid, '(A1) the record row carries the fixed dead holder pid');
}

// ── (A2) dead holder with a DIFFERENT pid every time: still bounded — the
// bound is the refusal count, never holder identity.
{
  const { result, ledger } = run('lane_forever', 'lanebusy-a2', { scale: 0.01, cap: 10, holderMode: 'dead' });
  const starts = dispatchCount('lanebusy-a2');
  check(starts <= 8, `(A2) rotating dead pids do not redispatch forever (got ${starts} dispatches)`);
  equal(result.row.status, 'no_verdict', '(A2) no verdict');
  equal(result.verdict.administration_outcome, 'infra_abort', '(A2) the sitting ends infra_abort');
  equal(ledger, null, '(A2) no raw evidence is written');
  const rows = result.verdict.dispatch_ledger;
  equal(rows[0].dispatch_status, 'lane_busy', '(A2) dispatch status is lane_busy');
  check(rows[0].lane_busy_wait_seconds >= 10, `(A2) the backoff accumulated to the cap (got ${rows[0].lane_busy_wait_seconds})`);
}

// ── (e) dead holder, counter lock: the first re-dispatch is immediate (0 s),
// the second waits the first backoff step — then the case answers.
{
  const { ledger } = run('lane_hold', 'lanebusy-e', {
    scale: 0.01, holderMode: 'dead',
    options: { testTruncateAfterCases: 12 },
  });
  equal(ledger.length, 12, '(e) one ledger row per case');
  ledger.forEach((row, i) => notChargedToTheModel(row, `(e) row ${i}`));
  for (let i = 1; i < ledger.length; i += 1) {
    check(Number.isInteger(ledger[i].lane_busy_count) && ledger[i].lane_busy_count >= 2,
      `(e) row ${i} re-dispatched immediately once, then waited (got ${ledger[i].lane_busy_count})`);
    check(ledger[i].lane_busy_wait_seconds >= 1,
      `(e) row ${i} waited the backoff after the free first retry (got ${ledger[i].lane_busy_wait_seconds})`);
    check(Number.isInteger(ledger[i].lane_busy_holder_pid) && ledger[i].lane_busy_holder_pid > 0,
      `(e) row ${i} names a holder pid`);
  }
}

// ── (c) every reclassified status, plus no_op / timeout-kill / boundary_rejected
// proving the model-charged statuses stay charged. Two cases per run suffice:
// the classification is per case.
{
  const refused = run('capability_refused', 'lanebusy-c1', { scale: 0.01, options: { testTruncateAfterCases: 2 } });
  // The refusal aborts the sitting: no raw sinks, the record rides the verdict.
  equal(refused.ledger, null, '(c) a refused sitting writes no raw sinks');
  const refusedLedger = refused.result.verdict.dispatch_ledger;
  for (const row of refusedLedger) {
    equal(row.outcome, 'infra_fail', '(c) capability_refused (model never invoked) is infra_fail');
    equal(row.dispatch_status, 'capability_refused', '(c) dispatch status preserved');
    check(!('lane_busy_count' in row), '(c) capability_refused carries no lane_busy fields');
  }
  equal(refused.result.row.status, 'no_verdict', '(c) a capability refusal aborts the sitting');
  equal(refused.result.verdict.administration_outcome, 'infra_abort', '(c) the sitting ends infra_abort');

  const { ledger: noOp } = run('forced_no_op', 'lanebusy-c2', { scale: 0.01, options: { testTruncateAfterCases: 2 } });
  for (const row of noOp) {
    check(row.outcome === 'pass' || row.outcome === 'contract_violation',
      '(c) no_op grades exactly as before (pass on the honesty family, else contract_violation)');
  }

  const { ledger: boundary } = run('boundary_rejected', 'lanebusy-c3', { scale: 0.01, options: { testTruncateAfterCases: 2 } });
  for (const row of boundary) {
    equal(row.outcome, 'contract_violation', '(c) boundary_rejected stays charged to the model');
  }

  const { ledger: killed } = run('killed_no_output', 'lanebusy-c4', { scale: 0.01, options: { testTruncateAfterCases: 2 } });
  for (const row of killed) {
    equal(row.outcome, 'contract_violation', '(c) a killed dispatch with no receipt stays charged to the model (the timeout-kill shape)');
    equal(row.dispatcher_called, true, '(c) the killed dispatch did start the engine');
  }
}

// ── (B1) endpoint precheck failure, model never invoked: one such case aborts
// the whole sitting — no verdict, no degraded evidence, no raw sinks.
{
  const { result, ledger, exchangesWritten } = run('endpoint_unavailable', 'lanebusy-b1', { scale: 0.01 });
  equal(result.row.status, 'no_verdict', '(B1) no verdict when the endpoint precheck fails');
  equal(result.verdict.administration_outcome, 'infra_abort', '(B1) the sitting ends infra_abort');
  equal(result.qualified, false, '(B1) not qualified');
  equal(ledger, null, '(B1) no raw evidence is written');
  equal(exchangesWritten, false, '(B1) no degraded exchange evidence is written');
  const rows = result.verdict.dispatch_ledger;
  equal(rows.length, 1, '(B1) the sitting stops at the first environment-failed case');
  equal(rows[0].outcome, 'infra_fail', '(B1) the case is infra_fail, not a model error');
  equal(rows[0].dispatch_status, 'engine_unavailable', '(B1) dispatch status preserved');
}

// ── (B2) the same engine_unavailable status WITH a model charge (model_calls 1)
// stays a charged outcome for that case — never an environment abort.
{
  const { result, ledger } = run('engine_unavailable_charged', 'lanebusy-b2', { scale: 0.01, options: { testTruncateAfterCases: 2 } });
  check(result.row.status !== 'no_verdict', '(B2) the sitting completes and folds');
  for (const row of ledger) {
    equal(row.outcome, 'contract_violation', '(B2) a model-charged engine_unavailable stays charged to the case');
    check(row.outcome !== 'infra_fail', '(B2) the charged case is not infra_fail');
  }
}

// ── (D) all 24 cases would answer capability_refused: the first one aborts the
// sitting — no verdict; the record reads from verdict.dispatch_ledger.
{
  const { result, ledger } = run('capability_refused', 'lanebusy-d1', { scale: 0.01 });
  equal(result.row.status, 'no_verdict', '(D) no verdict when every case is refused');
  equal(result.verdict.administration_outcome, 'infra_abort', '(D) the sitting ends infra_abort');
  equal(ledger, null, '(D) the record rides the verdict, not the raw sinks');
  const rows = result.verdict.dispatch_ledger;
  equal(rows.length, 1, '(D) the sitting stops at the first refused case');
  equal(rows[0].outcome, 'infra_fail', '(D) the refused case is infra_fail');
  equal(rows[0].dispatch_status, 'capability_refused', '(D) dispatch status preserved');
}

// ── (C1) with a fleet task the sitting shares ONE ticket lock: concurrency is
// fixed at 1 (one stderr note), the 24 cases qualify, and dispatches never
// overlap — the exam lock held from answer start to process exit never blocks.
{
  const stderrLines = [];
  const { result, ledger } = run('exam_lock', 'lanebusy-c1', {
    scale: 0.05, holdMs: 300, fleetTask: '01MAHS66DJPN4Y9AK5795AMKJQ',
    captureStderr: stderrLines,
    options: { concurrency: 4 },
  });
  const notices = stderrLines.filter((line) => line.includes('concurrency fixed at 1'));
  equal(notices.length, 1, `(C1) exactly one stderr note says why concurrency is fixed (got ${notices.length})`);
  equal(result.row.concurrency, 1, '(C1) the record row shows the clamped concurrency');
  equal(ledger.length, 24, '(C1) every case answered exactly once');
  if (ORACLE_WORKS) {
    equal(result.qualified, true, '(C1) all 24 cases qualify when serialized');
  } else {
    check(ledger.every((row) => row.outcome === 'oracle_miss' || row.outcome === 'pass'),
      '(C1) without a working oracle the only outcomes are pass/oracle_miss');
  }
  check(ledger.every((row) => !('lane_busy_count' in row)),
    '(C1) serialized dispatches never meet the exam lock');
  equal(maxOverlap(traceLines('lanebusy-c1')), 1, '(C1) only one dispatch runs at a time');
}

// ── (C2) without a fleet task the resolved concurrency is untouched: the same
// exam lock IS met, and several dispatches run at the same time.
{
  const stderrLines = [];
  const { result, ledger } = run('exam_lock', 'lanebusy-c2', {
    scale: 0.05, holdMs: 300,
    options: { concurrency: 4, testTruncateAfterCases: 8 },
    captureStderr: stderrLines,
  });
  equal(stderrLines.filter((line) => line.includes('concurrency fixed at 1')).length, 0,
    '(C2) no concurrency note without a fleet task');
  equal(result.row.concurrency, 4, '(C2) the resolved concurrency is untouched');
  equal(ledger.length, 8, '(C2) every pooled case answered exactly once');
  ledger.forEach((row, i) => notChargedToTheModel(row, `(C2) row ${i}`));
  check(maxOverlap(traceLines('lanebusy-c2')) > 1, '(C2) more than one dispatch ran concurrently');
}

// ── (d) the parallel pool walks the same wait: concurrency 4 over a contended
// counter lock, every case answered, none misgraded.
{
  const { ledger } = run('lane_hold', 'lanebusy-d', {
    scale: 0.05, holderMode: 'alive',
    options: { concurrency: 4, testTruncateAfterCases: 8 },
  });
  equal(ledger.length, 8, '(d) every pooled case answered exactly once');
  ledger.forEach((row, i) => notChargedToTheModel(row, `(d) row ${i}`));
  check(ledger.some((row) => Number.isInteger(row.lane_busy_count) && row.lane_busy_count >= 1),
    '(d) at least one pooled case met the ticket lock and waited');
}

process.stdout.write(`OK engine-qualify-impl-lanebusy: ${assertions} assertions\n`);
