'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');
const { pollWarning } = require('./session-poll-warn.js');

test('CronCreate and ScheduleWakeup warn, pointing at fleet watch and waiting_on', () => {
  for (const t of ['CronCreate', 'ScheduleWakeup']) {
    const w = pollWarning(t, {});
    assert.match(w, /fleet watch/);
    assert.match(w, /waiting_on/);
  }
});
test('foreground while + sleep loop warns; fleet watch does not (negative control)', () => {
  assert.ok(pollWarning('Bash', { command: 'while true; do curl -s x; sleep 30; done' }));
  assert.ok(pollWarning('Bash', { command: 'until [ -f /tmp/x ]; do sleep 1; done' }));
  assert.equal(pollWarning('Bash', { command: 'fleet watch --until-file /tmp/x --timeout 600' }), null);
  assert.equal(pollWarning('mcp__fleet__watch', { pid: 1 }), null);
  assert.equal(pollWarning('Bash', { command: 'for i in 1 2 3; do echo $i; sleep 1; done' }), null);
  assert.equal(pollWarning('Bash', { command: 'ls' }), null);
  // negative control: a one-off sleep outside the loop body is not polling
  assert.equal(pollWarning('Bash', { command: 'while read l; do echo $l; done < f; sleep 5' }), null);
  assert.equal(pollWarning('Bash', { command: 'sleep 2 && until [ -f x ]; do true; done' }), null);
});
test('process: CronCreate emits a PreToolUse additionalContext and exits 0; opt-out is silent', () => {
  const run = (tool, env = {}) => spawnSync('node', [path.join(__dirname, 'session-poll-warn.js')], {
    input: JSON.stringify({ tool_name: tool, tool_input: {} }), encoding: 'utf8', env: { ...process.env, ...env },
  });
  const r = run('CronCreate');
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /fleet watch/);
  assert.equal(run('CronCreate', { AUTOPILOT_SESSION_POLL_WARN: '0' }).stdout, '');
  assert.equal(run('mcp__fleet__watch').stdout, '');
});
