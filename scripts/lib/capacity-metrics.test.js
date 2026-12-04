'use strict';

// Inversion names (P1): removing the matching guard must turn that test red.
//   missing-productive-does-not-fill
//   non-integer-productive-does-not-fill
//   open-task-count-is-not-S_dispatchable
//   local-child-count-is-not-S_dispatchable

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMetrics, p90 } = require('./capacity-metrics');

const NOW = 1_700_000_000_000;
const POOL = 'pool-a';

function seat(extra) {
  return Object.assign({
    seat: '<seat>',
    startable: 2,
    productive: 0,
    subagents: 9,
    jobs: 8,
    idle_workers: 1,
    unbound: 0,
    capped: null,
    startable_tasks: [
      { task_id: 'T1', title: 'one', budget_capped: false },
      { task_id: 'T2', title: 'two', budget_capped: true },
    ],
    age_ms: 10,
    stale: false,
    no_productive: false,
  }, extra);
}

function task(id, extra) {
  return Object.assign({
    task_id: id,
    state: 'accepted',
    assignee: '<seat>',
    queue_ms: 1000,
    work_ms: 0,
    done_at_ms: null,
    observed_at: '2026-12-04T00:00:00Z',
    first_progress_at: null,
    last_progress_at: null,
    created_at: '2026-12-01T00:00:00Z',
    dispatchable: true,
    fan_in: 1,
    waiting_on: { kind: 'impl' },
  }, extra);
}

function quota(extra) {
  return Object.assign({
    kind: 'seat',
    harness: 'claude',
    pool: POOL,
    five_hour_pct: 10,
    seven_day_pct: 20,
    quota_written_at_ms: 5,
  }, extra);
}

function pack(over) {
  return Object.assign({
    floor: { couriers: [{ namespace: 'ns', courier: 'c', seats: [seat()] }] },
    tasks: [task('T1'), task('T2', { dispatchable: false, waiting_on: { kind: 'decision' }, queue_ms: 5000 })],
    quota: [quota()],
    pool: POOL,
    now: NOW,
  }, over);
}

test('couriers[].seats[] yields the five readings', () => {
  const r = computeMetrics(pack());
  assert.equal(r.ok, true);
  const row = r.seats[0];
  assert.equal(row.seat, '<seat>');
  assert.equal(row.S_dispatchable, 1);
  assert.equal(row.A_eff, 0);
  assert.equal(row.advice, 'fill');
  assert.equal(row.P_head.headroom, true);
  assert.equal(row.P_head.slots, 1);
  assert.equal(row.Q_age.impl, 1000);
  assert.equal(row.Q_age.decision, 5000);
  assert.equal(row.cross_check.subagents, 9);
  assert.equal(row.cross_check.jobs, 8);
});

test('missing-productive-does-not-fill', () => {
  const floor = pack().floor;
  delete floor.couriers[0].seats[0].productive;
  const r = computeMetrics(pack({ floor }));
  assert.equal(r.seats[0].A_eff, 'missing');
  assert.equal(r.seats[0].advice, 'none');
  assert.notEqual(r.seats[0].A_eff, r.seats[0].S_dispatchable);
});

test('non-integer-productive-does-not-fill', () => {
  const floor = pack().floor;
  floor.couriers[0].seats[0].productive = 1.5;
  const r = computeMetrics(pack({ floor }));
  assert.equal(r.seats[0].A_eff, 'missing');
  assert.equal(r.seats[0].advice, 'none');
});

test('open-task-count-is-not-S_dispatchable', () => {
  const open = ['T1', 'O2', 'O3', 'O4', 'O5'].map((id, i) => task(id, {
    state: 'accepted',
    dispatchable: id === 'T1',
  }));
  const r = computeMetrics(pack({ tasks: open }));
  assert.equal(r.seats[0].S_dispatchable, 1);
  const openCount = open.filter((row) => row.state !== 'done').length;
  assert.equal(openCount, 5);
  assert.notEqual(r.seats[0].S_dispatchable, openCount);
});

test('local-child-count-is-not-S_dispatchable', () => {
  const r = computeMetrics(pack());
  assert.equal(r.seats[0].S_dispatchable, 1);
  assert.notEqual(r.seats[0].S_dispatchable, r.seats[0].cross_check.subagents);
  assert.notEqual(r.seats[0].S_dispatchable, r.seats[0].cross_check.jobs);
});

