'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideNoOpRerun, normalizedCommand, REASON } = require('./no-op-rerun.js');

const WT = '/wt/repo';
const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function fresh() {
  return { green: {}, range: {}, msg: {} };
}

test('(a) same key already green blocks; a different command allows; a new HEAD allows', () => {
  const store = fresh();
  const cmd = 'npm test -- src/a.test.js';
  decideNoOpRerun({ phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store, mode: 'block' });
  const again = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store, mode: 'block' });
  assert.equal(again.decision, 'block');
  assert.equal(again.rule, 'a');
  assert.equal(again.reason, REASON);
  const other = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test -- src/b.test.js', store, mode: 'block' });
  assert.equal(other.decision, 'allow');
  const moved = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD2, command: cmd, store, mode: 'block' });
  assert.equal(moved.decision, 'allow');
});

test('(a) quoted and spaced commands share one normalized key', () => {
  assert.equal(normalizedCommand('timeout 120 npm   test'), normalizedCommand("timeout 120 'npm' test"));
  const store = fresh();
  decideNoOpRerun({ phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm   test -- src/a.test.js', exitCode: 0, store, mode: 'block' });
  const hit = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: "'npm' test -- src/a.test.js", store, mode: 'block' });
  assert.equal(hit.rule, 'a');
});

test('(a) default warn mode downgrades the block', () => {
  const store = fresh();
  const cmd = 'npm test -- src/a.test.js';
  decideNoOpRerun({ phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store });
  const hit = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store });
  assert.equal(hit.decision, 'warn');
  assert.equal(hit.rule, 'a');
});

test('(b) a green range blocks the full suite, allows the affected subset, and a new HEAD allows the suite', () => {
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0, store, mode: 'block',
  });
  const suite = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store, mode: 'block' });
  assert.equal(suite.decision, 'block');
  assert.equal(suite.rule, 'b');
  assert.equal(suite.reason, REASON);
  const subset = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test -- src/other.test.js', store, mode: 'block',
  });
  assert.equal(subset.decision, 'allow');
  const moved = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD2, command: 'npm test', store, mode: 'block' });
  assert.equal(moved.decision, 'allow');
});

test('(b) bun test and quality-pipeline count as a full suite', () => {
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0, store, mode: 'block',
  });
  assert.equal(decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'bun test', store, mode: 'block' }).rule, 'b');
  assert.equal(decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'node scripts/quality-pipeline.js', store, mode: 'block' }).rule, 'b');
});

test('(c) same turn and task warns; a new sha allows; a new HEAD allows', () => {
  const store = fresh();
  const base = { phase: 'message', worktreeReal: WT, turnId: 'turn-1', taskId: '01M90P27MG6F5FSGVVGADXYGSM', store, mode: 'block' };
  const first = decideNoOpRerun({ ...base, head: HEAD, body: '結果已綠' });
  assert.equal(first.decision, 'allow');
  const again = decideNoOpRerun({ ...base, head: HEAD, body: '結果已綠' });
  assert.equal(again.decision, 'warn');
  assert.equal(again.rule, 'c');
  assert.equal(again.reason, REASON);
  const withSha = decideNoOpRerun({ ...base, head: HEAD, body: '結果已綠\nabc1234' });
  assert.equal(withSha.decision, 'allow');
  const moved = decideNoOpRerun({ ...base, head: HEAD2, body: '結果已綠' });
  assert.equal(moved.decision, 'allow');
});

test('(c) a repeat with no new rc line warns', () => {
  const store = fresh();
  const base = { phase: 'message', worktreeReal: WT, head: HEAD, turnId: 'turn-1', taskId: 'T1', store, mode: 'block' };
  decideNoOpRerun({ ...base, body: '跑過了' });
  const stale = decideNoOpRerun({ ...base, body: '還是一樣' });
  assert.equal(stale.rule, 'c');
  const withRc = decideNoOpRerun({ ...base, body: '0 npm test' });
  assert.equal(withRc.decision, 'allow');
});

test('a failed command does not become a green record', () => {
  const store = fresh();
  const cmd = 'npm test -- src/a.test.js';
  decideNoOpRerun({ phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 1, store, mode: 'block' });
  const next = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store, mode: 'block' });
  assert.equal(next.decision, 'allow');
});
