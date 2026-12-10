'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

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

function runAs(home, command, agentId) {
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    session_id: 'poll-loop-sess',
    cwd: home,
    tool_input: { command },
  };
  if (agentId) payload.agent_id = agentId;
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

test('bash-poll-loop denies until/while/for sleep loops for mainline and subagents', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-poll-'));
  const loops = [
    'until test -f /tmp/x; do sleep 5; done',
    'while ! test -f /tmp/x; do sleep 2; done',
    'for i in 1 2 3; do echo "$i"; sleep 1; done',
  ];
  for (const agentId of [undefined, 'agent-sub']) {
    for (const cmd of loops) {
      const r = runAs(home, cmd, agentId);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /permissionDecision":"deny/, cmd);
      assert.match(r.stdout, /bash-poll-loop/);
      assert.match(r.stdout, /fleet watch/);
      assert.match(r.stdout, /Monitor/);
    }
  }
  const allow = runAs(home, 'timeout 600 tail --pid=123 -f /dev/null');
  assert.equal(allow.status, 0, allow.stderr);
  assert.doesNotMatch(allow.stdout, /permissionDecision":"deny/);
  const quoted = runAs(home, 'echo "until x; do sleep 1; done"');
  assert.doesNotMatch(quoted.stdout, /permissionDecision":"deny/);
  const comment = runAs(home, 'echo ok # while true; do sleep 1; done');
  assert.doesNotMatch(comment.stdout, /permissionDecision":"deny/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('bash-poll-loop treats do/done only in command position', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-poll-done-'));
  const loops = [
    'until test -f /tmp/done; do sleep 1; done',
    'for i in 1; do echo done; sleep 1; done',
  ];
  for (const agentId of [undefined, 'agent-sub']) {
    for (const cmd of loops) {
      const r = runAs(home, cmd, agentId);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /permissionDecision":"deny/, cmd);
      assert.match(r.stdout, /bash-poll-loop/);
      assert.match(r.stdout, /fleet watch/);
      assert.match(r.stdout, /Monitor/);
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('bash-poll-loop keeps shell -c and eval scripts after wrappers', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-poll-c-'));
  const loops = [
    "timeout 600 bash -c 'until test -f /tmp/x; do sleep 5; done'",
    "command bash -c 'until test -f /tmp/x; do sleep 5; done'",
    "env FOO=1 bash -c 'until test -f /tmp/x; do sleep 5; done'",
    "nice bash -c 'until test -f /tmp/x; do sleep 5; done'",
    "nohup bash -c 'until test -f /tmp/x; do sleep 5; done'",
    "time bash -c 'until test -f /tmp/x; do sleep 5; done'",
    "eval 'until test -f /tmp/x; do sleep 1; done'",
  ];
  for (const cmd of loops) {
    const r = runAs(home, cmd, 'agent-sub');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /permissionDecision":"deny/, cmd);
    assert.match(r.stdout, /bash-poll-loop/, cmd);
  }
  const data = runAs(home, 'echo "until x; do sleep 1; done"', 'agent-sub');
  assert.doesNotMatch(data.stdout, /permissionDecision":"deny/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('bash-poll-loop sees a backslash-escaped sleep command word', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-poll-esc-'));
  for (const agentId of [undefined, 'agent-sub']) {
    const r = runAs(home, 'until test -f /tmp/x; do \\sleep 1; done', agentId);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /permissionDecision":"deny/);
    assert.match(r.stdout, /bash-poll-loop/);
    assert.match(r.stdout, /fleet watch/);
    assert.match(r.stdout, /Monitor/);
  }
  fs.rmSync(home, { recursive: true, force: true });
});
