'use strict';
require('../scripts/lib/test-tmp').isolateTmp('oqsg-');
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const HOOK = path.join(__dirname, 'operator-quote-source-guard.js');
const run = (input, env = {}) => spawnSync('node', [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, ...env } });
const send = (content, tool = 'mcp__fleet__send') => ({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { content } });

test('(a) unsourced operator quote is allowed with a reminder, not denied', () => {
  const r = run(send('操作員本席原話：「示例內容」'));
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.strictEqual(o.permissionDecision, undefined);
  assert.match(o.additionalContext, /下一則訊息補上來源/);
  assert.match(o.additionalContext, /message id/);
});
test('(a2) english and bare 操作員說 remind too, on reply/dispatch/task_comment', () => {
  for (const [t, c] of [['mcp__fleet__reply', 'operator said go'], ['mcp__fleet__dispatch', '操作員說可以了'], ['mcp__fleet__task_comment', '操作員原話 ok']]) {
    const o = JSON.parse(run(send(c, t)).stdout).hookSpecificOutput;
    assert.strictEqual(o.permissionDecision, undefined, c);
    assert.match(o.additionalContext, /下一則訊息補上來源/, c);
  }
});
test('(b) with a message id, a card answer id, or the first-hand phrase it passes', () => {
  for (const s of ['操作員說可以了 (來源 01M8KB7G0MMC0XTT4RHY2TM69Y)', '操作員原話：「好」 d-1a2b3c4d', '操作員說好；操作員在本席親口說 2026-11-29T10:00Z']) {
    assert.strictEqual(run(send(s)).stdout, '', s);
  }
});
test('(c) a plain sentence mentioning 操作員 without a quote is not blocked', () => {
  assert.strictEqual(run(send('這件要操作員本人登入後才能做，已開卡')).stdout, '');
});
test('Stop emits nothing: no allow-and-remind channel, so an unsourced PM reply is not blocked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oqs-'));
  const mk = (d, pm) => { fs.mkdirSync(path.join(d, '.git')); fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'ref: x\n'); fs.mkdirSync(path.join(d, '.claude')); fs.writeFileSync(path.join(d, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1', mode: pm ? 'program' : 'lane' })); };
  const pmDir = path.join(dir, 'pm'); const laneDir = path.join(dir, 'lane'); fs.mkdirSync(pmDir); fs.mkdirSync(laneDir); mk(pmDir, true); mk(laneDir, false);
  const tp = path.join(dir, 't.jsonl');
  const line = (t) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } }) + '\n';
  const env = { FLEET_ADDRESS: '', AUTOPILOT_FLEET_ADDRESS: '' };
  fs.writeFileSync(tp, line('操作員說已對調好了'));
  const pm = { hook_event_name: 'Stop', transcript_path: tp, cwd: pmDir };
  assert.strictEqual(run(pm, env).stdout, '');
  assert.strictEqual(run({ ...pm, cwd: laneDir }, env).stdout, '');
  assert.strictEqual(run(pm, { ...env, AUTOPILOT_OPERATOR_QUOTE_SOURCE_GUARD: 'off' }).stdout, '');
  fs.writeFileSync(tp, line('操作員說已對調好了 d-1a2b3c4d'));
  assert.strictEqual(run(pm, env).stdout, '');
});
