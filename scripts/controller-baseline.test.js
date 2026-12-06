'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'controller-baseline.js');
const T1 = 'AAAAAAAAAAAAAAAAAAAAAAAAAA'.replace(/A/g, '1'); // 26 chars, valid alphabet
const T_OLD = '2'.repeat(26);
const SECRET = 'SECRET-PAYLOAD-9f3a';
const base = Date.now() - 3600 * 1000;
const iso = (s) => new Date(base + s * 1000).toISOString();

const user = (s, content) => ({ type: 'user', timestamp: iso(s), message: { content } });
const asst = (s, blocks) => ({ type: 'assistant', timestamp: iso(s), message: { content: blocks } });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const res = (id, isError) => ({ type: 'tool_result', tool_use_id: id, is_error: isError, content: SECRET });
const chan = (id, prio, kind, body) => `<channel source="fleet" message_id="${id}" priority="${prio}" kind="${kind}">${body}</channel>`;

function run(lines, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-'));
  fs.writeFileSync(path.join(dir, 's.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  const out = execFileSync('node', [SCRIPT, '--transcripts', dir, '--seat', 'pilot', '--json', ...extra], { encoding: 'utf8' });
  return { raw: out, json: JSON.parse(out) };
}

test('P0 ack binds to the same id; stale ticket progress does not count', () => {
  const { json } = run([
    user(0, chan('MSG-A', 'urgent', 'dispatch', `P0 do it ${T1} ${SECRET}`)),
    asst(5, [use('u1', 'mcp__fleet__task_progress', { task_id: T_OLD })]),
    asst(30, [use('u2', 'mcp__fleet__reply', { message_id: 'MSG-A' })]),
  ]);
  assert.equal(json.p0_first_ack_seconds.n, 1);
  assert.equal(json.p0_first_ack_seconds.max, 30);
});

test('ticket-bound task_progress counts as ack', () => {
  const { json } = run([
    user(0, chan('MSG-B', 'urgent', 'dispatch', `P0 ticket ${T1}`)),
    asst(12, [use('u1', 'mcp__fleet__task_progress', { task_id: T1 })]),
  ]);
  assert.equal(json.p0_first_ack_seconds.p50, 12);
});

test('unacked P0 and no samples report 未量到, not 0', () => {
  const { json } = run([
    user(0, chan('MSG-C', 'urgent', 'dispatch', `P0 ${T1}`)),
    asst(5, [use('u1', 'mcp__fleet__task_progress', { task_id: T_OLD })]),
  ]);
  assert.equal(json.p0_first_ack_seconds.status, '未量到');
  assert.equal(json.dispatch_retries.status, '未量到');
  assert.equal(json.longest_foreground_wait.status, '未量到');
});

test('hook-denied dispatch resent counts as retry; background Bash excluded from waits', () => {
  const task = `Fleet-Task: ${T1}`;
  const { json } = run([
    asst(0, [use('d1', 'Agent', { prompt: task })]),
    user(2, [res('d1', true)]),
    asst(10, [use('d2', 'Agent', { prompt: task })]),
    user(20, [res('d2', false)]),
    asst(30, [use('b1', 'Bash', { command: 'x', run_in_background: true })]),
    user(500, [res('b1', false)]),
    asst(600, [use('b2', 'Bash', { command: 'y' })]),
    user(640, [res('b2', false)]),
  ]);
  assert.deepEqual([json.dispatch_retries.n, json.dispatch_retries.max, json.dispatch_retries.unattributed], [1, 1, 0]);
  assert.equal(json.longest_foreground_wait.top[0].seconds, 40);
});

test('denied dispatch without ticket goes to unattributed', () => {
  const { json } = run([asst(0, [use('d1', 'Agent', { prompt: 'no id' })]), user(1, [res('d1', true)])]);
  assert.equal(json.dispatch_retries.unattributed, 1);
});

test('output never contains message content', () => {
  const { raw } = run([
    user(0, chan('MSG-A', 'urgent', 'dispatch', `P0 ${T1} ${SECRET}`)),
    asst(3, [use('u1', 'mcp__fleet__reply', { message_id: 'MSG-A', content: SECRET })]),
    user(4, [res('u1', false)]),
  ]);
  assert.ok(!raw.includes(SECRET));
});

const T2 = '3'.repeat(26);
const retr = (j) => j.dispatch_retries;

test('F1 retry window slides from the latest denial, not the first', () => {
  const task = `Fleet-Task: ${T1}`;
  const day = 86400;
  const { json } = run([
    asst(-2 * day, [use('d1', 'Agent', { prompt: task })]), user(-2 * day + 1, [res('d1', true)]),
    asst(-0.9 * day, [use('d2', 'Agent', { prompt: task })]), user(-0.9 * day + 1, [res('d2', true)]),
    asst(-0.9 * day + 10, [use('d3', 'Agent', { prompt: task })]), user(-0.9 * day + 11, [res('d3', false)]),
  ], ['--days', '3']);
  assert.equal(retr(json).max, 1);
});

test('F1 parallel send before the error result is not a retry', () => {
  const task = `Fleet-Task: ${T1}`;
  const { json } = run([
    asst(0, [use('d1', 'Agent', { prompt: task }), use('d2', 'Agent', { prompt: task })]),
    user(5, [res('d1', true), res('d2', false)]),
  ]);
  assert.equal(retr(json).max, 0);
});

test('F2 denied ticket with zero resends counts in the mean', () => {
  const { json } = run([
    asst(0, [use('d1', 'Agent', { prompt: `Fleet-Task: ${T1}` })]), user(1, [res('d1', true)]),
    asst(2, [use('d2', 'Agent', { prompt: `Fleet-Task: ${T2}` })]), user(3, [res('d2', true)]),
    asst(4, [use('d3', 'Agent', { prompt: `Fleet-Task: ${T2}` })]), user(5, [res('d3', false)]),
    asst(6, [use('d4', 'Agent', { prompt: `Fleet-Task: ${T2}` })]), user(7, [res('d4', false)]),
  ]);
  assert.deepEqual([retr(json).n, retr(json).mean], [2, 1]);
});

test('F3 fleet dispatch does not take the first ULID in text as its ticket', () => {
  const { json } = run([
    asst(0, [use('d1', 'mcp__fleet__dispatch', { task: `depends on ${T1}` })]), user(1, [res('d1', true)]),
    asst(2, [use('d2', 'mcp__fleet__dispatch', { task: `depends on ${T1}` })]), user(3, [res('d2', false)]),
  ]);
  assert.equal(retr(json).unattributed, 1);
  assert.equal(retr(json).status, '未量到');
});

test('F4 P0 without message_id is recorded and acked by channel task_id', () => {
  const tag = `<channel source="fleet" priority="urgent" kind="dispatch" task_id="${T1}">P0 go</channel>`;
  const { json } = run([user(0, tag), asst(7, [use('u1', 'mcp__fleet__task_progress', { task_id: T1 })])]);
  assert.equal(json.p0_first_ack_seconds.max, 7);
});

test('F4 body ULID equal to message id is kept when it is the task', () => {
  const { json } = run([
    user(0, chan(T1, 'urgent', 'dispatch', `P0 ${T1}`)),
    asst(4, [use('u1', 'mcp__fleet__task_progress', { task_id: T1 })]),
  ]);
  assert.equal(json.p0_first_ack_seconds.n, 1);
  assert.equal(json.p0_first_ack_seconds.max, 4);
});

test('F5 errored ack candidate is skipped', () => {
  const { json } = run([
    user(0, chan('MSG-A', 'urgent', 'dispatch', 'P0 x')),
    asst(5, [use('u1', 'mcp__fleet__reply', { message_id: 'MSG-A' })]), user(6, [res('u1', true)]),
    asst(30, [use('u2', 'mcp__fleet__reply', { message_id: 'MSG-A' })]), user(31, [res('u2', false)]),
  ]);
  assert.equal(json.p0_first_ack_seconds.max, 30);
});

test('F6 ack recorded before the P0 at the same timestamp does not qualify', () => {
  const { json } = run([
    asst(0, [use('u1', 'mcp__fleet__reply', { message_id: 'MSG-A' })]),
    user(0, chan('MSG-A', 'urgent', 'dispatch', 'P0 x')),
  ]);
  assert.equal(json.p0_first_ack_seconds.status, '未量到');
});

test('F7 dispatch P0 uses a literal substring', () => {
  const { json } = run([user(0, chan('MSG-A', 'normal', 'dispatch', 'fix P0_hotfix'))]);
  assert.equal(json.p0_first_ack_seconds.seen, 1);
});

test('F8 future-dated events are excluded', () => {
  const { json } = run([
    user(0, chan('MSG-A', 'urgent', 'dispatch', 'P0 x')),
    asst(36000, [use('u1', 'mcp__fleet__reply', { message_id: 'MSG-A' })]),
  ]);
  assert.equal(json.p0_first_ack_seconds.status, '未量到');
});

test('R2-2 Fleet-Task allows a tab, rejects a 27-char token', () => {
  const { json } = run([
    asst(0, [use('d1', 'Agent', { prompt: `Fleet-Task:\t${T1}` })]), user(1, [res('d1', true)]),
    asst(2, [use('d2', 'Agent', { prompt: `Fleet-Task:\t${T1}` })]), user(3, [res('d2', false)]),
    asst(4, [use('d3', 'Agent', { prompt: `Fleet-Task: ${T2}X` })]), user(5, [res('d3', true)]),
  ]);
  assert.deepEqual([retr(json).n, retr(json).max, retr(json).unattributed], [1, 1, 1]);
});

test('R2-3 quoted mid-text channel and data-source are not counted', () => {
  const { json } = run([
    user(0, `see this: ${chan('MSG-Q', 'urgent', 'dispatch', 'P0 x')}`),
    user(1, '<channel data-source="fleet" message_id="MSG-D" priority="urgent" kind="dispatch">P0 y</channel>'),
  ]);
  assert.equal(json.p0_first_ack_seconds.seen, 0);
});

test('R2-3 channel after a newline or leading space still counts', () => {
  const { json } = run([user(0, `hi\n${chan('MSG-N', 'urgent', 'dispatch', 'P0 x')}`), user(1, `  ${chan('MSG-M', 'urgent', 'dispatch', 'P0 y')}`)]);
  assert.equal(json.p0_first_ack_seconds.seen, 2);
});

function runFiles(files, extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-'));
  for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), lines.map((l) => JSON.stringify(l)).join('\n'));
  return JSON.parse(execFileSync('node', [SCRIPT, '--transcripts', dir, '--seat', 'pilot', '--json', ...extra], { encoding: 'utf8' }));
}

