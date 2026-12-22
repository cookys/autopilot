'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(path.join(__dirname, '..'));
const SCRIPT = path.join(__dirname, 'pm-plugin-source.sh');

function writableDir(d) {
  try {
    fs.mkdirSync(d, { recursive: true });
    fs.accessSync(d, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isInsideRoot(p) {
  const resolved = path.resolve(p);
  return resolved === ROOT || resolved.startsWith(ROOT + path.sep);
}

function outDir() {
  // Output must land outside the checkout; the exporter refuses in-repo paths.
  // Never write under <checkout>/.scratch: the hetero rail deletes that directory.
  const candidates = [process.env.TMPDIR, os.tmpdir(), '/tmp', path.dirname(ROOT)].filter(Boolean);
  for (const base of candidates) {
    const resolved = path.resolve(base);
    if (isInsideRoot(resolved)) continue;
    if (resolved === path.join(ROOT, '.scratch') || resolved.startsWith(path.join(ROOT, '.scratch') + path.sep)) continue;
    if (writableDir(resolved)) return fs.mkdtempSync(path.join(resolved, 'pm-src-'));
  }
  throw new Error('no writable dir for pm-plugin-source test output');
}

function run(out) {
  return spawnSync('bash', [SCRIPT, out], { encoding: 'utf8', cwd: ROOT });
}

function findListing(dir, extraArgs) {
  const r = spawnSync('find', [dir].concat(extraArgs || [], ['-printf', '%P\t%y\n']), {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean).sort().join('\n');
}

function repoSnapshot() {
  return findListing(ROOT, ['-path', path.join(ROOT, '.t'), '-prune', '-o']);
}

function parentSnapshot() {
  const parent = path.dirname(ROOT);
  const names = fs.readdirSync(parent).sort().join('\n');
  return names + '\nroot:' + (fs.existsSync(ROOT) ? 'present' : 'missing');
}

test('pm-plugin-source.sh writes register-pm.ts into the export and leaves the repo on register.ts', () => {
  const out = outDir();
  try {
    const r = run(out);
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^pm-plugin-source sha=[0-9a-f]+ out=/m);
    const exported = JSON.parse(fs.readFileSync(path.join(out, 'hooks', 'hooks.json'), 'utf8'));
    assert.deepStrictEqual(exported.modules, ['../mods/register-pm.ts']);
    const repo = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
    assert.deepStrictEqual(repo.modules, ['../mods/register.ts']);
    assert.ok(fs.existsSync(path.join(out, 'mods', 'register-pm.ts')));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('pm-plugin-source.sh keeps one stdout audit line and reminds both marketplace locations on stderr', () => {
  const out = outDir();
  try {
    const r = run(out);
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const audit = r.stdout.split('\n').filter((line) => line.startsWith('pm-plugin-source '));
    assert.strictEqual(audit.length, 1);
    assert.match(audit[0], /^pm-plugin-source sha=[0-9a-f]+ out=/);
    assert.ok(audit[0].endsWith(' out=' + out));
    assert.doesNotMatch(r.stdout, /known_marketplaces\.json.*settings\.json/);
    assert.match(r.stderr, /known_marketplaces\.json/);
    assert.match(r.stderr, /settings\.json/);
    assert.match(r.stderr, /extraKnownMarketplaces\.autopilot\.source/);
    assert.ok(r.stderr.includes(out));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('pm-plugin-source.sh is idempotent for the same sha', () => {
  const out = outDir();
  try {
    const a = run(out);
    assert.strictEqual(a.status, 0, a.stderr + a.stdout);
    const first = fs.readFileSync(path.join(out, 'hooks', 'hooks.json'), 'utf8');
    const shaLine = a.stdout.trim().split('\n').pop();
    const b = run(out);
    assert.strictEqual(b.status, 0, b.stderr + b.stdout);
    const second = fs.readFileSync(path.join(out, 'hooks', 'hooks.json'), 'utf8');
    assert.strictEqual(second, first);
    assert.strictEqual(b.stdout.trim().split('\n').pop(), shaLine);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('pm-plugin-source.sh refuses unresolved checkout aliases and in-repo output dirs', () => {
  const cases = [ROOT + '/', ROOT + '/scripts/..', '..', 'pm-out'];
  for (const arg of cases) {
    const repoBefore = repoSnapshot();
    const parentBefore = parentSnapshot();
    const r = run(arg);
    assert.strictEqual(r.status, 2, arg + ' stderr=' + r.stderr + ' stdout=' + r.stdout);
    assert.match(r.stderr, /refusing output dir/);
    assert.strictEqual(repoSnapshot(), repoBefore, 'repo changed after refusing ' + arg);
    assert.strictEqual(parentSnapshot(), parentBefore, 'parent changed after refusing ' + arg);
    assert.ok(!fs.existsSync(path.join(ROOT, 'pm-out')), 'pm-out must not be created');
  }
});

test('pm-plugin-source.sh reruns outside the repo stay identical and unnested', () => {
  const out = outDir();
  try {
    const a = run(out);
    assert.strictEqual(a.status, 0, a.stderr + a.stdout);
    const first = findListing(out);
    const b = run(out);
    assert.strictEqual(b.status, 0, b.stderr + b.stdout);
    const second = findListing(out);
    assert.strictEqual(second, first);
    assert.ok(!fs.existsSync(path.join(out, path.basename(out))), 'output must not nest a copy of itself');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
