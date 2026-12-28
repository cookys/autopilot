'use strict';
// runs-watch-idle-exit.test.js -- `status runs --watch` must not burn CPU on a host with nothing to watch. With no
// dispatch of this project, no live session marker and no session file, the writer says one line and ends 0 instead
// of ticking until idleExit (an hour by default). A running dispatch still holds it open: the same writer must not
// end early because the run list happened to look quiet on that tick. Negative controls both ways -- a writer that
// drops the idle signal must fail the "ends" check (that is the bug as it shipped), and a writer that reports idle
// unconditionally must fail the "stays" check.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { copyPlugin, mutate } = require('./tests/lib/plugin-copy');

const REPO = path.resolve(__dirname, '..');
const KEY = '0123456789abcdef';
const IDLE_LINE = `nothing to watch: no dispatch running for ${KEY}`;
const PROBE_MS = 3000; // the writer ticks about every second at interval 1, so this is several ticks in
const END_TIMEOUT_MS = 10000; // generous: the RED case must survive long enough to be told it never ended
const STAY_TIMEOUT_MS = PROBE_MS + 4000;

// The writer is driven directly (as runs-watch-ensure.test.js does) so the check is about the writer's own ending,
// not about the flock wrapper around it. `collect` is injected: an empty list is "no dispatch running", one row
// probed alive is a fake dispatch that has not ended.
// The liveness probe is a timer inside the child, not the runner's timeout: runWriter turns SIGTERM into a clean
// exit 0, so a killed child and an early-ending child are indistinguishable by status alone. A probe that fires at
// all means the process was still there; ticks >= 2 means the watcher was still ticking.
const DRIVER = `
const root = process.argv[1];
const rw = require(root + '/src/status/runs-watch');
const seed = JSON.parse(process.env.SEED_ROWS);
let ticks = 0;
setTimeout(() => { process.stdout.write('ticks=' + ticks + '\\n'); }, Number(process.env.PROBE_MS));
const rc = rw.runWriter({
  key: process.env.WATCH_KEY, interval: 1, idleExit: 600, enrichCap: 8, render: null,
  cwd: process.cwd(), env: process.env,
  collect: () => {
    ticks += 1;
    return seed.map((r) => Object.assign({ project: process.env.WATCH_KEY, started_at: new Date().toISOString() }, r));
  },
  stderr: { write: (s) => process.stderr.write(String(s)) },
});
`;

// A row computeCounts calls confirmed_live: not exited, probed alive, probe inside the fresh bound.
const LIVE_ROW = { alive: true, probe_age_s: 0, phase: 'running' };

function drive(root, seed, timeoutMs, extraEnv) {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-'));
  const live = fs.mkdtempSync(path.join('/dev/shm', 'rwie-live-'));
  fs.chmodSync(live, 0o700);
  const home = path.join(sb, 'home');
  fs.mkdirSync(home);
  if (extraEnv && extraEnv.marker) {
    const dir = path.join(sb, 'markers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session-1.json'), JSON.stringify({
      project_key: KEY, session_id: 'session-1', level: 'l3',
      expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
    }));
    extraEnv = { ...extraEnv, AUTOPILOT_SESSION_MODE_DIR: dir };
  }
  const started = Date.now();
  const r = spawnSync(process.execPath, ['-e', DRIVER, root], {
    encoding: 'utf8', cwd: sb, timeout: timeoutMs,
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AUTOPILOT_LIVE_DIR: live,
      AUTOPILOT_REVIEW_SERVER_AUTOSTART: '0', TMPDIR: sb, SEED_ROWS: JSON.stringify(seed), WATCH_KEY: KEY,
      PROBE_MS: String(PROBE_MS),
      ...(extraEnv || {}),
    },
  });
  const elapsed = Date.now() - started;
  fs.rmSync(sb, { recursive: true, force: true });
  fs.rmSync(live, { recursive: true, force: true });
  return { r, elapsed };
}

// Nothing to watch: the writer ends by itself, quickly, with exactly one line and status 0.
function checkEnds(root) {
  const { r, elapsed } = drive(root, [], END_TIMEOUT_MS);
  assert.strictEqual(
    r.status,
    0,
    `a watcher with nothing to watch must end 0 on its own; after ${elapsed}ms it was still running `
      + `(status ${r.status}, signal ${r.signal}) -- stdout: ${JSON.stringify(r.stdout)} stderr: ${JSON.stringify(r.stderr)}`,
  );
  const lines = String(r.stdout).split('\n').filter((l) => l !== '');
  assert.deepStrictEqual(lines, [IDLE_LINE], `it must say exactly one line before ending, got ${JSON.stringify(r.stdout)}`);
}

