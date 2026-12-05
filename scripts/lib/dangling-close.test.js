'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  stripNegations,
  mentionsFollowup,
  followupLines,
  TERMINAL_STATES,
  checkDangling,
  unreadableHeredoc,
  lazyAncestors,
} = require('./dangling-close');

const ID = '0123456789ABCDEFGHJKMNPQRS';
const ID_B = 'TTTTTTTTTTTTTTTTTTTTTTTTTT';
const SELF = 'ABCDEFGHJKMNPQRSTVWXYZ0123';

test('stripNegations removes each negated phrase and keeps the rest', () => {
  assert.equal(stripNegations('無需後續，照常結案'), '，照常結案');
  assert.equal(stripNegations('沒有後續'), '');
  assert.equal(stripNegations('沒有下一步'), '');
  assert.equal(stripNegations('無下一步'), '');
  assert.equal(stripNegations('無後續'), '');
  assert.equal(stripNegations('NO FOLLOW-UP today'), ' today');
  assert.equal(stripNegations('No Follow Up'), '');
  assert.equal(stripNegations('no next steps left'), ' left');
  assert.equal(stripNegations('No Next Step'), '');
});

test('stripNegations leaves a real follow-up phrase', () => {
  assert.equal(stripNegations('建議收尾'), '建議收尾');
  assert.equal(stripNegations('next step remains'), 'next step remains');
});

test('mentionsFollowup is false after negation stripping', () => {
  assert.equal(mentionsFollowup('無需後續'), false);
  assert.equal(mentionsFollowup('沒有後續，沒有下一步'), false);
  assert.equal(mentionsFollowup('no follow-up and no next steps'), false);
});

test('mentionsFollowup is true for each trigger', () => {
  assert.equal(mentionsFollowup('建議結案'), true);
  assert.equal(mentionsFollowup('下一步再看'), true);
  assert.equal(mentionsFollowup('後續處理'), true);
  assert.equal(mentionsFollowup('Follow-Up owner'), true);
  assert.equal(mentionsFollowup('follow up please'), true);
  assert.equal(mentionsFollowup('Next Step: ship'), true);
});

test('followupLines accepts only a whole line', () => {
  assert.deepEqual(followupLines(`  後續: task:${ID}`), [ID]);
  assert.deepEqual(followupLines(`\t後續: task:${ID_B}\n`), [ID_B]);
});

test('followupLines ignores a mention inside a sentence and a bad alphabet', () => {
  assert.deepEqual(followupLines(`請看後續: task:${ID} 謝謝`), []);
  assert.deepEqual(followupLines(`後續: task:${'I'.repeat(26)}`), []);
  assert.deepEqual(followupLines(`後續: task:${ID.slice(0, 25)}`), []);
  assert.deepEqual(followupLines('none:'), []);
});

test('TERMINAL_STATES lists the six terminal names', () => {
  assert.deepEqual(
    [...TERMINAL_STATES].sort(),
    ['accepted', 'cancelled', 'declined', 'done', 'failed', 'rejected']
  );
});

