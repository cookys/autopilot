'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { load, check } = require('./lane-ownership.js');

const T = load();
// Regression: fleet task 01M8K6R7G6 (console 待決 pane "我問" layout) was dispatched to autopilot; the table owner is codeforge.
const K6 = '操作員在 console 底部的「我問」區看得到完整的題目，待決 pane 三塊版面 mods/live/pages/decide.ts';

test('01M8K6R7G6 is a misroute for autopilot, owned by codeforge', () => {
  const r = check(T, 'autopilot', K6);
  assert.strictEqual(r.verdict, 'misroute');
  assert.strictEqual(r.owner, 'codeforge');
});
test('same task is ok for codeforge', () => assert.strictEqual(check(T, 'codeforge', K6).verdict, 'ok'));
test('hook/dispatch work is ok for autopilot and a misroute for codeforge', () => {
  const t = '新增 hook 檢查 dispatch handoff', p = ['hooks/foo.js'];
  assert.strictEqual(check(T, 'autopilot', t, p).verdict, 'ok');
  assert.strictEqual(check(T, 'codeforge', t, p).verdict, 'misroute');
});
test('text matching nothing is never a misroute', () => assert.strictEqual(check(T, 'autopilot', 'zzz').verdict, 'ok'));
test('CLI exit codes: misroute 2, ok 0, usage 1', () => {
  const bin = path.join(__dirname, 'lane-ownership.js');
  assert.strictEqual(spawnSync('node', [bin, 'check', '--lane', 'autopilot', '--text', K6]).status, 2);
  assert.strictEqual(spawnSync('node', [bin, 'check', '--lane', 'codeforge', '--text', K6]).status, 0);
  assert.strictEqual(spawnSync('node', [bin]).status, 1);
});
