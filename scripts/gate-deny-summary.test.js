'use strict';
// node --test scripts/gate-deny-summary.test.js
require('./lib/test-tmp').isolateTmp('gds-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JS = path.join(__dirname, 'gate-deny-summary.js');
function run(log, args) {
  return spawnSync(process.execPath, [JS, ...args], { env: { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'gds-h-')), AUTOPILOT_GATE_DENY_LOG: log }, encoding: 'utf8' });
}

test('missing log prints 0 and exits 0', () => {
  const r = run(path.join(os.tmpdir(), 'gds-nonexistent', 'x.jsonl'), ['--gate', 'g', '--days', '7', '--json']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).denies, 0);
  assert.match(run(path.join(os.tmpdir(), 'gds-nonexistent', 'x.jsonl'), ['--gate', 'g', '--days', '7']).stdout, /0 denies/);
});

test('counts window, gate filter, ratio and by-rule', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gds-'));
  const f = path.join(d, 'gate-deny.jsonl');
  const now = Date.now();
  const row = (gate, rule, od, ageDays) => JSON.stringify({ ts: new Date(now - ageDays * 86400000).toISOString(), seat: 's', gate, rule, hit_sha: 'a'.repeat(16), operator_dir: od });
  fs.writeFileSync(f, [row('g', 'bashDecision', true, 1), row('g', 'bashDecision', false, 2), row('g', 'targetDecision', true, 3),
    row('g', 'bashDecision', true, 30), row('other', 'x', true, 1), 'not json'].join('\n') + '\n');
  const s = JSON.parse(run(f, ['--gate', 'g', '--days', '7', '--json']).stdout);
  assert.equal(s.denies, 3);
  assert.equal(s.operator_dir_true, 2);
  assert.deepEqual(s.by_rule, { bashDecision: 2, targetDecision: 1 });
  assert.equal(run(f, ['--gate']).status, 2);
});
