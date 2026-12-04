'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'no-op-rerun-guard.js');
const REPO = path.resolve(__dirname, '..');

function runtime() {
  const base = process.env.XDG_RUNTIME_DIR || '/dev/shm';
  return fs.mkdtempSync(path.join(base, 'noop-rerun-test-'));
}

function run(input, env) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 8000,
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      HOME: os.tmpdir(),
      XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
      AUTOPILOT_GUARD_STATS: 'off',
      AUTOPILOT_HOOK_LOG: env.AUTOPILOT_HOOK_LOG,
      AUTOPILOT_NO_OP_RERUN_MODE: env.AUTOPILOT_NO_OP_RERUN_MODE,
      AUTOPILOT_CONFIG_FILE: env.AUTOPILOT_CONFIG_FILE || '/no/such/autopilot-config.json',
    },
  });
}

test('hook (a): a green command is blocked in block mode and warned by default', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const cmd = 'npm test -- src/a.test.js';
  const post = {
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: cmd }, tool_response: { exit_code: 0 },
  };
  const pre = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: cmd } };
  const pinned = run(pre, { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log });
  assert.equal(pinned.status, 0);
  const recorded = run(post, { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log });
  assert.equal(recorded.status, 0);
  const blocked = run(pre, { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /已綠，結果不會變/);
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.equal(row.hook, 'no-op-rerun-guard');
  assert.equal(row.rule, 'a');
  assert.equal(row.decision, 'block');
  assert.equal(row.intercepted, true);
  const warned = run(pre, { XDG_RUNTIME_DIR: dir, AUTOPILOT_HOOK_LOG: log });
  assert.equal(warned.status, 0);
  assert.match(warned.stderr, /WARN: 已綠，結果不會變 \(a\)/);
});

test('hook (a) reverse: a different command still runs', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  run({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: 'npm test -- src/a.test.js' }, tool_response: { exit_code: 0 },
  }, env);
  const other = run({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: 'npm test -- src/b.test.js' },
  }, env);
  assert.equal(other.status, 0);
  assert.equal(other.stderr, '');
});

test('hook (b): one green path does not cover the merge-base range, so the full suite still runs', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  const subsetCmd = 'npm test -- src/a.test.js';
  run({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: subsetCmd } }, env);
  run({
    hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: subsetCmd }, tool_response: { exit_code: 0 },
  }, env);
  const suite = run({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO, tool_input: { command: 'npm test' },
  }, env);
  assert.equal(suite.status, 0);
  assert.equal(suite.stderr, '');
  const subset = run({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: REPO,
    tool_input: { command: 'npm test -- src/other.test.js' },
  }, env);
  assert.equal(subset.status, 0);
  assert.equal(subset.stderr, '');
});

test('hook (c): the same fleet send warns and still exits 0', () => {
  const dir = runtime();
  const log = path.join(dir, 'hook-log.jsonl');
  const env = { XDG_RUNTIME_DIR: dir, AUTOPILOT_NO_OP_RERUN_MODE: 'block', AUTOPILOT_HOOK_LOG: log };
  const payload = {
    hook_event_name: 'PreToolUse', tool_name: 'mcp__fleet__send', cwd: REPO,
    session_id: 'sess-1', turn_id: 'turn-1', task_id: '01M90P27MG6F5FSGVVGADXYGSM',
    tool_input: { message: '同一正文' },
  };
  const first = run(payload, env);
  assert.equal(first.status, 0);
  assert.equal(first.stderr, '');
  const second = run(payload, env);
  assert.equal(second.status, 0);
  assert.match(second.stderr, /WARN: 已綠，結果不會變 \(c\)/);
  const row = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop());
  assert.equal(row.rule, 'c');
  assert.equal(row.intercepted, false);
  const fresh = run({
    ...payload,
    tool_input: { message: '同一正文\nabc1234' },
  }, env);
  assert.equal(fresh.status, 0);
  assert.equal(fresh.stderr, '');
});
