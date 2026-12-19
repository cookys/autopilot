'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'check-tmp-prefix.js');
function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-tmp-prefix-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}
const run = (root) => spawnSync('node', [SCRIPT, '--root', root], { encoding: 'utf8' });

test('bare shell mktemp fails, prefixed passes (negative control)', () => {
  const root = fixture({ 'scripts/a.sh': 'T="$(mktemp -d)"\n' });
  try {
    const bad = run(root);
    assert.strictEqual(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /scripts\/a\.sh:1/);
    fs.writeFileSync(path.join(root, 'scripts/a.sh'), 'T="$(mktemp -d -t demo.XXXXXX)"\n');
    assert.strictEqual(run(root).status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('generic or empty JS mkdtemp prefix fails, named passes', () => {
  const root = fixture({ 'hooks/x.js': "const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-'));\n" });
  try {
    assert.strictEqual(run(root).status, 1);
    fs.writeFileSync(path.join(root, 'hooks/x.js'), "const d = fs.mkdtempSync(path.join(os.tmpdir(), 'x-hook-'));\n");
    assert.strictEqual(run(root).status, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('generic template "tmp.XXXXXX" and bare spawn mktemp fail; comments ignored', () => {
  const root = fixture({
    'scripts/b.sh': '# T=$(mktemp)\nT="$(mktemp -d "${TMPDIR:-/tmp}/XXXXXX")"\n',
    'scripts/c.js': "spawnSync('mktemp', ['-d']);\n",
  });
  try {
    const r = run(root);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /scripts\/b\.sh:2/);
    assert.doesNotMatch(r.stderr, /b\.sh:1/);
    assert.match(r.stderr, /scripts\/c\.js:1/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('allowlist exempts a file; stale allowlist entry fails', () => {
  const root = fixture({
    'scripts/a.sh': 'T="$(mktemp)"\n',
    'scripts/tmp-prefix-allowlist.json': JSON.stringify([{ file: 'scripts/a.sh', reason: 'fixture' }]),
  });
  try {
    assert.strictEqual(run(root).status, 0);
    fs.writeFileSync(path.join(root, 'scripts/a.sh'), 'T="$(mktemp -t demo.XXXXXX)"\n');
    const r = run(root);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /stale allowlist/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the real repo is clean', () => {
  const r = spawnSync('node', [SCRIPT], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
});

test('--log-only: findings keep rc=0 and append one jsonl record; plain run stays rc=1 (negative control)', () => {
  const root = fixture({ 'scripts/a.sh': 'T="$(mktemp -d)"\n' });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'check-tmp-prefix-state-'));
  const env = { ...process.env, AUTOPILOT_STATE_DIR: state };
  try {
    const plain = spawnSync('node', [SCRIPT, '--root', root], { encoding: 'utf8', env });
    assert.strictEqual(plain.status, 1, plain.stderr);
    assert.ok(!fs.existsSync(path.join(state, 'tmp-prefix-log.jsonl')), 'plain run must not log');
    const lo = spawnSync('node', [SCRIPT, '--root', root, '--log-only'], { encoding: 'utf8', env });
    assert.strictEqual(lo.status, 0, lo.stderr);
    assert.match(lo.stderr, /scripts\/a\.sh:1/);
    const lines = fs.readFileSync(path.join(state, 'tmp-prefix-log.jsonl'), 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.strictEqual(rec.count, 1);
    assert.deepStrictEqual(rec.findings, ['scripts/a.sh:1']);
    assert.ok(rec.ts && 'head' in rec);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); }
});
