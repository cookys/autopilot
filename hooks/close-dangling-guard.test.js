#!/usr/bin/env node
'use strict';
process.env.AUTOPILOT_FLEET_READ_CACHE = '0'; // these fixtures rewrite their fake fleet between reads of one task

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const F = require('../scripts/lib/g6-fleet-fields.js');

const SRC = path.resolve(__dirname, 'close-dangling-guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cdg-'));
const T = F.fakeId(10); // the task being closed
const LIVE_CHILD = F.fakeId(11);
const DEAD_CHILD = F.fakeId(12);
const LIVE_OTHER = F.fakeId(13); // live, parent is another task
const LIVE_UNDER_T = F.fakeId(14); // live, parent is T
const MISSING = F.fakeId(15);

// A fake fleet binary: prints the JSON file named by FAKE_TASKS (or fails when FAKE_FAIL=1).
const FAKE = path.join(TMP, 'fleet');
fs.writeFileSync(FAKE, `#!${process.execPath}
const fs = require('fs'); const e = process.env; const a = process.argv.slice(2);
if (e.FAKE_FAIL === '1') { process.stderr.write('boom\\n'); process.exit(1); }
// single-task read: FAKE_SHOW_DIR/<id>.json is the show output; absent -> the read fails
if (a[0] === 'task' && a[1] === 'show') { const f = require('path').join(e.FAKE_SHOW_DIR || '/nonexistent', a[2] + '.json'); if (!fs.existsSync(f)) { process.stderr.write('boom\\n'); process.exit(1); } process.stdout.write(fs.readFileSync(f, 'utf8')); process.exit(0); }
if (e.FAKE_ROOT_GARBAGE && a.includes('--root')) { process.stdout.write('not a tree\\n'); process.exit(0); }
if (e.FAKE_ALL_EXIT && a.includes('--all')) { process.stderr.write('fleet: the hub list was cut at its limit\\n'); process.exit(Number(e.FAKE_ALL_EXIT)); }
// like the live CLI: --root prints a text tree (also with --json), other reads print JSON
const raw = fs.readFileSync(e.FAKE_TASKS, 'utf8');
const out = a.includes('--root') ? require(${JSON.stringify(path.resolve(__dirname, '../scripts/lib/g6-fleet-fields.js'))}).rootTreeText(JSON.parse(raw), a[a.indexOf('--root') + 1]) : raw;
if (e.FAKE_EXIT) { process.stderr.write('truncated\\n'); process.stdout.write(out); process.exit(Number(e.FAKE_EXIT)); }
process.stdout.write(out);
`, { mode: 0o755 });
function tasksFile(rows) {
  const f = path.join(TMP, `t-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(rows));
  return f;
}
const NO_CHILD = tasksFile([F.tasksRow(T, 'running', null), F.tasksRow(LIVE_OTHER, 'running', F.fakeId(99)), F.tasksRow(DEAD_CHILD, 'cancelled', T), F.tasksRow(LIVE_UNDER_T, 'running', T)].filter((r) => r.task_id !== LIVE_UNDER_T));
const WITH_CHILD = tasksFile([F.tasksRow(T, 'running', null), F.tasksRow(LIVE_CHILD, 'running', T)]);
const DEAD_ONLY = tasksFile([F.tasksRow(T, 'running', null), F.tasksRow(DEAD_CHILD, 'cancelled', T)]);
const SUCC_OK = tasksFile([F.tasksRow(T, 'running', null), F.tasksRow(LIVE_UNDER_T, 'running', T)]);
const SUCC_OTHER = tasksFile([F.tasksRow(T, 'running', null), F.tasksRow(LIVE_OTHER, 'running', F.fakeId(99))]);
const SUCC_DEAD = DEAD_ONLY;

function run(input, { env = {}, hook = SRC } = {}) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 8000,
    env: { PATH: process.env.PATH, HOME: TMP, XDG_STATE_HOME: path.join(TMP, 'state'), FLEET_BIN: FAKE, FAKE_TASKS: NO_CHILD, AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_FLEET_READ_CACHE: '0', ...env },
  });
}
const bash = (command, env, hook) => run({ tool_name: 'Bash', tool_input: { command } }, { env, hook });
const mcp = (ti, env, hook) => run({ tool_name: 'mcp__fleet__task_result', tool_input: ti }, { env, hook });
const denied = (r) => r.status === 2 && /BLOCKED/.test(r.stderr);
const passed = (r) => r.status === 0 && r.stderr === '';

const DANGLING = '做完了。建議下一步另開單處理 X。';

test('reverse: dangling done text with no child and no 後續 line is blocked (MCP)', () => {
  const r = mcp({ message_id: T, result: 'done', content: DANGLING });
  assert.ok(denied(r), r.stderr);
  assert.match(r.stderr, /子任務|後續: task:/);
});

test('negative control: gate off -> passes, audit row written; on -> blocks', () => {
  const log = path.join(TMP, 'audit.jsonl');
  const off = mcp({ message_id: T, result: 'done', content: DANGLING }, { AUTOPILOT_CLOSE_DANGLING_GUARD: 'off', AUTOPILOT_HOOK_LOG: log });
  assert.ok(passed(off));
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.equal(row.hook, 'close-dangling-guard');
  assert.equal(row.rule, 'off');
  for (const v of ['0', 'false', 'no']) assert.ok(passed(mcp({ message_id: T, result: 'done', content: DANGLING }, { AUTOPILOT_CLOSE_DANGLING_GUARD: v, AUTOPILOT_HOOK_LOG: log })));
  assert.ok(denied(mcp({ message_id: T, result: 'done', content: DANGLING })));
});

test('MCP field normalisation: status/text work like result/content', () => {
  assert.ok(denied(mcp({ message_id: T, status: 'done', text: DANGLING })));
  assert.ok(denied(mcp({ task_id: T, result: 'done', content: DANGLING })));
});

test('only done triggers: accepted, progress, failed pass', () => {
  for (const result of ['accepted', 'progress', 'failed']) assert.ok(passed(mcp({ message_id: T, result, content: DANGLING })), result);
});

test('pass A1: live child exists, no 後續 line needed', () => {
  assert.ok(passed(mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_TASKS: WITH_CHILD })));
});

test('only-terminal children do not count', () => {
  assert.ok(denied(mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_TASKS: DEAD_ONLY })));
});

test('pass A2: 後續 line pointing at a live child of this task', () => {
  const content = `${DANGLING}\n後續: task:${LIVE_UNDER_T}`;
  assert.ok(passed(mcp({ message_id: T, result: 'done', content }, { FAKE_TASKS: SUCC_OK })));
  // one-change control: same text, target now unrelated -> blocked
  assert.ok(denied(mcp({ message_id: T, result: 'done', content }, { FAKE_TASKS: SUCC_OTHER })));
});

test('後續 line: dead, missing and self targets are blocked; relates-only hint is shown', () => {
  const dead = mcp({ message_id: T, result: 'done', content: `${DANGLING}\n後續: task:${DEAD_CHILD}` }, { FAKE_TASKS: SUCC_DEAD });
  assert.ok(denied(dead));
  assert.match(dead.stderr, /終態 cancelled/);
  const miss = mcp({ message_id: T, result: 'done', content: `${DANGLING}\n後續: task:${MISSING}` }, { FAKE_TASKS: SUCC_OTHER });
  assert.ok(denied(miss));
  assert.match(miss.stderr, /不存在/);
  const self = mcp({ message_id: T, result: 'done', content: `${DANGLING}\n後續: task:${T}` }, { FAKE_TASKS: SUCC_OTHER });
  assert.ok(denied(self));
  const other = mcp({ message_id: T, result: 'done', content: `${DANGLING}\n後續: task:${LIVE_OTHER}` }, { FAKE_TASKS: SUCC_OTHER });
  assert.match(other.stderr, /parent_task_id/);
});

test('no self-declared exit: 後續: none:<理由> does not pass', () => {
  assert.ok(denied(mcp({ message_id: T, result: 'done', content: `${DANGLING}\n後續: none:不需要` })));
});

test('false-positive guard: no follow-up wording, or negated wording, passes', () => {
  assert.ok(passed(mcp({ message_id: T, result: 'done', content: '全部完成，已合併。' })));
  assert.ok(passed(mcp({ message_id: T, result: 'done', content: '完成。無後續，沒有下一步，no follow-up.' })));
});

test('fleet read failure or exit 3/4 blocks as 狀態未知, including a truncated list that still shows the child', () => {
  const log = path.join(TMP, 'audit-unknown.jsonl');
  const fail = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_FAIL: '1', AUTOPILOT_HOOK_LOG: log });
  assert.equal(fail.status, 2);
  assert.match(fail.stderr, /狀態未知/);
  assert.match(fail.stderr, /重讀 fleet tasks 或查 counts/);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).rule, 'unknown');
  for (const code of ['3', '4']) {
    const r = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_EXIT: code, FAKE_TASKS: WITH_CHILD, AUTOPILOT_HOOK_LOG: log });
    assert.equal(r.status, 2, code);
    assert.match(r.stderr, /狀態未知/);
  }
  for (let i = 0; i < 4; i += 1) {
    const r = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_EXIT: '3', FAKE_TASKS: WITH_CHILD });
    assert.equal(r.status, 2, `truncation ${i}`);
    assert.match(r.stderr, /狀態未知/);
  }
});

test('Bash: fleet task result <id> done with dangling text is blocked; accepted/progress pass', () => {
  assert.ok(denied(bash(`fleet task result ${T} done "${DANGLING}"`)));
  assert.ok(passed(bash(`fleet task result ${T} progress "${DANGLING}"`)));
  assert.ok(passed(bash(`fleet task result ${T} accepted "${DANGLING}"`)));
  assert.ok(passed(bash(`fleet task result ${T} done "做完了"`)));
});

test('Bash: fleet task close with dangling note is blocked; with live child passes', () => {
  assert.ok(denied(bash(`fleet task close ${T} --note '${DANGLING}'`)));
  assert.ok(passed(bash(`fleet task close ${T} --note '${DANGLING}'`, { FAKE_TASKS: WITH_CHILD })));
  assert.ok(denied(bash(`fleet task close ${T} --note="${DANGLING}"`)));
});

test('Bash: 後續 line inside a heredoc carrier is read', () => {
  const cmd = (extra) => `fleet task result ${T} done "$(cat <<'EOF'\n${DANGLING}\n${extra}\nEOF\n)"`;
  assert.ok(passed(bash(cmd(`後續: task:${LIVE_UNDER_T}`), { FAKE_TASKS: SUCC_OK })));
  assert.ok(denied(bash(cmd('另開單'))));
  assert.ok(denied(bash(cmd(`後續: task:${DEAD_CHILD}`), { FAKE_TASKS: SUCC_DEAD })));
});

test('Bash: heredoc body made of expansion is unreadable and blocked; quoted body is fine', () => {
  const unq = `fleet task result ${T} done "$(cat <<EOF\n完成 $X\nEOF\n)"`;
  const r = bash(unq);
  assert.ok(denied(r));
  assert.match(r.stderr, /讀不到/);
  const q = `fleet task result ${T} done "$(cat <<'EOF'\n完成 $X\nEOF\n)"`;
  assert.ok(passed(bash(q)));
});

test('Bash: text built from variable or command substitution is blocked', () => {
  assert.ok(denied(bash(`fleet task result ${T} done "$MSG"`)));
  assert.ok(denied(bash(`fleet task result ${T} done "$(cat note.txt)"`)));
});

test('Bash: variable id with follow-up wording is blocked, without wording passes', () => {
  assert.ok(denied(bash(`fleet task result $T done '${DANGLING}'`)));
  assert.ok(passed(bash('fleet task result $T done ok')));
});

test('Bash: nested in bash -c and wrapped by timeout are seen', () => {
  assert.ok(denied(bash(`bash -c "fleet task result ${T} done '${DANGLING}'"`)));
  assert.ok(denied(bash(`timeout 30 fleet task result ${T} done '${DANGLING}'`)));
});

test('false-positive guard: unrelated commands, reads, git merge text and dispatch receipts pass', () => {
  for (const c of [
    'git merge --no-ff feat/x -m "next step: merge"',
    `fleet task show ${T}`,
    'echo "fleet task close x 建議"',
    `fleet task comment ${T} '建議下一步'`,
    'ls',
  ]) assert.ok(passed(bash(c)), c);
  assert.ok(passed(run({ tool_name: 'mcp__fleet__task_progress', tool_input: { task_id: T, state: 'running', note: DANGLING } })));
  assert.ok(passed(run({ tool_name: 'mcp__fleet__send', tool_input: { to: 'x', content: DANGLING } })));
});

test('mutant: dropping the child-lookup check makes the reverse test pass wrongly (control)', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const from = 'if (res.ok) return null;';
  assert.ok(src.includes(from));
  const file = path.join(__dirname, `.mut-cdg-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, 'return null;'));
  try {
    assert.ok(passed(mcp({ message_id: T, result: 'done', content: DANGLING }, {}, file)), 'mutant lets the dangling close through');
    assert.ok(denied(mcp({ message_id: T, result: 'done', content: DANGLING })), 'real hook still blocks');
  } finally { fs.rmSync(file, { force: true }); }
});