// A dispatch that has not ended holds the writer open: the probe fires and the watcher is still ticking.
function checkStays(root) {
  const { r } = drive(root, [LIVE_ROW], STAY_TIMEOUT_MS);
  const ticks = /ticks=(\d+)/.exec(String(r.stdout));
  assert.ok(
    ticks,
    `a running dispatch must hold the watcher open past ${PROBE_MS}ms, but the process was gone by then `
      + `(status ${r.status}, signal ${r.signal}); stdout: ${JSON.stringify(r.stdout)} stderr: ${JSON.stringify(r.stderr)}`,
  );
  assert.ok(
    Number(ticks[1]) >= 2,
    `the watcher must still be ticking at ${PROBE_MS}ms, not merely alive; got ticks=${ticks[1]}`,
  );
}

test('a watcher with nothing to watch says one line and ends 0 instead of polling', () => checkEnds(REPO));

// A live session marker / owner card must not pin the watcher when no dispatch is running:
// "nothing to watch" is about runs, not about a session still being open.
function checkEndsWithMarker(root) {
  const { r, elapsed } = drive(root, [], END_TIMEOUT_MS, { marker: true });
  assert.strictEqual(r.status, 0, `with a live marker but no dispatch it must still end 0; after ${elapsed}ms still running (status ${r.status}, signal ${r.signal}) -- stdout: ${JSON.stringify(r.stdout)} stderr: ${JSON.stringify(r.stderr)}`);
  const lines = String(r.stdout).split('\n').filter((l) => l !== '');
  assert.deepStrictEqual(lines, [IDLE_LINE], `it must say exactly one line before ending, got ${JSON.stringify(r.stdout)}`);
}

test('a live session marker does not hold a watcher with no dispatch running', () => checkEndsWithMarker(REPO));

test('negative control: gating idle on sessionLive again fails the "marker" check', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-copy3-'));
  copyPlugin(REPO, root);
  mutate(root, 'src/status/runs-watch.js', 'idle: runHold === 0', 'idle: !sessionLive && runHold === 0');
  assert.throws(() => checkEndsWithMarker(root), assert.AssertionError);
  fs.rmSync(root, { recursive: true, force: true });
});

// --- filled-pipe test: process.exit must not discard queued stdout ---------------------------------
// The child floods stdout (far beyond the pipe buffer) and only then starts the writer. The parent
// deliberately does not read for 400ms: a process.exit(0) right after the idle line would discard the
// queued flood; waiting for drain delivers every byte, then the idle line, then exit 0.
const FLOOD_LINES = 3000;
const FLOOD_DRIVER = `
const root = process.argv[1];
for (let i = 0; i < ${FLOOD_LINES}; i++) process.stdout.write('FLOOD ' + 'x'.repeat(200) + '\\n');
const rw = require(root + '/src/status/runs-watch');
rw.runWriter({
  key: process.env.WATCH_KEY, interval: 1, idleExit: 600, enrichCap: 8, render: null,
  cwd: process.cwd(), env: process.env,
  collect: () => [],
  stderr: { write: (s) => process.stderr.write(String(s)) },
});
`;

test('idle exit waits for a filled stdout pipe instead of discarding queued output', async () => {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-flood-'));
  const live = fs.mkdtempSync(path.join('/dev/shm', 'rwie-live-'));
  fs.chmodSync(live, 0o700);
  const home = path.join(sb, 'home');
  fs.mkdirSync(home);
  const child = spawn(process.execPath, ['-e', FLOOD_DRIVER, REPO], {
    cwd: sb,
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AUTOPILOT_LIVE_DIR: live,
      AUTOPILOT_REVIEW_SERVER_AUTOSTART: '0', TMPDIR: sb, WATCH_KEY: KEY,
    },
  });
  let out = '';
  let err = '';
  const collected = new Promise((resolve) => { setTimeout(() => {
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    resolve();
  }, 400); });
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_e) {} resolve({ status: 'timeout' }); }, 10000);
    child.on('exit', (status, signal) => { clearTimeout(timer); resolve({ status, signal }); });
  });
  await collected;
  const result = await exited;
  fs.rmSync(sb, { recursive: true, force: true });
  fs.rmSync(live, { recursive: true, force: true });
  assert.strictEqual(result.status, 0, `flooded watcher must end 0 after flushing, got ${JSON.stringify(result)} stdout=${out.length} bytes stderr: ${JSON.stringify(err)}`);
  const flood = out.split('\n').filter((l) => l.startsWith('FLOOD ')).length;
  assert.strictEqual(flood, FLOOD_LINES, `all ${FLOOD_LINES} queued flood lines must survive the exit, got ${flood} (stdout ${out.length} bytes)`);
  const lines = out.split('\n').filter((l) => l !== '' && !l.startsWith('FLOOD '));
  assert.deepStrictEqual(lines, [IDLE_LINE], `idle line must be the only non-flood line, got ${JSON.stringify(lines)}`);
});

