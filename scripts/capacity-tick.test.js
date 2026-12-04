'use strict';

// Inversion names (P1): removing the matching guard must turn that test red.
//   read-failed-floor-writes-nothing
//   read-failed-tasks-writes-nothing
//   read-failed-quota-writes-nothing
//   default-advise-issues-no-fleet-write

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTick } = require('./capacity-tick');

const NOW = 1_700_000_000_000;

function fixture() {
  return {
    floor: {
      couriers: [{
        namespace: 'ns',
        courier: 'c',
        seats: [{
          seat: '<seat>',
          productive: 0,
          subagents: 4,
          jobs: 3,
          stale: false,
          capped: null,
          startable_tasks: [{ task_id: 'T1', title: 'one', budget_capped: false }],
        }],
      }],
    },
    tasks: [{
      task_id: 'T1',
      state: 'accepted',
      assignee: '<seat>',
      queue_ms: 10,
      created_at: '2026-12-01T00:00:00Z',
      dispatchable: true,
      fan_in: 2,
      waiting_on: { kind: 'impl' },
      done_at_ms: null,
      first_progress_at: null,
    }],
    quota: [{
      kind: 'seat',
      harness: 'claude',
      pool: 'pool-a',
      five_hour_pct: 10,
      seven_day_pct: 20,
      quota_written_at_ms: 1,
    }],
  };
}

function harness(over) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-tick-'));
  const reportPath = path.join(dir, 'advice.json');
  const data = fixture();
  const writes = [];
  const fleetWrites = [];
  let lines = '';
  const readers = {
    readFloor: () => ({ ok: true, json: data.floor }),
    readTasks: () => ({ ok: true, json: data.tasks }),
    readQuota: () => ({ ok: true, json: data.quota }),
  };
  const opts = Object.assign({
    env: { AUTOPILOT_CAPACITY_MODE: 'advise', HOME: dir },
    reportPath,
    pool: 'pool-a',
    now: NOW,
    readers,
    stderr: (line) => { lines += line; },
    writeReport: (file, doc) => {
      writes.push(file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(doc)}\n`);
    },
    execWrite: (argv) => { fleetWrites.push(argv); },
  }, over);
  return { opts, reportPath, dir, writes, fleetWrites, lines: () => lines, data };
}

test('default-advise-issues-no-fleet-write', () => {
  const h = harness();
  const result = runTick(h.opts);
  assert.equal(result.code, 0);
  assert.equal(result.wrote, true);
  assert.equal(h.fleetWrites.length, 0);
  const doc = JSON.parse(fs.readFileSync(h.reportPath, 'utf8'));
  assert.equal(doc.schema, 'autopilot.capacity-advice/1');
  assert.equal(doc.mode, 'advise');
  assert.equal(doc.observed_at, NOW);
  assert.equal(doc.seats[0].advice, 'fill');
  assert.equal(doc.seats[0].S_dispatchable, 1);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('absent mode is advise and writes the report', () => {
  const h = harness({ env: { HOME: os.tmpdir() } });
  const result = runTick(h.opts);
  assert.equal(result.wrote, true);
  const doc = JSON.parse(fs.readFileSync(h.reportPath, 'utf8'));
  assert.equal(doc.mode, 'advise');
  assert.equal(doc.mode_note, undefined);
  assert.equal(h.fleetWrites.length, 0);
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('act and any other value stay advise and are noted', () => {
  for (const raw of ['act', 'off', 'ACT', 'sometimes']) {
    const h = harness({ env: { AUTOPILOT_CAPACITY_MODE: raw, HOME: os.tmpdir() } });
    runTick(h.opts);
    const doc = JSON.parse(fs.readFileSync(h.reportPath, 'utf8'));
    assert.equal(doc.mode, 'advise');
    assert.equal(doc.mode_note, `${raw} treated as advise`);
    assert.equal(h.fleetWrites.length, 0);
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

function failedRead(which) {
  const h = harness();
  h.opts.readers[which] = () => ({ ok: false });
  const result = runTick(h.opts);
  assert.equal(result.action, 'read_failed');
  assert.equal(result.wrote, false);
  assert.equal(h.writes.length, 0);
  assert.equal(fs.existsSync(h.reportPath), false);
  assert.equal(h.lines(), 'capacity: read_failed\n');
  assert.equal(h.fleetWrites.length, 0);
  fs.rmSync(h.dir, { recursive: true, force: true });
}

test('read-failed-floor-writes-nothing', () => { failedRead('readFloor'); });
test('read-failed-tasks-writes-nothing', () => { failedRead('readTasks'); });
test('read-failed-quota-writes-nothing', () => { failedRead('readQuota'); });

test('floor without couriers writes nothing', () => {
  const h = harness();
  h.opts.readers.readFloor = () => ({ ok: true, json: {} });
  const result = runTick(h.opts);
  assert.equal(result.action, 'read_failed');
  assert.equal(h.writes.length, 0);
  assert.equal(h.lines(), 'capacity: read_failed\n');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('a report younger than 120s skips without a write', () => {
  const h = harness();
  fs.writeFileSync(h.reportPath, JSON.stringify({ observed_at: NOW - 119000 }));
  h.writes.length = 0;
  const result = runTick(h.opts);
  assert.equal(result.action, 'skip_interval');
  assert.equal(h.writes.length, 0);
  assert.equal(h.lines(), 'capacity: skip_interval\n');
  fs.rmSync(h.dir, { recursive: true, force: true });
});

test('missing productive on the tick path does not record a fill', () => {
  const h = harness();
  delete h.data.floor.couriers[0].seats[0].productive;
  runTick(h.opts);
  const doc = JSON.parse(fs.readFileSync(h.reportPath, 'utf8'));
  assert.equal(doc.seats[0].A_eff, 'missing');
  assert.equal(doc.seats[0].advice, 'none');
  assert.equal(h.fleetWrites.length, 0);
  fs.rmSync(h.dir, { recursive: true, force: true });
});