test('a whole-board list cut at the hub limit (--all exit 3) does not block one close: the guard reads only its own --root tree', () => {
  const ok = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_ALL_EXIT: '3', FAKE_TASKS: WITH_CHILD });
  assert.ok(passed(ok), ok.stderr);
  const cut = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_EXIT: '3', FAKE_TASKS: WITH_CHILD });
  assert.equal(cut.status, 2, 'a cut --root tree itself still blocks as 狀態未知');
  const noChild = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_ALL_EXIT: '3', FAKE_TASKS: DEAD_ONLY });
  assert.equal(noChild.status, 2, 'a real dangling close is still blocked');
});

// W5: a --root tree that cannot be read degrades to a single-task judgement from `fleet task show`, with an audit row.
function showDir() {
  const d = fs.mkdtempSync(path.join(TMP, 'show-'));
  fs.writeFileSync(path.join(d, `${T}.json`), JSON.stringify(F.showFixture({ task_id: T })));
  fs.writeFileSync(path.join(d, `${LIVE_UNDER_T}.json`), JSON.stringify(F.showFixture({ task_id: LIVE_UNDER_T, state: 'running', parent_task_id: T })));
  return d;
}
const FOLLOW = `做完了。建議下一步另開單。\n後續: task:${LIVE_UNDER_T}`;
const lastRule = (log) => JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).rule;

