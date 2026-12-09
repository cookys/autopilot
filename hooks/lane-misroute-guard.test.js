'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const HOOK = path.join(__dirname, 'lane-misroute-guard.js');
const K6 = '操作員在 console 底部的「我問」區看得到完整的題目，待決 pane 三塊版面 mods/live/pages/decide.ts';
const dispatch = (body) => `<channel source="fleet" from="x" kind="dispatch" priority="normal">\n${body}\n</channel>`;
function run(prompt, env = {}) {
  return spawnSync('node', [HOOK], { input: JSON.stringify({ prompt, cwd: '/' }), encoding: 'utf8', env: { ...process.env, AUTOPILOT_LANE: 'autopilot', AUTOPILOT_HOOK_LANE_MISROUTE_GUARD: '1', ...env } });
}

test('01M8K6R7G6-shaped dispatch to autopilot gets the misroute line naming codeforge', () => {
  const r = run(dispatch(K6));
  assert.strictEqual(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /codeforge.*misroute/s);
});
test('negative control: a hook/dispatch task for autopilot adds nothing', () => {
  assert.strictEqual(run(dispatch('新增 hook 檢查 handoff hooks/x.js')).stdout, '');
});
test('a non-dispatch message with the same text adds nothing', () => {
  assert.strictEqual(run(`<channel kind="chat">${K6}</channel>`).stdout, '');
});
test('off switch and unknown lane stay silent', () => {
  assert.strictEqual(run(dispatch(K6), { AUTOPILOT_LANE_MISROUTE_GUARD: 'off' }).stdout, '');
  assert.strictEqual(run(dispatch(K6), { AUTOPILOT_LANE: 'nope' }).stdout, '');
});

test('factual questions about another lane produce empty stdout', () => {
  assert.strictEqual(run(dispatch(`${K6}？`)).stdout, '');
  assert.strictEqual(run(dispatch(`請問${K6}？`)).stdout, '');
  assert.strictEqual(run(dispatch(`Who owns this: ${K6}?`)).stdout, '');
});

test('work orders and question-shaped work requests stay flagged', () => {
  const flagged = (body) => assert.match(JSON.parse(run(dispatch(body)).stdout).hookSpecificOutput.additionalContext, /codeforge.*misroute/s);
  flagged(`請處理一下 ${K6}`);
  flagged(`能不能修一下 ${K6}？`);
  flagged(`${K6}？請改成兩塊`);
  flagged(`${K6} 壞了，你修好它好嗎？`);
});
