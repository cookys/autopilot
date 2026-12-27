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
const { spawnSync } = require('child_process');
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

function drive(root, seed, timeoutMs) {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'rwie-'));
  const live = fs.mkdtempSync(path.join('/dev/shm', 'rwie-live-'));
  fs.chmodSync(live, 0o700);
  const home = path.join(sb, 'home');
  fs.mkdirSync(home);
  const started = Date.now();
  const r = spawnSync(process.execPath, ['-e', DRIVER, root], {
    encoding: 'utf8', cwd: sb, timeout: timeoutMs,
    env: {
      PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AUTOPILOT_LIVE_DIR: live,
      AUTOPILOT_REVIEW_SERVER_AUTOSTART: '0', TMPDIR: sb, SEED_ROWS: JSON.stringify(seed), WATCH_KEY: KEY,
      PROBE_MS: String(PROBE_MS),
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
  mutate(root, 'src/status/runs-watch.js', 'idle: !sessionLive && runHold === 0', 'idle: true');
  assert.throws(() => checkStays(root), assert.AssertionError);
  fs.rmSync(root, { recursive: true, force: true });
});