test('W5: truncated --root tree falls back to the single-task read, passes and writes one audit row', () => {
  const log = path.join(TMP, 'audit-w5-trunc.jsonl');
  const r = mcp({ message_id: T, result: 'done', content: FOLLOW }, { FAKE_EXIT: '3', FAKE_SHOW_DIR: showDir(), AUTOPILOT_HOOK_LOG: log });
  assert.ok(passed(r), r.stderr);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
  assert.equal(lastRule(log), 'tree-degraded-single');
  const dangling = mcp({ message_id: T, result: 'done', content: DANGLING }, { FAKE_EXIT: '3', FAKE_SHOW_DIR: showDir() });
  assert.ok(denied(dangling), 'single-task judgement still blocks a dangling close');
});

test('W5: unparseable --root text falls back to the single-task read and audits', () => {
  const log = path.join(TMP, 'audit-w5-garbage.jsonl');
  const r = mcp({ message_id: T, result: 'done', content: FOLLOW }, { FAKE_ROOT_GARBAGE: '1', FAKE_SHOW_DIR: showDir(), AUTOPILOT_HOOK_LOG: log });
  assert.ok(passed(r), r.stderr);
  assert.equal(lastRule(log), 'tree-degraded-single');
});

test('W5: tree and single read both failing still blocks as 狀態未知', () => {
  const log = path.join(TMP, 'audit-w5-both.jsonl');
  const r = mcp({ message_id: T, result: 'done', content: FOLLOW }, { FAKE_EXIT: '3', AUTOPILOT_HOOK_LOG: log });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /狀態未知/);
  assert.equal(lastRule(log), 'unknown');
});

