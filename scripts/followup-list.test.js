'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'followup-list.js');

function writeFleet(dir, body, status = 0) {
  const file = path.join(dir, 'tasks.json');
  if (body != null) fs.writeFileSync(file, body);
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = "tasks" ]; then
  if [ -f "${file}" ]; then cat "${file}"; fi
  exit ${status}
fi
echo "unexpected $*" >&2
exit 2
`, { mode: 0o755 });
  return bin;
}

function run(dir, bin, args, extraEnv = {}) {
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: dir, FLEET_BIN: bin, ...extraEnv },
  });
}

test('origin field is origin: operator and operator_msg match, P0 matches, same id is one row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-'));
  const tasks = [
    { task_id: 'OP1', state: 'running', origin: 'operator', priority: 'P2', title: '交辦甲' },
    { task_id: 'OP2', state: 'waiting', origin: 'operator_msg:9', priority: 'P1', title: '交辦乙' },
    { task_id: 'P0X', state: 'running', origin: 'dispatch', priority: 'P0', title: '緊急' },
    { task_id: 'NO', state: 'running', origin: 'dispatch', priority: 'P2', title: '別人的' },
    { task_id: 'OP1', state: 'running', origin: 'operator', priority: 'P0', title: '重複' },
    { task_id: 'DONE', state: 'done', origin: 'operator', priority: 'P0', title: '已結' },
  ];
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, []);
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepStrictEqual(lines.slice(0, 3).map((l) => l.split(' ')[0]), ['OP1', 'OP2', 'P0X']);
  assert.match(lines[0], /^OP1 running 交辦甲$/);
  assert.strictEqual(lines[3], '其餘 0 張');
  const js = JSON.parse(run(dir, bin, ['--json']).stdout);
  assert.strictEqual(js.shown, 3);
  assert.strictEqual(js.rest, 0);
  assert.strictEqual(js.total, 3);
  for (const row of js.rows) {
    assert.strictEqual(row.children_open, 0);
    assert.strictEqual(row.children_running, 0);
  }
});

test('at most 12 rows and 1200 chars; shown plus rest equals total', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-cap-'));
  const tasks = [];
  for (let i = 0; i < 20; i++) {
    tasks.push({
      task_id: `T${String(i).padStart(2, '0')}`,
      state: 'running',
      origin: 'operator',
      priority: 'P2',
      title: '標題'.repeat(40),
    });
  }
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, [], { FOLLOWUP_LIST_MAX_ROWS: '12', FOLLOWUP_LIST_MAX_CHARS: '1200' });
  const lines = r.stdout.replace(/\n$/, '').split('\n');
  const rest = lines[lines.length - 1];
  assert.match(rest, /^其餘 (\d+) 張$/);
  const n = Number(/^其餘 (\d+) 張$/.exec(rest)[1]);
  const shown = lines.length - 1;
  assert.ok(shown <= 12);
  assert.strictEqual(shown + n, 20);
  assert.ok([...r.stdout].length <= 1200, String([...r.stdout].length));
  const js = JSON.parse(run(dir, bin, ['--json'], { FOLLOWUP_LIST_MAX_ROWS: '12', FOLLOWUP_LIST_MAX_CHARS: '1200' }).stdout);
  assert.strictEqual(js.shown + js.rest, js.total);
  assert.strictEqual(js.total, 20);
  assert.strictEqual(js.shown, shown);
});

test('fail-reason-uncapped: a multi-line fleet stderr stays one short failure line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-long-'));
  const bin = path.join(dir, 'fleet');
  const noise = `boom\\n${'stack frame '.repeat(400)}\\n`;
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s' "${noise}" >&2\nexit 3\n`, { mode: 0o755 });
  const r = run(dir, bin, []);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^讀取失敗：/);
  assert.strictEqual(r.stdout.trim().split('\n').length, 1);
  assert.ok([...r.stdout].length <= 1200, String([...r.stdout].length));
  const body = r.stdout.replace(/^讀取失敗：/, '').replace(/\n$/, '');
  assert.ok([...body].length <= 180, String([...body].length));
  assert.ok(body.endsWith('…'));
});

