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
function runCapProbe({ script = SH, withHeavyRun = false, cpus = 32 } = {}) {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'scripts/affected-suites.js': "require('fs').appendFileSync(process.env.PROBE_LOG, 'affected ' + process.argv.slice(2).join(' ') + '\\n');\n",
  });
  const log = path.join(dir, 'fleet.log');
  const probe = path.join(dir, 'probe.log');
  const e = envWithFleet(log);
  const bin = e.PATH.split(':')[0];
  fs.writeFileSync(path.join(bin, 'nproc'), `#!/bin/sh\necho ${cpus}\n`);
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

test('jobs default to nproc/4 (min 2): 32 CPUs gives 8; heavy-run wraps the run when present', () => {
  const { r, lines } = runCapProbe({ withHeavyRun: true });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(jobsOf(lines), 8);
  assert.match(lines.find((l) => l.startsWith('heavy-run')), /^heavy-run -m 4G -- (nice -n 10 )?(ionice -c3 )?node /);
  assert.ok(lines.findIndex((l) => l.startsWith('heavy-run')) < lines.findIndex((l) => l.startsWith('affected ')));
});

test('jobs are capped at 8 on big hosts (224 CPUs); negative control: a copy without the ceiling gives 56', () => {
  assert.strictEqual(jobsOf(runCapProbe({ cpus: 224 }).lines), 8);
  const patched = path.join(os.tmpdir(), `pms-noceil-${process.pid}.sh`);
  const orig = fs.readFileSync(SH, 'utf8');
  const src = orig.replace(/^if \[ "\$jobs" -gt 8 \].*\n/m, '');
  assert.notStrictEqual(src, orig);
  fs.writeFileSync(patched, src);
  try { assert.strictEqual(jobsOf(runCapProbe({ script: patched, cpus: 224 }).lines), 56); } finally { fs.rmSync(patched, { force: true }); }
});

test('without heavy-run the run proceeds unwrapped and without error', () => {
  const { r, lines } = runCapProbe();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(jobsOf(lines), 8);
  assert.strictEqual(lines.filter((l) => l.startsWith('heavy-run')).length, 0);
});

test('AUTOPILOT_POST_MERGE_JOBS overrides the default; negative control: a copy without the override line ignores it', () => {
  const prev = process.env.AUTOPILOT_POST_MERGE_JOBS;
  process.env.AUTOPILOT_POST_MERGE_JOBS = '3';
  try {
    assert.strictEqual(jobsOf(runCapProbe().lines), 3);
    const patched = path.join(os.tmpdir(), `pms-nojobs-${process.pid}.sh`);
    const orig = fs.readFileSync(SH, 'utf8');
    const src = orig.replace(/^if \[\[ "\$\{AUTOPILOT_POST_MERGE_JOBS.*\n/m, '');
    assert.notStrictEqual(src, orig);
    fs.writeFileSync(patched, src);
    try { assert.strictEqual(jobsOf(runCapProbe({ script: patched }).lines), 8); } finally { fs.rmSync(patched, { force: true }); }
  } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_POST_MERGE_JOBS; else process.env.AUTOPILOT_POST_MERGE_JOBS = prev;
  }
});

function runSleepers(jobs, extra = {}) {
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/a.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nsleep 2\nexit 0\n',
    'hooks/tests/b.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nsleep 2\nexit 0\n',
    ...extra,
  });
  const e = envWithFleet(path.join(dir, 'fleet.log'));
  e.AUTOPILOT_POST_MERGE_JOBS = String(jobs);
  e.AUTOPILOT_ALLOW_LONG_SUITE = '1';
  e.AUTOPILOT_GATE_RECEIPT = 'off';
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
    const t0 = Date.now();
    const r = spawnSync('bash', [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', path.join(dir, 'out')], { cwd: dir, env: e, encoding: 'utf8' });
    const secs = (Date.now() - t0) / 1000;
    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'post-merge.json'), 'utf8'));
    return { r, secs, doc };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('JOBS=2 runs two 2s suites in parallel (< 3.5s); negative control: JOBS=1 takes >= 4s', () => {
  const par = runSleepers(2);
  assert.strictEqual(par.r.status, 0, par.r.stdout + par.r.stderr);
  assert.ok(par.doc.selected >= 2);
  assert.ok(par.secs < 3.5, `parallel took ${par.secs}s`);
  const ser = runSleepers(1);
  assert.ok(ser.secs >= 4, `serial took ${ser.secs}s`);
});

test('red detection still works with parallel jobs; lists are sorted', () => {
  const { r, doc } = runSleepers(2, {
    'hooks/tests/c.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\n[ -f scripts/seed.js ] && grep -q v2 scripts/seed.js && exit 1\nexit 0\n',
    'hooks/tests/d.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\n[ -f scripts/seed.js ] && grep -q v2 scripts/seed.js && exit 1\nexit 0\n',
  });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.deepStrictEqual(doc.new_red, ['hooks/tests/c.test.sh', 'hooks/tests/d.test.sh']);
  assert.deepStrictEqual(doc.red, [...doc.red].sort());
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

test('a run past the cap is killed: exit 3, one TIMEOUT line, red receipt; negative control: the same run under a wide cap finishes green', () => {
  const run = (capS) => {
    const dir = repo({
      'scripts/seed.js': 'v1\n',
      'hooks/tests/hang.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nsleep 6\nexit 0\n',
    });
    const log = path.join(dir, 'fleet.log');
    const e = envWithFleet(log);
    e.AUTOPILOT_TEST_POST_MERGE_MAX_S = String(capS);
    e.AUTOPILOT_ALLOW_LONG_SUITE = '1';
    try {
      git(dir, e, ['init', '-q']);
      git(dir, e, ['add', '-A']);
      git(dir, e, ['commit', '-qm', 'base']);
      const base = git(dir, e, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
      git(dir, e, ['add', '-A']);
      git(dir, e, ['commit', '-qm', 'merged']);
      const merged = git(dir, e, ['rev-parse', 'HEAD']);
      const t0 = Date.now();
      const r = spawnSync('bash', [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', path.join(dir, 'out')], { cwd: dir, env: e, encoding: 'utf8' });
      const secs = (Date.now() - t0) / 1000;
      const sent = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
      const rec = JSON.parse(git(dir, e, ['notes', '--ref=merge-gate-receipts', 'show', merged]));
      return { r, secs, sent, rec };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const cut = run(2);
  assert.strictEqual(cut.r.status, 3, cut.r.stdout + cut.r.stderr);
  assert.ok(cut.secs < 5.5, `capped run took ${cut.secs}s`);
  assert.strictEqual(cut.sent.length, 1);
  assert.match(cut.sent[0], /^send ns\/courier\/member post-merge TIMEOUT on [0-9a-f]+ after 0 min: 0 suite\(s\) finished, 0 red so far; rerun or revert with git revert -m 1 [0-9a-f]{7,12}$/);
  assert.strictEqual(cut.rec.result, 'red');
  const wide = run(60);
  assert.strictEqual(wide.r.status, 0, wide.r.stdout + wide.r.stderr);
  assert.deepStrictEqual(wide.sent, []);
  assert.strictEqual(wide.rec.result, 'green');
});

test('--max-min rejects a non-number', () => {
  const r = spawnSync('bash', [SH, '--merged', 'a', '--base', 'b', '--notify', 'n/c/m', '--max-min', 'x'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /--max-min needs a positive whole number/);
});
