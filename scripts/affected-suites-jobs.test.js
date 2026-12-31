'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/affected-suites-jobs.test.js
// BL-0330 (per-suite seconds + durations tsv) and BL-0331 (--jobs N pool). Fake suites in a throwaway git repo; no real suite runs.
// Negative controls are inline: (a) a self-interfering suite taken off the serial list is caught, (b) a copy of the runner
// with the serial rerun removed turns the flaky case red, (c) no durations file falls back to name order.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SEL = process.env.AFFECTED_SUITES_BIN || path.join(__dirname, 'affected-suites.js'); // env: run the suite against a mutated runner copy

// A mutant copy lives outside scripts/, so every ./lib require must point back at the real
// files. Rewrite them all by pattern, never a hand-kept list: a new lib require added to
// affected-suites.js then cannot leave a copy crashing with MODULE_NOT_FOUND.
function rebaseLibRequires(src, libDir) {
  return src.replace(/require\((['"])\.\/lib\//g, (_m, q) => `require(${q}${libDir}/`);
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'affected-suites-jobs-test-'));
  fs.mkdirSync(path.join(dir, 'hooks', 'tests', 'lib'), { recursive: true });
  for (const [p, body] of Object.entries({ 'scripts/seed.js': 'x\n', ...files })) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' }).toString().trim();
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
  return { dir, cleanup() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

// A suite names scripts/seed.js so `--files scripts/seed.js` selects it.
const suite = (body) => `#!/usr/bin/env bash\n: scripts/seed.js\n${body}\n`;
const SERIAL_LIST = 'hooks/tests/lib/serial-suites.txt';

// No test touches the real $HOME: every spawned runner gets a throwaway HOME (unsafe on purpose: it sits under /tmp),
// and the last test compares a before/after listing of the real ~/.cache.
const REAL_HOME = os.userInfo().homedir;
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-test-home-'));
process.env.HOME = TEST_HOME; // every spawn that spreads process.env inherits the throwaway HOME too
const realCacheListing = () => {
  const out = [];
  const c = path.join(REAL_HOME, '.cache');
  try { for (const n of fs.readdirSync(c)) if (n === 'autopilot-asj' || n.startsWith('asj.')) out.push(n); } catch { /* none */ }
  try { for (const n of fs.readdirSync(path.join(c, 'autopilot-asj'))) out.push(`autopilot-asj/${n}`); } catch { /* none */ }
  return out.sort();
};
const REAL_CACHE_BEFORE = realCacheListing();
// The product's own safety judgement (same function, not a copy).
const { ancestorsSafe } = require(path.join(__dirname, 'affected-suites.js'));
// A 0700 directory the product accepts as an XDG/HOME parent: mkdtemp under os.tmpdir(); null when even that place is
// unsafe for the product (e.g. an isolation layer whose root ancestors belong to nobody).
function safeDir(prefix) {
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(d, 0o700);
    if (ancestorsSafe(d)) return d;
    fs.rmSync(d, { recursive: true, force: true });
  } catch { /* fall through */ }
  return null;
}
const SKIP_NO_SAFE_DIR = 'SKIP: the product judges every directory under os.tmpdir() unsafe here (an ancestor owned by neither us nor root, or group/world-writable and not root-sticky)';
// Short scratch parent for AUTOPILOT_ASJ_DIR: parent + "/asj.XXXXXX" must fit the product's 40-char limit.
// Prefer /dev/shm (short, not the real /tmp), then /fast/<user> when short enough; cleaned by the caller.
function shortAsjParent() {
  const user = (() => { try { return os.userInfo().username || ''; } catch { return ''; } })();
  const bases = ['/dev/shm'];
  if (user) bases.push(path.join('/fast', user));
  for (const base of bases) {
    try { fs.accessSync(base, fs.constants.W_OK); } catch { continue; }
    try {
      const d = fs.mkdtempSync(path.join(base, 'a-'));
      fs.chmodSync(d, 0o700);
      if (path.join(d, 'asj.XXXXXX').length <= 40) return d;
      fs.rmSync(d, { recursive: true, force: true });
    } catch { /* next candidate */ }
  }
  return null;
}
// Base for the unix-socket length test: TMPDIR must stay at most 19 chars (TMPDIR + 89 <= 108), i.e. base <= 8.
function shortSocketBase() {
  for (const base of ['/dev/shm', '/tmp']) {
    try {
      fs.accessSync(base, fs.constants.W_OK);
      if (path.join(base, 'asj.XXXXXX').length <= 19) return base;
    } catch { /* next */ }
  }
  return null;
}

function run(dir, args, env = {}, bin = SEL) {
  const e = { ...process.env, HOME: TEST_HOME, ...env };
  delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
  delete e.AUTOPILOT_TEST_TIMING_FACTOR;
  delete e.AUTOPILOT_RESIDUE_AUTO_REAP; // residue gate is per-test explicit; never inherit the ambient switch
  Object.assign(e, env);
  const t0 = Date.now();
  const r = spawnSync('node', [bin, '--root', dir, '--run', '--files', 'scripts/seed.js', ...args], { encoding: 'utf8', env: e });
  return { ...r, wall: (Date.now() - t0) / 1000 };
}
const rcSet = (out) => [...out.matchAll(/^rc=(\d+) (\S+)$/gm)].map((m) => `${m[1]} ${m[2]}`).sort();
const tmpTsv = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'durs-')), 'test-durations.tsv');
const num = (f) => Number(fs.readFileSync(f, 'utf8').trim());

test('--jobs 1 and --serial are byte-for-byte identical (stdout, stderr, status)', () => {
  const r = makeRepo({
    'hooks/tests/a.test.sh': suite('echo hello-a'),
    'hooks/tests/b.test.sh': suite('echo oops >&2; exit 3'),
    'hooks/tests/c.test.sh': suite('echo hello-c'),
  });
  try {
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
    const plain = run(r.dir, ['--serial'], env);
    const one = run(r.dir, ['--jobs', '1'], env);
    assert.strictEqual(plain.status, 1);
    assert.strictEqual(one.stdout, plain.stdout);
    assert.strictEqual(one.stderr, plain.stderr);
    assert.strictEqual(one.status, plain.status);
    assert.match(plain.stdout, /summary: 3 run, 1 failed\n$/);
  } finally { r.cleanup(); }
});

test('--record carries seconds per suite (rc line unchanged) and the durations tsv is written in run.sh format; a fixture root without the env var writes nothing', () => {
  const r = makeRepo({ 'hooks/tests/a.test.sh': suite('sleep 1'), 'scripts/seed.js': 'x\n' });
  try {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir }).toString().trim();
    const base = g('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(r.dir, 'scripts', 'seed.js'), 'y\n');
    g('add', '-A'); g('commit', '-qm', 'seed');
    const rec = path.join(r.dir, 'rec.json');
    const tsv = tmpTsv();
    const e = { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: tsv }; delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
    const ok = spawnSync('node', [SEL, '--root', r.dir, '--base', base, '--head', 'HEAD', '--run', '--record', rec], { encoding: 'utf8', env: e });
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /^rc=0 hooks\/tests\/a\.test\.sh$/m);
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    assert.strictEqual(doc.suites.length, 1);
    assert.deepStrictEqual(Object.keys(doc.suites[0]), ['path', 'rc', 'seconds']);
    assert.ok(doc.suites[0].seconds >= 1 && doc.suites[0].seconds < 10, String(doc.suites[0].seconds));
    assert.match(fs.readFileSync(tsv, 'utf8'), /^hooks\/tests\/a\.test\.sh\t1\n$/);
    // Same fixture root, no env var: the shared history file is not touched.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
    const e2 = { ...e, HOME: home, XDG_CACHE_HOME: path.join(home, 'c') }; delete e2.AUTOPILOT_TEST_DURATIONS_FILE;
    spawnSync('node', [SEL, '--root', r.dir, '--base', base, '--head', 'HEAD', '--run'], { encoding: 'utf8', env: e2 });
    assert.strictEqual(fs.existsSync(path.join(home, 'c')), false);
  } finally { r.cleanup(); }
});

