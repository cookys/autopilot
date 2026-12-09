'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  decideNoOpRerun, normalizedCommand, isFullSuite, commandKey, evidenceTokens, hasNewEvidence, REASON,
} = require('./no-op-rerun.js');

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

test('(a) default shadow mode downgrades block to would_block; warn mode downgrades to warn', () => {
  const store = fresh();
  const cmd = 'npm test -- src/a.test.js';
  decideNoOpRerun({ phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store });
  const hit = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store });
  assert.equal(hit.decision, 'would_block');
  assert.equal(hit.rule, 'a');
  const warned = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store, mode: 'warn' });
  assert.equal(warned.decision, 'warn');
  assert.equal(warned.rule, 'a');
});

test('(b) partial coverage does not block the suite; complete affected coverage does; a new HEAD allows it', () => {
  const partial = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0, store: partial, mode: 'block',
  });
  const open = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store: partial, mode: 'block' });
  assert.equal(open.decision, 'allow');
  assert.equal(open.rule, null);

  const store = fresh();
  const range = ['src/a.test.js', 'src/b.test.js'];
  const rec = { phase: 'record', worktreeReal: WT, head: HEAD, exitCode: 0, store, mode: 'block', affectedRange: range };
  decideNoOpRerun({ ...rec, command: 'npm test -- src/a.test.js' });
  const half = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store, mode: 'block' });
  assert.equal(half.decision, 'allow');
  assert.equal(half.rule, null);
  decideNoOpRerun({ ...rec, command: 'npm test -- src/b.test.js' });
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

test('(b) bun test and a real quality-pipeline invocation are full suites only when the range is covered', () => {
  const store = fresh();
  const range = ['src/a.test.js'];
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store, mode: 'block', affectedRange: range,
  });
  assert.equal(decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'bun test', store, mode: 'block' }).rule, 'b');
  assert.equal(decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'node scripts/quality-pipeline.js', store, mode: 'block' }).rule, 'b');
  assert.equal(isFullSuite('cat skills/quality-pipeline/SKILL.md'), false);
  assert.equal(isFullSuite('echo quality-pipeline'), false);
  const cat = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'cat skills/quality-pipeline/SKILL.md', store, mode: 'block',
  });
  assert.equal(cat.decision, 'allow');
  assert.equal(cat.rule, null);
  assert.equal(isFullSuite('npm test -- --testPathPattern=src/b'), false);
  assert.equal(isFullSuite('node scripts/quality-pipeline.js --fast'), false);
  const filtered = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test -- --testPathPattern=src/b', store, mode: 'block',
  });
  assert.equal(filtered.decision, 'allow');
  assert.equal(filtered.rule, null);
  assert.equal(isFullSuite('npm test --watchAll=false'), true);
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

test('(2) masked failure and skipped selector do not paint the suite green', () => {
  const store = fresh();
  const range = ['src/a.test.js'];
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js || true', exitCode: 0,
    store, mode: 'block', affectedRange: range,
  });
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test; echo done', exitCode: 0,
    store, mode: 'block', affectedRange: range,
  });
  assert.deepEqual(store.green, {});
  const suite = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store, mode: 'block' });
  assert.equal(suite.decision, 'allow');
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- --testPathPattern=skipped', exitCode: 0,
    store, mode: 'block', affectedRange: range,
  });
  const afterSkip = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store, mode: 'block' });
  assert.equal(afterSkip.decision, 'allow');
  assert.equal(afterSkip.rule, null);
  const plain = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store: plain, mode: 'block',
  });
  const again = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', store: plain, mode: 'block',
  });
  assert.equal(again.rule, 'a');
});

