'use strict';
// scripts/operator-asks-page.test.js — operator asks tracker page. Run: node --test scripts/operator-asks-page.test.js
require('./lib/test-tmp').isolateTmp('oap-');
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

test('gap 1: ask ledger fallback lookup reports actual path read, and lists every tried path when missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opasks-gap1-'));
  try {
    const tasksFile = path.join(dir, 'tasks.json');
    const originFile = path.join(dir, 'origin.json');
    fs.writeFileSync(tasksFile, JSON.stringify([T('DONEOK', { progress: `做完。\n${live}`, stage: stageDone })]));
    fs.writeFileSync(originFile, JSON.stringify([OP('DONEOK', '做 X')]));
    const baseEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      AUTOPILOT_STATE_DIR: path.join(dir, 'empty-state'),
      XDG_STATE_HOME: path.join(dir, 'empty-xdg'),
    };
    const runCli = (extra, envOver = {}) => spawnSync(
      'node',
      [path.join(__dirname, 'operator-asks-page.js'), '--tasks-json', tasksFile, '--origin-json', originFile, '--now', new Date(NOW).toISOString(), ...extra],
      { encoding: 'utf8', timeout: 60000, env: { ...baseEnv, ...envOver } },
    );

    // Case A: none of the candidate paths exist -> summary line 1 must list every tried path, not bare "未讀到".
    const miss = runCli([]);
    assert.equal(miss.status, 0, miss.stderr);
    const missLine1 = miss.stdout.split('\n')[0];
    const expectedState = path.join(dir, 'empty-state', 'askpm.jsonl');
    const expectedXdg = path.join(dir, 'empty-xdg', 'autopilot', 'askpm.jsonl');
    const expectedDefault = path.join(dir, '.local', 'state', 'autopilot', 'askpm.jsonl');
    const expectedLegacy = path.join(dir, '.autopilot', 'askpm.jsonl');
    assert.match(missLine1, /未讀到/);
    assert.ok(missLine1.includes(expectedState), `missing AUTOPILOT_STATE_DIR path in: ${missLine1}`);
    assert.ok(missLine1.includes(expectedXdg), `missing XDG_STATE_HOME path in: ${missLine1}`);
    assert.ok(missLine1.includes(expectedDefault), `missing default ~/.local/state path in: ${missLine1}`);
    assert.ok(missLine1.includes(expectedLegacy), `missing ~/.autopilot path in: ${missLine1}`);

    const missJson = JSON.parse(runCli(['--json']).stdout);
    assert.equal(missJson.ledger_read, false);
    assert.equal(missJson.ledger_path, null);
    assert.deepEqual(missJson.ledger_tried, [expectedState, expectedXdg, expectedDefault, expectedLegacy]);

    // Case B: AUTOPILOT_STATE_DIR and XDG_STATE_HOME lack askpm.jsonl, fallback finds ~/.local/state/autopilot/askpm.jsonl
    // and reports the exact path actually read.
    const askRow = { schema: 'autopilot.askpm/1', kind: 'ask', ask_id: 'a-deadbeef', at: h(6), text: '操作員問帳本路徑' };
    fs.mkdirSync(path.dirname(expectedDefault), { recursive: true });
    fs.writeFileSync(expectedDefault, `${JSON.stringify(askRow)}\n`);

    const hitDefault = runCli([]);
    assert.equal(hitDefault.status, 0, hitDefault.stderr);
    const hitLine1 = hitDefault.stdout.split('\n')[0];
    assert.ok(hitLine1.includes(expectedDefault), `actual path read not reported in: ${hitLine1}`);
    assert.match(hitLine1, /ask 帳本 1 則/);

    const hitJson = JSON.parse(runCli(['--json']).stdout);
    assert.equal(hitJson.ledger_read, true);
    assert.equal(hitJson.ledger_path, expectedDefault);
    assert.deepEqual(hitJson.ledger_tried, [expectedState, expectedXdg, expectedDefault]);

    // Case C: when ~/.local/state/autopilot/askpm.jsonl is also absent, falls back to ~/.autopilot/askpm.jsonl.
    fs.rmSync(expectedDefault);
    fs.mkdirSync(path.dirname(expectedLegacy), { recursive: true });
    fs.writeFileSync(expectedLegacy, `${JSON.stringify(askRow)}\n`);

    const hitLegacy = runCli([]);
    assert.equal(hitLegacy.status, 0, hitLegacy.stderr);
    assert.ok(hitLegacy.stdout.split('\n')[0].includes(expectedLegacy), `legacy path not reported in: ${hitLegacy.stdout}`);
    const hitLegacyJson = JSON.parse(runCli(['--json']).stdout);
    assert.equal(hitLegacyJson.ledger_read, true);
    assert.equal(hitLegacyJson.ledger_path, expectedLegacy);
    assert.deepEqual(hitLegacyJson.ledger_tried, [expectedState, expectedXdg, expectedDefault, expectedLegacy]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gap 2: PM-requested tasks with origin=operator or operator ask/quote in title or body are included (01M9D0K55J repro)', () => {
  const pmReq = { requester: 'pm--claude', requester_addr: 'cookys/h/pm--claude' };
  const gapTasks = [
    T('01M9D0K55J', {
      ...pmReq,
      title: '操作員交辦：評估 MFlashKV 導入可行性',
      body: '請查 MFlashKV 並回報結論。',
      state: 'running',
      last_progress_at: h(3),
      done_at_ms: null,
    }),
    T('01M9D0K55J_BODY', {
      ...pmReq,
      title: 'MFlashKV 瓶頸評估',
      body: '操作員原話：「示例問題：甲方案能不能解乙瓶頸？」\n請查完回報。',
      progress: `結論：現階段不做。因為它解容量不解速度。\n${live}`,
      stage: stageDone,
    }),
    T('01M9D0K55J_ORIGIN', {
      ...pmReq,
      title: 'MFlashKV 追蹤',
      body: 'PM 代派，已標記來源。',
      origin: 'operator',
      progress: `做完。\n${live}`,
      stage: stageDone,
    }),
    T('01M9D0K55J_OPMSG', {
      ...pmReq,
      title: 'MFlashKV 來源標記',
      body: '來源：operator_msg:01M9D0K55J',
      state: 'running',
      last_progress_at: h(1),
      done_at_ms: null,
    }),
  ];
  const m = page.build({ tasks: gapTasks, originList: [], askRows: [], annotations: {}, now: NOW });
  assert.equal(m.counts.operator_tasks, 4);
  assert.deepEqual(ids(m.running), ['01M9D0K55J', '01M9D0K55J_OPMSG']);
  assert.deepEqual(ids(m.changed), ['01M9D0K55J_BODY']);
  assert.deepEqual(ids(m.done), ['01M9D0K55J_BODY', '01M9D0K55J_ORIGIN']);
  const bodyItem = m.items.find((i) => i.id === 'op:01M9D0K55J_BODY');
  assert.ok(bodyItem);
  assert.equal(bodyItem.category, 'direction_changed');
  assert.match(bodyItem.detail.quote, /示例問題：甲方案能不能解乙瓶頸/);
});