test('--jobs 4 runs 8 one-second suites in clearly less wall time than serial, with the same rc set', () => {
  const files = {};
  for (let i = 0; i < 8; i++) files[`hooks/tests/s${i}.test.sh`] = suite(i === 5 ? 'sleep 1; exit 2' : 'sleep 1');
  const r = makeRepo(files);
  try {
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
    const ser = run(r.dir, ['--serial'], env);
    const par = run(r.dir, ['--jobs', '4'], env);
    assert.deepStrictEqual(rcSet(par.stdout), rcSet(ser.stdout));
    assert.strictEqual(par.status, 1);
    assert.match(par.stdout, /summary: 8 run, 1 failed\n/);
    assert.match(par.stdout, /\nslowest: /);
    assert.ok(ser.wall >= 8, `serial ${ser.wall}`);
    assert.ok(par.wall < ser.wall * 0.6, `parallel ${par.wall} vs serial ${ser.wall}`);
  } finally { r.cleanup(); }
});

test('each pool entry gets its own TMPDIR / XDG_RUNTIME_DIR and the timing factor defaults to N (a caller value wins; serial part gets 1)', (t) => {
  const callerXdg = safeDir('caller-xdg-');
  if (!callerXdg) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const files = {};
  for (let i = 0; i < 4; i++) files[`hooks/tests/e${i}.test.sh`] = suite(`echo "$TMPDIR $XDG_RUNTIME_DIR $AUTOPILOT_TEST_TIMING_FACTOR" >> "$PWD/env.log"`);
  files['hooks/tests/zser.test.sh'] = suite('echo "$TMPDIR $XDG_RUNTIME_DIR $AUTOPILOT_TEST_TIMING_FACTOR" >> "$PWD/env.log"');
  files[SERIAL_LIST] = 'hooks/tests/zser.test.sh\n';
  const r = makeRepo(files);
  try {
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), XDG_RUNTIME_DIR: callerXdg }; // HOME is a throwaway (run()): proves HOME is not used
    const p = run(r.dir, ['--jobs', '3'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    const rows = fs.readFileSync(path.join(r.dir, 'env.log'), 'utf8').trim().split('\n').map((l) => l.split(' '));
    assert.strictEqual(rows.length, 5);
    assert.strictEqual(new Set(rows.map((x) => x[0])).size, 5);
    const poolRows = rows.filter((x) => x[2] === '3');
    assert.strictEqual(new Set(poolRows.map((x) => x[1])).size, 4); // pool entries: private XDG_RUNTIME_DIR each
    for (const x of poolRows) assert.ok(x[1].startsWith(`${callerXdg}/asj.`) && /\/asj\.[^/]+$/.test(x[1]), x[1]); // per-run base under the caller's XDG, nothing under HOME
    assert.deepStrictEqual(rows.filter((x) => x[2] === '1').map((x) => x[1]), [callerXdg]); // serial part: the caller's, like a direct run
    for (const x of rows) assert.match(x[0], /\/asj\.[^/]+$/);
    assert.deepStrictEqual(rows.map((x) => x[2]).sort(), ['1', '3', '3', '3', '3']);
    fs.rmSync(path.join(r.dir, 'env.log'));
    run(r.dir, ['--jobs', '3'], { ...env, AUTOPILOT_TEST_TIMING_FACTOR: '7' });
    assert.deepStrictEqual(fs.readFileSync(path.join(r.dir, 'env.log'), 'utf8').trim().split('\n').map((l) => l.split(' ')[2]), ['7', '7', '7', '7', '7']);
  } finally { r.cleanup(); fs.rmSync(callerXdg, { recursive: true, force: true }); }
});

// Suites that log "<start> <end>" (ns) to $PWD/times/<name>.
const timed = (name, secs) => suite(`mkdir -p "$PWD/times"; s=$(date +%s%N); sleep ${secs}; e=$(date +%s%N); echo "$s $e" > "$PWD/times/${name}"`);
const interval = (dir, name) => fs.readFileSync(path.join(dir, 'times', name), 'utf8').trim().split(' ').map(Number);
const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];

