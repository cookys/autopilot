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
process.stdout.write('runWriter returned ' + rc + '\\n');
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
  mutate(root, 'src/status/runs-watch.js', 'if (firstIdle) stopIdle();\n  else if (firstExit)', 'if (firstExit)');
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