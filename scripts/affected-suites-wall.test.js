// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env');
// Per-suite wall cap and the --fast measured-wall gate. Fixture suites only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');

const SEL = path.join(__dirname, 'affected-suites.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wall-home-'));

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-wall-'));
  for (const [p, body] of Object.entries({ 'scripts/seed.js': 'x\n', ...files })) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  return dir;
}
function run(dir, args, env) {
  const e = { ...process.env, HOME, ...env };
  delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
  delete e.AUTOPILOT_TOKEN_SEAT; delete e.AUTOPILOT_SESSION_ID;
  return spawnSync('node', [SEL, '--root', dir, ...args], { encoding: 'utf8', env: e });
}
const suite = (body) => `#!/usr/bin/env bash\n: scripts/seed.js\n${body}\n`;

test('a suite that sleeps past its duration cap is killed, recorded timeout, and the next suite still runs', { timeout: 120000 }, () => {
  const dir = makeRepo({
    'hooks/tests/hung.test.sh': suite('echo hung-start; sleep 90; echo hung-finished'),
    'hooks/tests/next.test.sh': suite('echo next-ran'),
  });
  const durs = path.join(dir, 'test-durations.tsv');
  fs.writeFileSync(durs, 'hooks/tests/hung.test.sh\t10\nhooks/tests/next.test.sh\t1\n');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  try {
    const r = run(dir, ['--run', '--files', 'scripts/seed.js', '--jobs', '2'], { AUTOPILOT_TEST_DURATIONS_FILE: durs });
    assert.notStrictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /timeout: hooks\/tests\/hung\.test\.sh 30s/);
    assert.match(r.stdout, /rc=124 hooks\/tests\/hung\.test\.sh/);
    assert.match(r.stdout, /next-ran/);
    assert.match(r.stdout, /rc=0 hooks\/tests\/next\.test\.sh/);
    assert.doesNotMatch(r.stdout, /hung-finished/);
    const reds = fs.readFileSync(path.join(dir, 'test-reds.tsv'), 'utf8').trim().split('\n');
    assert.strictEqual(reds.length, 1, reds.join('\n'));
    assert.match(reds[0], new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z\\thooks/tests/hung\\.test\\.sh\\ttimeout\\t${sha}$`));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('--fast exits 5 when measured wall exceeds --fast-budget-seconds even though every suite passed', { timeout: 60000 }, () => {
  const dir = makeRepo({
    'scripts/seed.sh': ':\n',
    'hooks/tests/slow.test.sh': '#!/usr/bin/env bash\nsource scripts/seed.sh\nsleep 3\necho slow-ok\n',
  });
  const durs = path.join(dir, 'test-durations.tsv');
  try {
    const r = run(dir, ['--run', '--files', 'scripts/seed.sh', '--fast', '--jobs', '2', '--fast-budget-seconds', '1'], { AUTOPILOT_TEST_DURATIONS_FILE: durs });
    assert.strictEqual(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stdout, /rc=0 hooks\/tests\/slow\.test\.sh/);
    assert.match(r.stdout, /fast-gate: FAIL wall \d+s over budget 1s/);
    assert.match(r.stdout, /slow-ok/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// A wedged git (index.lock holder, stalled disk) once held a gate for 15309 s: every git call is bounded.
test('a hung git is killed at AFFECTED_SUITES_GIT_TIMEOUT_SECS and the gate exits non-zero; with the cap off it hangs (negative control)', { timeout: 60000 }, async () => {
  const dir = makeRepo({ 'hooks/tests/a.test.sh': suite('echo a') });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hung-git-'));
  let child = null;
  try {
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_TEST_DURATIONS_FILE: path.join(dir, 'd.tsv') };
    const t0 = Date.now();
    const capped = run(dir, ['--base', 'HEAD', '--run'], { ...env, AFFECTED_SUITES_GIT_TIMEOUT_SECS: '2' });
    assert.notStrictEqual(capped.status, 0, capped.stdout + capped.stderr);
    assert.ok(capped.status !== null && !capped.error, 'capped run must exit by itself');
    assert.ok(Date.now() - t0 < 30000, 'capped run returned promptly');
    // Cap off: run in its own process group so the fake git child dies with the selector.
    child = spawn('node', [SEL, '--root', dir, '--base', 'HEAD', '--run'], { detached: true, stdio: 'ignore', env: { ...process.env, HOME, ...env, AFFECTED_SUITES_GIT_TIMEOUT_SECS: '0' } });
    let exited = false;
    child.on('exit', () => { exited = true; });
    await new Promise((r) => setTimeout(r, 6000));
    assert.strictEqual(exited, false, 'without the cap the run is still hung when the outer 6 s timer fires');
  } finally {
    if (child && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