test('idle exit waits out a reader paused 2s instead of discarding queued output', async () => {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-pause-'));
  const live = fs.mkdtempSync(path.join('/dev/shm', 'rwie-live-'));
  fs.chmodSync(live, 0o700);
  const home = path.join(sb, 'home');
  fs.mkdirSync(home);
  const child = spawn(process.execPath, ['-e', FLOOD_DRIVER, REPO], {
    cwd: sb,
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AUTOPILOT_LIVE_DIR: live,
      AUTOPILOT_REVIEW_SERVER_AUTOSTART: '0', TMPDIR: sb, WATCH_KEY: KEY,
    },
  });
  let out = '';
  let err = '';
  // Pause reading for 2s: past the old 1s fallback, so a 1s fallback would exit and discard the queued flood.
  const collected = new Promise((resolve) => { setTimeout(() => {
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    resolve();
  }, 2000); });
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_e) {} resolve({ status: 'timeout' }); }, 10000);
    child.on('exit', (status, signal) => { clearTimeout(timer); resolve({ status, signal }); });
  });
  await collected;
  const result = await exited;
  fs.rmSync(sb, { recursive: true, force: true });
  fs.rmSync(live, { recursive: true, force: true });
  assert.strictEqual(result.status, 0, `paused-reader watcher must end 0 after flushing, got ${JSON.stringify(result)} stdout=${out.length} bytes stderr: ${JSON.stringify(err)}`);
  const flood = out.split('\n').filter((l) => l.startsWith('FLOOD ')).length;
  assert.strictEqual(flood, FLOOD_LINES, `all ${FLOOD_LINES} queued flood lines must survive a 2s reader pause, got ${flood} (stdout ${out.length} bytes)`);
  const lines = out.split('\n').filter((l) => l !== '' && !l.startsWith('FLOOD '));
  assert.deepStrictEqual(lines, [IDLE_LINE], `idle line must be the only non-flood line, got ${JSON.stringify(lines)}`);
});

test('a watcher with a dispatch still running does not end early', () => checkStays(REPO));

test('negative control: a writer that ignores the idle signal fails the "ends" check', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-copy-'));
  copyPlugin(REPO, root);
  mutate(root, 'src/status/runs-watch.js', 'else if (firstIdle) stopIdle();\n    else if (firstExit)', 'else if (firstExit)');
  mutate(root, 'src/status/runs-watch.js', 'if (r && r.idle) { stopIdle(); return; }', 'if (false) { stopIdle(); return; }');
  assert.throws(() => checkEnds(root), assert.AssertionError);
  fs.rmSync(root, { recursive: true, force: true });
});

test('negative control: a writer that reports idle whatever the runs say fails the "stays" check', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-copy2-'));
  copyPlugin(REPO, root);
  mutate(root, 'src/status/runs-watch.js', 'idle: runHold === 0', 'idle: true');
  assert.throws(() => checkStays(root), assert.AssertionError);
  fs.rmSync(root, { recursive: true, force: true });
});

// --- exitWhenFlushed: no fallback timer; closed/destroyed streams are not pending ------------------
// A pending stream that never drains must NOT be exited by a fallback timer; only its drain/close/error
// may end the process. A stream already closed/destroyed (or ended) carries no pending write, so it must
// not hold the exit either.
test('exitWhenFlushed waits only for drain/close/error, never a fallback timer', () => {
  const { mock } = require('node:test');
  const { EventEmitter } = require('events');
  const rw = require(path.join(REPO, 'src/status/runs-watch'));
  assert.strictEqual(typeof rw.exitWhenFlushed, 'function', 'exitWhenFlushed must be exported for this check');
  const fake = (over = {}) => Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, closed: false, writableEnded: false, writableLength: 1, ...over,
  });
  const out = fake(); const err = fake();
  const realOut = process.stdout; const realErr = process.stderr; const realExit = process.exit;
  const exits = [];
  Object.defineProperty(process, 'stdout', { value: out, configurable: true, enumerable: true });
  Object.defineProperty(process, 'stderr', { value: err, configurable: true, enumerable: true });
  process.exit = (c) => { exits.push(c); };
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    rw.exitWhenFlushed(0);
    assert.deepStrictEqual(exits, [], 'must not exit before any stream drains');
    mock.timers.tick(120000);
    assert.deepStrictEqual(exits, [], 'no fallback timer may exit a still-pending stream');
    out.emit('drain');
    assert.deepStrictEqual(exits, [], 'one of two pending streams draining is not enough');
    err.emit('close');
    assert.deepStrictEqual(exits, [0], 'exit once every pending stream drained/closed/errored');
  } finally {
    mock.timers.reset();
    Object.defineProperty(process, 'stdout', { value: realOut, configurable: true, enumerable: true });
    Object.defineProperty(process, 'stderr', { value: realErr, configurable: true, enumerable: true });
    process.exit = realExit;
  }
});

