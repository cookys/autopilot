'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { waitingReminder } = require('./waiting-on-remind.js');

test('task_progress waiting without waiting_on reminds; with it stays silent', () => {
  assert.match(waitingReminder('mcp__fleet__task_progress', { task_id: 'x', state: 'waiting' }), /waiting_on/);
  assert.equal(waitingReminder('mcp__fleet__task_progress', { state: 'waiting', waiting_on: 'task:01ABC' }), null);
  assert.equal(waitingReminder('mcp__fleet__task_progress', { state: 'running' }), null);
});
test('task_result in_progress without a waiting_on line reminds; with one (or none) stays silent', () => {
  assert.ok(waitingReminder('mcp__fleet__task_result', { result: 'in_progress', content: 'still waiting for review' }));
  assert.ok(waitingReminder('mcp__fleet__task_result', { result: 'in_progress', content: '等待 PM 回覆' }));
  assert.equal(waitingReminder('mcp__fleet__task_result', { result: 'in_progress', content: 'working on it' }), null);
  assert.equal(waitingReminder('mcp__fleet__task_result', { result: 'in_progress', content: 'x\nwaiting_on: card:d-1234abcd' }), null);
  assert.equal(waitingReminder('mcp__fleet__task_result', { result: 'in_progress', content: 'waiting_on: none' }), null);
  assert.equal(waitingReminder('mcp__fleet__task_result', { result: 'done', content: 'ok' }), null);
});
test('process: exits 0 and emits PostToolUse context', () => {
  const r = spawnSync('node', [path.join(__dirname, 'waiting-on-remind.js')], {
    input: JSON.stringify({ tool_name: 'mcp__fleet__task_progress', tool_input: { state: 'waiting' } }), encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.hookEventName, 'PostToolUse');
});

function fakeHandinBin(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-on-handin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const capture = path.join(root, 'capture.json');
  const bin = path.join(root, 'fake-handin.js');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    'const fs = require("fs");',
    'let d = ""; process.stdin.on("data", (c) => { d += c; }).on("end", () => fs.writeFileSync(process.env.FAKE_HANDIN_CAPTURE, d));',
    '',
  ].join('\n'), { mode: 0o755 });
  return { capture, env: { ...process.env, AUTOPILOT_SHOWCASE_HANDIN_BIN: bin, FAKE_HANDIN_CAPTURE: capture, AUTOPILOT_WAITING_ON_REMIND: '0', AUTOPILOT_SHOWCASE_HANDIN: '1' } };
}

function waitFor(file, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return fs.existsSync(file);
}

test('task_result done with operator line spawns showcase-handin (even with remind off)', (t) => {
  const { capture, env } = fakeHandinBin(t);
  const r = spawnSync('node', [path.join(__dirname, 'waiting-on-remind.js')], {
    input: JSON.stringify({
      tool_name: 'mcp__fleet__task_result',
      tool_input: { result: 'done', message_id: 'T9', content: '給操作員看：已完成上線。\n讀回通過', attachments: ['/tmp/a.png'] },
      tool_response: {},
    }),
    encoding: 'utf8', env,
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.ok(waitFor(capture), 'detached child never wrote the capture');
  const got = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.equal(got.task_id, 'T9');
  assert.match(got.text, /給操作員看：/);
  assert.deepEqual(got.attachments, ['/tmp/a.png']);
});

test('task_result done with half-width colon operator line also spawns showcase-handin', (t) => {
  const { capture, env } = fakeHandinBin(t);
  const r = spawnSync('node', [path.join(__dirname, 'waiting-on-remind.js')], {
    input: JSON.stringify({
      tool_name: 'mcp__fleet__task_result',
      tool_input: { result: 'done', message_id: 'T10', content: '給操作員看: 已完成上線。\n讀回通過' },
      tool_response: {},
    }),
    encoding: 'utf8', env,
  });
  assert.equal(r.status, 0);
  assert.ok(waitFor(capture), 'detached child never wrote the capture');
  assert.equal(JSON.parse(fs.readFileSync(capture, 'utf8')).task_id, 'T10');
});

test('missing showcase-handin binary fails open (exit 0, no crash)', () => {
  const env = { ...process.env, AUTOPILOT_SHOWCASE_HANDIN_BIN: path.join(os.tmpdir(), 'no-such-showcase-handin-bin-xyz') };
  const r = spawnSync('node', [path.join(__dirname, 'waiting-on-remind.js')], {
    input: JSON.stringify({
      tool_name: 'mcp__fleet__task_result',
      tool_input: { result: 'done', message_id: 'T11', content: '給操作員看：已完成上線。' },
      tool_response: {},
    }),
    encoding: 'utf8', env,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('task_result in_progress with operator line does not spawn showcase-handin', (t) => {
  const { capture, env } = fakeHandinBin(t);
  const r = spawnSync('node', [path.join(__dirname, 'waiting-on-remind.js')], {
    input: JSON.stringify({
      tool_name: 'mcp__fleet__task_result',
      tool_input: { result: 'in_progress', task_id: 'T9', content: '給操作員看：已完成上線。' },
      tool_response: {},
    }),
    encoding: 'utf8', env,
  });
  assert.equal(r.status, 0);
  assert.equal(waitFor(capture, 600), false);
});
