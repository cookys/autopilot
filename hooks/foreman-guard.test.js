process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'foreman-guard.js');

function run(home, command) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    session_id: 'leaf-sess',
    agent_id: 'agent-1',
    cwd: home,
    tool_input: { command },
  };
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 8000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AUTOPILOT_HOOK_LOG: 'off',
      AUTOPILOT_GUARD_STATS: 'off',
      AUTOPILOT_CONFIG_FILE: path.join(home, 'no-config.json'),
      AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
      AUTOPILOT_GATE_ASSUME_BLOCK: '1',
    },
  });
}

test('leaf-output-read reminds once per session and never denies', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-leaf-'));
  const cmd = 'cat /tmp/tasks/leaf.output';
  const first = run(home, cmd);
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /permissionDecision":"deny/);
  assert.match(first.stdout, /dispatch-status\.js --run/);
  assert.match(first.stderr, /warn-only/);
  const line = first.stderr.trim();
  assert.ok([...line].length <= 120, `reminder length ${[...line].length}`);
  const second = run(home, cmd);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, '');
  assert.equal(second.stderr, '');
  const other = run(home, 'git status');
  assert.equal(other.stdout, '');
  assert.equal(other.stderr, '');
  const sleep = run(home, 'sleep 30');
  assert.match(sleep.stdout, /permissionDecision":"deny/);
  fs.rmSync(home, { recursive: true, force: true });
});