test('W5 mutant: removing the degrade branch turns the truncated-tree and unparseable cases red', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const from = 'const own = show(id);';
  assert.ok(src.includes(from));
  const file = path.join(__dirname, `.mut-cdg-w5-${process.pid}.js`);
  fs.writeFileSync(file, src.replace(from, "const own = { ok: false, why: 'mutant' };"));
  try {
    for (const env of [{ FAKE_EXIT: '3' }, { FAKE_ROOT_GARBAGE: '1' }]) {
      const r = mcp({ message_id: T, result: 'done', content: FOLLOW }, { ...env, FAKE_SHOW_DIR: showDir() }, file);
      assert.equal(r.status, 2, 'mutant blocks where the real hook degrades and passes');
    }
  } finally { fs.rmSync(file, { force: true }); }
});

// W5 follow-up: fleet exposes no relates, so a follow-up that is an ancestor of the closing task counts as connected.
const ANC = F.fakeId(20);
function ancShowDir(ancState = 'running') {
  const d = fs.mkdtempSync(path.join(TMP, 'anc-'));
  fs.writeFileSync(path.join(d, `${T}.json`), JSON.stringify(F.showFixture({ task_id: T, parent_task_id: ANC })));
  fs.writeFileSync(path.join(d, `${ANC}.json`), JSON.stringify(F.showFixture({ task_id: ANC, state: ancState })));
  return d;
}
const ANC_FOLLOW = `做完了。建議下一步另開單。\n後續: task:${ANC}`;
test('W5 follow-up: a live ancestor named on the 後續 line passes in tree mode and in degraded single mode', () => {
  const tree = mcp({ message_id: T, result: 'done', content: ANC_FOLLOW }, { FAKE_SHOW_DIR: ancShowDir() });
  assert.ok(passed(tree), tree.stderr);
  const single = mcp({ message_id: T, result: 'done', content: ANC_FOLLOW }, { FAKE_EXIT: '3', FAKE_SHOW_DIR: ancShowDir() });
  assert.ok(passed(single), single.stderr);
});

test('W5 follow-up reverse: an unrelated task, a cancelled ancestor, or an unreadable parent chain still blocks', () => {
  const OTHER = F.fakeId(21);
  const d = ancShowDir();
  fs.writeFileSync(path.join(d, `${OTHER}.json`), JSON.stringify(F.showFixture({ task_id: OTHER, state: 'running' })));
  const unrelated = mcp({ message_id: T, result: 'done', content: `做完了。建議下一步另開單。\n後續: task:${OTHER}` }, { FAKE_SHOW_DIR: d });
  assert.ok(denied(unrelated), 'a live task that is not an ancestor is still refused');
  const dead = mcp({ message_id: T, result: 'done', content: ANC_FOLLOW }, { FAKE_SHOW_DIR: ancShowDir('cancelled') });
  assert.ok(denied(dead), 'a cancelled ancestor cannot be the follow-up');
  const none = mcp({ message_id: T, result: 'done', content: ANC_FOLLOW }, { FAKE_SHOW_DIR: '/nonexistent' });
  assert.equal(none.status, 2, 'parent chain unreadable -> not proven connected');
});
