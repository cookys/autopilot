'use strict';
// handoff-profiles in-flight list (01MAAE7WCHB03SAE2VWY40GJ41):
//   the 在途 list read `fleet tasks --json` unfiltered — the PM seat's board is multi-megabytes, it overflowed
//   the old 4 MiB spawnSync buffer (ENOBUFS), and the last handoffs shipped an empty in-flight list.
//   Fix: scope the read to this seat (--assignee <seat>, --mine when the seat is not resolvable from the env),
//   raise the buffer to 64 MiB, and on a still-failed read name it in the handoff instead of leaving it blank.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isolateTmp } = require('../test-tmp');
isolateTmp('hpc-');
const common = require('./common.js');
const worker = require('./worker.js');
const pm = require('./pm.js');

// Point FLEET_BIN at a shell stub (the profile runners resolve the binary from env.FLEET_BIN, see fleet-task.js bin()).
// AUTOPILOT_FLEET_BIN is set alongside, the way the compaction-handoff tests do, though this module reads FLEET_BIN.
function withFleetStub(d, { out, fail, log } = {}) {
  const bin = path.join(d, 'fleet');
  const lines = ['#!/bin/sh'];
  if (log) lines.push(`printf '%s\\n' "$*" >> "${log}"`);
  if (fail !== undefined) { lines.push('echo stub-fail >&2'); lines.push(`exit ${fail}`); }
  else if (out) lines.push(`cat "${out}"`);
  else lines.push('echo "[]"');
  fs.writeFileSync(bin, lines.join('\n') + '\n', { mode: 0o755 });
  return bin;
}

// A fleet board big enough to have overflowed the old 4 MiB buffer but inside the 64 MiB cap.
function bigTasksFile(d, bytes = 6 * 1024 * 1024) {
  const rows = [];
  let i = 0;
  for (;;) {
    const row = { task_id: `01MAAE${String(i).padStart(18, 'A')}`, state: 'running', title: 'x'.repeat(19000), waiting_on: { kind: 'impl', target: `t${i}` } };
    rows.push(row);
    i += 1;
    const est = JSON.stringify(rows).length;
    if (est > bytes) break;
  }
  const f = path.join(d, 'big-tasks.json');
  fs.writeFileSync(f, JSON.stringify(rows));
  return f;
}

const baseEnv = (d, bin, extra = {}) => ({ HOME: d, FLEET_BIN: bin, AUTOPILOT_FLEET_BIN: bin, ...extra });

test('in-flight list survives a >4MiB board (was ENOBUFS, empty list)', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-big-'));
  const bin = withFleetStub(d, { out: bigTasksFile(d) });
  const sec = common.inFlightSource({ timeoutMs: 10000, cwd: d, sessionId: 'S1', env: baseEnv(d, bin, { FLEET_ADDRESS: 'ns/courier/member1' }) });
  assert.notStrictEqual(sec.status, 'unavailable', JSON.stringify(sec));
  assert.ok(Array.isArray(sec.waiting_on), `waiting_on must be an array, got ${JSON.stringify(sec.waiting_on)}`);
  assert.ok(sec.waiting_on.length > 0, 'in-flight list must not be empty on a big board');
  assert.ok(!/ENOBUFS/.test(sec.reason || ''), `must not be a buffer failure: ${sec.reason}`);
});

test('tasks read is scoped to this seat: --assignee <seat> when resolvable, --mine otherwise', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-filter-'));
  const out = path.join(d, 'tasks.json');
  fs.writeFileSync(out, '[{"task_id":"01MAAEAAAAAAAAAAAAAAAAAA","waiting_on":{"kind":"impl"}}]');
  assert.deepStrictEqual(common.taskFilterArgs({ FLEET_ADDRESS: 'ns/courier/member1' }), ['tasks', '--assignee', 'ns/courier/member1', '--json']);
  assert.deepStrictEqual(common.taskFilterArgs({}), ['tasks', '--mine', '--json']);

  const log1 = path.join(d, 'args-assignee.log');
  const bin1 = withFleetStub(d, { out, log: log1 });
  common.inFlightSource({ timeoutMs: 5000, cwd: d, sessionId: 'S1', env: baseEnv(d, bin1, { FLEET_ADDRESS: 'ns/courier/member1' }) });
  assert.match(fs.readFileSync(log1, 'utf8'), /--assignee[ \t]+ns\/courier\/member1/, 'spawned args must carry --assignee');

  const log2 = path.join(d, 'args-mine.log');
  const bin2 = withFleetStub(d, { out, log: log2 });
  common.inFlightSource({ timeoutMs: 5000, cwd: d, sessionId: 'S1', env: baseEnv(d, bin2, {}) });
  assert.match(fs.readFileSync(log2, 'utf8'), /--mine/, 'spawned args must carry --mine when the seat is unresolved');
});

test('a failed tasks read names itself in the handoff instead of leaving the list blank', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-fail-'));
  const bin = withFleetStub(d, { fail: 3 });
  const sec = common.inFlightSource({ timeoutMs: 5000, cwd: d, sessionId: 'S1', env: baseEnv(d, bin, { FLEET_ADDRESS: 'ns/courier/member1' }) });
  assert.strictEqual(sec.waiting_on, 'unknown');
  assert.match(sec.reason || '', /在途清單讀取失敗/, `reason must name the failure, got: ${sec.reason}`);
  assert.notStrictEqual(sec.status, 'ok');
});