test('missing dispatchable degrades S_dispatchable to null and does not fill', () => {
  const tasks = [task('T1')];
  delete tasks[0].dispatchable;
  const r = computeMetrics(pack({ tasks }));
  assert.equal(r.seats[0].S_dispatchable, null);
  assert.equal(r.seats[0].advice, 'none');
});

test('missing wait kind degrades Q_age to null and does not fill', () => {
  const tasks = [task('T1'), task('T2', { dispatchable: false })];
  delete tasks[0].waiting_on;
  delete tasks[0].wait_kind;
  const r = computeMetrics(pack({ tasks }));
  assert.equal(r.seats[0].Q_age, null);
  assert.equal(r.seats[0].advice, 'none');
});

test('missing fan_in does not fill', () => {
  const tasks = [task('T1'), task('T2', { dispatchable: false, waiting_on: { kind: 'decision' } })];
  delete tasks[0].fan_in;
  const r = computeMetrics(pack({ tasks }));
  assert.equal(r.seats[0].S_dispatchable, 1);
  assert.equal(r.seats[0].advice, 'none');
});

test('created_at null stays out of F_net and Q_age', () => {
  const tasks = [
    task('T1', { created_at: null, queue_ms: 99999, done_at_ms: NOW - 1000, first_progress_at: NOW - 1000 }),
    task('KEEP', {
      assignee: '<seat>',
      dispatchable: false,
      waiting_on: { kind: 'review' },
      queue_ms: 40,
      done_at_ms: NOW - 1000,
      first_progress_at: null,
      created_at: '2026-12-01T00:00:00Z',
    }),
  ];
  const floor = pack().floor;
  floor.couriers[0].seats[0].startable_tasks = [
    { task_id: 'T1', title: 'one', budget_capped: false },
    { task_id: 'KEEP', title: 'keep', budget_capped: false },
  ];
  const r = computeMetrics(pack({ floor, tasks }));
  assert.equal(r.seats[0].F_net, 1);
  assert.equal(r.seats[0].Q_age.review, 40);
  assert.equal(r.seats[0].Q_age.impl, null);
});

test('quota at or above 85 has no headroom', () => {
  const r = computeMetrics(pack({ quota: [quota({ five_hour_pct: 85 })] }));
  assert.equal(r.seats[0].P_head.headroom, false);
  assert.equal(r.seats[0].advice, 'none');
});

test('stale seat is not a fill', () => {
  const floor = pack().floor;
  floor.couriers[0].seats[0].stale = true;
  const r = computeMetrics(pack({ floor }));
  assert.equal(r.seats[0].advice, 'none');
  assert.equal(r.seats[0].skipped, 'stale');
});

test('floor without couriers is read_failed', () => {
  const r = computeMetrics(pack({ floor: { seats: [] } }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'read_failed');
});

test('p90 uses nearest rank rounded up', () => {
  assert.equal(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9);
  assert.equal(p90([]), null);
});

test('F_net is null when an eligible task row omits done_at_ms or first_progress_at', () => {
  const rowA = task('KEEP', { assignee: '<seat>', created_at: '2026-12-01T00:00:00Z', first_progress_at: null });
  delete rowA.done_at_ms;
  const rowB = task('KEEP2', { assignee: '<seat>', created_at: '2026-12-01T00:00:00Z', done_at_ms: null });
  delete rowB.first_progress_at;
  for (const row of [rowA, rowB]) {
    const r = computeMetrics(pack({ tasks: [row] }));
    assert.equal(r.seats[0].F_net, null);
  }
});

test('F_net is null when a flow timestamp is a non-null non-integer', () => {
  const row = task('KEEP', { assignee: '<seat>', created_at: '2026-12-01T00:00:00Z', done_at_ms: 'bad', first_progress_at: null });
  const r = computeMetrics(pack({ tasks: [row] }));
  assert.equal(r.seats[0].F_net, null);
});

test('Q_age kind degrades to null when one eligible task of that kind lacks queue_ms', () => {
  const a = task('A', { dispatchable: false, waiting_on: { kind: 'review' }, queue_ms: 5000, created_at: '2026-12-01T00:00:00Z' });
  const b = task('B', { dispatchable: false, waiting_on: { kind: 'review' }, created_at: '2026-12-01T00:00:00Z' });
  delete b.queue_ms;
  const floor = pack().floor;
  floor.couriers[0].seats[0].startable_tasks = [
    { task_id: 'A', title: 'a', budget_capped: false },
    { task_id: 'B', title: 'b', budget_capped: false },
  ];
  const r = computeMetrics(pack({ floor, tasks: [a, b] }));
  assert.equal(r.seats[0].Q_age.review, null);
});
