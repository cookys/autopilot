'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('./lib/g6-fleet-fields.js');
const { main, checkFields } = require('./g6-fleet-probe.js');

function fakeFleet(dir, show, tasks) {
  fs.writeFileSync(path.join(dir, 'show.json'), JSON.stringify(show));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(tasks));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh\ncase "$1" in tasks) cat "${dir}/tasks.json";; task) cat "${dir}/show.json";; *) exit 3;; esac\n`, { mode: 0o755 });
  return bin;
}
function run(show, tasks, argv = ['--probe-fields']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g6probe-'));
  const bin = fakeFleet(dir, show, tasks);
  const out = [];
  const err = [];
  const code = main(argv, { PATH: process.env.PATH, FLEET_BIN: bin }, (s) => out.push(s), (s) => err.push(s));
  fs.rmSync(dir, { recursive: true, force: true });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const A = F.fakeId(1);
const good = F.showFixture({ task_id: A, done_when_items: [F.doneWhenItem('x', 'sha'), F.doneWhenItem('y')], done_when: { total: 2, checked: 0 } });
const rows = [F.tasksRow(A, 'running'), F.tasksRow(F.fakeId(2), 'waiting', A)];

test('fixture ids are valid 26-char ids', () => {
  assert.match(F.fakeId(1), /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.notEqual(F.fakeId(1), F.fakeId(2));
});

test('probe passes on fixtures built from the confirmed fields (control: green)', () => {
  const r = run(good, rows);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /探針：欄位吻合/);
  assert.match(r.out, /有 evidence ref=1/);
});

test('negative: done_when.total > 0 but no done_when_items is a mismatch', () => {
  const bad = { ...good };
  delete bad.done_when_items;
  const r = run(bad, rows);
  assert.equal(r.code, 1);
  assert.match(r.err, /done_when_items 不是陣列/);
});

test('real shape: a task with no checklist omits done_when_items, cancel_* and result and still passes', () => {
  const bare = F.showFixture({ task_id: A });
  for (const k of Object.keys(F.SHOW_CONDITIONAL)) delete bare[k];
  const r = run(bare, rows);
  assert.equal(r.code, 0, r.err);
});

test('negative: an item that uses `ref` instead of `evidence` is flagged', () => {
  const r = run({ ...good, done_when_items: [{ text: 'x', ref: 'sha' }] }, rows);
  assert.equal(r.code, 1);
  assert.match(r.err, /ref 欄位/);
});

test('negative: tasks rows lacking parent_task_id and an unregistered state are flagged', () => {
  const r = run(good, [{ task_id: A, state: 'bogus_state' }]);
  assert.equal(r.code, 1);
  assert.match(r.err, /缺欄位 parent_task_id/);
  assert.match(r.err, /bogus_state/);
});

test('fleet failure exits 2; no flag prints usage', () => {
  const out = [];
  const err = [];
  assert.equal(main(['--probe-fields'], { PATH: process.env.PATH, FLEET_BIN: '/nonexistent/fleet' }, (s) => out.push(s), (s) => err.push(s)), 2);
  assert.equal(main([], {}, () => {}, (s) => err.push(s)), 2);
});

test('--fixtures prints parseable fixtures; hasRef rejects blank evidence', () => {
  const out = [];
  assert.equal(main(['--fixtures'], {}, (s) => out.push(s), () => {}), 0);
  const j = JSON.parse(out.join('\n'));
  assert.equal(j.show.done_when_items.length, 2);
  assert.equal(F.hasRef({ text: 'a', evidence: '  ' }), false);
  assert.equal(F.hasRef({ text: 'a' }), false);
  assert.equal(F.hasRef({ text: 'a', evidence: 'abc' }), true);
  assert.deepEqual(checkFields(good, rows).problems, []);
});