test('R3-1 pre-window send pairs with an in-window error result', () => {
  const task = `Fleet-Task: ${T1}`;
  const json = runFiles({ 's.jsonl': [
    asst(-86400, [use('d1', 'Agent', { prompt: task })]), user(-80000, [res('d1', true)]),
    asst(-1000, [use('d2', 'Agent', { prompt: task })]), user(-990, [res('d2', false)]),
  ] }, ['--days', '1']);
  assert.deepEqual([retr(json).n, retr(json).max], [1, 1]);
});

test('R3-2 cross-file same timestamp is not an ack', () => {
  const json = runFiles({
    'a.jsonl': [user(0, chan('MSG-A', 'urgent', 'dispatch', 'P0 x'))],
    'b.jsonl': [asst(0, [use('u1', 'mcp__fleet__reply', { message_id: 'MSG-A' })])],
  });
  assert.equal(json.p0_first_ack_seconds.status, '未量到');
});

test('R3-3 Parent-Fleet-Task and ULID followed by underscore do not bind', () => {
  const { json } = run([
    asst(0, [use('d1', 'Agent', { prompt: `Parent-Fleet-Task: ${T1}` })]), user(1, [res('d1', true)]),
    asst(2, [use('d2', 'Agent', { prompt: `Fleet-Task: ${T1}_x` })]), user(3, [res('d2', true)]),
  ]);
  assert.equal(retr(json).unattributed, 2);
});

