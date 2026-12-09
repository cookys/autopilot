'use strict';
// scripts/operator-asks-page.test.js — operator asks tracker page. Run: node --test scripts/operator-asks-page.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const page = require('./operator-asks-page.js');

const NOW = Date.parse('2026-12-10T00:00:00Z');
const h = (n) => new Date(NOW - n * 3600000).toISOString();
const T = (id, o) => ({
  task_id: id, title: `操作員:${id}`, state: 'done', assignee_addr: 'cookys/h/lane--claude', progress: '', comments: [], stage: null,
  created_at: h(30), last_progress_at: h(5), done_at_ms: NOW - 5 * 3600000, ...o,
});
const OP = (id, quote) => ({ task_id: id, origin_quote: quote, state: 'x' });
const live = 'Used: e2e live 讀回 200 ok';
const stageDone = { stage: 'shipped', used: 'e2e' };

const tasks = [
  T('NODO', { progress: `結論：現階段不做。因為它解容量不解速度。\n${live}`, stage: stageDone }),
  T('CANCEL', { state: 'cancelled', progress: '' }),
  T('DECLINED', { state: 'declined', state_note: '不在範圍' }),
  T('MERGED', { progress: `已併入別單處理。\n${live}`, stage: stageDone }),
  T('SCOPE', { progress: `本輪只做讀取端，寫入端留後。\n${live}`, stage: stageDone }),
  T('NOUSED', { progress: 'done 了\nUsed: n/a 純文件', stage: { stage: 'review', used: null } }),
  T('STALE', { state: 'running', progress: 'working', last_progress_at: h(40), done_at_ms: null }),
  T('FRESH', { state: 'running', progress: 'working', last_progress_at: h(2), done_at_ms: null }),
  T('DONEOK', { progress: `做完。\n${live}`, stage: stageDone }),
  T('OLD', { state: 'cancelled', created_at: h(24 * 20), last_progress_at: h(24 * 19), done_at_ms: NOW - 24 * 19 * 3600000 }),
  T('NOTOP', { state: 'cancelled' }),
];
const origin = ['NODO', 'CANCEL', 'DECLINED', 'MERGED', 'SCOPE', 'NOUSED', 'STALE', 'FRESH', 'DONEOK', 'OLD'].map((i) => OP(i, `原話 ${i} ${'長'.repeat(60)}`));
const model = (o = {}, opts) => page.build({ tasks, originList: origin, askRows: [], annotations: {}, now: NOW, ...o }, opts);
const ids = (rows) => rows.map((r) => r.task).sort();

test('section 1 lists no-do, cancelled, declined, merged, scope cut, accepted-without-used', () => {
  const m = model();
  assert.deepEqual(ids(m.changed), ['CANCEL', 'DECLINED', 'MERGED', 'NODO', 'NOUSED', 'SCOPE']);
  const nodo = m.changed.find((r) => r.task === 'NODO');
  assert.match(nodo.verdict, /不做/);
  assert.match(nodo.reason, /解容量不解速度/);
  assert.ok(Array.from(nodo.quote).length <= 41, 'quote cut to 40 chars + ellipsis');
});

test('non-operator tasks and tasks older than 7 days stay out of section 1', () => {
  const m = model();
  assert.ok(!ids(m.changed).includes('NOTOP'));
  assert.ok(!ids(m.changed).includes('OLD'));
});

test('section 2: seat, last evidence, >24h flagged; section 3 only with a reading', () => {
  const m = model();
  const stale = m.running.find((r) => r.task === 'STALE');
  const fresh = m.running.find((r) => r.task === 'FRESH');
  assert.equal(stale.stale, true);
  assert.equal(fresh.stale, false);
  assert.equal(stale.seat, 'h/lane--claude');
  assert.deepEqual(ids(m.done), ['DONEOK', 'MERGED', 'NODO', 'SCOPE']);
  // done without reading is NOT done: it stays in section 2
  const nu = m.running.find((r) => r.task === 'NOUSED');
  assert.ok(nu && /無上線讀數/.test(nu.why));
  assert.ok(!ids(m.done).includes('NOUSED'));
});

test('empty direction_changed has no items; annotation rides on the item; ids are stable across two runs', () => {
  const args = { tasks: [T('DONEOK', { progress: `ok\n${live}`, stage: stageDone })], originList: [OP('DONEOK', '做 X')], askRows: [], annotations: { DONEOK: 'PM 說明 Z' }, now: NOW };
  const m = page.build(args);
  assert.equal(m.changed.length, 0);
  assert.equal(m.items.length, 1);
  assert.equal(m.items[0].category, 'done');
  assert.equal(m.items[0].id, 'op:DONEOK');
  assert.equal(m.items[0].detail.note, 'PM 說明 Z');
  assert.deepEqual(page.build(args).items.map((i) => i.id), m.items.map((i) => i.id));
  const full = model();
  assert.deepEqual(model().items.map((i) => i.id), full.items.map((i) => i.id));
  assert.equal(new Set(full.items.map((i) => i.id)).size, full.items.length);
  assert.equal(full.items.find((i) => i.id === 'op:NODO').category, 'direction_changed');
  assert.equal(full.items.find((i) => i.id === 'op:STALE').category, 'in_flight');
});

