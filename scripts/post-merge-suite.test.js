'use strict';
require('./lib/test-git-env');
// node --test scripts/post-merge-suite.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SH = path.join(__dirname, 'post-merge-suite.sh');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-home-'));

function envWithFleet(log) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-bin-'));
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\n`);
  fs.chmodSync(path.join(bin, 'fleet'), 0o755);
  const e = { ...process.env, HOME, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  delete e.NODE_TEST_CONTEXT;
  delete e.NODE_TEST_WORKER_ID;
  delete e.AUTOPILOT_TOKEN_SEAT;
  delete e.AUTOPILOT_SESSION_ID;
  return e;
}

function git(dir, e, args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, env: e, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  return r.stdout.trim();
}

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-repo-'));
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  return dir;
}

test('new_red lists only the suite that is green on base; fleet is called once', () => {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/old.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n',
    'hooks/tests/new.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
  });
  const log = path.join(dir, 'fleet.log');
  const e = envWithFleet(log);
  const out = path.join(dir, 'out');
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    fs.writeFileSync(path.join(dir, 'hooks/tests/new.test.sh'), '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    const r = spawnSync('bash', [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', out], { cwd: dir, env: e, encoding: 'utf8' });
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    const doc = JSON.parse(fs.readFileSync(path.join(out, 'post-merge.json'), 'utf8'));
    assert.strictEqual(doc.merged, merged);
    assert.strictEqual(doc.base, base);
    assert.deepStrictEqual(doc.new_red, ['hooks/tests/new.test.sh']);
    assert.ok(doc.red.includes('hooks/tests/old.test.sh'));
    assert.ok(doc.red.includes('hooks/tests/new.test.sh'));
    assert.strictEqual(doc.red.filter((p) => doc.new_red.includes(p) && p.endsWith('old.test.sh')).length, 0);
    const sent = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0], /^send ns\/courier\/member post-merge NEW red on [0-9a-f]+: hooks\/tests\/new\.test\.sh; revert with git revert -m 1 [0-9a-f]+$/);
    const rec = JSON.parse(git(dir, e, ['notes', '--ref=merge-gate-receipts', 'show', merged]));
    assert.deepStrictEqual([rec.sha, rec.result], [merged, 'red']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('all green: exit 0 and the fleet stub is not called', () => {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
  });
  const log = path.join(dir, 'fleet.log');
  const e = envWithFleet(log);
  const out = path.join(dir, 'out');
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    const r = spawnSync('bash', [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', out], { cwd: dir, env: e, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const doc = JSON.parse(fs.readFileSync(path.join(out, 'post-merge.json'), 'utf8'));
    assert.deepStrictEqual(doc.new_red, []);
    assert.deepStrictEqual(doc.red, []);
    assert.strictEqual(fs.existsSync(log), false);
    const rec = JSON.parse(git(dir, e, ['notes', '--ref=merge-gate-receipts', 'show', merged]));
    assert.deepStrictEqual([rec.sha, rec.result], [merged, 'green']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wall over 5400s asks the fleet stub for the over-90 line (clock injected)', () => {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
  });
  const log = path.join(dir, 'fleet.log');
  const e = envWithFleet(log);
  e.AUTOPILOT_TEST_POST_MERGE_WALL_S = '5460';
  const out = path.join(dir, 'out');
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    const r = spawnSync('bash', [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', out], { cwd: dir, env: e, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const sent = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0], /^send ns\/courier\/member post-merge suite took 91 min on [0-9a-f]+, over 90$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Runs the script (or a patched copy) against a repo whose affected-suites.js stub records its argv;
// a fake nproc reports 32 CPUs so the default would be 16 without the cap, and a fake heavy-run is optional.
function runCapProbe({ script = SH, withHeavyRun = false } = {}) {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'scripts/affected-suites.js': "require('fs').appendFileSync(process.env.PROBE_LOG, 'affected ' + process.argv.slice(2).join(' ') + '\\n');\n",
  });
  const log = path.join(dir, 'fleet.log');
  const probe = path.join(dir, 'probe.log');
  const e = envWithFleet(log);
  const bin = e.PATH.split(':')[0];
  fs.writeFileSync(path.join(bin, 'nproc'), '#!/bin/sh\necho 32\n');
  fs.chmodSync(path.join(bin, 'nproc'), 0o755);
  if (withHeavyRun) {
    fs.writeFileSync(path.join(bin, 'heavy-run'), `#!/bin/sh\necho "heavy-run $*" >> ${JSON.stringify(probe)}\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`);
    fs.chmodSync(path.join(bin, 'heavy-run'), 0o755);
  }
  e.PROBE_LOG = probe;
  delete e.AUTOPILOT_TEST_JOBS;
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    const r = spawnSync('bash', [script, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', path.join(dir, 'out')], { cwd: dir, env: e, encoding: 'utf8' });
    const lines = fs.existsSync(probe) ? fs.readFileSync(probe, 'utf8').trim().split('\n') : [];
    return { r, lines };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const jobsOf = (lines) => Number((lines.find((l) => l.startsWith('affected ')) || '').match(/--jobs (\d+)/)?.[1]);

test('jobs are capped at 2 even on a many-CPU host; heavy-run wraps the run when present', () => {
  const { r, lines } = runCapProbe({ withHeavyRun: true });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(jobsOf(lines), 2);
  assert.ok(lines.includes('heavy-run -m 4G -- node ' + lines.find((l) => l.startsWith('heavy-run')).split('-- node ')[1]));
  assert.ok(lines.findIndex((l) => l.startsWith('heavy-run')) < lines.findIndex((l) => l.startsWith('affected ')));
});

test('without heavy-run the run proceeds unwrapped and without error', () => {
  const { r, lines } = runCapProbe();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(jobsOf(lines), 2);
  assert.strictEqual(lines.filter((l) => l.startsWith('heavy-run')).length, 0);
});

test('negative control: a copy with the cap raised to 6 is detected as over 2', () => {
  const patched = path.join(os.tmpdir(), `pms-cap6-${process.pid}.sh`);
  const src = fs.readFileSync(SH, 'utf8').replace('if [ "$jobs" -gt 2 ]; then jobs=2; fi', 'if [ "$jobs" -gt 6 ]; then jobs=6; fi');
  assert.notStrictEqual(src, fs.readFileSync(SH, 'utf8'));
  fs.writeFileSync(patched, src);
  try {
    const { lines } = runCapProbe({ script: patched });
    assert.strictEqual(jobsOf(lines), 6);
    assert.ok(jobsOf(lines) > 2, 'cap 6 must exceed 2, which the real-script test rejects');
  } finally { fs.rmSync(patched, { force: true }); }
});

test('calls gate-time-watch: slow gate-runs open one task, and a failing watcher never changes the exit', () => {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
  });
  const log = path.join(dir, 'fleet.log');
  const opened = path.join(dir, 'opened.log');
  const e = envWithFleet(log);
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'gate-runs.tsv'), Array(5).fill(`${new Date().toISOString()}\t400\tfast\t-\n`).join(''));
  e.AUTOPILOT_TEST_DURATIONS_FILE = path.join(cache, 'test-durations.tsv');
  e.AUTOPILOT_GATE_WATCH_LIST_CMD = 'echo []';
  e.AUTOPILOT_GATE_WATCH_OPEN_CMD = `cat > ${JSON.stringify(opened)}`;
  const out = path.join(dir, 'out');
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    const args = [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', out];
    const r = spawnSync('bash', args, { cwd: dir, env: e, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.existsSync(opened), 'gate-time-watch must have opened the task');
    fs.rmSync(opened);
    const r2 = spawnSync('bash', args, { cwd: dir, env: { ...e, AUTOPILOT_GATE_WATCH_LIST_CMD: 'exit 1' }, encoding: 'utf8' });
    assert.strictEqual(r2.status, 0, r2.stdout + r2.stderr);
    assert.match(r2.stderr, /gate-time-watch exited non-zero/);
    assert.strictEqual(fs.existsSync(opened), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