// --- exitWhenFlushed: below highWaterMark, a flushed write emits no `drain` ---------------------------------
// A pending write under the high-water mark completes without a `drain` event, so waiting only for
// drain hangs until some unrelated timer ends the process. The flush must instead be confirmed by a
// write-completion callback (e.g. stream.write('', cb)), with close/error still counting as done.
test('exitWhenFlushed waits on a write callback, not drain, for pending data below highWaterMark', () => {
  const { EventEmitter } = require('events');
  const rw = require(path.join(REPO, 'src/status/runs-watch'));
  const fake = (over = {}) => Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, closed: false, writableEnded: false, writableLength: 1, ...over,
  });
  const out = fake();
  let writeCb = null;
  let writeArg = null;
  out.write = (chunk, cb) => { writeArg = chunk; writeCb = cb; return true; };
  const realOut = process.stdout; const realErr = process.stderr; const realExit = process.exit; const realExitCode = process.exitCode;
  const exits = [];
  Object.defineProperty(process, 'stdout', { value: out, configurable: true, enumerable: true });
  Object.defineProperty(process, 'stderr', { value: fake({ writableLength: 0 }), configurable: true, enumerable: true });
  process.exit = (c) => { exits.push(c); };
  try {
    rw.exitWhenFlushed(0);
    assert.strictEqual(typeof writeCb, 'function', 'a pending stream must be probed with a write-completion callback');
    assert.strictEqual(writeArg, '', 'the probe write must be empty, so only already-queued data is waited on');
    assert.deepStrictEqual(exits, [], 'must not exit before the queued write is confirmed flushed');
    writeCb(); // the queued data flushed; no drain was ever emitted
    assert.deepStrictEqual(exits, [0], 'exit once the write-completion callback fires');
  } finally {
    Object.defineProperty(process, 'stdout', { value: realOut, configurable: true, enumerable: true });
    Object.defineProperty(process, 'stderr', { value: realErr, configurable: true, enumerable: true });
    process.exit = realExit;
    process.exitCode = realExitCode;
  }
});

// A stream already end()ed but still holding queued data must wait for finish/close/error, not be
// treated as already flushed.
test('exitWhenFlushed waits for finish on an ended stream that still has pending data', () => {
  const { EventEmitter } = require('events');
  const rw = require(path.join(REPO, 'src/status/runs-watch'));
  const fake = (over = {}) => Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, closed: false, writableEnded: false, writableLength: 5, ...over,
  });
  const out = fake({ writableEnded: true });
  out.write = () => { throw new Error('must not write to an ended stream'); };
  const realOut = process.stdout; const realErr = process.stderr; const realExit = process.exit; const realExitCode = process.exitCode;
  const exits = [];
  Object.defineProperty(process, 'stdout', { value: out, configurable: true, enumerable: true });
  Object.defineProperty(process, 'stderr', { value: fake({ writableLength: 0 }), configurable: true, enumerable: true });
  process.exit = (c) => { exits.push(c); };
  try {
    rw.exitWhenFlushed(0);
    assert.deepStrictEqual(exits, [], 'an ended stream with pending data must not be treated as flushed');
    out.emit('finish');
    assert.deepStrictEqual(exits, [0], 'exit once the ended stream finishes');
  } finally {
    Object.defineProperty(process, 'stdout', { value: realOut, configurable: true, enumerable: true });
    Object.defineProperty(process, 'stderr', { value: realErr, configurable: true, enumerable: true });
    process.exit = realExit;
    process.exitCode = realExitCode;
  }
});

