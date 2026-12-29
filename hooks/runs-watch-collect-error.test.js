'use strict';
// BL-0512: a watcher whose collect() throws every tick must still idle-exit, not loop forever —
// but a live session holds it open exactly as on the normal idle path (the `!sessionLive` guard).
// Run: AUTOPILOT_ISO_SELF_REEXEC=1 node --test hooks/runs-watch-collect-error.test.js
require('./tests/isolate-self.js');
require('../scripts/lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const { createWatcher } = require(path.join(ROOT, 'src', 'status', 'runs-watch'));
const { scopeFromCwd } = require(path.join(ROOT, 'src', 'status', 'project-key'));

const bases = [];
function fx() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rwce-'));
  bases.push(base);
  const repo = path.join(base, 'repo');
  const live = path.join(base, 'live');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.chmodSync(live, 0o700);
  for (const args of [['init', '-q', '-b', 'develop'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']]) {
    assert.strictEqual(spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).status, 0);
  }
  const env = {
    PATH: process.env.PATH, LANG: 'C', HOME: path.join(base, 'home'),
    XDG_RUNTIME_DIR: path.join(base, 'xdg'), AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_SESSION_MODE_DIR: path.join(base, 'markers'),
    AUTOPILOT_DISPATCH_RUNS_DIR: path.join(base, 'runs'),
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  fs.mkdirSync(env.AUTOPILOT_SESSION_MODE_DIR, { recursive: true });
  return { base, repo, live, env };
}
test.after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });

function writeMarker(f, key, t, expiresAtMs, sid = 's1') {
  fs.writeFileSync(path.join(f.env.AUTOPILOT_SESSION_MODE_DIR, `${sid}.json`), JSON.stringify({
    project_key: key, session_id: sid, level: 3, expires_at: new Date(expiresAtMs).toISOString(),
  }));
}

// Review finding on the previous version: an unexpired live marker plus a collect that fails every tick
// past idleExitS must NOT exit — the same `!sessionLive` guard as the normal path holds the watcher.
test('a live session holds the watcher even when collect fails every tick', () => {
  const f = fx();
  const key = scopeFromCwd(f.repo).project_key;
  let t = Date.now();
  writeMarker(f, key, t, t + 60000);
  const w = createWatcher({ key, env: f.env, cwd: f.repo, collect: () => { throw new Error('collect boom'); }, now: () => t, interval: 1, idleExitS: 10 });
  w.tick();
  t += 15000; // past idleExitS, the marker is still unexpired
  assert.strictEqual(w.tick().exit, undefined, 'a live session holds the watcher open even when collect fails');
  assert.strictEqual(w.state.idleSince, null, 'the idle clock stays reset while a session is live');
  // Once the live signal is gone, the same failure must still idle-exit after the window.
  writeMarker(f, key, t, t - 1000);
  assert.strictEqual(w.tick().exit, undefined, 'the tick where the live signal ends only starts the clock');
  assert.strictEqual(w.state.idleSince, t, 'the idle clock starts once the live signal is gone');
  t += 10000;
  assert.strictEqual(w.tick().exit, 'idle_exit', 'with no live signal the failing collect still idle-exits');
});

test('collect throwing every tick still idle-exits after the idle window', () => {
  const f = fx();
  const key = scopeFromCwd(f.repo).project_key;
  let t = Date.now();
  const w = createWatcher({ key, env: f.env, cwd: f.repo, collect: () => { throw new Error('collect boom'); }, now: () => t, interval: 1, idleExitS: 10 });
  const first = w.tick();
  assert.strictEqual(first.exit, undefined, 'a single collect failure must not kill the watcher');
  t += 5000;
  assert.strictEqual(w.tick().exit, undefined, 'inside the idle window: still retrying');
  t += 6000;
  assert.strictEqual(w.tick().exit, 'idle_exit', 'collect failing for the whole idle window must idle-exit, not orphan');
});

test('collect failures share the normal idle clock (a successful idle tick does not restart it)', () => {
  const f = fx();
  const key = scopeFromCwd(f.repo).project_key;
  let t = Date.now();
  let fail = true;
  const w = createWatcher({ key, env: f.env, cwd: f.repo, collect: () => { if (fail) throw new Error('boom'); return []; }, now: () => t, interval: 1, idleExitS: 10 });
  w.tick(); t += 5000; w.tick();
  fail = false; t += 4000; assert.strictEqual(w.tick().exit, undefined, 'inside the idle window: still alive');
  fail = true; t += 2000; assert.strictEqual(w.tick().exit, 'idle_exit', 'the clock runs from the first idle tick, failures included');
});