'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'pm-tracker.js');
const NOW = Date.parse('2026-12-11T12:00:00Z');
const PM = 'ns/courier/pm--claude';

function task(over) {
  return {
    task_id: 'T0',
    state: 'running',
    requester_addr: PM,
    assignee_addr: 'ns/courier/worker--claude',
    origin: 'operator_msg:1',
    priority: 'P2',
    waiting_on: '',
    last_progress_at: new Date(NOW - 3600000).toISOString(),
    comments: [{ at: new Date(NOW - 60000).toISOString(), text: 'note' }],
    ...over,
  };
}

function writeFleet(dir, tasks) {
  const file = path.join(dir, 'tasks.json');
  fs.writeFileSync(file, JSON.stringify(tasks));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "tasks" ]; then cat "${file}"; exit 0; fi
echo "unexpected $*" >&2
exit 2
`, { mode: 0o755 });
  return bin;
}

function run(dir, bin, args) {
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [SCRIPT, '--now', '2026-12-11T12:00:00Z', ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env: { PATH: process.env.PATH, HOME: home, FLEET_BIN: bin, TMPDIR: dir },
  });
}

test('600-task stdout does not ENOBUFS, a 6h P0 is over and first, comments and snooze are not progress', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-tracker-'));
  const pad = 'x'.repeat(4000);
  const tasks = [];
  for (let i = 0; i < 600; i++) {
    tasks.push(task({
      task_id: `NOISE${String(i).padStart(4, '0')}`,
      requester_addr: 'ns/courier/other--claude',
      origin: 'operator_msg:9',
      priority: 'P2',
      comment_pad: pad,
    }));
  }
  tasks.push(task({
    task_id: 'P0STALE',
    priority: 'P0',
    origin: 'dispatch',
    state: 'running',
    stage: 'impl',
    waiting_on: null,
    last_progress_at: new Date(NOW - 6 * 3600000).toISOString(),
    comments: [{ at: new Date(NOW - 5 * 60000).toISOString(), text: 'still looking' }],
    snoozed_until: new Date(NOW + 3600000).toISOString(),
    extended_at: new Date(NOW - 60000).toISOString(),
    updated_at: new Date(NOW - 60000).toISOString(),
    next_evidence_due: '2026-12-11T18:00:00Z',
    hard_deadline: '2026-12-12T00:00:00Z',
  }));
  tasks.push(task({
    task_id: 'REPORTED',
    state: 'result_reported',
    priority: 'P2',
    origin: 'operator_msg:2',
    last_progress_at: new Date(NOW - 30 * 60000).toISOString(),
    result_reported_at: new Date(NOW - 30 * 60000).toISOString(),
    waiting_on: 'person:ns/courier/pm--claude',
  }));
  tasks.push(task({
    task_id: 'FRESHOP',
    state: 'running',
    priority: 'P2',
    origin: 'operator',
    last_progress_at: new Date(NOW - 60 * 60000).toISOString(),
    waiting_on: 'task:01M9DDEMGR0000000000000001',
  }));
  tasks.push(task({
    task_id: 'CLOSED',
    state: 'done',
    priority: 'P0',
    origin: 'operator',
    last_progress_at: new Date(NOW - 48 * 3600000).toISOString(),
  }));
  const bin = writeFleet(dir, tasks);
  const r = run(dir, bin, []);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('unavailable'), r.stdout.slice(0, 200));
  const lines = r.stdout.trim().split('\n');
  assert.match(lines[0], /^PM-TRACKER total=3 over=1 awaiting_accept=1 as_of=2026-12-11T12:00:00.000Z$/);
  assert.ok(lines[1].startsWith('P0STALE\tworker--claude\trunning/impl\t未寫\t6h0m\tnext_evidence_due 2026-12-11T18:00:00Z'));
  assert.ok(lines[2].startsWith('REPORTED\t'));
  assert.ok(lines[3].startsWith('FRESHOP\t'));
  const limited = run(dir, bin, ['--limit', '1']);
  const lim = limited.stdout.trim().split('\n');
  assert.match(lim[0], /total=3 over=1 awaiting_accept=1/);
  assert.strictEqual(lim.length, 2);
  const js = run(dir, bin, ['--json']);
  const arr = JSON.parse(js.stdout);
  assert.strictEqual(arr[0].id, 'P0STALE');
  assert.strictEqual(arr[0].over, true);
  assert.strictEqual(arr[1].id, 'REPORTED');
  assert.strictEqual(arr[1].awaiting_accept, true);
  assert.strictEqual(arr[1].over, false);
});

test('unreadable fleet prints unavailable and does not claim 0 tasks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-tracker-miss-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, '#!/bin/sh\necho "courier socket missing" >&2\nexit 4\n', { mode: 0o755 });
  const r = run(dir, bin, []);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^PM-TRACKER unavailable reason=courier socket missing\n$/);
  assert.ok(!/total=0/.test(r.stdout));
  const missing = run(dir, path.join(dir, 'no-such-fleet'), []);
  assert.strictEqual(missing.status, 0);
  assert.match(missing.stdout, /^PM-TRACKER unavailable reason=/);
  assert.ok(!/total=0/.test(missing.stdout));
});