test('(3) a HEAD change during the invocation does not record; a matching start HEAD does', () => {
  const cmd = 'npm test -- src/a.test.js';
  const moved = fresh();
  decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: moved, mode: 'block', toolUseId: 'inv-1' });
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD2, command: cmd, exitCode: 0, store: moved, mode: 'block', toolUseId: 'inv-1',
  });
  const blocked = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD2, command: cmd, store: moved, mode: 'block' });
  assert.equal(blocked.decision, 'allow');

  const stable = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store: stable, mode: 'block',
    toolUseId: 'inv-2', startHead: HEAD,
  });
  const hit = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: stable, mode: 'block' });
  assert.equal(hit.rule, 'a');
  const drifted = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store: drifted, mode: 'block',
    toolUseId: 'inv-3', startHead: HEAD2,
  });
  const miss = decideNoOpRerun({ phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: drifted, mode: 'block' });
  assert.equal(miss.decision, 'allow');
});

test('(4) cd targets do not share a receipt; an unresolved cd records nothing', () => {
  const headFor = (dir) => (dir.endsWith('/a') || dir.endsWith('/b') ? HEAD : '');
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'cd /wt/a && npm test', exitCode: 0,
    store, mode: 'block', headFor,
  });
  const other = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'cd /wt/b && npm test', store, mode: 'block', headFor,
  });
  assert.equal(other.decision, 'allow');
  const same = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'cd /wt/a && npm test', store, mode: 'block', headFor,
  });
  assert.equal(same.rule, 'a');
  const loose = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'cd - && npm test', exitCode: 0, store: loose, mode: 'block',
  });
  assert.deepEqual(loose.green, {});
  const again = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'cd - && npm test', store: loose, mode: 'block',
  });
  assert.equal(again.decision, 'allow');
});

test('(8) the same session with a different turn does not warn; the same turn does', () => {
  const store = fresh();
  const body = '結果已綠';
  const first = decideNoOpRerun({
    phase: 'message', worktreeReal: WT, head: HEAD, turnId: 'sess-1#turn-1', taskId: 'T1', body, store, mode: 'block',
  });
  assert.equal(first.decision, 'allow');
  const otherTurn = decideNoOpRerun({
    phase: 'message', worktreeReal: WT, head: HEAD, turnId: 'sess-1#turn-2', taskId: 'T1', body, store, mode: 'block',
  });
  assert.equal(otherTurn.decision, 'allow');
  const sameTurn = decideNoOpRerun({
    phase: 'message', worktreeReal: WT, head: HEAD, turnId: 'sess-1#turn-1', taskId: 'T1', body, store, mode: 'block',
  });
  assert.equal(sameTurn.rule, 'c');
});

test('(9) rc evidence keeps the whole command; prose is not evidence', () => {
  assert.deepEqual(evidenceTokens('2 updates'), []);
  const a = '0 npm test -- src/a.test.js';
  const b = '0 npm test -- src/b.test.js';
  assert.ok(evidenceTokens(a).includes(a));
  assert.equal(hasNewEvidence(b, evidenceTokens(a)), true);
  assert.equal(hasNewEvidence('2 updates', evidenceTokens(a)), false);
  const store = fresh();
  const base = { phase: 'message', worktreeReal: WT, head: HEAD, turnId: 'turn-ev', taskId: 'T1', store, mode: 'block' };
  decideNoOpRerun({ ...base, body: a });
  const otherCmd = decideNoOpRerun({ ...base, body: b });
  assert.equal(otherCmd.decision, 'allow');
  const prose = decideNoOpRerun({ ...base, body: '2 updates' });
  assert.equal(prose.rule, 'c');
});

test('(10) an earlier body repeated after a different report still warns', () => {
  const store = fresh();
  const base = { phase: 'message', worktreeReal: WT, head: HEAD, turnId: 'turn-alt', taskId: 'T1', store, mode: 'block' };
  assert.equal(decideNoOpRerun({ ...base, body: 'abc1234' }).decision, 'allow');
  assert.equal(decideNoOpRerun({ ...base, body: 'def5678' }).decision, 'allow');
  const third = decideNoOpRerun({ ...base, body: 'abc1234' });
  assert.equal(third.rule, 'c');
  const freshSha = decideNoOpRerun({ ...base, body: 'abc1234\n0 npm test -- src/c.test.js' });
  assert.equal(freshSha.decision, 'allow');
});