test('R3-4 attribute names are looked up whole, not inside another value', () => {
  const tag = '<channel source="fleet" note="x priority=" priority="urgent" message_id="MSG-V">P0 go</channel>';
  const { json } = run([user(0, tag)]);
  assert.equal(json.p0_first_ack_seconds.seen, 1);
});

test('R4-1 only in-window denials qualify a resend', () => {
  const task = `Fleet-Task: ${T1}`;
  const json = runFiles({ 's.jsonl': [
    asst(-84100, [use('d1', 'Agent', { prompt: task })]), user(-84000, [res('d1', true)]),
    asst(-82000, [use('d2', 'Agent', { prompt: task })]), user(-81990, [res('d2', false)]),
    asst(-1000, [use('d3', 'Agent', { prompt: task })]), user(-990, [res('d3', true)]),
  ] }, ['--days', '1']);
  assert.deepEqual([retr(json).n, retr(json).max], [1, 0]);
});

test('R4-3 a ULID with a hyphen suffix in a P0 body is not that ULID', () => {
  const { json } = run([
    user(0, chan('MSG-H', 'urgent', 'dispatch', `P0 Fleet-Task: ${T1}-old`)),
    asst(5, [use('u1', 'mcp__fleet__task_progress', { task_id: T1 })]),
  ]);
  assert.equal(json.p0_first_ack_seconds.status, '未量到');
});

test('R4-4 the same tool_use id in two transcripts keeps its own result', () => {
  const json = runFiles({
    'a.jsonl': [asst(0, [use('x1', 'Agent', { prompt: `Fleet-Task: ${T1}` })]), user(1, [res('x1', true)])],
    'b.jsonl': [asst(10, [use('x1', 'Bash', { command: 'true' })]), user(400, [res('x1', false)])],
  });
  assert.equal(retr(json).n, 1);
  assert.equal(json.longest_foreground_wait.top[0].seconds, 390);
});

test('R4-2 a send older than the lookback still resolves its in-window error', () => {
  const task = `Fleet-Task: ${T1}`;
  const json = runFiles({ 's.jsonl': [
    asst(-86400 * 3, [use('d1', 'Agent', { prompt: task }), use('b1', 'Bash', { command: 'x' })]),
    user(-1000, [res('d1', true), res('b1', false)]),
    asst(-990, [use('d2', 'Agent', { prompt: task })]), user(-980, [res('d2', false)]),
  ] }, ['--days', '1']);
  assert.deepEqual([retr(json).n, retr(json).max], [1, 1]);
  assert.equal(json.longest_foreground_wait.top[0].tool, 'Agent');
});