test('loadtasks-setup-outside-try: unusable TMPDIR is one failure line, not a throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-notmp-'));
  const bin = writeFleet(dir, '[]');
  const fl = require('./followup-list.js');
  const missing = path.join(dir, 'no-such-tmp');
  let thrown = null;
  let loaded;
  try {
    loaded = fl.loadTasks({ PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: missing, FLEET_BIN: bin }, 8000);
  } catch (e) {
    thrown = e;
  }
  assert.strictEqual(thrown, null, thrown && thrown.message);
  assert.strictEqual(loaded.ok, false);
  assert.match(loaded.text, /^讀取失敗：/);
  assert.strictEqual(loaded.text.trim().split('\n').length, 1);
});

test('unreadable fleet is one reason line and not a partial list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-bad-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, '#!/bin/sh\necho \'{"task_id":"LEAK"}\n\'\necho "courier down" >&2\nexit 4\n', { mode: 0o755 });
  const r = run(dir, bin, []);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^讀取失敗：/);
  assert.strictEqual(r.stdout.trim().split('\n').length, 1);
  assert.ok(!r.stdout.includes('LEAK'));
  assert.ok(!/其餘/.test(r.stdout));
});

test('pm-tracker-predictable-tmpfile: private mkdtemp dir, O_EXCL, removed after read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-tmp-'));
  const big = [];
  const pad = 'x'.repeat(4000);
  for (let i = 0; i < 400; i++) {
    big.push({ task_id: `N${i}`, state: 'running', origin: 'other', priority: 'P3', title: pad });
  }
  big.push({ task_id: 'KEEP', state: 'open', origin: 'operator', priority: 'P2', title: '留' });
  const bin = writeFleet(dir, JSON.stringify(big));
  const fl = require('./followup-list.js');
  const orig = fs.openSync;
  const flags = [];
  fs.openSync = (p, flag, mode) => { flags.push({ p, flag }); return orig(p, flag, mode); };
  try {
    const text = fl.hookText({ env: { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, FLEET_BIN: bin }, timeoutMs: 8000 });
    assert.match(text, /KEEP open 留/);
    assert.match(text, /其餘 0 張/);
  } finally {
    fs.openSync = orig;
  }
  assert.ok(flags.length >= 1);
  for (const f of flags) {
    assert.ok(String(f.p).includes(`${path.sep}followup-list-`), f.p);
    assert.ok(!/followup-list-\d+-\d+\.out$/.test(f.p), f.p);
    const flag = f.flag;
    const excl = flag === 'wx' || flag === 'ax' || (typeof flag === 'number' && (flag & fs.constants.O_EXCL) !== 0);
    assert.ok(excl, `flags ${flag}`);
    assert.ok(String(f.p).startsWith(`${dir}${path.sep}`), f.p);
    assert.ok(!fs.existsSync(path.dirname(f.p)), f.p);
  }
  const left = fs.readdirSync(dir).filter((n) => n.startsWith('followup-list-'));
  assert.deepStrictEqual(left, []);
});

test('zero-timestamp-as-epoch: created_at_ms 0 is not 1970 and does not sort first', () => {
  const fl = require('./followup-list.js');
  assert.strictEqual(fl.positiveMs(0), null);
  assert.ok(fl.positiveMs(1_700_000_000_000) > 0);
  const rows = fl.selectRows([
    { task_id: 'OLD', state: 'running', origin: 'operator', priority: 'P2', title: '零', created_at_ms: 0 },
    { task_id: 'NEW', state: 'running', origin: 'operator', priority: 'P2', title: '新', created_at_ms: 1_700_000_000_000 },
  ]);
  assert.deepStrictEqual(rows.map((r) => r.id), ['NEW', 'OLD']);
});