test('(11) a symlinked state dir is not written; a symlinked receipt does not truncate its target', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'noop-state-'));
  const secret = path.join(root, 'secret');
  fs.writeFileSync(secret, 'keep');
  const linkDir = path.join(root, 'linked-state');
  fs.symlinkSync(root, linkDir);
  const cmd = 'npm test -- src/a.test.js';
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, stateDir: linkDir, mode: 'block',
  });
  const skipped = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, stateDir: linkDir, mode: 'block',
  });
  assert.equal(skipped.decision, 'allow');
  assert.equal(fs.readFileSync(secret, 'utf8'), 'keep');

  const dir = path.join(root, 'private');
  fs.mkdirSync(dir, 0o700);
  const norm = normalizedCommand(cmd);
  const file = path.join(dir, `${commandKey(WT, HEAD, norm)}.json`);
  fs.symlinkSync(secret, file);
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, stateDir: dir, mode: 'block',
  });
  assert.equal(fs.readFileSync(secret, 'utf8'), 'keep');
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
});

test('effective-head-pin: a cd target HEAD change does not record; a stable target does', () => {
  const repoB = '/wt/repoB';
  const cmd = 'cd /wt/repoB && npm test -- src/a.test.js';
  const moving = { [WT]: HEAD, [repoB]: HEAD };
  const headFor = (dir) => moving[dir] || '';
  const changed = fresh();
  decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: changed, mode: 'block',
    toolUseId: 'pin-move', headFor,
  });
  moving[repoB] = HEAD2;
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store: changed, mode: 'block',
    toolUseId: 'pin-move', headFor,
  });
  const afterMove = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: changed, mode: 'block', headFor,
  });
  assert.equal(afterMove.decision, 'allow');
  assert.deepEqual(changed.green, {});

  const stableHeads = { [WT]: HEAD, [repoB]: HEAD };
  const stableFor = (dir) => stableHeads[dir] || '';
  const stable = fresh();
  decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: stable, mode: 'block',
    toolUseId: 'pin-stay', headFor: stableFor,
  });
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: cmd, exitCode: 0, store: stable, mode: 'block',
    toolUseId: 'pin-stay', headFor: stableFor,
  });
  const hit = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: cmd, store: stable, mode: 'block', headFor: stableFor,
  });
  assert.equal(hit.rule, 'a');
});

test('filtered-file-coverage: a name filter does not credit the file; the unfiltered file does', () => {
  const range = ['src/a.test.js'];
  const filteredCmd = 'npm test -- src/a.test.js --testNamePattern=one';
  const fileCmd = 'npm test -- src/a.test.js';
  const filtered = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: filteredCmd, exitCode: 0,
    store: filtered, mode: 'block', affectedRange: range,
  });
  const suite = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store: filtered, mode: 'block',
  });
  assert.equal(suite.decision, 'allow');
  assert.equal(suite.rule, null);
  const exact = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: filteredCmd, store: filtered, mode: 'block',
  });
  assert.equal(exact.rule, 'a');

  const plain = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: fileCmd, exitCode: 0,
    store: plain, mode: 'block', affectedRange: range,
  });
  const covered = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store: plain, mode: 'block',
  });
  assert.equal(covered.rule, 'b');
});

test('test-prefixed-selector: testsOther is a selector; npm test and npm run test stay full suites', () => {
  assert.equal(isFullSuite('npm run test -- testsOther'), false);
  assert.equal(isFullSuite('npm test testsOther'), false);
  assert.equal(isFullSuite('npm test'), true);
  assert.equal(isFullSuite('npm run test'), true);
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store, mode: 'block', affectedRange: ['src/a.test.js'],
  });
  const named = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm run test -- testsOther', store, mode: 'block',
  });
  assert.equal(named.decision, 'allow');
  assert.equal(named.rule, null);
  const suite = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm run test', store, mode: 'block',
  });
  assert.equal(suite.rule, 'b');
});

