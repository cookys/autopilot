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
function run(d, head = HEAD, task = TASK, extra = []) {
  return spawnSync('node', [GUARD, '--runs-dir', d, '--fleet-task', task, '--head', head, '--self-pid', String(process.pid), '--self-run-id', 'self', ...extra], { encoding: 'utf8' });
}
const base = { role: 'reviewer', fleet_task: TASK, head: HEAD, run_id: 'other', pid: 999999, runner: 'agy', model: 'agy-default' };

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

// ticket-run dispatches from a clone whose checkout is still on the base, so the
// manifest's `head` is the caller's HEAD and only `read_sha` names the reviewed commit.
test('read_sha decides over the caller HEAD in head => same commit refuses, caller HEAD allows', () => {
  const callerHead = 'b6ddd5743eae1d70c3c1c674b9223e52b415feae';
  const d = dirWith([{ ...base, head: callerHead, read_sha: HEAD, ended_epoch: 1798618213, final_status: 'reviewed' }]);
  const who = ['--runner', 'agy', '--model', 'agy-default'];
  const r = run(d, HEAD, TASK, who);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /already_reviewed/);
  assert.equal(run(d, callerHead, TASK, who).status, 0);
});

test('other task same head => allow', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed' }]);
  assert.equal(run(d, HEAD, '01MB2836SB2DA7K4PZH9HFE3HG').status, 0);
});

test('different house reviewed same head => allow (second-house evidence)', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);
  assert.equal(run(d, HEAD, TASK, ['--runner', 'codex', '--model', 'gpt-6.1-terra']).status, 0);
});

test('same house reviewed same head => refuse', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);
  const r = run(d, HEAD, TASK, ['--runner', 'agy', '--model', 'agy-default']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /already_reviewed/);
});

test('prior manifest missing runner field => refuse (unknown house treated as same)', () => {
  const { runner: _drop, ...noRunner } = base;
  const d = dirWith([{ ...noRunner, ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);
  const r = run(d, HEAD, TASK, ['--runner', 'agy', '--model', 'agy-default']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /already_reviewed/);
});

const reviewedBy = (runner, model) => dirWith([{ ...base, runner, model, ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);

test('same house, other model version => refuse', () => {
  for (const [runner, was, now] of [['codex', 'gpt-6.1-terra', 'gpt-6.1'], ['agy', 'gemini-4-neon-high', 'gemini-4-pro'], ['agy', 'agy-default', 'agy-other']]) {
    const r = run(reviewedBy(runner, was), HEAD, TASK, ['--runner', runner, '--model', now]);
    assert.equal(r.status, 3, `${was} -> ${now}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /already_reviewed/);
  }
});

test('same family through another runner => refuse', () => {
  assert.equal(run(reviewedBy('codex', 'gpt-6.1-terra'), HEAD, TASK, ['--runner', 'cc-shim', '--model', 'gpt-6.1']).status, 3);
});

test('one runner, two families => allow', () => {
  assert.equal(run(reviewedBy('local', 'glimmer-1.5'), HEAD, TASK, ['--runner', 'local', '--model', 'qwen3.6-27b']).status, 0);
});

test('different runner same model => allow', () => {
  const d = dirWith([{ ...base, ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);
  assert.equal(run(d, HEAD, TASK, ['--runner', 'codex', '--model', 'agy-default']).status, 0);
});

test('prior manifest empty-string runner => refuse (unknown house treated as same)', () => {
  const d = dirWith([{ ...base, runner: '', ended_epoch: 1798593198, final_status: 'reviewed', verdict: 'SHIP-AS-IS' }]);
  const r = run(d, HEAD, TASK, ['--runner', 'agy', '--model', 'agy-default']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /already_reviewed/);
});

test('no runs dir / no task => allow', () => {
  assert.equal(run(path.join(os.tmpdir(), 'does-not-exist-review-guard')).status, 0);
  const r = spawnSync('node', [GUARD, '--runs-dir', os.tmpdir()], { encoding: 'utf8' });
  assert.equal(r.status, 0);
});

// Concurrent-dispatch protocol (dispatch-review.sh holds an flock on
// .review-inflight-<task>-<head>.lock across the guard scan AND the first
// manifest write): two contenders racing the same task+head must serialize,
// so the second scans after the first wrote its in-flight manifest and is
// refused. Without the lock both scans pass before either writes.
test('concurrent contenders for same task+head: exactly one passes', async () => {
  const { spawn } = require('node:child_process');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'review-guard-race-'));
  const lock = path.join(d, '.review-inflight.lock');
  const contender = (rid) => new Promise((resolve) => {
    const script = `
      exec 9>"$1"; flock -x 9
      node "$2" --runs-dir "$3" --fleet-task "$4" --head "$5" --self-pid $$ --self-run-id "$6"
      rc=$?
      if [ "$rc" -eq 0 ]; then
        printf '{"role":"reviewer","fleet_task":"%s","head":"%s","run_id":"%s","pid":%s,"ended_epoch":null}' "$4" "$5" "$6" "$$" > "$3/review-$6.manifest.json"
        # Release the lock first (like dispatch-review.sh after the first
        # manifest write), then keep the pid alive like a real reviewer.
        exec 9>&-
        sleep 3
      fi
      exit $rc`;
    const child = spawn('bash', ['-c', script, 'bash', lock, GUARD, d, TASK, HEAD, rid]);
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ rid, code, out }));
  });
  const results = await Promise.all([contender('race-a'), contender('race-b')]);
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 3], JSON.stringify(results));
  const manifests = fs.readdirSync(d).filter((f) => f.endsWith('.manifest.json'));
  assert.equal(manifests.length, 1, 'exactly one first manifest written');
});