// After end(), a real stream reports writable:false with writableEnded:true; queued data must still
// hold the exit until finish/close/error, not be skipped by the writable check.
test('exitWhenFlushed waits for finish on an ended stream with writable:false and pending data', () => {
  const { EventEmitter } = require('events');
  const rw = require(path.join(REPO, 'src/status/runs-watch'));
  const fake = (over = {}) => Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, closed: false, writableEnded: false, writableLength: 5, ...over,
  });
  const out = fake({ writable: false, writableEnded: true });
  out.write = () => { throw new Error('must not write to an ended stream'); };
  const realOut = process.stdout; const realErr = process.stderr; const realExit = process.exit; const realExitCode = process.exitCode;
  const exits = [];
  Object.defineProperty(process, 'stdout', { value: out, configurable: true, enumerable: true });
  Object.defineProperty(process, 'stderr', { value: fake({ writableLength: 0 }), configurable: true, enumerable: true });
  process.exit = (c) => { exits.push(c); };
  try {
    rw.exitWhenFlushed(0);
    assert.deepStrictEqual(exits, [], 'an ended stream (writable:false, writableEnded:true) with pending data must not be treated as flushed');
    out.emit('finish');
    assert.deepStrictEqual(exits, [0], 'exit once the ended stream finishes');
  } finally {
    Object.defineProperty(process, 'stdout', { value: realOut, configurable: true, enumerable: true });
    Object.defineProperty(process, 'stderr', { value: realErr, configurable: true, enumerable: true });
    process.exit = realExit;
    process.exitCode = realExitCode;
  }
});

test('exitWhenFlushed does not count closed, destroyed or ended streams as pending', () => {
  const { EventEmitter } = require('events');
  const rw = require(path.join(REPO, 'src/status/runs-watch'));
  const fake = (over = {}) => Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, closed: false, writableEnded: false, writableLength: 5, ...over,
  });
  for (const over of [{ closed: true }, { destroyed: true }]) {
    const realOut = process.stdout; const realErr = process.stderr; const realExit = process.exit; const realExitCode = process.exitCode;
    const exits = [];
    Object.defineProperty(process, 'stdout', { value: fake(over), configurable: true, enumerable: true });
    Object.defineProperty(process, 'stderr', { value: fake({ writableLength: 0 }), configurable: true, enumerable: true });
    process.exit = (c) => { exits.push(c); };
    try {
      rw.exitWhenFlushed(3);
      assert.deepStrictEqual(exits, [3], `stream ${JSON.stringify(over)} must not hold the exit`);
    } finally {
      Object.defineProperty(process, 'stdout', { value: realOut, configurable: true, enumerable: true });
      Object.defineProperty(process, 'stderr', { value: realErr, configurable: true, enumerable: true });
      process.exit = realExit;
      process.exitCode = realExitCode;
    }
  }
});

// --- stop during the first (synchronous) tick ---------------------------------------------------------
// A SIGTERM delivered while the first tick runs is queued until JS yields. The writer must yield once
// (setImmediate) after the first tick and before deciding idle_exit, so the signal handler runs and the
// final publish says `stopped`, not `idle_exit`.
const SIGNAL_DRIVER = `
const root = process.argv[1];
const rw = require(root + '/src/status/runs-watch');
let first = true;
rw.runWriter({
  key: process.env.WATCH_KEY, interval: 1, idleExit: 600, enrichCap: 8, render: null,
  cwd: process.cwd(), env: process.env,
  collect: () => { if (first) { first = false; process.kill(process.pid, 'SIGTERM'); } return []; },
  stderr: { write: (s) => process.stderr.write(String(s)) },
});
`;

test('a stop signal queued during the first tick wins over idle_exit', async () => {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-signal-'));
  const live = fs.mkdtempSync(path.join('/dev/shm', 'rwie-signal-live-'));
  fs.chmodSync(live, 0o700);
  const home = path.join(sb, 'home');
  fs.mkdirSync(home);
  const child = spawn(process.execPath, ['-e', SIGNAL_DRIVER, REPO], {
    cwd: sb,
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AUTOPILOT_LIVE_DIR: live,
      AUTOPILOT_REVIEW_SERVER_AUTOSTART: '0', TMPDIR: sb, WATCH_KEY: KEY,
    },
  });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_e) {} resolve({ status: 'timeout' }); }, 10000);
    child.on('exit', (status, signal) => { clearTimeout(timer); resolve({ status, signal }); });
  });
  let reason = null;
  try { reason = JSON.parse(fs.readFileSync(path.join(live, 'runs', `${KEY}.json`), 'utf8')).exit_reason; } catch (_e) { /* asserted below */ }
  fs.rmSync(sb, { recursive: true, force: true });
  fs.rmSync(live, { recursive: true, force: true });
  assert.strictEqual(result.status, 0, `signal-during-first-tick watcher must end 0, got ${JSON.stringify(result)}`);
  assert.strictEqual(reason, 'stopped', `a stop queued during the first tick must leave exit_reason stopped, got ${JSON.stringify(reason)}`);
});