test('subagent rows: open, assignee is this seat, [子代理] title, empty origin/priority — listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-sub-'));
  const tasks = [
    { task_id: 'SUB1', state: 'running', assignee: 'tw/a-1d6fdadb/member', title: '[子代理] 查 X' },
    { task_id: 'NO', state: 'running', origin: 'dispatch', priority: 'P2', title: '別人的' },
  ];
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, [], { FOLLOWUP_LIST_SEAT: 'tw/a-1d6fdadb/member' });
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines[0], 'SUB1 running [子代理] 查 X');
  assert.strictEqual(lines[1], '其餘 0 張');
  assert.ok(!r.stdout.includes('NO'));
  assert.ok(!r.stdout.includes('別人的'));
});

test('subagent rows: open, assignee is another seat, [子代理] title — not listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-sub-'));
  const tasks = [
    { task_id: 'SUB2', state: 'running', assignee: 'tw/a-99999999/member', title: '[子代理] 查 Y' },
  ];
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, [], { FOLLOWUP_LIST_SEAT: 'tw/a-1d6fdadb/member' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), '其餘 0 張');
});

test('subagent rows: done, assignee is this seat, [子代理] title — not listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-sub-'));
  const tasks = [
    { task_id: 'SUB3', state: 'done', assignee: 'tw/a-1d6fdadb/member', title: '[子代理] 查 Z' },
  ];
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, [], { FOLLOWUP_LIST_SEAT: 'tw/a-1d6fdadb/member' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), '其餘 0 張');
});

test('subagent rows: @-suffix stripped on both sides; two-segment courier/member matches the seat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-sub-'));
  const tasks = [
    { task_id: 'SUBA', state: 'running', assignee: 'tw/a-1d6fdadb/member@sess-1', title: '[子代理] 甲' },
    { task_id: 'SUBB', state: 'open', assignee: 'a-1d6fdadb/member', title: '[子代理] 乙' },
    { task_id: 'SUBC', state: 'open', assignee: 'a-1d6fdadb', title: '[子代理] 丙' },
  ];
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, [], { FOLLOWUP_LIST_SEAT: 'tw/a-1d6fdadb/member@sess-1' });
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepStrictEqual(lines.slice(0, 2).map((l) => l.split(' ')[0]), ['SUBA', 'SUBB']);
  assert.strictEqual(lines[2], '其餘 0 張');
  assert.ok(!r.stdout.includes('SUBC'));
});

test('child counts: P0 parent with three open children shows 子單 3（在跑 2）and json fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ful-child-'));
  const tasks = [
    { task_id: 'PAR', state: 'running', priority: 'P0', origin: 'dispatch', title: '父單' },
    { task_id: 'C1', state: 'running', parent_id: 'PAR', origin: 'dispatch', priority: 'P2', title: '子一' },
    { task_id: 'C2', state: 'running', parent_id: 'PAR', origin: 'dispatch', priority: 'P2', title: '子二' },
    { task_id: 'C3', state: 'waiting', parent_id: 'PAR', origin: 'dispatch', priority: 'P2', title: '子三' },
    { task_id: 'LEAF', state: 'running', priority: 'P0', origin: 'dispatch', title: '獨立單' },
  ];
  const bin = writeFleet(dir, JSON.stringify(tasks));
  const r = run(dir, bin, []);
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  const parLine = lines.find((l) => l.startsWith('PAR '));
  assert.ok(parLine.includes('子單 3（在跑 2）'), parLine);
  const leafLine = lines.find((l) => l.startsWith('LEAF '));
  assert.ok(leafLine && !leafLine.includes('子單'), leafLine);
  const js = JSON.parse(run(dir, bin, ['--json']).stdout);
  const parRow = js.rows.find((row) => row.task_id === 'PAR');
  assert.strictEqual(parRow.children_open, 3);
  assert.strictEqual(parRow.children_running, 2);
  const leafRow = js.rows.find((row) => row.task_id === 'LEAF');
  assert.strictEqual(leafRow.children_open, 0);
  assert.strictEqual(leafRow.children_running, 0);
});
