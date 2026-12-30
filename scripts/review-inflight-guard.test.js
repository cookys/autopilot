'use strict';
// review-inflight-guard: same task+head in flight (live pid) or already
// reviewed => refuse (exit 3); dead pid, no_verdict, new head, other task
// => allow (exit 0). Negative control first: the in-flight case must be red
// (exit 3) before any allow case is meaningful.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GUARD = path.join(__dirname, 'lib', 'review-inflight-guard.js');
const TASK = '01MAKR2MQWD241R4T6S3KGD50Q';
const HEAD = 'b5718a2a37839cb776038dd6964a29e52a04d29d';

function dirWith(rows) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'review-guard-'));
  rows.forEach((r, i) => fs.writeFileSync(path.join(d, `review-${i}.manifest.json`), JSON.stringify(r)));
  return d;
}
function run(d, head = HEAD, task = TASK) {
  return spawnSync('node', [GUARD, '--runs-dir', d, '--fleet-task', task, '--head', head, '--self-pid', String(process.pid), '--self-run-id', 'self'], { encoding: 'utf8' });
}
const base = { role: 'reviewer', fleet_task: TASK, head: HEAD, run_id: 'other', pid: 999999 };

test('negative control: same task+head, live pid, ended_epoch null => refuse', () => {
  const child = require('node:child_process').spawn('sleep', ['30']);
  try {
    const d2 = dirWith([{ ...base, pid: child.pid, ended_epoch: null }]);
    const r = run(d2);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /already_in_flight/);
  } finally { child.kill(); }
});

test('in-flight but pid dead => allow (stale manifest)', () => {
  const d = dirWith([{ ...base, pid: 999999, ended_epoch: null }]);
  assert.equal(run(d).status, 0);
});

test('already reviewed same head => refuse', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);
  const r = run(d);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /already_reviewed/);
});

test('no_verdict same head => allow (re-reviewable)', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798589283, final_status: 'no_verdict' }]);
  assert.equal(run(d).status, 0);
});

test('new head after fix => allow', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed' }]);
  assert.equal(run(d, 'da61fa059ec7ba49399b8fec7d2c98d2c21649fd').status, 0);
});

test('other task same head => allow', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed' }]);
  assert.equal(run(d, HEAD, '01MB2836SB2DA7K4PZH9HFE3HG').status, 0);
});

test('no runs dir / no task => allow', () => {
  assert.equal(run(path.join(os.tmpdir(), 'does-not-exist-review-guard')).status, 0);
  const r = spawnSync('node', [GUARD, '--runs-dir', os.tmpdir()], { encoding: 'utf8' });
  assert.equal(r.status, 0);
});
