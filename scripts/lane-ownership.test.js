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
test('open-decision ledger close is autopilot even when the text also says pane and 待決', () => {
  const t = 'open-decision.js close：卡在別的 ledger 時回 not open；確認 pane 的 待決 不再計數';
  assert.strictEqual(check(T, 'autopilot', t).verdict, 'ok');
  const c = check(T, 'codeforge', t);
  assert.strictEqual(c.verdict, 'misroute');
  assert.strictEqual(c.owner, 'autopilot');
});
// Regression: fleet task 01M8WMK57C (review and merge a mods/ branch of the autopilot repo) was judged codeforge.
const MR = '(1) 審 origin/fix/pane-first-fill（mods/live/register.ts）：pane 輪詢降載，併入前跑 mods 測試';

test('merge review is owned by the repo, not by the UI implementer', () => {
  assert.strictEqual(check(T, 'autopilot', MR).verdict, 'ok');
  const c = check(T, 'codeforge', MR);
  assert.strictEqual(c.verdict, 'misroute');
  assert.strictEqual(c.owner, 'autopilot');
});
test('merge review of a codeforge repo branch stays with codeforge', () => {
  const t = '請審併 fix/pane-x（codeforge repo，pane 版面）';
  assert.strictEqual(check(T, 'codeforge', t).verdict, 'ok');
  assert.strictEqual(check(T, 'autopilot', t).owner, 'codeforge');
  assert.strictEqual(check(T, 'codeforge', MR, [], 'codeforge').verdict, 'ok');
});
test('implementation that only hands off to review stays with codeforge', () => {
  const t = '修 mods/live/register.ts 的 pane 版面，推 fix/pane-x，做完交 autopilot 審併';
  assert.strictEqual(check(T, 'codeforge', t).verdict, 'ok');
  assert.strictEqual(check(T, 'autopilot', t).owner, 'codeforge');
});

test('a real UI ask stays with codeforge', () => {
  const t = '待決 pane 版面調整，console 畫面要實拍';
  assert.strictEqual(check(T, 'codeforge', t).verdict, 'ok');
  const a = check(T, 'autopilot', t);
  assert.strictEqual(a.verdict, 'misroute');
  assert.strictEqual(a.owner, 'codeforge');
});

// Original case (codeforge dispatch 01M8WMHJQQ): the first fix of 01M8WMK57C missed these two wordings.
const ORIG = ['請審併 autopilot 本地分支 fix/pane-keep-state（mods/ pane 版面）', '[審查+併 develop] mods/live pane 版面保留狀態，請審併 develop'];

test('merge-review wording with words before the branch, or only "併 develop", follows the repo', () => {
  for (const t of ORIG) assert.strictEqual(check(T, 'autopilot', t, [], 'autopilot').verdict, 'ok', t);
  assert.strictEqual(check(T, 'autopilot', ORIG[0]).verdict, 'ok');
  assert.strictEqual(check(T, 'codeforge', ORIG[0]).owner, 'autopilot');
});
// Regression: dispatch from codeforge 01M8Z890QN (B124 trinity-import / cargo target) was judged autopilot because "backlog" matched.
const TRI = 'backlog 補 ready：B124 標 trigger:ready；trinity-import.test.sh 改用 cargo 實際 target 目錄（共用 target 下新 worktree 會誤紅）';
test('codeforge repo work (trinity-import, cargo, forge-stats) is owned by codeforge even when it mentions backlog', () => {
  assert.strictEqual(check(T, 'codeforge', TRI).verdict, 'ok');
  const a = check(T, 'autopilot', TRI);
  assert.strictEqual(a.verdict, 'misroute');
  assert.strictEqual(a.owner, 'codeforge');
});
