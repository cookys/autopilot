#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, 'subagent-gate-guard.js');

function runHook(command, { agentId = 'agent-1', env = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sgg-home-'));
  const log = path.join(home, 'hook-log.jsonl');
  const payload = { tool_name: 'Bash', tool_input: { command } };
  if (agentId) payload.agent_id = agentId;
  const r = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, HOME: home, XDG_STATE_HOME: home, AUTOPILOT_HOOK_LOG: log, AUTOPILOT_GUARD_STATS: 'off', ...env },
  });
  const out = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return { r, out, logged, denied: Boolean(out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision === 'deny') };
}

test('subagent running make gate is denied (negative control)', () => {
  const x = runHook('make gate');
  assert.equal(x.denied, true);
  assert.match(x.out.hookSpecificOutput.permissionDecisionReason, /wt-merge/);
  assert.match(x.out.hookSpecificOutput.permissionDecisionReason, /sandbox-cargo\.sh test -p/);
});

test('subagent denied for gate-select.sh and bare courier-test.sh (flags only)', () => {
  assert.equal(runHook('bash deploy/gate-select.sh').denied, true);
  assert.equal(runHook('timeout 300 ./courier-test.sh').denied, true);
  assert.equal(runHook('cd x && courier-test.sh --verbose').denied, true);
});

test('the same make gate at depth-0 (no agent_id or empty) is allowed', () => {
  assert.equal(runHook('make gate', { agentId: '' }).denied, false);
  const raw = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify({ tool_name: 'Bash', agent_id: '', tool_input: { command: 'make gate' } }),
    encoding: 'utf8', timeout: 5000, env: { ...process.env, AUTOPILOT_GUARD_STATS: 'off' },
  });
  assert.equal(raw.stdout.trim(), '');
});

test('wt-merge, wt-regate, sandbox-cargo test -p are allowed for a subagent', () => {
  assert.equal(runHook('scripts/wt-merge.sh feat/x').denied, false);
  assert.equal(runHook('wt-regate.sh').denied, false);
  assert.equal(runHook('sandbox-cargo.sh test -p fleet-core').denied, false);
  assert.equal(runHook('git status').denied, false);
});

test('courier-test.sh with a filter is allowed, without is denied', () => {
  assert.equal(runHook('courier-test.sh lease').denied, false);
  assert.equal(runHook('courier-test.sh --nocapture lease_reclaim').denied, false);
  assert.equal(runHook('courier-test.sh').denied, true);
});

test('opt-out AUTOPILOT_ALLOW_SUBAGENT_GATE=1 allows and logs one line', () => {
  const x = runHook('make gate', { env: { AUTOPILOT_ALLOW_SUBAGENT_GATE: '1' } });
  assert.equal(x.denied, false);
  const lines = x.logged.trim().split('\n');
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.hook, 'subagent-gate-guard');
  assert.equal(row.decision, 'allow');
});