test('negative control: ordinary PM-dispatched tasks are NOT counted as operator asks', () => {
  const pmReq = { requester: 'pm--claude', requester_addr: 'cookys/h/pm--claude' };
  const pmTasks = [
    T('PM_ROUTINE', {
      ...pmReq,
      title: '例行巡檢：修補測試逾時',
      body: 'PM 例行排程，請調整 timeout 並補測試。',
      state: 'running',
      done_at_ms: null,
    }),
    T('PM_ORIGIN_PM', {
      ...pmReq,
      title: 'PM 自開重構單',
      body: '內部整理，與操作員無關。',
      origin: 'pm',
      state: 'cancelled',
    }),
    T('PM_ORIGIN_SELF', {
      ...pmReq,
      title: '背景補漏單',
      body: '自動補漏。',
      origin: 'self',
      state: 'running',
      done_at_ms: null,
    }),
    T('PM_DOC_MENTION', {
      ...pmReq,
      title: '更新操作員手冊',
      body: '補上 CLI 範例給操作員參考，PM 例行文件整理。',
      state: 'running',
      done_at_ms: null,
    }),
  ];
  const m = page.build({ tasks: pmTasks, originList: [], askRows: [], annotations: {}, now: NOW });
  assert.equal(m.counts.operator_tasks, 0);
  assert.equal(m.items.length, 0);
  assert.equal(m.changed.length, 0);
  assert.equal(m.running.length, 0);
  assert.equal(m.done.length, 0);
});
