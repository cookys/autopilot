'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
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

function outDir() {
  // Never write under <checkout>/.scratch: the hetero rail deletes that directory.
  const candidates = [process.env.TMPDIR, '/tmp', path.join(ROOT, '.t')].filter(Boolean);
  for (const base of candidates) {
    if (base === path.join(ROOT, '.scratch') || base.startsWith(path.join(ROOT, '.scratch') + path.sep)) continue;
    if (writableDir(base)) return fs.mkdtempSync(path.join(base, 'pm-src-'));
  }
  throw new Error('no writable dir for pm-plugin-source test output');
}

function run(out) {
  return spawnSync('bash', [SCRIPT, out], { encoding: 'utf8', cwd: ROOT });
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
