'use strict';
// taskset cap + hot-host refusal for affected-suites.js, taskset cap for check-single-home.sh.
// Reverse cases: dropping the taskset prefix, the hot-host gate or the --fast exemption turns these red.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SEL = path.join(__dirname, 'affected-suites.js');
const SINGLE = path.join(__dirname, 'check-single-home.sh');
const REAL_TASKSET = ['/usr/bin/taskset', '/bin/taskset'].find((p) => fs.existsSync(p));

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-aff-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(home, 'taskset-argv');
  // The shim records argv, then passes through to the real taskset.
  fs.writeFileSync(path.join(bin, 'taskset'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${REAL_TASKSET} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const k of ['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'AUTOPILOT_HOT_HOSTS', 'AUTOPILOT_HOSTNAME', 'AUTOPILOT_ALLOW_LONG_SUITE', 'AUTOPILOT_SUITE_CPUS', 'AUTOPILOT_TEST_JOBS']) delete env[k];
  return { home, log, env };
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-aff-repo-'));
  fs.mkdirSync(path.join(dir, 'hooks/tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks/tests/a.test.sh'), '#!/bin/sh\nexit 0\n');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  return dir;
}

const run = (dir, env, ...extra) => spawnSync('node', [SEL, '--root', dir, '--run', '--files', 'hooks/tests/a.test.sh', ...extra], { encoding: 'utf8', env });

test('suite child is wrapped in taskset -c 0-3 by default and AUTOPILOT_SUITE_CPUS overrides', { skip: !REAL_TASKSET && 'no taskset' }, () => {
  const dir = makeRepo(); const sb = sandbox();
  try {
    let r = run(dir, sb.env);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const first = fs.readFileSync(sb.log, 'utf8').trim().split('\n');
    const want = `-c 0-${Math.min(4, os.cpus().length) - 1} `;
    assert.ok(first.every((l) => l.startsWith(want)), first.join('|'));
    fs.rmSync(sb.log);
    r = run(dir, { ...sb.env, AUTOPILOT_SUITE_CPUS: '2' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.readFileSync(sb.log, 'utf8').trim().split('\n').every((l) => l.startsWith('-c 0-1 ')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(sb.home, { recursive: true, force: true }); }
});

test('hot host refuses a long run, lets --fast through; env list, bypass and non-hot host behave', () => {
  const dir = makeRepo(); const sb = sandbox();
  try {
    const hot = { ...sb.env, AUTOPILOT_HOSTNAME: 'aimax395' };
    let r = run(dir, hot);
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /hot-host list/);
    r = run(dir, hot, '--fast');
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    r = run(dir, { ...hot, AUTOPILOT_HOT_HOSTS: 'other' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    r = run(dir, { ...sb.env, AUTOPILOT_HOSTNAME: 'box', AUTOPILOT_HOT_HOSTS: 'a, box' });
    assert.strictEqual(r.status, 2, r.stdout + r.stderr);
    r = run(dir, { ...hot, AUTOPILOT_ALLOW_LONG_SUITE: '1' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    r = run(dir, { ...sb.env, AUTOPILOT_HOSTNAME: 'devbox' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(sb.home, { recursive: true, force: true }); }
});

test('check-single-home.sh pins itself with taskset -cp 0-(N-1)', { skip: !REAL_TASKSET && 'no taskset' }, () => {
  const sb = sandbox();
  try {
    fs.writeFileSync(path.join(sb.home, 's.tsv'), '');
    fs.writeFileSync(path.join(sb.home, 'ledger'), '');
    spawnSync('bash', [SINGLE, '--s-lines', path.join(sb.home, 's.tsv'), '--ledger', path.join(sb.home, 'ledger')], { encoding: 'utf8', env: { ...sb.env, AUTOPILOT_SUITE_CPUS: '2' } });
    const got = fs.existsSync(sb.log) ? fs.readFileSync(sb.log, 'utf8') : '';
    assert.match(got, /^-cp 0-1 \d+$/m);
  } finally { fs.rmSync(sb.home, { recursive: true, force: true }); }
});
