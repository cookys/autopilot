'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const SCRIPT = path.join(__dirname, 'm6-false-block.js');

function sandbox() {
  // Probe os.tmpdir() first (TMPDIR may be read-only), then __dirname; bounded, never loops forever.
  for (const base of [os.tmpdir(), __dirname]) {
    try { fs.accessSync(base, fs.constants.W_OK); return fs.mkdtempSync(path.join(base, '.m6fb-')); } catch { /* next */ }
  }
  throw new Error('m6-false-block.test: no writable sandbox dir (os.tmpdir() and __dirname are both read-only)');
}
function run(args, audit) {
  return spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_STOP_AUDIT: audit } });
}

test('record writes a false_block row, idempotent, list reads it back', () => {
  const d = sandbox();
  try {
    const audit = path.join(d, 'audit.jsonl');
    assert.strictEqual(run(['record', '--task', '01MA5W02MY', '--pm-msg', '01MA5WY6ES'], audit).status, 0);
    assert.strictEqual(run(['record', '--task', '01MA5W02MY', '--pm-msg', '01MA5WY6ES'], audit).stdout.trim(), 'exists 01MA5W02MY');
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual([rows[0].gate, rows[0].verdict, rows[0].reason, rows[0].pm_release_msg], ['m6-merge-gate', 'false_block', 'no_plan', '01MA5WY6ES']);
    assert.match(run(['list'], audit).stdout, /01MA5W02MY/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('negative control: missing --pm-msg or unknown command exits 2 and writes nothing', () => {
  const d = sandbox();
  try {
    const audit = path.join(d, 'audit.jsonl');
    assert.strictEqual(run(['record', '--task', 'x'], audit).status, 2);
    assert.strictEqual(run(['bogus'], audit).status, 2);
    assert.ok(!fs.existsSync(audit));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('record --file (repeatable) stores the judged files in the row file field; absent --file leaves no field', () => {
  const d = sandbox();
  try {
    const audit = path.join(d, 'audit.jsonl');
    assert.strictEqual(run(['record', '--task', 't1', '--pm-msg', 'm1', '--file', 'scripts/a.sh', '--file', 'hooks/b.js'], audit).status, 0);
    assert.strictEqual(run(['record', '--task', 't2', '--pm-msg', 'm2'], audit).status, 0);
    const rows = fs.readFileSync(audit, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepStrictEqual(rows[0].file, ['scripts/a.sh', 'hooks/b.js']);
    assert.ok(!('file' in rows[1]));
    assert.strictEqual(run(['record', '--task', 't3', '--pm-msg', 'm3', '--file'], audit).status, 2);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
