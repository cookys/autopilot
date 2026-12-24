// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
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

// written to the sandbox config, so the file-based (no env override) refusal stays covered
const LISTED_HOT_HOST = 'host-e';

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-aff-'));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(home, 'taskset-argv');
  // The shim records argv, then passes through to the real taskset.
  fs.writeFileSync(path.join(bin, 'taskset'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${REAL_TASKSET} "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(home, '.autopilot'));
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({ hot_hosts: [LISTED_HOT_HOST] }));
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const k of ['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', 'AUTOPILOT_CONFIG_FILE', 'AUTOPILOT_HOT_HOSTS', 'AUTOPILOT_HOSTNAME', 'AUTOPILOT_ALLOW_LONG_SUITE', 'AUTOPILOT_SUITE_CPUS', 'AUTOPILOT_TEST_JOBS']) delete env[k];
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

test('no taskset on a non-hot host by default; a hot host pins 4 CPUs, AUTOPILOT_SUITE_CPUS pins N anywhere', { skip: !REAL_TASKSET && 'no taskset' }, () => {
  const dir = makeRepo(); const sb = sandbox();
  try {
    // a big dev host keeps every core: pinning there only slows the merge gate
    let r = run(dir, { ...sb.env, AUTOPILOT_HOSTNAME: 'devbox', AUTOPILOT_HOT_HOSTS: 'host-e' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(sb.log), 'non-hot host must not taskset');
    r = run(dir, { ...sb.env, AUTOPILOT_HOSTNAME: 'host-e', AUTOPILOT_HOT_HOSTS: 'host-e' }, '--fast');
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const first = fs.readFileSync(sb.log, 'utf8').trim().split('\n');
    assert.ok(first.every((l) => /^-c \d+(,\d+){0,3} /.test(l)), first.join('|'));
    fs.rmSync(sb.log);
    r = run(dir, { ...sb.env, AUTOPILOT_SUITE_CPUS: '2' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.readFileSync(sb.log, 'utf8').trim().split('\n').every((l) => /^-c \d+,\d+ /.test(l)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(sb.home, { recursive: true, force: true }); }
});

test('hot host refuses a long run, lets --fast through; env list, bypass and non-hot host behave', () => {
  const dir = makeRepo(); const sb = sandbox();
  try {
    const hot = { ...sb.env, AUTOPILOT_HOSTNAME: LISTED_HOT_HOST };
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

function allowedFile(sb, list) {
  const f = path.join(sb.home, 'status');
  fs.writeFileSync(f, `Name:\tx\nCpus_allowed_list:\t${list}\nMems_allowed:\t1\n`);
  return f;
}

test('no hot-host list at all prints one note on a long --run; a set list (even empty) or --fast does not', () => {
  const sb = sandbox();
  const dir = makeRepo();
  try {
    const note = /no hot-host list set/;
    fs.rmSync(path.join(sb.home, '.autopilot', 'config.json'));
    const unset = { ...sb.env, AUTOPILOT_HOSTNAME: 'devbox' };
    let r = run(dir, unset);
    assert.equal((r.stderr.match(/no hot-host list set/g) || []).length, 1, r.stderr);
    r = run(dir, unset, '--fast');
    assert.doesNotMatch(r.stderr, note);
    r = run(dir, { ...unset, AUTOPILOT_HOT_HOSTS: '' });
    assert.doesNotMatch(r.stderr, note);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(sb.home, { recursive: true, force: true });
  }
});

test('taskset binds the first N CPUs of an injected Cpus_allowed_list (not 0-3); unparsable or missing list means no taskset', { skip: !REAL_TASKSET && 'no taskset' }, () => {
  const dir = makeRepo(); const sb = sandbox();
  try {
    // 0-3 excluded; only the first 4 of 8,10-12,20,22 may be used. taskset itself is stubbed out by exit 0 so the
    // fake CPUs need not exist.
    fs.writeFileSync(path.join(sb.home, 'bin', 'taskset'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sb.log)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
    const env = { ...sb.env, AUTOPILOT_SUITE_CPUS: '4', AUTOPILOT_CPUS_ALLOWED_FILE: allowedFile(sb, '8,10-12,20,22') };
    let r = run(dir, env);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.readFileSync(sb.log, 'utf8').trim().split('\n').every((l) => l.startsWith('-c 8,10,11,12 ')), fs.readFileSync(sb.log, 'utf8'));
    fs.rmSync(sb.log);
    r = run(dir, { ...env, AUTOPILOT_SUITE_CPUS: '2' });
    assert.ok(fs.readFileSync(sb.log, 'utf8').trim().split('\n').every((l) => l.startsWith('-c 8,10 ')));
    fs.rmSync(sb.log);
    for (const bad of ['garbage', '3-1', '1,,2']) {
      r = run(dir, { ...sb.env, AUTOPILOT_SUITE_CPUS: '4', AUTOPILOT_CPUS_ALLOWED_FILE: allowedFile(sb, bad) });
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.ok(!fs.existsSync(sb.log), `bad list ${bad} must not taskset`);
    }
    r = run(dir, { ...sb.env, AUTOPILOT_SUITE_CPUS: '4', AUTOPILOT_CPUS_ALLOWED_FILE: path.join(sb.home, 'nope') });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(sb.log), 'missing file must not taskset');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(sb.home, { recursive: true, force: true }); }
});

test('check-single-home.sh binds the first N allowed CPUs, and nothing on a bad list', { skip: !REAL_TASKSET && 'no taskset' }, () => {
  const sb = sandbox();
  try {
    fs.writeFileSync(path.join(sb.home, 'bin', 'taskset'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(sb.log)}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(sb.home, 's.tsv'), '');
    fs.writeFileSync(path.join(sb.home, 'ledger'), '');
    const go = (list) => spawnSync('bash', [SINGLE, '--s-lines', path.join(sb.home, 's.tsv'), '--ledger', path.join(sb.home, 'ledger')], { encoding: 'utf8', env: { ...sb.env, AUTOPILOT_SUITE_CPUS: '3', AUTOPILOT_CPUS_ALLOWED_FILE: allowedFile(sb, list) } });
    go('0-1,8,10-11');
    assert.match(fs.readFileSync(sb.log, 'utf8'), /^-cp 0,1,8 \d+$/m);
    fs.rmSync(sb.log);
    go('x-y');
    assert.ok(!fs.existsSync(sb.log));
  } finally { fs.rmSync(sb.home, { recursive: true, force: true }); }
});

test('check-single-home.sh pins itself with taskset -cp (live affinity)', { skip: !REAL_TASKSET && 'no taskset' }, () => {
  const sb = sandbox();
  try {
    fs.writeFileSync(path.join(sb.home, 's.tsv'), '');
    fs.writeFileSync(path.join(sb.home, 'ledger'), '');
    spawnSync('bash', [SINGLE, '--s-lines', path.join(sb.home, 's.tsv'), '--ledger', path.join(sb.home, 'ledger')], { encoding: 'utf8', env: { ...sb.env, AUTOPILOT_SUITE_CPUS: '2' } });
    const got = fs.existsSync(sb.log) ? fs.readFileSync(sb.log, 'utf8') : '';
    assert.match(got, /^-cp \d+,\d+ \d+$/m);
  } finally { fs.rmSync(sb.home, { recursive: true, force: true }); }
});
