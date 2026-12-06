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