test('ledger: progress disposition links a task, ask supersede is a section-1 row', () => {
  const rows = [
    { schema: 'autopilot.askpm/1', kind: 'ask', ask_id: 'a-11111111', at: h(10), text: '操作員原話一' },
    { schema: 'autopilot.askpm/1', kind: 'ask', ask_id: 'a-22222222', at: h(9), text: '操作員原話二' },
    { schema: 'autopilot.askpm/1', kind: 'disposition', ask_id: 'a-11111111', action: 'progress', task: 'LINKED', at: h(8) },
    { schema: 'autopilot.askpm/1', kind: 'disposition', ask_id: 'a-11111111', action: 'supersede', superseded_by: 'a-22222222', at: h(1) },
  ];
  const m = page.build({ tasks: [T('LINKED', { state: 'running', done_at_ms: null })], originList: [], askRows: page.parseAskRows(rows.map((r) => JSON.stringify(r)).join('\n')), annotations: {}, now: NOW });
  assert.equal(m.running[0].quote, '操作員原話一');
  assert.equal(m.changed[0].ask, 'a-11111111');
});

// Negative control: removing any single keyword must turn its fixture red (the verdict disappears).
for (const [kw, text] of [['不做', '現階段不做'], ['暫緩', '先暫緩'], ['延後', '延後到下週'], ['不採用', '不採用此方案'], ['併入', '已併入別單'], ['supersede', 'supersede by X']]) {
  test(`negative control: keyword "${kw}" is load-bearing`, () => {
    const t = T('K', { progress: `結論：${text}。\n${live}`, stage: stageDone });
    const args = { tasks: [t], originList: [OP('K', 'q')], askRows: [], annotations: {}, now: NOW };
    assert.equal(page.build(args).changed.length, 1, `with ${kw}`);
    const without = page.KEYWORDS.filter((k) => k !== kw);
    assert.equal(page.build(args, { keywords: without }).changed.length, 0, `without ${kw} must go silent`);
  });
}

test('negative control: scope-cut phrases are load-bearing', () => {
  const t = T('S', { progress: `只做讀取端。\n${live}`, stage: stageDone });
  const args = { tasks: [t], originList: [OP('S', 'q')], askRows: [], annotations: {}, now: NOW };
  assert.equal(page.build(args).changed.length, 1);
  assert.equal(page.build(args, { scopeCut: [] }).changed.length, 0);
});

test('CLI: files in, summary + json (<=10 lines) + json out, sandbox HOME', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opasks-'));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(tasks));
  fs.writeFileSync(path.join(dir, 'origin.json'), JSON.stringify(origin));
  fs.writeFileSync(path.join(dir, 'ann.json'), JSON.stringify({ NODO: '已回覆操作員' }));
  const run = (extra) => spawnSync('node', [path.join(__dirname, 'operator-asks-page.js'), '--tasks-json', path.join(dir, 'tasks.json'), '--origin-json', path.join(dir, 'origin.json'), '--annotations', path.join(dir, 'ann.json'), '--now', new Date(NOW).toISOString(), ...extra], { encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: dir, XDG_STATE_HOME: path.join(dir, 'st'), AUTOPILOT_STATE_DIR: path.join(dir, 'st') } });
  const r = run(['--json', path.join(dir, 'p.json')]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trim().split('\n').length <= 10);
  const out = JSON.parse(fs.readFileSync(path.join(dir, 'p.json'), 'utf8'));
  assert.equal(out.schema, 'autopilot.operator-asks/1');
  assert.ok(out.generated_at);
  assert.match(out.items.find((i) => i.id === 'op:NODO').detail.note, /已回覆操作員/);
  for (const i of out.items) { assert.ok(['direction_changed', 'in_flight', 'done'].includes(i.category)); assert.ok(Array.isArray(i.related_tasks)); }
  const j = JSON.parse(run(['--json']).stdout);
  assert.equal(j.counts.changed, 6);
  assert.deepEqual(j.items.map((i) => i.id), out.items.map((i) => i.id));
  assert.equal(run(['--html', 'x']).status, 2);
  assert.equal(run(['--bogus']).status, 2);
});
