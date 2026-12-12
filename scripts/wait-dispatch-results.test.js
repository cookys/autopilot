'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('explicit acknowledgement records a landed result and clears the overdue readout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-ack-'));
  try {
    const key = 'run.implement';
    const exit = path.join(dir, `${key}.exit`);
    fs.writeFileSync(exit, '0');
    fs.writeFileSync(path.join(dir, `${key}.result.json`), '{}');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(exit, old, old);
    fs.utimesSync(path.join(dir, `${key}.result.json`), old, old);
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--results-dir', dir, '--expect', key, '--timeout', '0', ...args], { encoding: 'utf8' });
    const before = run();
    assert.equal(before.status, 0, before.stderr);
    assert.equal(JSON.parse(before.stdout).overdue_unacknowledged, 1);
    const ack = run('--ack');
    assert.equal(ack.status, 0, ack.stderr);
    assert.equal(JSON.parse(ack.stdout).overdue_unacknowledged, 0);
    assert.ok(fs.existsSync(path.join(dir, `${key}.ack.json`)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readout counts overdue missing and stale acknowledgements', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-readout-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'wait-dispatch-results.js'), '--results-dir', dir, ...args], { encoding: 'utf8' });
    const old = new Date(Date.now() - 11 * 60 * 1000);
    for (const key of ['read.implement', 'unread.implement', 'changed.implement']) {
      fs.writeFileSync(path.join(dir, `${key}.exit`), '0');
      const result = path.join(dir, `${key}.result.json`);
      fs.writeFileSync(result, '{}');
      fs.utimesSync(result, old, old);
    }
    const readout = () => {
      const r = run('--readout');
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.equal(readout(), 'G2 overdue_unacknowledged=3 總數=3');
    for (const key of ['read.implement', 'changed.implement']) {
      const ack = run('--expect', key, '--timeout', '0', '--ack');
      assert.equal(ack.status, 0, ack.stderr);
    }
    assert.equal(readout(), 'G2 overdue_unacknowledged=1 總數=3');
    const changed = path.join(dir, 'changed.implement.result.json');
    fs.writeFileSync(changed, '{"changed":true}');
    fs.utimesSync(changed, old, old);
    assert.equal(readout(), 'G2 overdue_unacknowledged=2 總數=3');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