test('worker last_operator: last own user message, clipped to 300 chars', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-op-'));
  const dir = path.join(d, 'S1'); fs.mkdirSync(dir);
  const tp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(tp, [
    JSON.stringify({ type: 'user', message: { content: 'first' } }),
    JSON.stringify({ type: 'assistant', message: { content: 'done' } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }),
    JSON.stringify({ type: 'user', message: { content: 'x'.repeat(400) } }),
  ].join('\n'));
  assert.strictEqual(worker.lastOperator(tp, 'S1').length, 300);
  assert.match(worker.lastOperator(tp, 'S1'), /^x+$/);
});

test('worker last_operator: other-seat transcript and missing transcript give empty, no throw', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-op2-'));
  const dir = path.join(d, 'OTHER'); fs.mkdirSync(dir);
  const tp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: 'secret' } }) + '\n');
  assert.strictEqual(worker.lastOperator(tp, 'S1'), '');
  assert.strictEqual(worker.lastOperator(path.join(d, 'nope.jsonl'), 'S1'), '');
  assert.strictEqual(worker.lastOperator(undefined, 'S1'), '');
  assert.strictEqual(worker.lastOperator(tp, undefined), '');
});

test('worker profile tasks read is scoped the same way and still writes on failure', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-worker-'));
  const rows = [{ task_id: '01MAAEAAAAAAAAAAAAAAAAAA', state: 'running', title: 'open', assignee_addr: 'ns/courier/member1' }];
  const out = path.join(d, 'tasks.json');
  fs.writeFileSync(out, JSON.stringify(rows));
  const log = path.join(d, 'worker-args.log');
  const bin = withFleetStub(d, { out, log });
  const res = worker.collect({ seat: 'member1', timeoutMs: 5000, cwd: d, env: baseEnv(d, bin, { FLEET_ADDRESS: 'ns/courier/member1' }), sessionId: 'S1' });
  assert.strictEqual(res.sources.tasks.status, 'ok', JSON.stringify(res.sources.tasks));
  assert.match(fs.readFileSync(log, 'utf8'), /--assignee[ \t]+ns\/courier\/member1/);
  const res2 = worker.collect({ seat: 'lane--claude', timeoutMs: 5000, cwd: d, env: baseEnv(d, withFleetStub(d, { fail: 3 })), sessionId: 'S1' });
  assert.strictEqual(res2.sources.tasks.status, 'unavailable');
  assert.match(res2.sources.tasks.reason || '', /ENOBUFS|exit/);
});

test('worker lastOperatorResult: supplied-but-failed transcripts name the cause; unsupplied does not', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-op3-'));
  const dir = path.join(d, 'S1'); fs.mkdirSync(dir);
  const tp = path.join(dir, 'transcript.jsonl');
  // no user message
  fs.writeFileSync(tp, JSON.stringify({ type: 'assistant', message: { content: 'hi' } }) + '\n');
  assert.deepStrictEqual(worker.lastOperatorResult(tp, 'S1'), { text: '', error: `transcript has no user message: ${tp}` });
  // unreadable
  const missing = path.join(dir, 'missing.jsonl');
  assert.match(worker.lastOperatorResult(missing, 'S1').error || '', /transcript unreadable/);
  // other-seat
  const other = path.join(d, 'OTHER', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, JSON.stringify({ type: 'user', message: { content: 'secret' } }) + '\n');
  assert.match(worker.lastOperatorResult(other, 'S1').error || '', /not-own-session/);
  // not supplied: no marker (callers keep today's empty behaviour)
  assert.deepStrictEqual(worker.lastOperatorResult(undefined, 'S1'), { text: '', error: null });
  assert.deepStrictEqual(worker.lastOperatorResult('', 'S1'), { text: '', error: null });
  // happy path: no error
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: '先做 P2' } }) + '\n');
  assert.deepStrictEqual(worker.lastOperatorResult(tp, 'S1'), { text: '先做 P2', error: null });
});

test('pm collect: supplied unreadable transcriptPath sets last_operator_error; valid/no path do not', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-pm-op-'));
  const bin = withFleetStub(d, {});
  const env = baseEnv(d, bin, { FLEET_ADDRESS: 'ns/courier/pm--claude' });
  const args = { seat: 'pm--claude', timeoutMs: 5000, cwd: d, env, sessionId: 'S1' };
  const bad = pm.collect({ ...args, transcriptPath: path.join(d, 'S1', 'missing.jsonl') });
  assert.match(bad.last_operator_error || '', /transcript unreadable/);
  const dir = path.join(d, 'S1'); fs.mkdirSync(dir, { recursive: true });
  const tp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: '先做 P2' } }) + '\n');
  const good = pm.collect({ ...args, transcriptPath: tp });
  assert.strictEqual(good.last_operator_error, undefined);
  const none = pm.collect(args);
  assert.strictEqual(none.last_operator_error, undefined);
});
test('worker collect: last_operator_error is set only when a supplied transcript fails', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-op4-'));
  const bin = withFleetStub(d, {});
  const env = baseEnv(d, bin, { FLEET_ADDRESS: 'ns/courier/member1' });
  const bad = worker.collect({ seat: 'member1', timeoutMs: 5000, cwd: d, env, sessionId: 'S1', transcriptPath: path.join(d, 'S1', 'missing.jsonl') });
  assert.strictEqual(bad.last_operator, '');
  assert.match(bad.last_operator_error || '', /unreadable/);
  const none = worker.collect({ seat: 'member1', timeoutMs: 5000, cwd: d, env, sessionId: 'S1' });
  assert.strictEqual(none.last_operator_error, undefined);
});