test('checkDangling is ok when the text names no follow-up', () => {
  const result = checkDangling({
    text: '無需後續，直接關閉',
    taskId: SELF,
    children: [],
    lookup: () => null,
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test('checkDangling is ok when a child is still live', () => {
  const result = checkDangling({
    text: '建議交給子任務',
    taskId: SELF,
    children: [
      { task_id: 'child-done', state: 'done' },
      { task_id: 'child-live', state: 'open' },
    ],
    lookup: () => null,
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test('checkDangling rejects a closing text with only terminal children and no line', () => {
  const result = checkDangling({
    text: '下一步請某人接手',
    taskId: SELF,
    children: [{ task_id: 'child-done', state: 'accepted' }],
    lookup: () => null,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reasons.length, 1);
  assert.match(result.reasons[0], /後續: task:<26碼>/);
  assert.match(result.reasons[0], /建議/);
  assert.match(result.reasons[0], /下一步/);
});

test('checkDangling accepts a live successor whose parent is the closing task', () => {
  const result = checkDangling({
    text: `建議\n後續: task:${ID}`,
    taskId: SELF,
    children: [{ task_id: 'c', state: 'done' }],
    lookup: (id) => (id === ID
      ? { task_id: ID, state: 'open', parent_task_id: SELF }
      : null),
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test('checkDangling accepts a live successor that relates the closing task', () => {
  const result = checkDangling({
    text: `後續建議\n後續: task:${ID}`,
    taskId: SELF,
    children: [],
    lookup: () => ({
      task_id: ID,
      state: 'blocked',
      parent_task_id: 'other',
      relates: [SELF],
    }),
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test('checkDangling rejects a cancelled successor', () => {
  const result = checkDangling({
    text: `建議\n後續: task:${ID}`,
    taskId: SELF,
    children: [],
    lookup: () => ({ task_id: ID, state: 'cancelled', parent_task_id: SELF }),
  });
  assert.equal(result.ok, false);
  assert.match(result.reasons[0], /終態 cancelled/);
});

test('checkDangling accepts a done or accepted successor linked to the closing task', () => {
  for (const state of ['done', 'accepted']) {
    const result = checkDangling({
      text: `建議\n後續: task:${ID}`,
      taskId: SELF,
      children: [],
      lookup: () => ({ task_id: ID, state, parent_task_id: SELF }),
    });
    assert.deepEqual(result, { ok: true, reasons: [] }, state);
  }
});

test('checkDangling still rejects a done successor that is not linked to the closing task', () => {
  const result = checkDangling({
    text: `建議\n後續: task:${ID}`,
    taskId: SELF,
    children: [],
    lookup: () => ({ task_id: ID, state: 'done', parent_task_id: ID_B }),
  });
  assert.equal(result.ok, false);
  assert.match(result.reasons[0], /未連到本任務/);
});

test('checkDangling accepts a done child that the text names by its first ten characters', () => {
  const result = checkDangling({
    text: `建議已處理：子單 ${ID.slice(0, 10)} done`,
    taskId: SELF,
    children: [{ task_id: ID, state: 'done' }],
    lookup: () => null,
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test('checkDangling rejects a done child when the text names a different id with the same first ten characters', () => {
  const result = checkDangling({
    text: `建議\n後續: task:${ID.slice(0, 10)}ZZZZZZZZZZZZZZZZ`,
    taskId: SELF,
    children: [{ task_id: ID, state: 'done' }],
    lookup: () => ({ task_id: `${ID.slice(0, 10)}ZZZZZZZZZZZZZZZZ`, state: 'cancelled', parent_task_id: SELF }),
  });
  assert.equal(result.ok, false);
});

test('checkDangling accepts a done child named by its full id', () => {
  const result = checkDangling({
    text: `建議已處理：子單 ${ID} done`,
    taskId: SELF,
    children: [{ task_id: ID, state: 'done' }],
    lookup: () => null,
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test('checkDangling rejects a done child the text does not name, and a named cancelled child', () => {
  const unnamed = checkDangling({
    text: '建議之後再看',
    taskId: SELF,
    children: [{ task_id: ID, state: 'done' }],
    lookup: () => null,
  });
  assert.equal(unnamed.ok, false);
  const cancelled = checkDangling({
    text: `建議：子單 ${ID.slice(0, 10)}`,
    taskId: SELF,
    children: [{ task_id: ID, state: 'cancelled' }],
    lookup: () => null,
  });
  assert.equal(cancelled.ok, false);
});

test('checkDangling rejects a successor with the wrong parent', () => {
  const result = checkDangling({
    text: `建議\n後續: task:${ID}`,
    taskId: SELF,
    children: [],
    lookup: () => ({
      task_id: ID,
      state: 'open',
      parent_task_id: 'other',
      relates: ['nope'],
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.reasons[0], /父任務或 relates/);
});

test('checkDangling rejects a missing successor and a self id', () => {
  const missing = checkDangling({
    text: `建議\n後續: task:${ID}`,
    taskId: SELF,
    children: [],
    lookup: () => null,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reasons[0], /不存在/);

  const self = checkDangling({
    text: `建議\n後續: task:${SELF}`,
    taskId: SELF,
    children: [],
    lookup: () => ({ task_id: SELF, state: 'open', parent_task_id: SELF }),
  });
  assert.equal(self.ok, false);
  assert.match(self.reasons[0], /本身/);
});

test('unreadableHeredoc flags expansion in an unquoted heredoc', () => {
  assert.equal(unreadableHeredoc('cat <<EOF\n$(date)\nEOF\n'), true);
  assert.equal(unreadableHeredoc('cat <<EOF\n`date`\nEOF\n'), true);
  assert.equal(unreadableHeredoc('cat <<EOF\n${HOME}\nEOF\n'), true);
  assert.equal(unreadableHeredoc('cat <<-EOF\n\t$HOME\nEOF\n'), true);
});

test('unreadableHeredoc ignores quoted delimiters and plain bodies', () => {
  assert.equal(unreadableHeredoc("cat <<'EOF'\n$(date)\nEOF\n"), false);
  assert.equal(unreadableHeredoc('cat <<"EOF"\n`date`\nEOF\n'), false);
  assert.equal(unreadableHeredoc("cat <<\\EOF\n${HOME}\nEOF\n"), false);
  assert.equal(unreadableHeredoc('cat <<EOF\necho hi\nEOF\n'), false);
  assert.equal(unreadableHeredoc('echo $HOME'), false);
});

test('lazyAncestors walks the parent chain lazily, stops at a cycle or the depth cap, and treats unreadable as not an ancestor', () => {
  const rows = { a: 'b', b: 'c', c: null, x: 'y', y: 'x' };
  const calls = [];
  const show = (id) => { calls.push(id); return id in rows ? { ok: true, task: { parent_task_id: rows[id] } } : { ok: false }; };
  const anc = lazyAncestors('a', show);
  assert.equal(calls.length, 0, 'nothing is read until has() is asked');
  assert.equal(anc.has('b'), true);
  assert.deepEqual(calls, ['a'], 'stops reading once the asked id is found');
  assert.equal(anc.has('c'), true);
  assert.equal(anc.has('z'), false);
  assert.equal(lazyAncestors('x', show).has('q'), false, 'a parent cycle ends instead of looping');
  assert.equal(lazyAncestors('nope', show).has('b'), false, 'an unreadable start is not proven connected');
  const deep = lazyAncestors('a', (id) => ({ ok: true, task: { parent_task_id: id + 'p' } }), 3);
  assert.equal(deep.has('apppp'), false, 'depth cap');
});
