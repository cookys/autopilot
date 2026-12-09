'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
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
