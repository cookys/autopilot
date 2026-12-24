'use strict';
require('../hooks/tests/isolate-self.js');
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
  // gate-time-watch's review and apply passes are date-gated (2026-12-17 / 2026-12-20 defaults): pin both far
  // away so the watcher stays silent unless a test exercises it — a fired review pass would write a second
  // line into the fleet log and break the one-line assertions below.
  e.AUTOPILOT_GATE_REVIEW_AT = '2999-01-01T00:00:00Z';
  e.AUTOPILOT_GATE_APPLY_AT = '2999-01-01T00:00:00Z';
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

test('all green: exit 0 and the fleet stub gets one GREEN line', () => {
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
    const short = git(dir, e, ['rev-parse', '--short', merged]);
    const doc = JSON.parse(fs.readFileSync(path.join(out, 'post-merge.json'), 'utf8'));
    assert.deepStrictEqual(doc.new_red, []);
    assert.deepStrictEqual(doc.red, []);
    assert.ok(fs.existsSync(path.join(out, `post-merge-${short}.json`)), 'per-sha summary written');
    const sent = fs.readFileSync(log, 'utf8').trim().split('\n').filter((l) => /post-merge/.test(l));
    assert.strictEqual(sent.length, 1, JSON.stringify(sent));
    assert.match(sent[0], new RegExp(`^send ns/courier/member post-merge GREEN on ${short}: \\d+ suite\\(s\\)$`));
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
    const short = git(dir, e, ['rev-parse', '--short', merged]);
    const sent = fs.readFileSync(log, 'utf8').trim().split('\n').filter((l) => /post-merge/.test(l));
    assert.strictEqual(sent.length, 2, JSON.stringify(sent));
    assert.match(sent[0], /^send ns\/courier\/member post-merge suite took 91 min on [0-9a-f]+, over 90$/);
    assert.match(sent[1], new RegExp(`^send ns/courier/member post-merge GREEN on ${short}: \\d+ suite\\(s\\)$`));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('summaries are per-merged-sha: back-to-back runs on one OUT keep both, and each green run sends its GREEN line', () => {
  // 01MA3VE0BY90MYRCHKKQAGH0XP: six merges ran post-merge-suite on the same clone; every run wrote
  // post-merge.json and overwrote the last, so per-merge red attribution was lost. Without the fix
  // (single post-merge.json, no green notification) the per-sha files are missing and sent is empty.
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
  });
  const log = path.join(dir, 'fleet.log');
  const e = envWithFleet(log);
  const out = path.join(dir, 'out');
  const run = (merged, base) => spawnSync('bash', [SH, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', out], { cwd: dir, env: e, encoding: 'utf8' });
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base1 = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged-1']);
    const merged1 = git(dir, e, ['rev-parse', 'HEAD']);
    let r = run(merged1, base1);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const short1 = git(dir, e, ['rev-parse', '--short', merged1]);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v3\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged-2']);
    const merged2 = git(dir, e, ['rev-parse', 'HEAD']);
    r = run(merged2, merged1);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const short2 = git(dir, e, ['rev-parse', '--short', merged2]);
    assert.notStrictEqual(short1, short2);
    const d1 = JSON.parse(fs.readFileSync(path.join(out, `post-merge-${short1}.json`), 'utf8'));
    assert.strictEqual(d1.merged, merged1, 'the first summary survived the second run');
    const d2 = JSON.parse(fs.readFileSync(path.join(out, `post-merge-${short2}.json`), 'utf8'));
    assert.strictEqual(d2.merged, merged2);
    const latest = JSON.parse(fs.readFileSync(path.join(out, 'post-merge.json'), 'utf8'));
    assert.strictEqual(latest.merged, merged2, 'post-merge.json points at the latest run');
    const sent = fs.readFileSync(log, 'utf8').trim().split('\n').filter((l) => /post-merge/.test(l));
    assert.strictEqual(sent.length, 2, `one completion line per finished run: ${JSON.stringify(sent)}`);
    assert.match(sent[0], new RegExp(`^send ns/courier/member post-merge GREEN on ${short1}: \\d+ suite\\(s\\)$`));
    assert.match(sent[1], new RegExp(`^send ns/courier/member post-merge GREEN on ${short2}: \\d+ suite\\(s\\)$`));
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
  assert.match(cut.sent[0], /^send ns\/courier\/member post-merge TIMEOUT on [0-9a-f]+ after 0 min: 0 suite\(s\) finished, 0 red so far; not finished: hooks\/tests\/hang\.test\.sh; red: none; new red: none; rerun or revert with git revert -m 1 [0-9a-f]{7,12}$/);
  assert.strictEqual(cut.rec.result, 'red');
  const wide = run(60);
  assert.strictEqual(wide.r.status, 0, wide.r.stdout + wide.r.stderr);
  const wideSent = wide.sent.filter((l) => /post-merge/.test(l));
  assert.strictEqual(wideSent.length, 1, JSON.stringify(wide.sent));
  assert.match(wideSent[0], /^send ns\/courier\/member post-merge GREEN on [0-9a-f]+: \d+ suite\(s\)$/);
  assert.strictEqual(wide.rec.result, 'green');
});

test('--max-min rejects a non-number', () => {
  const r = spawnSync('bash', [SH, '--merged', 'a', '--base', 'b', '--notify', 'n/c/m', '--max-min', 'x'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /--max-min needs a positive whole number/);
});

// 01M982799W: the timeout path records everything. Shared fixture: base and merged trees, optional heavy-run stand-in.
function capRun({ script = SH, baseFiles, mergedFiles, jobs = 1, capS = 4, heavyRun = null, killAfterMs = 90000, extraEnv = {} }) {
  const marker = `pmcap${process.pid}x${Math.random().toString(36).slice(2, 8)}`;
  const sub = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.replace(/MARKER/g, marker)]));
  const dir = repo(sub(baseFiles));
  const log = path.join(dir, 'fleet.log');
  const e = envWithFleet(log);
  e.AUTOPILOT_TEST_POST_MERGE_MAX_S = String(capS);
  e.AUTOPILOT_POST_MERGE_JOBS = String(jobs);
  e.AUTOPILOT_ALLOW_LONG_SUITE = '1';
  for (const [k, v] of Object.entries(extraEnv)) e[k] = v;
  const bin = e.PATH.split(':')[0];
  if (heavyRun) {
    fs.writeFileSync(path.join(bin, 'heavy-run'), heavyRun);
    fs.chmodSync(path.join(bin, 'heavy-run'), 0o755);
  }
  const out = path.join(dir, 'out');
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    for (const [p, body] of Object.entries(sub(mergedFiles))) fs.writeFileSync(path.join(dir, p), body);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    const t0 = Date.now();
    const r = spawnSync('bash', [script, '--merged', merged, '--base', base, '--notify', 'ns/courier/member', '--out', out], { cwd: dir, env: e, encoding: 'utf8', timeout: killAfterMs });
    const secs = (Date.now() - t0) / 1000;
    spawnSync('sleep', ['1']);
    const left = spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' }).stdout.trim();
    spawnSync('pkill', ['-9', '-f', marker]);
    const sent = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
    const jsonFile = path.join(out, 'post-merge.json');
    const doc = fs.existsSync(jsonFile) ? JSON.parse(fs.readFileSync(jsonFile, 'utf8')) : null;
    let rec = null;
    try { rec = JSON.parse(git(dir, e, ['notes', '--ref=merge-gate-receipts', 'show', merged])); } catch { /* none */ }
    return { r, secs, left, sent, doc, rec };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

const STUCK = {
  baseFiles: {
    'scripts/seed.js': 'v1\n',
    'hooks/tests/ok.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
    'hooks/tests/stuck.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexec -a MARKER sleep 300\n',
  },
  mergedFiles: { 'scripts/seed.js': 'v2\n' },
};

function assertStuckCut(s) {
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.ok(s.secs < 60, `took ${s.secs}s`);
  assert.strictEqual(s.left, '', 'the stuck suite process is gone');
  assert.strictEqual(s.sent.length, 1);
  assert.match(s.sent[0], /^send ns\/courier\/member post-merge TIMEOUT on [0-9a-f]+ after 0 min: 1 suite\(s\) finished, 0 red so far; not finished: hooks\/tests\/stuck\.test\.sh; red: none; new red: none; rerun or revert with git revert -m 1 [0-9a-f]{7,12}$/);
  assert.strictEqual(s.doc.timed_out, true);
  assert.deepStrictEqual(s.doc.not_finished, ['hooks/tests/stuck.test.sh']);
  assert.strictEqual(s.rec.result, 'red');
}

for (const jobs of [1, 2]) {
  test(`stuck suite (jobs=${jobs}): cut inside the cap, TIMEOUT names it, post-merge.json written, red receipt, no leftover process`, () => {
    assertStuckCut(capRun({ ...STUCK, jobs }));
  });
}

test('heavy-run stand-in on PATH: the cap still cuts the run (timeout wraps heavy-run)', () => {
  assertStuckCut(capRun({ ...STUCK, heavyRun: '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\n"$@"\n' }));
});

function patchedCopy(from, to) {
  const src = fs.readFileSync(SH, 'utf8');
  assert.ok(src.includes(from));
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-patched-'));
  fs.mkdirSync(path.join(copyDir, 'scripts'));
  const copy = path.join(copyDir, 'scripts', 'post-merge-suite.sh');
  fs.writeFileSync(copy, src.replace(from, to));
  for (const f of ['affected-suites.js', 'gate-time-watch.js', 'gate-receipt.js', 'lib']) fs.symlinkSync(path.join(path.dirname(SH), f), path.join(copyDir, 'scripts', f));
  return { copy, done: () => fs.rmSync(copyDir, { recursive: true, force: true }) };
}

test('negative control: a copy without the cap is still running when the 15s harness limit kills it', () => {
  const p = patchedCopy('hr=(timeout -k 30 "${max_s}s")', 'hr=()');
  try {
    const s = capRun({ ...STUCK, script: p.copy, killAfterMs: 15000 });
    // The harness TERM now hits the TERM trap (exit 143); what matters is that the copy ran until that kill, not its cap.
    assert.ok(s.r.status === null || s.r.status === 143, `stopped from outside, got ${s.r.status}`);
    assert.ok(s.secs >= 14, `ran until the harness limit (${s.secs}s)`);
    assert.ok(!s.sent.some((l) => /TIMEOUT/.test(l)));
  } finally { p.done(); }
});

test('a base rerun shares the deadline: stuck on base -> base:<path> not finished, exit 3, json and receipt written', () => {
  const s = capRun({
    baseFiles: {
      'scripts/seed.js': 'v1\n',
      'hooks/tests/flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexec -a MARKER sleep 300\n',
    },
    mergedFiles: { 'scripts/seed.js': 'v2\n', 'hooks/tests/flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n' },
  });
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.ok(s.secs < 60, `took ${s.secs}s`);
  assert.strictEqual(s.left, '', 'the stuck base rerun is gone');
  assert.deepStrictEqual(s.doc.not_finished, ['base:hooks/tests/flip.test.sh']);
  assert.deepStrictEqual(s.doc.red, ['hooks/tests/flip.test.sh']);
  assert.strictEqual(s.doc.timed_out, true);
  assert.match(s.sent[0], /not finished: base:hooks\/tests\/flip\.test\.sh; red: hooks\/tests\/flip\.test\.sh; new red: none;/);
  assert.strictEqual(s.rec.result, 'red');
});

// 01M9X3DBGC: a red whose base comparison never finishes must leave new_red_unknown true (fail closed, never green).
// Negative control: the flag was false before the fix, so these tests are red without it.
test('negative control: a cut run skips the base comparison: a red that printed an rc line is unknown, not green', () => {
  const s = capRun({
    baseFiles: {
      'scripts/seed.js': 'v1\n',
      'hooks/tests/fast-red.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n',
      'hooks/tests/stuck.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexec -a MARKER sleep 300\n',
    },
    mergedFiles: { 'scripts/seed.js': 'v2\n' },
  });
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.strictEqual(s.doc.timed_out, true, JSON.stringify(s.doc));
  assert.deepStrictEqual(s.doc.red, ['hooks/tests/fast-red.test.sh']);
  assert.deepStrictEqual(s.doc.not_finished, ['hooks/tests/stuck.test.sh']);
  assert.strictEqual(s.doc.new_red_unknown, true, `new_red must be unknown: ${JSON.stringify(s.doc)}`);
  assert.strictEqual(s.rec.result, 'red', 'the receipt fails closed, never green');
});

test('negative control: a base rerun that times out leaves new_red unknown, not green', () => {
  const s = capRun({
    baseFiles: {
      'scripts/seed.js': 'v1\n',
      'hooks/tests/flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexec -a MARKER sleep 300\n',
    },
    mergedFiles: { 'scripts/seed.js': 'v2\n', 'hooks/tests/flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n' },
  });
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.strictEqual(s.doc.timed_out, true, JSON.stringify(s.doc));
  assert.deepStrictEqual(s.doc.new_red, [], 'no red could be judged new');
  assert.strictEqual(s.doc.new_red_unknown, true, `new_red must be unknown: ${JSON.stringify(s.doc)}`);
  assert.strictEqual(s.rec.result, 'red', 'the receipt fails closed, never green');
});

test('negative control: the deadline spent before a base rerun leaves new_red unknown, not green', () => {
  // The suite is green on base, so a finished comparison would have called it new red; the spent
  // deadline (seam: left() pinned to 0) is the only reason it stays undecided.
  const s = capRun({
    baseFiles: {
      'scripts/seed.js': 'v1\n',
      'hooks/tests/flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
    },
    mergedFiles: { 'scripts/seed.js': 'v2\n', 'hooks/tests/flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n' },
    extraEnv: { AUTOPILOT_TEST_POST_MERGE_LEFT: '0' },
  });
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.strictEqual(s.doc.timed_out, true, JSON.stringify(s.doc));
  assert.deepStrictEqual(s.doc.not_finished, ['base:hooks/tests/flip.test.sh'], JSON.stringify(s.doc));
  assert.deepStrictEqual(s.doc.new_red, [], 'the rerun never ran, so nothing could be judged new');
  assert.strictEqual(s.doc.new_red_unknown, true, `new_red must be unknown: ${JSON.stringify(s.doc)}`);
  assert.strictEqual(s.rec.result, 'red', 'the receipt fails closed, never green');
});

// 01M9X3DBGC RED2: the LEFT seam accepts only 0. A positive pin (LEFT=1) once shortened the base rerun to
// `timeout -k 10 1s`; a TERM-ignoring suite died at 137 about 11 s in, before the real deadline, so is_cap did
// not count it, the comparison stayed undecided, and the verdict went green.
test('negative control: LEFT=1 is ignored, the computed deadline governs the base rerun', () => {
  const run = (script) => capRun({
    script,
    capS: 25,
    baseFiles: {
      'scripts/seed.js': 'v1\n',
      'hooks/tests/termign.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\ntrap "" TERM\nsleep 300\n',
    },
    mergedFiles: { 'scripts/seed.js': 'v2\n', 'hooks/tests/termign.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n' },
    extraEnv: { AUTOPILOT_TEST_POST_MERGE_LEFT: '1' },
  });
  const s = run(SH);
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.strictEqual(s.doc.timed_out, true, JSON.stringify(s.doc));
  assert.deepStrictEqual(s.doc.not_finished, ['base:hooks/tests/termign.test.sh'], JSON.stringify(s.doc));
  assert.strictEqual(s.doc.new_red_unknown, true, `the rerun was killed, so new_red must be unknown: ${JSON.stringify(s.doc)}`);
  assert.strictEqual(s.rec.result, 'red', 'the receipt fails closed, never green');
  // Old seam (any number accepted): the 137 lands before the deadline, is_cap misses it, and the run goes green.
  const p = patchedCopy(
    'if [ "${AUTOPILOT_TEST_POST_MERGE_LEFT:-}" = 0 ]; then n=0; fi;',
    'if [[ "${AUTOPILOT_TEST_POST_MERGE_LEFT:-}" =~ ^[0-9]+$ ]]; then n=$AUTOPILOT_TEST_POST_MERGE_LEFT; fi;',
  );
  try {
    const old = run(p.copy);
    assert.strictEqual(old.r.status, 0, `the old seam reproduced the false green: ${old.r.stdout}`);
    assert.strictEqual(old.doc.new_red_unknown, false, JSON.stringify(old.doc));
    assert.strictEqual(old.rec.result, 'green', 'old seam: undecided comparison went green');
  } finally { p.done(); }
});

test('a 137 before the deadline is an OOM kill, not a timeout; negative control: the old "any 137" rule calls it TIMEOUT', () => {
  const oom = '#!/bin/sh\nexit 137\n';
  const real = capRun({ ...STUCK, heavyRun: oom, capS: 60 });
  assert.notStrictEqual(real.r.status, 3, real.r.stdout + real.r.stderr);
  assert.ok(!real.sent.some((l) => /TIMEOUT/.test(l)));
  const p = patchedCopy('is_cap() { [ "$1" -eq 124 ] || { [ "$1" -eq 137 ] && [ "$(date +%s)" -ge "$deadline" ]; }; }', 'is_cap() { [ "$1" -eq 124 ] || [ "$1" -eq 137 ]; }');
  try {
    const old = capRun({ ...STUCK, script: p.copy, heavyRun: oom, capS: 60 });
    assert.strictEqual(old.r.status, 3);
    assert.ok(old.sent.some((l) => /TIMEOUT/.test(l)));
  } finally { p.done(); }
});

test('the timeout path still runs gate-time-watch; negative control: a copy that exits before it does not', () => {
  const probe = (script) => {
    const gw = path.join(os.tmpdir(), `pm-gw-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-gwcopy-'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    const copy = path.join(dir, 'scripts', 'post-merge-suite.sh');
    fs.writeFileSync(copy, fs.readFileSync(script, 'utf8'));
    fs.writeFileSync(path.join(dir, 'scripts', 'gate-time-watch.js'), `require('fs').writeFileSync(${JSON.stringify(gw)}, 'ran');\n`);
    for (const f of ['affected-suites.js', 'gate-receipt.js', 'lib']) fs.symlinkSync(path.join(path.dirname(SH), f), path.join(dir, 'scripts', f));
    try {
      const s = capRun({ ...STUCK, script: copy });
      assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
      return fs.existsSync(gw);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(gw, { force: true }); }
  };
  assert.strictEqual(probe(SH), true);
  // the negative control is a copy that leaves on timeout before the summary, the way develop 9c9d47b815 did
  const early = patchedCopy('if [ "${#order[@]}" -eq 0 ] && [ "$st" -ne 0 ] && [ "$timed_out" -eq 0 ]; then', 'if [ "$timed_out" -eq 1 ]; then fleet send "$NOTIFY" "post-merge TIMEOUT early"; exit 3; fi\nif [ "${#order[@]}" -eq 0 ] && [ "$st" -ne 0 ] && [ "$timed_out" -eq 0 ]; then');
  try { assert.strictEqual(probe(early.copy), false); } finally { early.done(); }
});

// 01M983CY5B: TERM/INT kills the child group and removes this run's worktrees; TIMEOUT names the new reds already found.
function termRun({ script = SH, jobs = 1, sig = 'SIGTERM' }) {
  const marker = `pmterm${process.pid}x${Math.random().toString(36).slice(2, 8)}`;
  const dir = repo({
    'scripts/seed.js': 'v1\n',
    'hooks/tests/stuck.test.sh': `#!/usr/bin/env bash\n: scripts/seed.js\nexec -a ${marker} sleep 300\n`,
  });
  const log = path.join(dir, 'fleet.log');
  const e = envWithFleet(log);
  const bin = e.PATH.split(':')[0];
  const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-termtmp-'));
  e.TMPDIR = tmpd;
  e.AUTOPILOT_POST_MERGE_JOBS = String(jobs);
  e.AUTOPILOT_ALLOW_LONG_SUITE = '1';
  e.AUTOPILOT_GATE_RECEIPT = 'off';
  e.PM_MARKER = marker;
  try {
    git(dir, e, ['init', '-q']);
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'base']);
    const base = git(dir, e, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'scripts/seed.js'), 'v2\n');
    git(dir, e, ['add', '-A']);
    git(dir, e, ['commit', '-qm', 'merged']);
    const merged = git(dir, e, ['rev-parse', 'HEAD']);
    // node driver (a bash `&` job starts with SIGINT ignored, so INT could not be trapped): start, wait for the stuck suite,
    // signal, wait for exit, then count what is left.
    const driver = `
      const { spawn, spawnSync } = require('child_process');
      const fs = require('fs');
      const c = spawn('bash', [${JSON.stringify(script)}, '--merged', '${merged}', '--base', '${base}', '--notify', 'ns/courier/member', '--out', ${JSON.stringify(path.join(dir, 'out'))}], { stdio: 'ignore' });
      const has = () => spawnSync('pgrep', ['-f', process.env.PM_MARKER]).status === 0;
      const t = Date.now();
      const poll = setInterval(() => {
        if (!has() && Date.now() - t < 10000) return;
        clearInterval(poll);
        const t0 = Date.now();
        c.kill('${sig}');
        c.on('exit', (code, signal) => {
          const ms = Date.now() - t0;
          setTimeout(() => {
            const left = (spawnSync('pgrep', ['-f', process.env.PM_MARKER], { encoding: 'utf8' }).stdout.trim().split('\\n').filter(Boolean)).length;
            const wt = spawnSync('git', ['worktree', 'list'], { encoding: 'utf8' }).stdout.trim().split('\\n').length - 1;
            const tmp = fs.readdirSync(${JSON.stringify(tmpd)}).filter((n) => n.startsWith('post-merge-suite.')).length;
            console.log('rc=' + (code === null ? 128 + require('os').constants.signals[signal] : code) + ' ms=' + ms + ' left=' + left + ' wt=' + wt + ' tmp=' + tmp);
          }, 1000);
        });
      }, 50);`;
    const r = spawnSync(process.execPath, ['-e', driver], { cwd: dir, env: e, encoding: 'utf8', timeout: 60000 });
    const kv = Object.fromEntries((r.stdout.match(/(\w+)=(\d+)/g) || []).map((x) => x.split('=')).map(([k, v]) => [k, Number(v)]));
    return { r, kv };
  } finally {
    spawnSync('pkill', ['-9', '-f', marker]);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmpd, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

for (const [jobs, sig, code] of [[1, 'SIGTERM', 143], [2, 'SIGTERM', 143], [1, 'SIGINT', 130]]) {
  test(`${sig} (jobs=${jobs}) stops at once: exit ${code}, the stuck suite is killed, no worktree or temp dir left`, () => {
    const { r, kv } = termRun({ jobs, sig });
    assert.strictEqual(kv.rc, code, r.stdout + r.stderr);
    assert.ok(kv.ms < 10000, `took ${kv.ms}ms`);
    assert.strictEqual(kv.left, 0, 'the stuck suite process is gone');
    assert.strictEqual(kv.wt, 0, 'no registered worktree left');
    assert.strictEqual(kv.tmp, 0, 'no post-merge-suite temp dir left');
  });
}

test('negative control: a copy without the TERM/INT trap leaves the stuck suite running', () => {
  const src = fs.readFileSync(SH, 'utf8');
  const traps = "trap 'on_signal 143' TERM\ntrap 'on_signal 130' INT\n";
  assert.ok(src.includes(traps));
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-notrap-'));
  fs.mkdirSync(path.join(copyDir, 'scripts'));
  const copy = path.join(copyDir, 'scripts', 'post-merge-suite.sh');
  fs.writeFileSync(copy, src.replace(traps, ''));
  for (const f of ['affected-suites.js', 'gate-time-watch.js', 'gate-receipt.js', 'lib']) fs.symlinkSync(path.join(path.dirname(SH), f), path.join(copyDir, 'scripts', f));
  try {
    const { r, kv } = termRun({ script: copy });
    assert.ok(kv.left >= 1, `the suite outlives the stopped script (${r.stdout})`);
  } finally { fs.rmSync(copyDir, { recursive: true, force: true }); }
});

test('TIMEOUT during base reruns names the new reds already found (as post-merge.json does)', () => {
  const s = capRun({
    baseFiles: {
      'scripts/seed.js': 'v1\n',
      'hooks/tests/a-new.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 0\n',
      'hooks/tests/b-flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexec -a MARKER sleep 300\n',
    },
    mergedFiles: {
      'scripts/seed.js': 'v2\n',
      'hooks/tests/a-new.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n',
      'hooks/tests/b-flip.test.sh': '#!/usr/bin/env bash\n: scripts/seed.js\nexit 1\n',
    },
  });
  assert.strictEqual(s.r.status, 3, s.r.stdout + s.r.stderr);
  assert.deepStrictEqual(s.doc.new_red, ['hooks/tests/a-new.test.sh']);
  assert.deepStrictEqual(s.doc.not_finished, ['base:hooks/tests/b-flip.test.sh']);
  assert.match(s.sent[0], /; new red: hooks\/tests\/a-new\.test\.sh; rerun or revert/);
});
