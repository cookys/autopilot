'use strict';

// node --test scripts/lib/land-writeback.test.js
// buildHandinText is the exact text handInClose sends; it must run the real
// hand-in text through the operator-line rule before `fleet task result`.

const test = require('node:test');
const assert = require('node:assert');

const { buildHandinText } = require('./land-writeback');

test('caller-supplied hand-in text runs through the operator-line rule before sending', () => {
  const out = buildHandinText({
    merge: 'abc1234567890abc1234567890abc1234567890ab', target: 'develop', checks: {},
    handinText: '讀回通過\n給操作員看：合併已上線，現在可以正常使用。\nUsed: 已確認',
  });
  assert.strictEqual(out.split('\n')[0], '給操作員看：合併已上線，現在可以正常使用。');
});

test('an operator line carrying a ticket id is dropped, the rest of the hand-in survives', () => {
  const out = buildHandinText({
    merge: 'abc1234567890abc1234567890abc1234567890ab', target: 'develop', checks: {},
    handinText: `讀回通過\n給操作員看：單 01MB2ZD8DQSEMD3KMD8AR3V1C6 已合併\nUsed: 已確認`,
  });
  assert.ok(!out.includes('給操作員看'));
  assert.ok(out.includes('讀回通過') && out.includes('Used: 已確認'));
});

test('no caller text -> the fixed three-line text, unchanged in shape', () => {
  const out = buildHandinText({
    merge: 'abc1234567890abc1234567890abc1234567890ab', target: 'develop', checks: { tests: 0 },
  });
  assert.match(out, /^landed: merged into develop at abc1234567890abc1234567890abc1234567890ab\nchecks: tests rc=0\nUsed: n\/a/);
});

test('fixed-text branch also runs through the rule: a checks value smuggling an operator line is normalized', () => {
  const out = buildHandinText({
    merge: 'abc1234567890abc1234567890abc1234567890ab', target: 'develop',
    checks: { evil: 'x\n給操作員看：單 01MB2ZD8DQSEMD3KMD8AR3V1C6 已合併' },
  });
  assert.ok(!out.includes('給操作員看'), `smuggled line must not survive: ${out}`);
  assert.match(out, /^landed: merged into develop/);
});

test('fixed-text branch promotes a valid operator line smuggled via checks to line 1', () => {
  const out = buildHandinText({
    merge: 'abc1234567890abc1234567890abc1234567890ab', target: 'develop',
    checks: { note: 'x\n給操作員看：合併已上線，現在可以正常使用。' },
  });
  assert.strictEqual(out.split('\n')[0], '給操作員看：合併已上線，現在可以正常使用。');
});