test('custom-script-suite-conflation: npm run test:e2e is not a full suite and is not blocked by a partial receipt', () => {
  assert.equal(isFullSuite('npm run test:e2e'), false);
  assert.equal(isFullSuite('bun test'), true);
  assert.equal(isFullSuite('npm t'), true);
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store, mode: 'block', affectedRange: ['src/a.test.js'],
  });
  const e2e = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm run test:e2e', store, mode: 'block',
  });
  assert.equal(e2e.decision, 'allow');
  assert.equal(e2e.rule, null);
});

test('preserve-argument-boundaries: quoted paths stay one token; executable quotes share a key', () => {
  assert.notEqual(normalizedCommand('pytest "a b.py"'), normalizedCommand('pytest a b.py'));
  assert.equal(normalizedCommand('pytest "a b.py"'), normalizedCommand("pytest 'a b.py'"));
  assert.equal(commandKey(WT, HEAD, normalizedCommand("'pytest' \"a b.py\"")), commandKey(WT, HEAD, normalizedCommand('pytest "a b.py"')));
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'pytest "a b.py"', exitCode: 0, store, mode: 'block',
  });
  const split = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'pytest a b.py', store, mode: 'block',
  });
  assert.equal(split.decision, 'allow');
  const same = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: "'pytest' 'a b.py'", store, mode: 'block',
  });
  assert.equal(same.rule, 'a');
});

test('directory-stack-context: pushd and popd record nothing and do not block the original tree', () => {
  const store = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'pushd /wt/repoB && npm test', exitCode: 0,
    store, mode: 'block',
  });
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'popd && npm test', exitCode: 0,
    store, mode: 'block',
  });
  assert.deepEqual(store.green, {});
  const original = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test', store, mode: 'block',
  });
  assert.equal(original.decision, 'allow');
  const again = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'pushd /wt/repoB && npm test', store, mode: 'block',
  });
  assert.equal(again.decision, 'allow');
  assert.equal(again.rule, null);
});

test('mixed-test-chain: rule a blocks only when every segment is green', () => {
  const chain = 'npm test -- src/a.test.js && npm test -- src/b.test.js';
  const partial = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store: partial, mode: 'block',
  });
  const open = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: chain, store: partial, mode: 'block',
  });
  assert.equal(open.decision, 'allow');
  assert.equal(open.rule, null);
  const full = fresh();
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store: full, mode: 'block',
  });
  decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/b.test.js', exitCode: 0,
    store: full, mode: 'block',
  });
  const hit = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: chain, store: full, mode: 'block',
  });
  assert.equal(hit.rule, 'a');
});

test('mixed-test-chain: rule b blocks only when every segment is a covered suite', () => {
  const range = ['src/a.test.js'];
  const seed = (store) => decideNoOpRerun({
    phase: 'record', worktreeReal: WT, head: HEAD, command: 'npm test -- src/a.test.js', exitCode: 0,
    store, mode: 'block', affectedRange: range,
  });
  const partial = fresh();
  seed(partial);
  const open = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test && npm test -- src/b.test.js',
    store: partial, mode: 'block',
  });
  assert.equal(open.decision, 'allow');
  assert.equal(open.rule, null);
  assert.equal(isFullSuite('npm test && npm test -- src/b.test.js'), false);
  const full = fresh();
  seed(full);
  const hit = decideNoOpRerun({
    phase: 'check', worktreeReal: WT, head: HEAD, command: 'npm test && npm test', store: full, mode: 'block',
  });
  assert.equal(hit.rule, 'b');
  assert.equal(isFullSuite('npm test && npm test'), true);
});