test('a suite on the serial list never overlaps a pool suite; taking it off the list lets it overlap (negative control)', () => {
  const files = { 'hooks/tests/aser.test.sh': timed('aser', 0.6) };
  for (let i = 0; i < 4; i++) files[`hooks/tests/p${i}.test.sh`] = timed(`p${i}`, 1);
  const withList = { ...files, [SERIAL_LIST]: '# comment\nhooks/tests/aser.test.sh   # trailing\n' };
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
  let r = makeRepo(withList);
  try {
    const p = run(r.dir, ['--jobs', '4'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    const ser = interval(r.dir, 'aser');
    for (let i = 0; i < 4; i++) assert.ok(!overlaps(ser, interval(r.dir, `p${i}`)), `aser overlaps p${i}`);
    // listed suite is after every pool entry in the printed order
    const order = rcSet(p.stdout);
    assert.strictEqual(order.length, 5);
    const idx = (n) => p.stdout.indexOf(`rc=0 hooks/tests/${n}.test.sh`);
    for (let i = 0; i < 4; i++) assert.ok(idx(`p${i}`) < idx('aser'));
  } finally { r.cleanup(); }
  r = makeRepo({ ...files, [SERIAL_LIST]: '' });
  try {
    const p = run(r.dir, ['--jobs', '4'], env);
    const ser = interval(r.dir, 'aser');
    assert.ok([0, 1, 2, 3].some((i) => overlaps(ser, interval(r.dir, `p${i}`))), 'negative control: without the list the suite overlaps the pool');
    assert.strictEqual(p.status, 0);
  } finally { r.cleanup(); }
});

// Two suites that share a fixed lock directory: one of them fails when the other holds it.
const LOCKER = suite('if mkdir "$PWD/.shared-lock" 2>/dev/null; then sleep 1; rmdir "$PWD/.shared-lock"; else echo collided; exit 1; fi');

test('fixed-path interference: on the serial list both pass with no flaky label; off the list the collision is caught (negative control a)', () => {
  const base = { 'hooks/tests/l1.test.sh': LOCKER, 'hooks/tests/l2.test.sh': LOCKER };
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
  let r = makeRepo({ ...base, [SERIAL_LIST]: 'hooks/tests/l1.test.sh\nhooks/tests/l2.test.sh\n' });
  try {
    const p = run(r.dir, ['--jobs', '4'], env);
    assert.strictEqual(p.status, 0, p.stdout);
    assert.doesNotMatch(p.stdout, /flaky-under-parallel/);
  } finally { r.cleanup(); }
  r = makeRepo({ ...base, [SERIAL_LIST]: '' });
  try {
    const p = run(r.dir, ['--jobs', '4'], env);
    assert.match(p.stdout, /^flaky-under-parallel: hooks\/tests\/l[12]\.test\.sh \(rc=1 in pool\)$/m, 'interference must be visible');
  } finally { r.cleanup(); }
});

const FLAKY_FILES = {
  // fails only while a sibling is running (the sibling marks itself for 2 s)
  'hooks/tests/a-busy.test.sh': suite('touch "$PWD/.busy"; sleep 2; rm -f "$PWD/.busy"'),
  'hooks/tests/flaky.test.sh': suite('sleep 0.5; if [ -e "$PWD/.busy" ]; then echo sibling-running; exit 1; fi'),
  'hooks/tests/always-red.test.sh': suite('echo really-broken; exit 4'),
};

test('flaky under parallel: serial rerun passes -> labelled, rc=0, record flag; an always-red suite stays red', () => {
  const r = makeRepo(FLAKY_FILES);
  try {
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
    const p = run(r.dir, ['--jobs', '3'], env);
    assert.match(p.stdout, /^flaky-under-parallel: hooks\/tests\/flaky\.test\.sh \(rc=1 in pool\)\nrc=0 hooks\/tests\/flaky\.test\.sh$/m);
    assert.doesNotMatch(p.stdout, /rc=1 hooks\/tests\/flaky/);
    assert.match(p.stdout, /^really-broken\nrc=4 hooks\/tests\/always-red\.test\.sh$/m);
    assert.doesNotMatch(p.stdout, /flaky-under-parallel: hooks\/tests\/always-red/);
    assert.match(p.stdout, /summary: 3 run, 1 failed\n/);
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('flaky under parallel: --record marks flaky_under_parallel and keeps seconds; works with --entry-timeout', () => {
  const r = makeRepo({ ...FLAKY_FILES, 'scripts/seed.js': 'x\n' });
  try {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir }).toString().trim();
    const base = g('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(r.dir, 'scripts', 'seed.js'), 'y\n');
    g('add', '-A'); g('commit', '-qm', 'c');
    const rec = path.join(r.dir, 'rec.json');
    const e = { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() }; delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
    const p = spawnSync('node', [SEL, '--root', r.dir, '--base', base, '--head', 'HEAD', '--run', '--jobs', '3', '--entry-timeout', '30', '--record', rec], { encoding: 'utf8', env: e });
    const doc = JSON.parse(fs.readFileSync(rec, 'utf8'));
    const by = Object.fromEntries(doc.suites.map((s) => [s.path, s]));
    assert.strictEqual(by['hooks/tests/flaky.test.sh'].rc, 0);
    assert.strictEqual(by['hooks/tests/flaky.test.sh'].flaky_under_parallel, true);
    assert.strictEqual(by['hooks/tests/always-red.test.sh'].rc, 4);
    assert.strictEqual(by['hooks/tests/always-red.test.sh'].flaky_under_parallel, undefined);
    for (const s of doc.suites) assert.strictEqual(typeof s.seconds, 'number');
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('BL-0392: a red serial-listed suite is rerun once alone -> labelled, rc=0; an always-red serial suite stays red', () => {
  const r = makeRepo({
    [SERIAL_LIST]: 'hooks/tests/serial-flaky.test.sh\nhooks/tests/serial-red.test.sh\n',
    'hooks/tests/serial-flaky.test.sh': suite('if [ -e "$PWD/.serial-flaky-flag" ]; then echo second-run-green; else : > "$PWD/.serial-flaky-flag"; echo first-run-red; exit 1; fi'),
    'hooks/tests/serial-red.test.sh': suite('echo serial-really-broken; exit 4'),
  });
  try {
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
    const p = run(r.dir, ['--jobs', '3'], env);
    assert.match(p.stdout, /^flaky-under-parallel: hooks\/tests\/serial-flaky\.test\.sh \(rc=1 in pool\)\nrc=0 hooks\/tests\/serial-flaky\.test\.sh$/m, 'serial flaky suite must be rerun alone and labelled');
    assert.doesNotMatch(p.stdout, /rc=1 hooks\/tests\/serial-flaky/);
    assert.match(p.stdout, /^serial-really-broken\nrc=4 hooks\/tests\/serial-red\.test\.sh$/m);
    assert.doesNotMatch(p.stdout, /flaky-under-parallel: hooks\/tests\/serial-red/);
    assert.strictEqual((p.stdout.match(/^rc=\d+ hooks\/tests\/serial-red\.test\.sh$/gm) || []).length, 1, 'serial red suite prints one rc line (the rerun)');
    assert.match(p.stdout, /summary: 2 run, 1 failed\n/);
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('negative control b: a runner copy without the serial rerun turns the flaky case red', () => {
  const r = makeRepo(FLAKY_FILES);
  try {
    const src = fs.readFileSync(SEL, 'utf8');
    const anchor = 'const again = await exec(rel, 1, false);';
    assert.ok(src.includes(anchor), 'mutation anchor drifted');
    const mutant = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mut-')), 'affected-suites.js');
    fs.writeFileSync(mutant, rebaseLibRequires(src.replace(anchor, 'const again = r;'), path.join(__dirname, 'lib')));
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
    const p = run(r.dir, ['--jobs', '3'], env, mutant);
    assert.match(p.stdout, /^rc=1 hooks\/tests\/flaky\.test\.sh$/m);
    assert.match(p.stdout, /summary: 3 run, 2 failed\n/);
    assert.doesNotMatch(p.stdout, /flaky-under-parallel/);
  } finally { r.cleanup(); }
});

test('durations: slowest first from the tsv; no tsv falls back to name order without crashing and creates it (negative control c)', () => {
  const files = {};
  for (const n of ['a', 'b', 'c', 'd']) files[`hooks/tests/${n}.test.sh`] = timed(n, 0.7);
  const r = makeRepo(files);
  try {
    const tsv = tmpTsv();
    fs.writeFileSync(tsv, 'hooks/tests/d.test.sh\t100\nhooks/tests/c.test.sh\t50\nhooks/tests/a.test.sh\t1\nhooks/tests/b.test.sh\t1\ngarbage line\n');
    let p = run(r.dir, ['--jobs', '2'], { AUTOPILOT_TEST_DURATIONS_FILE: tsv });
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    const st = (n) => interval(r.dir, n)[0];
    assert.ok(st('c') < st('a') && st('c') < st('b') && st('d') < st('a') && st('d') < st('b'), 'slow files start first');
    // run.sh format kept: one tsv row per suite, integer seconds, merged over old rows
    assert.match(fs.readFileSync(tsv, 'utf8'), /^hooks\/tests\/a\.test\.sh\t1\nhooks\/tests\/b\.test\.sh\t1\nhooks\/tests\/c\.test\.sh\t1\nhooks\/tests\/d\.test\.sh\t1\n$/);
    fs.rmSync(path.join(r.dir, 'times'), { recursive: true });
    const missing = path.join(path.dirname(tsv), 'gone', 'test-durations.tsv');
    p = run(r.dir, ['--jobs', '2'], { AUTOPILOT_TEST_DURATIONS_FILE: missing });
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.ok(st('a') < st('c') && st('b') < st('d'), 'name order without history');
    assert.ok(fs.existsSync(missing));
  } finally { r.cleanup(); }
});

test('--entry-timeout with --jobs: a hung suite is rc 124, listed in the summary, others still pass', () => {
  const r = makeRepo({ 'hooks/tests/hang.test.sh': suite('sleep 30'), 'hooks/tests/ok.test.sh': suite('true') });
  try {
    const p = run(r.dir, ['--jobs', '2', '--entry-timeout', '1'], { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() });
    assert.match(p.stdout, /^rc=124 hooks\/tests\/hang\.test\.sh$/m);
    assert.match(p.stdout, /^rc=0 hooks\/tests\/ok\.test\.sh$/m);
    assert.match(p.stdout, /summary: 2 run, 1 failed \(timeout: hooks\/tests\/hang\.test\.sh\)\n/);
    assert.strictEqual(p.status, 1);
    assert.ok(p.wall < 20, String(p.wall));
  } finally { r.cleanup(); }
});

test('usage: --jobs needs --run, a positive integer, and excludes --budget-seconds when N>1', () => {
  const r = makeRepo({ 'hooks/tests/a.test.sh': suite('true') });
  try {
    const x = (args) => spawnSync('node', [SEL, '--root', r.dir, '--files', 'scripts/seed.js', ...args], { encoding: 'utf8' });
    assert.strictEqual(x(['--jobs', '2']).status, 2);
    for (const bad of ['0', 'x', '-1', '1.5']) assert.strictEqual(x(['--run', '--jobs', bad]).status, 2, bad);
    assert.strictEqual(x(['--run', '--jobs', '2', '--budget-seconds', '5']).status, 2);
  } finally { r.cleanup(); }
});

// ---- review round 1: rerun is final, pool-timeout label, slowest placement, durations lock ----

function recRun(r, args, env = {}) {
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir }).toString().trim();
  const base = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(r.dir, 'scripts', 'seed.js'), 'changed\n');
  g('add', '-A'); g('commit', '-qm', 'c');
  const rec = path.join(r.dir, 'rec.json');
  const e = { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), ...env }; delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID; delete e.AUTOPILOT_TEST_TIMING_FACTOR;
  const p = spawnSync('node', [SEL, '--root', r.dir, '--base', base, '--head', 'HEAD', '--run', '--record', rec, ...args], { encoding: 'utf8', env: e });
  return { p, doc: JSON.parse(fs.readFileSync(rec, 'utf8')) };
}
// Different result on the second run of the same suite: first = $1, second = $2 (a number, or "hang" to sleep).
const twoStage = (first, second) => suite(`n="$PWD/.n-$(basename "$0")"; if [ ! -e "$n" ]; then : > "$n"; ${first}; fi; ${second}`);

test('rerun still red: the rerun is final (rc 2 not the pool rc 1), in output and record', () => {
  const r = makeRepo({ 'hooks/tests/x.test.sh': twoStage('echo pool-run; exit 1', 'echo rerun; exit 2'), 'hooks/tests/ok.test.sh': suite('true') });
  try {
    const { p, doc } = recRun(r, ['--jobs', '2']);
    assert.match(p.stdout, /^rerun\nrc=2 hooks\/tests\/x\.test\.sh$/m);
    assert.doesNotMatch(p.stdout, /pool-run|rc=1 hooks\/tests\/x/);
    assert.match(p.stdout, /summary: 2 run, 1 failed\n/);
    const x = doc.suites.find((s) => s.path === 'hooks/tests/x.test.sh');
    assert.strictEqual(x.rc, 2);
    assert.strictEqual(x.flaky_under_parallel, undefined);
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('rerun times out after a pool rc=1: rc 124, summary timeout list and record say so', () => {
  const r = makeRepo({ 'hooks/tests/x.test.sh': twoStage('exit 1', 'sleep 30') });
  try {
    const { p, doc } = recRun(r, ['--jobs', '2', '--entry-timeout', '1']);
    assert.match(p.stdout, /^rc=124 hooks\/tests\/x\.test\.sh$/m);
    assert.match(p.stdout, /summary: 1 run, 1 failed \(timeout: hooks\/tests\/x\.test\.sh\)\n/);
    assert.strictEqual(doc.suites[0].rc, 124);
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('pool timeout but green rerun is labelled "timeout in pool" and the record tells it from an rc flake', () => {
  const r = makeRepo({ 'hooks/tests/t.test.sh': twoStage('sleep 30', 'true'), 'hooks/tests/f.test.sh': twoStage('exit 1', 'true') });
  try {
    const { p, doc } = recRun(r, ['--jobs', '2', '--entry-timeout', '1']);
    assert.match(p.stdout, /^flaky-under-parallel: hooks\/tests\/t\.test\.sh \(timeout in pool\)$/m);
    assert.match(p.stdout, /^flaky-under-parallel: hooks\/tests\/f\.test\.sh \(rc=1 in pool\)$/m);
    const by = Object.fromEntries(doc.suites.map((s) => [s.path, s]));
    assert.strictEqual(by['hooks/tests/t.test.sh'].pool_timed_out, true);
    assert.strictEqual(by['hooks/tests/t.test.sh'].pool_rc, 124);
    assert.strictEqual(by['hooks/tests/f.test.sh'].pool_timed_out, undefined);
    assert.strictEqual(by['hooks/tests/f.test.sh'].pool_rc, 1);
    assert.strictEqual(by['hooks/tests/f.test.sh'].flaky_under_parallel, true);
    assert.match(p.stdout, /summary: 2 run, 0 failed\n/);
    assert.strictEqual(p.status, 0);
  } finally { r.cleanup(); }
});

test('with --jobs the slowest line comes after the record line', () => {
  const r = makeRepo({ 'hooks/tests/a.test.sh': suite('true'), 'hooks/tests/b.test.sh': suite('true') });
  try {
    const { p } = recRun(r, ['--jobs', '2']);
    assert.match(p.stdout, /summary: 2 run, 0 failed\nrecord: [^\n]+\nslowest: [^\n]+\n$/);
  } finally { r.cleanup(); }
});

// Durations lock. A delay is injected between the read and the write of the tsv (in a runner copy, so the product has
// no test seam); the same copy minus the lock must lose a row.
const DELAY = "const merged = readDurations(file); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);";
function runnerCopy({ noLock }) {
  let src = fs.readFileSync(path.join(__dirname, 'affected-suites.js'), 'utf8');
  const a1 = 'const merged = readDurations(file);';
  const a2 = "const lockedRun = (opts, fn) => require('./lib/jsonl-store.js').withWriteLock(opts, fn);";
  assert.ok(src.includes(a1) && src.includes(a2), 'mutation anchors drifted');
  src = src.replace(a1, DELAY);
  if (noLock) src = src.replace(a2, 'const lockedRun = (opts, fn) => fn();');
  src = rebaseLibRequires(src, path.join(__dirname, 'lib'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'durlock-'));
  const f = path.join(dir, 'affected-suites.js');
  fs.writeFileSync(f, src);
  return f;
}
async function twoWriters(bin) {
  const tsv = tmpTsv();
  const repos = ['one', 'two'].map((n) => makeRepo({ [`hooks/tests/${n}.test.sh`]: suite('true') }));
  try {
    const e = { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: tsv };
    delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
    await Promise.all(repos.map((r) => new Promise((resolve) => {
      const c = require('child_process').spawn('node', [bin, '--root', r.dir, '--run', '--files', 'scripts/seed.js'], { env: e, stdio: 'ignore' });
      c.on('close', resolve);
    })));
    return fs.readFileSync(tsv, 'utf8');
  } finally { repos.forEach((r) => r.cleanup()); }
}

test('two runs writing durations at the same time keep both rows (lock); the same race without the lock loses one (negative control)', async () => {
  const locked = await twoWriters(runnerCopy({ noLock: false }));
  assert.match(locked, /hooks\/tests\/one\.test\.sh\t\d+\n/);
  assert.match(locked, /hooks\/tests\/two\.test\.sh\t\d+\n/);
  const raced = await twoWriters(runnerCopy({ noLock: true }));
  const rows = raced.trim().split('\n').filter(Boolean);
  assert.strictEqual(rows.length, 1, `without the lock one writer's row is overwritten, got ${JSON.stringify(rows)}`);
});

test('a lock that cannot be taken is a warning, not a hang or a failure', () => {
  const r = makeRepo({ 'hooks/tests/a.test.sh': suite('true') });
  try {
    const tsv = tmpTsv();
    // a live holder: this very test process
    fs.writeFileSync(`${tsv}.lock`, String(process.pid));
    const src = fs.readFileSync(SEL, 'utf8').replace('timeoutMs: 10000', 'timeoutMs: 300');
    const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lockto-')), 'affected-suites.js');
    fs.writeFileSync(bin, rebaseLibRequires(src, path.join(__dirname, 'lib')));
    const p = run(r.dir, [], { AUTOPILOT_TEST_DURATIONS_FILE: tsv }, bin);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stderr, /durations not recorded: timed out waiting for durations lock/);
    assert.strictEqual(fs.existsSync(tsv), false);
  } finally { r.cleanup(); }
});

// ---- jobsfix: false reds under --jobs (2026-10-29) ----

test('a rerun never sees the pool run\'s TMPDIR: marker left by the first run does not poison the rerun; flaky is labelled (negative control: reuse the old dir -> red)', () => {
  // first run leaves a marker in $TMPDIR and fails; a run that finds a marker fails; otherwise green
  const files = { 'hooks/tests/marker.test.sh': suite('if [ -e "$TMPDIR/marker" ]; then echo marker-found; exit 1; fi; touch "$TMPDIR/marker"; exit 1'),
    'hooks/tests/marker2.test.sh': suite('if [ -e "$TMPDIR/marker" ]; then echo marker-found; exit 1; fi; if [ ! -e "$PWD/.seen" ]; then touch "$TMPDIR/marker" "$PWD/.seen"; exit 1; fi; exit 0') };
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() };
  let r = makeRepo(files);
  try {
    const p = run(r.dir, ['--jobs', '2'], env);
    assert.match(p.stdout, /^flaky-under-parallel: hooks\/tests\/marker2\.test\.sh \(rc=1 in pool\)\nrc=0 hooks\/tests\/marker2\.test\.sh$/m, p.stdout);
    assert.doesNotMatch(p.stdout, /marker-found/);
  } finally { r.cleanup(); }
  // negative control: a runner copy whose rerun reuses the pool run's directory index must go red
  r = makeRepo(files);
  const mutated = path.join(r.dir, 'affected-suites-mutated.js');
  try {
    const src = fs.readFileSync(SEL, 'utf8');
    const needle = "const dir = fs.mkdtempSync(path.join(parent, 'asj.'));";
    assert.ok(src.includes(needle));
    // every call uses one fixed directory (the rerun reuses the pool run's directory)
    fs.writeFileSync(mutated, src.replace(needle, "const dir = path.join(parent, 'asj.fixed'); fs.mkdirSync(dir, { recursive: true });").replace(/require\('\.\//g, "require('" + path.dirname(SEL) + '/'));
    const p = run(r.dir, ['--jobs', '2'], env, mutated);
    assert.match(p.stdout, /marker-found/, 'negative control must go red: ' + p.stdout);
  } finally { r.cleanup(); }
});

test('serial part keeps the caller\'s XDG_RUNTIME_DIR; a suite that fails under a per-entry one is green serial (negative control: a pool-style XDG for the serial part -> red)', (t) => {
  // red when XDG_RUNTIME_DIR is a per-entry directory (as dispatch-detach was), green when it is the caller's
  const files = { 'hooks/tests/xdgdep.test.sh': suite('[ "$XDG_RUNTIME_DIR" = "$EXPECT_XDG" ] || { echo per-entry-xdg; exit 1; }'),
    [SERIAL_LIST]: 'hooks/tests/xdgdep.test.sh\n' };
  const callerXdg = safeDir('caller-xdg-');
  if (!callerXdg) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), XDG_RUNTIME_DIR: callerXdg, EXPECT_XDG: callerXdg };
  let r = makeRepo(files);
  try {
    const p = run(r.dir, ['--jobs', '2'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.doesNotMatch(p.stdout, /flaky-under-parallel|per-entry-xdg/);
  } finally { r.cleanup(); }
  r = makeRepo(files);
  const mutated = path.join(r.dir, 'affected-suites-mutated.js');
  try {
    const src = fs.readFileSync(SEL, 'utf8');
    const needle = 'isolateXdg ? xdgBase : null';
    assert.ok(src.includes(needle));
    fs.writeFileSync(mutated, src.replace(needle, 'xdgBase').replace(/require\('\.\//g, "require('" + path.dirname(SEL) + '/'));
    const p = run(r.dir, ['--jobs', '2'], env, mutated);
    assert.match(p.stdout, /per-entry-xdg/);
    assert.strictEqual(p.status, 1);
  } finally { r.cleanup(); }
});

test('the per-entry TMPDIR is 0700 and short (parent + asj.XXXXXX within 40 chars); negative controls: 0775 and the old long prefix are red', (t) => {
  const files = { 'hooks/tests/mode.test.sh': suite('m=$(stat -c %a "$TMPDIR"); echo "mode=$m len=${#TMPDIR}" > "$PWD/mode.log"; [ "$m" = 700 ] && [ "${#TMPDIR}" -le 40 ]') };
  const mutate = (r, from, to) => {
    const mutated = path.join(r.dir, 'affected-suites-mutated.js');
    const src = fs.readFileSync(SEL, 'utf8');
    assert.ok(src.includes(from), `mutation anchor drifted: ${from}`);
    fs.writeFileSync(mutated, src.replace(from, to).replace(/require\('\.\//g, "require('" + path.dirname(SEL) + '/'));
    return mutated;
  };
  const parent = shortAsjParent();
  if (!parent) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: parent, TMPDIR: '/tmp' };
  try {
    let r = makeRepo(files);
    try {
      const p = run(r.dir, ['--jobs', '2'], env);
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      const modeLog = fs.readFileSync(path.join(r.dir, 'mode.log'), 'utf8').trim();
      assert.match(modeLog, /^mode=700 len=\d+$/);
      assert.ok(Number(modeLog.split('len=')[1]) <= 40, modeLog);
    } finally { r.cleanup(); }
    r = makeRepo(files);
    try {
      const q = run(r.dir, ['--jobs', '2'], env, mutate(r, 'fs.chmodSync(dir, 0o700);', 'fs.chmodSync(dir, 0o775);'));
      assert.strictEqual(q.status, 1, 'negative control (mode) must go red');
    } finally { r.cleanup(); }
    r = makeRepo(files);
    try {
      const q = run(r.dir, ['--jobs', '2'], env, mutate(r, "path.join(parent, 'asj.')", "path.join(parent, 'affected-suites-jobs-')"));
      assert.strictEqual(q.status, 1, 'negative control (long path) must go red');
    } finally { r.cleanup(); }
  } finally { try { fs.rmSync(parent, { recursive: true, force: true }); } catch { /* best effort */ } }
});

// Mutated copy of the runner (requires made absolute so it can live in the fixture dir).
function mutantRunner(r, edits) {
  const mutated = path.join(r.dir, 'affected-suites-mutated.js');
  let src = fs.readFileSync(SEL, 'utf8');
  for (const [from, to] of edits) { assert.ok(src.includes(from), `mutation anchor drifted: ${from}`); src = src.replace(from, to); }
  fs.writeFileSync(mutated, src.replace(/require\('\.\//g, "require('" + path.dirname(SEL) + '/'));
  return mutated;
}
// Liveness by /proc (no signal at all); cleanup only ever signals a process GROUP (negative pgid), never a positive pid.
const pidAlive = (pid) => fs.existsSync(`/proc/${pid}`);
const killGroupFile = (f) => { try { process.kill(-Number(fs.readFileSync(f, 'utf8')), 'SIGKILL'); } catch { /* gone or no file */ } };

// leaver: one background child that stays in the entry's group, one that leaves it with setsid.
const LEAVER = suite('echo $$ > "$PWD/leader.pid"; sleep 30 >/dev/null 2>&1 & echo $! > "$PWD/same.pid"; setsid sleep 30 >/dev/null 2>&1 & echo $! > "$PWD/esc.pid"; sleep 0.3');
const LEAK_FILES = {
  'hooks/tests/leaver.test.sh': LEAVER,
  'hooks/tests/zser.test.sh': suite('kill -0 "$(cat "$PWD/same.pid")" 2>/dev/null && { echo leaked-alive; exit 1; }; exit 0'),
  [SERIAL_LIST]: 'hooks/tests/zser.test.sh\n',
};

test('a same-group background child is gone (confirmed) when its --jobs entry finishes; a setsid escapee is out of reach and stays; negative controls: no kill -> lingering red, no kill and no confirm -> the next entry sees it', () => {
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AFFECTED_SUITES_GROUP_WAIT_MS: '400' };
  let r = makeRepo(LEAK_FILES);
  try {
    const p = run(r.dir, ['--jobs', '2'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.doesNotMatch(p.stdout + p.stderr, /leaked-alive|still alive/);
    assert.strictEqual(pidAlive(Number(fs.readFileSync(path.join(r.dir, 'same.pid'), 'utf8'))), false);
    assert.strictEqual(pidAlive(Number(fs.readFileSync(path.join(r.dir, 'esc.pid'), 'utf8'))), true, 'a setsid escapee is not tracked');
  } finally { killGroupFile(path.join(r.dir, 'leader.pid')); killGroupFile(path.join(r.dir, 'esc.pid')); r.cleanup(); }
  // negative control 1: the kill removed, the confirmation kept -> the survivor is reported and the entry fails
  r = makeRepo(LEAK_FILES);
  try {
    const q = run(r.dir, ['--jobs', '2'], env, mutantRunner(r, [["if (pid && grouped) killGroup(pid, 'SIGKILL');", '']]));
    assert.match(q.stderr, /hooks\/tests\/leaver\.test\.sh: process group \d+ still alive 400 ms after SIGKILL/, q.stderr);
    assert.match(q.stdout, /^rc=1 hooks\/tests\/leaver\.test\.sh$/m);
    assert.strictEqual(q.status, 1);
  } finally { killGroupFile(path.join(r.dir, 'leader.pid')); killGroupFile(path.join(r.dir, 'esc.pid')); r.cleanup(); }
  // negative control 2: kill and confirmation both removed -> the same-group child is still alive for the next entry
  r = makeRepo(LEAK_FILES);
  try {
    const q = run(r.dir, ['--jobs', '2'], env, mutantRunner(r, [["if (pid && grouped) killGroup(pid, 'SIGKILL');", ''], ['confirmGroup: true', 'confirmGroup: false']]));
    assert.match(q.stdout, /leaked-alive/, q.stdout);
    assert.strictEqual(q.status, 1);
  } finally { killGroupFile(path.join(r.dir, 'leader.pid')); killGroupFile(path.join(r.dir, 'esc.pid')); r.cleanup(); }
});

const XDG_LOG = suite('echo "$XDG_RUNTIME_DIR" >> "$PWD/xdg.log"; d="$XDG_RUNTIME_DIR"; while [ -n "$d" ] && [ "$d" != / ] && [ "$d" != . ]; do [ -n "$(find "$d" -maxdepth 0 -perm /022 ! -perm -1000)" ] && echo "$d" >> "$PWD/unsafe.log"; d=$(dirname "$d"); done; sleep 0.3');
const XDG_FILES = () => { const f = {}; for (let i = 0; i < 4; i++) f[`hooks/tests/x${i}.test.sh`] = XDG_LOG; return f; };

test('no caller XDG_RUNTIME_DIR: every pool entry still gets its own private XDG under $HOME/.cache/autopilot-asj, ancestors not group/world writable; negative control: without the base the pool is not isolated', (t) => {
  const tempHome = safeDir('home-');
  if (!tempHome) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), XDG_RUNTIME_DIR: '', HOME: tempHome };
  let r = makeRepo(XDG_FILES());
  try {
    const p = run(r.dir, ['--jobs', '3'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    const dirs = fs.readFileSync(path.join(r.dir, 'xdg.log'), 'utf8').trim().split('\n');
    assert.strictEqual(dirs.length, 4);
    assert.strictEqual(new Set(dirs).size, 4);
    for (const d of dirs) { assert.ok(d.startsWith(`${tempHome}/.cache/autopilot-asj/asj.`), d); assert.ok(!fs.existsSync(d), 'removed after the run'); }
    assert.strictEqual(fs.existsSync(path.join(r.dir, 'unsafe.log')), false, 'no ancestor of a pool XDG is group/world writable');
    assert.doesNotMatch(p.stderr, /not XDG-isolated/);
  } finally { r.cleanup(); }
  r = makeRepo(XDG_FILES());
  try {
    run(r.dir, ['--jobs', '3'], env, mutantRunner(r, [['function makeXdgBase() {', 'function makeXdgBase() { return null;']]));
    const dirs = fs.readFileSync(path.join(r.dir, 'xdg.log'), 'utf8').trim().split('\n');
    assert.strictEqual(new Set(dirs).size, 1, 'negative control: no base = every entry shares the caller value');
  } finally { r.cleanup(); fs.rmSync(tempHome, { recursive: true, force: true }); }
});

test('an unsafe place gets no directory at all (ancestors are checked before mkdir); negative control: check removed -> the directory appears', (t) => {
  // an explicitly 0777 directory is the unsafe ancestor (does not assume os.tmpdir() is writable or what its mode is)
  let unsafeParent;
  try { unsafeParent = fs.mkdtempSync(path.join(os.tmpdir(), 'unsafe-parent-')); fs.chmodSync(unsafeParent, 0o777); } catch { t.skip('SKIP: cannot make a 0777 directory under os.tmpdir()'); return; }
  const home = path.join(unsafeParent, 'home');
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), XDG_RUNTIME_DIR: '', HOME: home };
  let r = makeRepo(XDG_FILES());
  try {
    const p = run(r.dir, ['--jobs', '3'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stderr, /no safe directory for private XDG_RUNTIME_DIRs/);
    assert.strictEqual(new Set(fs.readFileSync(path.join(r.dir, 'xdg.log'), 'utf8').trim().split('\n')).size, 1);
    assert.deepStrictEqual(fs.readdirSync(unsafeParent), [], 'nothing was created under the unsafe parent');
  } finally { r.cleanup(); }
  r = makeRepo(XDG_FILES());
  try {
    run(r.dir, ['--jobs', '3'], env, mutantRunner(r, [['if (!ancestorsSafe(e)) continue;', '']]));
    assert.ok(fs.existsSync(path.join(home, '.cache', 'autopilot-asj')), 'negative control: without the pre-check the directory is created in the unsafe place');
  } finally { r.cleanup(); fs.rmSync(unsafeParent, { recursive: true, force: true }); }
});

test('an over-long AUTOPILOT_ASJ_DIR falls back to /tmp for per-entry TMPDIRs (40-char limit); negative control: without the fallback it stays long', () => {
  const longParent = fs.mkdtempSync(path.join(os.tmpdir(), 'very-long-autopilot-asj-parent-prefix-that-exceeds-forty-chars-'));
  try {
    assert.ok(longParent.length + '/asj.XXXXXX'.length > 40, `longParent must exceed the 40-char limit even when os.tmpdir() is /tmp (${longParent})`);
    const files = { 'hooks/tests/len.test.sh': suite('echo "${#TMPDIR} $TMPDIR" > "$PWD/len.log"') };
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: longParent };
    let r = makeRepo(files);
    try {
      const p = run(r.dir, ['--jobs', '2'], env);
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      const [n, d] = fs.readFileSync(path.join(r.dir, 'len.log'), 'utf8').trim().split(' ');
      assert.ok(Number(n) <= 20 && d.startsWith('/tmp/asj.'), `${n} ${d}`);
      assert.match(p.stderr, /is too long for asj\.XXXXXX \(limit 40 characters\); per-entry TMPDIRs go under \/tmp/);
    } finally { r.cleanup(); }
    r = makeRepo(files);
    try {
      run(r.dir, ['--jobs', '2'], env, mutantRunner(r, [["const asjPathFits = (parent) => parent.length + '/asj.XXXXXX'.length <= 40;", "const asjPathFits = () => true;"]]));
      const [n] = fs.readFileSync(path.join(r.dir, 'len.log'), 'utf8').trim().split(' ');
      assert.ok(Number(n) > 40, `negative control: long (${n})`);
    } finally { r.cleanup(); }
  } finally { fs.rmSync(longParent, { recursive: true, force: true }); }
});

test('the per-entry TMPDIR length does not grow with the entry count: a unix socket 89 characters below it (what engine-qualify-a builds) binds at any position; negative control: a counter in the path (position >= 1000) overflows sun_path', (t) => {
  const base = shortSocketBase();
  if (!base) { t.skip('SKIP: no short writable base (<=8 chars) for a sun_path fixture'); return; }
  // the suite binds a socket at $TMPDIR + 89 characters; sun_path allows 108 bytes (measured: 108 binds, 109 EINVAL)
  const body = `node -e "const n=require('net');const p=process.env.TMPDIR+'/'+'s'.repeat(88);n.createServer().listen(p,()=>process.exit(0)).on('error',(e)=>{console.log('bind '+e.code+' len='+Buffer.byteLength(p));process.exit(1)})"`;
  const files = { 'hooks/tests/sock.test.sh': suite(body), 'hooks/tests/sock2.test.sh': suite(body), 'hooks/tests/sock3.test.sh': suite(body) };
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: base };
  let r = makeRepo(files);
  try {
    const p = run(r.dir, ['--jobs', '2'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.doesNotMatch(p.stdout, /bind /);
  } finally { r.cleanup(); }
  r = makeRepo(files);
  try {
    const needle = "const dir = fs.mkdtempSync(path.join(parent, 'asj.'));";
    const q = run(r.dir, ['--jobs', '2'], env, mutantRunner(r, [[needle, "const _wrap = fs.mkdtempSync(path.join(parent, 'asj.')); const dir = path.join(_wrap, '1000'); made.add(_wrap); JOB_TMPS.add(_wrap); fs.mkdirSync(dir);"]]));
    const expected = path.join(base, 'asj.XXXXXX').length + 5 + 89;
    assert.match(q.stdout, new RegExp(`bind EINVAL len=${expected}`), q.stdout);
    assert.strictEqual(q.status, 1);
  } finally { r.cleanup(); }
});

test('killGroup never signals a positive pid (a recycled pid could be someone else\'s); negative control: with the fallback restored the same run signals one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'killlog-'));
  const log = path.join(dir, 'kills.log');
  const preload = path.join(dir, 'preload.js');
  // logs every process.kill(pid > 0, signal != 0) made by the runner
  fs.writeFileSync(preload, `const real = process.kill; process.kill = function (pid, sig) { if (pid > 0 && sig !== 0 && sig !== undefined) require('fs').appendFileSync(${JSON.stringify(log)}, pid + ' ' + sig + '\\n'); return real.apply(process, arguments); };\n`);
  const files = { 'hooks/tests/quick.test.sh': suite('exit 0') };
  const runWith = (r, bin) => {
    const e = { ...process.env, HOME: TEST_HOME, AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv() }; delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
    return spawnSync('node', ['-r', preload, bin, '--root', r.dir, '--run', '--files', 'scripts/seed.js', '--jobs', '2'], { encoding: 'utf8', env: e });
  };
  let r = makeRepo(files);
  try {
    const p = runWith(r, SEL);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.strictEqual(fs.existsSync(log), false, 'no positive-pid kill: ' + (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''));
  } finally { r.cleanup(); }
  r = makeRepo(files);
  try {
    const m = mutantRunner(r, [['catch { /* ESRCH: the group is already gone */ }', 'catch { try { process.kill(pid, sig); } catch { /* gone */ } }']]);
    runWith(r, m);
    assert.ok(fs.existsSync(log), 'negative control: the fallback signals a positive pid');
  } finally { r.cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a pool entry that lingered but passed its serial rerun keeps lingering_group:true next to flaky_under_parallel in the record', () => {
  const files = { 'hooks/tests/leaver.test.sh': suite('echo $$ >> "$PWD/pids"; sleep 30 >/dev/null 2>&1 & sleep 0.2'), 'scripts/seed.js': 'x\n' };
  const r = makeRepo(files);
  try {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir }).toString().trim();
    const base = g('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(r.dir, 'scripts', 'seed.js'), 'y\n'); g('add', '-A'); g('commit', '-qm', 'c');
    // the first kill is skipped (its group survives), later ones work: the pool run lingers, the serial rerun is clean
    const m = mutantRunner(r, [["if (pid && grouped) killGroup(pid, 'SIGKILL');", "if (pid && grouped && (globalThis.__k = (globalThis.__k || 0) + 1) > 1) killGroup(pid, 'SIGKILL');"]]);
    const rec = path.join(r.dir, 'rec.json');
    const e = { ...process.env, HOME: TEST_HOME, AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AFFECTED_SUITES_GROUP_WAIT_MS: '300' }; delete e.NODE_TEST_CONTEXT; delete e.NODE_TEST_WORKER_ID;
    const p = spawnSync('node', [m, '--root', r.dir, '--base', base, '--head', 'HEAD', '--run', '--jobs', '2', '--record', rec], { encoding: 'utf8', env: e });
    const row = JSON.parse(fs.readFileSync(rec, 'utf8')).suites[0];
    assert.strictEqual(row.rc, 0, p.stdout + p.stderr);
    assert.strictEqual(row.flaky_under_parallel, true);
    assert.strictEqual(row.lingering_group, true);
  } finally {
    try { for (const l of fs.readFileSync(path.join(r.dir, 'pids'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(-Number(l), 'SIGKILL'); } catch { /* group gone */ } } } catch { /* none */ }
    r.cleanup();
  }
});

const STICKY_ANCHOR = 'const stickyRootDir = (st) => st.uid === 0 && (st.mode & 0o1000) !== 0;';
test('a root-owned sticky ancestor (/tmp) is accepted, a non-sticky world-writable one is not; negative controls: sticky condition removed -> not isolated, accept-any-world-writable -> created in the 0777 place', (t) => {
  const tmpSt = fs.statSync(os.tmpdir());
  if ((tmpSt.mode & 0o1002) !== 0o1002 || tmpSt.uid !== 0) { t.skip('SKIP: os.tmpdir() here is not a root-owned sticky world-writable directory, so the sticky rule is not exercised'); return; }
  const tempHome = safeDir('sticky-home-');
  if (!tempHome) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), XDG_RUNTIME_DIR: '', HOME: tempHome };
  try {
    let r = makeRepo(XDG_FILES());
    try {
      const p = run(r.dir, ['--jobs', '3'], env);
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      assert.strictEqual(new Set(fs.readFileSync(path.join(r.dir, 'xdg.log'), 'utf8').trim().split('\n')).size, 4, 'isolated under a sticky /tmp ancestor');
    } finally { r.cleanup(); }
    r = makeRepo(XDG_FILES());
    try {
      run(r.dir, ['--jobs', '3'], env, mutantRunner(r, [[STICKY_ANCHOR, 'const stickyRootDir = () => false;']]));
      assert.strictEqual(new Set(fs.readFileSync(path.join(r.dir, 'xdg.log'), 'utf8').trim().split('\n')).size, 1, 'negative control: without the sticky rule the pool is not isolated');
    } finally { r.cleanup(); }
    const unsafeParent = fs.mkdtempSync(path.join(os.tmpdir(), 'unsafe-parent-'));
    try {
      fs.chmodSync(unsafeParent, 0o777);
      const home = path.join(unsafeParent, 'home');
      r = makeRepo(XDG_FILES());
      try {
        run(r.dir, ['--jobs', '3'], { ...env, HOME: home });
        assert.strictEqual(fs.existsSync(home), false, 'real rule: nothing created in the 0777 non-sticky place');
        run(r.dir, ['--jobs', '3'], { ...env, HOME: home }, mutantRunner(r, [[STICKY_ANCHOR, 'const stickyRootDir = () => true;']]));
        assert.strictEqual(fs.existsSync(home), true, 'negative control: accept-any-world-writable creates it');
      } finally { r.cleanup(); }
    } finally { fs.rmSync(unsafeParent, { recursive: true, force: true }); }
  } finally { fs.rmSync(tempHome, { recursive: true, force: true }); }
});

// ---- tmp scratch lifecycle: chmod-back, TERM cleanup, SIGKILL residue, symlinks ----
function forceRemoveTree(dir) {
  spawnSync('chmod', ['-R', 'u+rwx', dir]);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
const procStartOf = (pid) => {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    const v = Number(rest[19]);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
};
const DEAD_PID = (() => {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(r.stdout);
})();

test('a suite that chmods its TMPDIR to 0500 still leaves no asj.* behind (negative control: without chmod-back the dir stays)', (t) => {
  const parent = shortAsjParent();
  if (!parent) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const files = { 'hooks/tests/ro.test.sh': suite('mkdir -p "$TMPDIR/sub"; chmod 500 "$TMPDIR/sub"; chmod 500 "$TMPDIR"') };
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: parent };
  try {
    let r = makeRepo(files);
    try {
      const p = run(r.dir, ['--jobs', '2'], env);
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      assert.deepStrictEqual(fs.readdirSync(parent).filter((n) => n.startsWith('asj.')), []);
    } finally { r.cleanup(); }
    r = makeRepo(files);
    try {
      const m = mutantRunner(r, [['function removeCreatedTree(target) {\n  if (!target) return true;\n  restoreDirPerms(target);', 'function removeCreatedTree(target) {\n  if (!target) return true;']]);
      const q = run(r.dir, ['--jobs', '2'], env, m);
      assert.match(q.stderr, /could not remove .*asj\./);
      assert.ok(fs.readdirSync(parent).some((n) => n.startsWith('asj.')), 'negative control: read-only asj.* must remain');
    } finally { r.cleanup(); }
  } finally { forceRemoveTree(parent); }
});

test('TERM without --entry-timeout stops the entry process group, confirms it ended, then removes only the asj.* it created', async (t) => {
  const parent = shortAsjParent();
  if (!parent) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const files = { 'hooks/tests/hang.test.sh': suite('printf "%s\\n%s\\n%s\\n%s\\n" "$TMPDIR" "${XDG_RUNTIME_DIR-}" "${HOME-}" "${AUTOPILOT_HOME-}" > "$PWD/seen-env.txt"; sleep 1000 >/dev/null 2>&1 & echo $! > "$PWD/child.pid"; echo $$ > "$PWD/leader.pid"; wait') };
  const r = makeRepo(files);
  const { spawn } = require('child_process');
  const foreign = path.join(parent, 'asj.foreign-keep');
  try {
    fs.mkdirSync(foreign, { mode: 0o700 });
    const env = { ...process.env, HOME: TEST_HOME, AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: parent };
    delete env.NODE_TEST_CONTEXT; delete env.NODE_TEST_WORKER_ID;
    const c = spawn('node', [SEL, '--root', r.dir, '--run', '--files', 'scripts/seed.js', '--jobs', '2'], { stdio: 'ignore', env });
    const seenFile = path.join(r.dir, 'seen-env.txt');
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const hasPid = fs.existsSync(path.join(r.dir, 'child.pid')) && fs.existsSync(path.join(r.dir, 'leader.pid'));
      if (hasPid && fs.existsSync(seenFile)) break;
      await new Promise((x) => setTimeout(x, 50));
    }
    assert.ok(fs.existsSync(path.join(r.dir, 'child.pid')) && fs.existsSync(path.join(r.dir, 'leader.pid')), 'suite started');
    const seen = fs.readFileSync(seenFile, 'utf8').split('\n');
    const ownTmp = seen[0];
    const ownXdg = seen[1];
    const ownHome = seen[2];
    const ownAp = seen[3];
    assert.ok(ownTmp.startsWith(`${parent}/asj.`), `suite TMPDIR must be this run's asj.* under ${parent}: ${ownTmp}`);
    assert.ok(fs.existsSync(ownTmp), 'this run\'s TMPDIR exists mid-run');
    await new Promise((x) => setTimeout(x, 100));
    const childPid = Number(fs.readFileSync(path.join(r.dir, 'child.pid'), 'utf8').trim());
    const leaderPid = Number(fs.readFileSync(path.join(r.dir, 'leader.pid'), 'utf8').trim());
    assert.ok(childPid > 0 && leaderPid > 0);
    c.kill('SIGTERM');
    const code = await new Promise((resolve) => c.on('close', (rc, sig) => resolve(rc != null ? rc : (sig === 'SIGINT' ? 130 : 143))));
    assert.strictEqual(code, 143);
    const goneDeadline = Date.now() + 5000;
    while (Date.now() < goneDeadline && (fs.existsSync(`/proc/${childPid}`) || fs.existsSync(`/proc/${leaderPid}`))) await new Promise((x) => setTimeout(x, 50));
    assert.strictEqual(fs.existsSync(`/proc/${childPid}`), false, 'suite child must not outlive TERM');
    assert.strictEqual(fs.existsSync(`/proc/${leaderPid}`), false, 'suite leader must not outlive TERM');
    assert.strictEqual(fs.existsSync(ownTmp), false, 'this run\'s TMPDIR is removed on TERM');
    if (ownXdg && ownXdg !== env.XDG_RUNTIME_DIR) {
      assert.strictEqual(fs.existsSync(ownXdg), false, 'this run\'s private XDG_RUNTIME_DIR is removed on TERM');
      assert.strictEqual(fs.existsSync(path.dirname(ownXdg)), false, 'this run\'s private XDG base is removed on TERM');
    }
    if (ownHome && ownHome !== env.HOME) assert.strictEqual(fs.existsSync(ownHome), false, 'this run\'s private HOME is removed on TERM');
    if (ownAp) assert.strictEqual(fs.existsSync(ownAp), false, 'this run\'s private AUTOPILOT_HOME is removed on TERM');
    assert.strictEqual(fs.existsSync(foreign), true, 'another owner\'s asj.* directory is never deleted');
    assert.deepStrictEqual(fs.readdirSync(parent).filter((n) => n.startsWith('asj.')), ['asj.foreign-keep']);
  } finally {
    forceRemoveTree(parent);
    r.cleanup();
  }
});

test('startup reaps dead-owner asj.* in its own parent and keeps live / unreadable / other entries; AUTOPILOT_RESIDUE_AUTO_REAP=0 disables it; default off keeps dead-owner residue', (t) => {
  const parent = shortAsjParent();
  if (!parent) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const liveStart = procStartOf(process.pid);
  assert.ok(Number.isFinite(liveStart));
  const mk = (name, owner) => {
    const d = path.join(parent, name);
    fs.mkdirSync(d, { mode: 0o700 });
    if (owner !== undefined) fs.writeFileSync(path.join(d, '.autopilot-owner'), typeof owner === 'string' ? owner : JSON.stringify(owner));
    return d;
  };
  const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: parent };
  const files = { 'hooks/tests/ok.test.sh': suite('true') };
  try {
    mk('asj.dead', { pid: DEAD_PID, start_time: 1 });
    mk('asj.live', { pid: process.pid, start_time: liveStart });
    mk('asj.norecord');
    mk('asj.badrecord', '{not-json');
    mk('asj.incomplete', { pid: DEAD_PID });
    mk('asj.reused', { pid: process.pid, start_time: liveStart + 1 });
    mk('otherdir', { pid: DEAD_PID, start_time: 1 });
    let r = makeRepo(files);
    try {
      // Default off: no env switch and no residue config in the fake HOME => dead-owner residue kept.
      const p = run(r.dir, ['--jobs', '2'], env);
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      const names = fs.readdirSync(parent).sort();
      assert.ok(names.includes('asj.dead'), 'default off keeps dead-owner residue');
      assert.ok(names.includes('asj.reused'), 'default off keeps reused-pid residue');
      for (const keep of ['asj.live', 'asj.norecord', 'asj.badrecord', 'asj.incomplete', 'otherdir']) assert.ok(names.includes(keep), `${keep} must be kept`);
    } finally { r.cleanup(); }
    r = makeRepo(files);
    try {
      const p = run(r.dir, ['--jobs', '2'], { ...env, AUTOPILOT_RESIDUE_AUTO_REAP: '1' });
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      const names = fs.readdirSync(parent).sort();
      assert.ok(!names.includes('asj.dead'), 'AUTOPILOT_RESIDUE_AUTO_REAP=1 reaps dead owner');
      assert.ok(!names.includes('asj.reused'), 'reused pid with another start time means the recorded owner is gone');
      for (const keep of ['asj.live', 'asj.norecord', 'asj.badrecord', 'asj.incomplete', 'otherdir']) assert.ok(names.includes(keep), `${keep} must be kept`);
    } finally { r.cleanup(); }
    r = makeRepo(files);
    try {
      mk('asj.dead2', { pid: DEAD_PID, start_time: 1 });
      const p = run(r.dir, ['--jobs', '2'], { ...env, AUTOPILOT_RESIDUE_AUTO_REAP: '0' });
      assert.strictEqual(p.status, 0, p.stdout + p.stderr);
      assert.ok(fs.existsSync(path.join(parent, 'asj.dead2')), 'AUTOPILOT_RESIDUE_AUTO_REAP=0 keeps dead-owner residue');
    } finally { r.cleanup(); }
  } finally { forceRemoveTree(parent); }
});

test('a symlink inside TMPDIR pointing outside is not followed or chmodded when the created tree is removed', (t) => {
  const parent = shortAsjParent();
  if (!parent) { t.skip(SKIP_NO_SAFE_DIR); return; }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'asj-outside-'));
  const outsideFile = path.join(outside, 'keep.txt');
  fs.writeFileSync(outsideFile, 'untouched\n');
  fs.chmodSync(outsideFile, 0o400);
  fs.chmodSync(outside, 0o500);
  const files = { 'hooks/tests/link.test.sh': suite('ln -s "$OUTSIDE_DIR" "$TMPDIR/escape"; [ -f "$OUTSIDE_DIR/keep.txt" ]') };
  const r = makeRepo(files);
  try {
    const env = { AUTOPILOT_TEST_DURATIONS_FILE: tmpTsv(), AUTOPILOT_ASJ_DIR: parent, OUTSIDE_DIR: outside };
    const p = run(r.dir, ['--jobs', '2'], env);
    assert.strictEqual(p.status, 0, p.stdout + p.stderr);
    assert.deepStrictEqual(fs.readdirSync(parent).filter((n) => n.startsWith('asj.')), []);
    assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), 'untouched\n');
    assert.strictEqual(fs.statSync(outsideFile).mode & 0o777, 0o400);
    assert.strictEqual(fs.statSync(outside).mode & 0o777, 0o500);
  } finally {
    r.cleanup();
    forceRemoveTree(outside);
    forceRemoveTree(parent);
  }
});

test('the whole file left the real $HOME/.cache without a new autopilot-asj or asj.* entry', () => {
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
  assert.deepStrictEqual(realCacheListing(), REAL_CACHE_BEFORE);
});
