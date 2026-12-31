'use strict';
// codex-login-renew.test.js — all clocks, sleeps and codex runs are fakes;
// the real codex is never invoked. JWT fixtures are built at runtime with
// obviously fake values.
require('./test-tmp').isolateTmp('clr-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Lock and attempt files go to a throwaway state dir, never the real one.
const STATE = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'codex-renew-test-'));
process.env.AUTOPILOT_CODEX_RENEW_STATE_DIR = STATE;
process.on('exit', () => fs.rmSync(STATE, { recursive: true, force: true }));

const { renewWhenDue, defaultRunFn, lockPathFor, ATTEMPT_COOLDOWN_MS } = require('./codex-login-renew');

function isLocked(src) {
  if (!fs.existsSync(lockPathFor(src))) return false;
  return spawnSync('flock', ['-n', '-E', '75', lockPathFor(src), 'true']).status === 75;
}

const NOW = 1766400000000; // fixed clock
const MIN = 60 * 1000;

function fakeClock(start) {
  const state = { now: start };
  return {
    state,
    nowFn: () => state.now,
    sleepFn: async (ms) => { state.now += ms; },
  };
}
function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
function fakeJwt(expSeconds) {
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ exp: expSeconds })}.FAKE-SIGNATURE-NOT-REAL`;
}
function codexFixture(expiresAtMs) {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    last_refresh: new Date(expiresAtMs - 60 * MIN).toISOString(),
    tokens: {
      id_token: 'FAKE-ID-NOT-REAL',
      access_token: fakeJwt(Math.floor(expiresAtMs / 1000)),
      refresh_token: 'FAKE-REFRESH-NOT-REAL',
      account_id: 'FAKE-ACCOUNT-NOT-REAL',
    },
  });
}
function scratch() {
  return fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'codex-renew-test-'));
}

test('waits until 4 minutes before expiry, then runs exactly once', async () => {
  const clock = fakeClock(NOW);
  const src = '/fake/home/.codex/auth.json';
  let runs = 0;
  const logs = [];
  const r = await renewWhenDue({
    src,
    expiresAtMs: NOW + 30 * MIN,
    maxWaitMs: 75 * MIN,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
    runFn: async () => { runs += 1; },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(r, { renewed: true, reason: 'ran' });
  assert.equal(runs, 1);
  assert.equal(clock.state.now, NOW + 26 * MIN, 'slept only to expiry minus 4 minutes');
  assert.equal(logs.length, 5, 'logged every 5 minutes while waiting');
  assert.equal(logs[0], `codex 登入 ${new Date(NOW + 30 * MIN).toISOString()} 到期，等到 ${new Date(NOW + 26 * MIN).toISOString()} 續期`);
  assert.equal(isLocked(src), false, 'lock released');
});

test('wait longer than the cap returns wait_too_long without sleeping or running', async () => {
  const clock = fakeClock(NOW);
  let runs = 0;
  let sleeps = 0;
  const r = await renewWhenDue({
    src: '/fake/home2/.codex/auth.json',
    expiresAtMs: NOW + 30 * MIN,
    maxWaitMs: 10 * MIN,
    nowFn: clock.nowFn,
    sleepFn: async (ms) => { sleeps += 1; clock.state.now += ms; },
    runFn: async () => { runs += 1; },
    log: () => {},
  });
  assert.deepEqual(r, { renewed: false, reason: 'wait_too_long' });
  assert.equal(runs, 0);
  assert.equal(sleeps, 0);
  assert.equal(clock.state.now, NOW);
});

test('already expired runs immediately without sleeping', async () => {
  const clock = fakeClock(NOW);
  let runs = 0;
  const r = await renewWhenDue({
    src: '/fake/home3/.codex/auth.json',
    expiresAtMs: NOW - MIN,
    maxWaitMs: 0,
    nowFn: clock.nowFn,
    sleepFn: async () => { throw new Error('must not sleep'); },
    runFn: async () => { runs += 1; },
  });
  assert.deepEqual(r, { renewed: true, reason: 'ran' });
  assert.equal(runs, 1);
});

test('failed run returns renew_failed and releases the lock', async () => {
  const clock = fakeClock(NOW);
  const src = '/fake/home4/.codex/auth.json';
  const r = await renewWhenDue({
    src,
    expiresAtMs: NOW - MIN,
    maxWaitMs: 0,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
    runFn: async () => ({ status: 1 }),
  });
  assert.deepEqual(r, { renewed: false, reason: 'renew_failed' });
  assert.equal(isLocked(src), false);
  const r2 = await renewWhenDue({
    src,
    expiresAtMs: NOW - MIN,
    maxWaitMs: 0,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
    runFn: async () => { throw new Error('spawn failed'); },
  });
  assert.deepEqual(r2, { renewed: false, reason: 'renew_failed' });
  assert.equal(isLocked(src), false);
});

test('lock is not held while waiting for the renewal moment', async () => {
  const clock = fakeClock(NOW);
  const src = '/fake/nolockwait/.codex/auth.json';
  let sawLockDuringSleep = false;
  let lockDuringRun = false;
  const r = await renewWhenDue({
    src,
    expiresAtMs: NOW + 20 * MIN,
    maxWaitMs: 75 * MIN,
    nowFn: clock.nowFn,
    sleepFn: async (ms) => {
      if (isLocked(src)) sawLockDuringSleep = true;
      clock.state.now += ms;
    },
    runFn: async () => { lockDuringRun = isLocked(src); },
  });
  assert.deepEqual(r, { renewed: true, reason: 'ran' });
  assert.equal(sawLockDuringSleep, false, 'no lock while sleeping toward due time');
  assert.equal(lockDuringRun, true, 'lock guards the run itself');
  assert.equal(isLocked(src), false);
});

test('lock held elsewhere for the whole wait returns renew_failed without running', async () => {
  const clock = fakeClock(NOW);
  const src = '/fake/held/.codex/auth.json';
  fs.mkdirSync(path.dirname(lockPathFor(src)), { recursive: true });
  const fd = fs.openSync(lockPathFor(src), 'a+');
  let runs = 0;
  try {
    assert.equal(spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status, 0);
    const r = await renewWhenDue({
      src, expiresAtMs: NOW - MIN, nowFn: clock.nowFn,
      sleepFn: async (ms) => { clock.state.now += ms * 20; },
      runFn: async () => { runs += 1; },
    });
    assert.deepEqual(r, { renewed: false, reason: 'renew_failed' });
    assert.equal(runs, 0);
  } finally {
    fs.closeSync(fd);
  }
});

test('a failed renewal is not repeated for the same expiry until the cooldown passes', async () => {
  const clock = fakeClock(NOW);
  let runs = 0;
  const opts = {
    src: '/fake/cooldown/.codex/auth.json', expiresAtMs: NOW - MIN,
    nowFn: clock.nowFn, sleepFn: clock.sleepFn,
    runFn: async () => { runs += 1; return { status: 1 }; },
  };
  await renewWhenDue(opts);
  assert.deepEqual(await renewWhenDue(opts), { renewed: false, reason: 'renew_failed' });
  assert.equal(runs, 1);
  clock.state.now += ATTEMPT_COOLDOWN_MS;
  await renewWhenDue(opts);
  assert.equal(runs, 2, 'a transient failure does not block this expiry forever');
});

test('lock path ignores HOME and XDG_STATE_HOME', () => {
  const keep = { ...process.env };
  try {
    delete process.env.AUTOPILOT_CODEX_RENEW_STATE_DIR;
    const before = lockPathFor('/fake/env/auth.json');
    process.env.HOME = '/elsewhere';
    process.env.XDG_STATE_HOME = '/elsewhere/state';
    assert.equal(lockPathFor('/fake/env/auth.json'), before);
  } finally {
    process.env = keep;
  }
});

test('the renewal child keeps the lock after the holder closes it', () => {
  const root = scratch();
  const oldPath = process.env.PATH;
  const src = path.join(root, 'auth.json');
  const lock = lockPathFor(src);
  const fd = fs.openSync(lock, 'a+');
  try {
    assert.equal(spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status, 0);
    // The fake codex leaves a child behind, like a hung run outliving its parent.
    fs.writeFileSync(path.join(root, 'codex'), `#!/bin/sh\nsleep 20 &\necho $! > ${root}/pid\n`, { mode: 0o755 });
    process.env.PATH = `${root}:${oldPath}`;
    assert.equal(defaultRunFn(src, fd).status, 0);
  } finally {
    process.env.PATH = oldPath;
    fs.closeSync(fd);
  }
  assert.equal(isLocked(src), true);
  process.kill(Number(fs.readFileSync(path.join(root, 'pid'), 'utf8')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('symlinked login shares the lock and renews in the real CODEX_HOME', () => {
  const root = scratch();
  const oldPath = process.env.PATH;
  try {
    const home = path.join(root, 'real');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(home, 'auth.json'), '{}');
    const link = path.join(root, 'auth.json');
    fs.symlinkSync(path.join(home, 'auth.json'), link);
    assert.equal(lockPathFor(link), lockPathFor(path.join(home, 'auth.json')));
    const seen = path.join(root, 'seen');
    fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nprintf %s "$CODEX_HOME" > ${seen}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${oldPath}`;
    assert.equal(defaultRunFn(link).status, 0);
    assert.equal(fs.readFileSync(seen, 'utf8'), fs.realpathSync(home));
    fs.rmSync(seen);
    fs.renameSync(path.join(home, 'auth.json'), path.join(home, 'user-login.json'));
    fs.rmSync(link);
    fs.symlinkSync(path.join(home, 'user-login.json'), link);
    assert.equal(defaultRunFn(link), false, 'codex cannot be pointed at this file');
    assert.equal(fs.existsSync(seen), false);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('two concurrent renewals of the same src run only once', async () => {
  const src = '/fake/concurrent/.codex/auth.json';
  const expiresAtMs = Date.now() - MIN; // one login, one expiry
  let runs = 0;
  const runFn = () => new Promise((resolve) => setTimeout(() => { runs += 1; resolve({ status: 0 }); }, 300));
  const [a, b] = await Promise.all([
    renewWhenDue({ src, expiresAtMs, maxWaitMs: 0, runFn }),
    renewWhenDue({ src, expiresAtMs, maxWaitMs: 0, runFn }),
  ]);
  assert.equal(runs, 1);
  assert.deepEqual([a.reason, b.reason].sort(), ['ran', 'renewed_by_other']);
  assert.equal(isLocked(src), false);
});

test('late waker does not renew again when a peer already renewed this expiry', async () => {
  const clock = fakeClock(NOW);
  const src = path.join(scratch(), 'auth.json');
  let renewed = false;
  let runs = 0;
  const opts = {
    src,
    expiresAtMs: NOW + 30 * MIN,
    maxWaitMs: 75 * MIN,
    nowFn: clock.nowFn,
    sleepFn: clock.sleepFn,
    stillDueFn: () => !renewed,
    runFn: async () => { runs += 1; renewed = true; },
  };
  assert.deepEqual(await renewWhenDue(opts), { renewed: true, reason: 'ran' });
  assert.deepEqual(await renewWhenDue(opts), { renewed: true, reason: 'renewed_by_other' });
  assert.equal(runs, 1);
  assert.equal(isLocked(src), false);
});

test('CLI without --renew-wait-seconds refuses an expired login and never calls codex', () => {
  const root = scratch();
  try {
    const src = path.join(root, 'auth.json');
    fs.writeFileSync(src, codexFixture(Date.now() - MIN), { mode: 0o600 });
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const marker = path.join(root, 'called');
    fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\nprintf called >> ${marker}\nexit 0\n`, { mode: 0o755 });
    const dst = path.join(root, 'copy.json');
    const r = spawnSync(process.execPath, [
      path.join(__dirname, 'login-copy.js'), '--kind', 'codex', '--src', src, '--dst', dst, '--hard-seconds', '3600',
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 2, r.stderr);
    assert.equal(fs.existsSync(marker), false, 'fake codex must not be called');
    assert.equal(fs.existsSync(dst), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI with --renew-wait-seconds renews via fake codex and copies with blanked refresh', () => {
  const root = scratch();
  try {
    const src = path.join(root, 'auth.json');
    fs.writeFileSync(src, codexFixture(Date.now() - MIN), { mode: 0o600 });
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    // Fake codex: rewrite $CODEX_HOME/auth.json with a fresh expiry.
    fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const exp = Math.floor(Date.now() / 1000) + 8 * 3600;
const doc = { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: {
  id_token: 'FAKE-ID-NOT-REAL',
  access_token: b64({ alg: 'none' }) + '.' + b64({ exp }) + '.FAKE-SIGNATURE-NOT-REAL',
  refresh_token: 'FAKE-REFRESH-NOT-REAL', account_id: 'FAKE-ACCOUNT-NOT-REAL' } };
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify(doc), { mode: 0o600 });
`, { mode: 0o755 });
    const dst = path.join(root, 'copy.json');
    const r = spawnSync(process.execPath, [
      path.join(__dirname, 'login-copy.js'), '--kind', 'codex', '--src', src, '--dst', dst,
      '--hard-seconds', '3600', '--renew-wait-seconds', '60',
    ], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    const copy = JSON.parse(fs.readFileSync(dst, 'utf8'));
    assert.equal(copy.tokens.refresh_token, '', 'copy refresh field blanked');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
