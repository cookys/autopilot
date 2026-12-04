#!/usr/bin/env node
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'lease-reclaim-guard.js');
const TASK = '01M8YECCBY1D3TY3K26JRCZN6H';
const OTHER_TASK = '01M8YBCGKXCDNGZV5ZHHNPTC9E';
const SID = 'sess-lease-1';

function setup({ agentId = 'agent-a1', task = TASK, reclaimAs, reclaimBody } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-reclaim-'));
  const state = path.join(dir, 'fleet-state');
  const tp = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(tp, '');
  if (task) {
    const sub = path.join(dir, SID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `agent-${agentId}.jsonl`),
      `${JSON.stringify({ type: 'user', message: { content: `Role: implementer\nFleet-Task: ${task}\nwork` } })}\n`);
  }
  if (reclaimAs !== undefined) {
    fs.mkdirSync(path.join(state, 'reclaim'), { recursive: true });
    fs.writeFileSync(path.join(state, 'reclaim', `${reclaimAs}.json`),
      typeof reclaimBody === 'string' ? reclaimBody
        : JSON.stringify({ task_id: TASK, reason: 'no_progress', at_ms: 2, last_progress_ms: 1, ...(reclaimBody || {}) }));
  }
  return { dir, state, tp, agentId };
}

function run(ctx, { sub = true, env = {} } = {}) {
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, session_id: SID, transcript_path: ctx.tp, cwd: ctx.dir };
  if (sub) payload.agent_id = ctx.agentId;
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000,
    env: { ...process.env, AUTOPILOT_FLEET_STATE_DIR: ctx.state, AUTOPILOT_LEASE_RECLAIM_GUARD: 'deny', ...env },
  });
  assert.equal(r.status, 0);
  return r.stdout.trim();
}

function denied(out) {
  if (!out) return false;
  const j = JSON.parse(out);
  assert.equal(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(j.hookSpecificOutput.permissionDecisionReason, /回收：無進度，立刻結束並回報/);
  return true;
}

test('own reclaim file with matching bound task denies every tool', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx)), true);
});

test('another session\'s reclaim file does not block this subagent', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-zzz' });
  assert.equal(run(ctx), '');
});

test('reclaim file for the same task id under the dispatch session name does not block', () => {
  const ctx = setup({ reclaimAs: `fleet-${TASK}` });
  assert.equal(run(ctx), '');
});

test('bad JSON does not block', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1', reclaimBody: '{not json' });
  assert.equal(run(ctx), '');
});

test('wrong shape does not block (array, wrong reason, missing task_id, non-string task_id)', () => {
  for (const body of ['[]', 'null', '"x"', JSON.stringify({ task_id: TASK, reason: 'other' }), JSON.stringify({ reason: 'no_progress' }), JSON.stringify({ task_id: 7, reason: 'no_progress' })]) {
    const ctx = setup({ reclaimAs: 'claude-agent-a1', reclaimBody: body });
    assert.equal(run(ctx), '', body);
  }
});

test('no reclaim file does not block', () => {
  assert.equal(run(setup()), '');
});

test('unreadable state dir does not block', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  fs.chmodSync(path.join(ctx.state, 'reclaim'), 0o000);
  try {
    assert.equal(run(ctx), '');
  } finally {
    fs.chmodSync(path.join(ctx.state, 'reclaim'), 0o755);
  }
});

test('non-subagent (no agent_id) does not block even with a matching file', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  fs.copyFileSync(path.join(ctx.state, 'reclaim', 'claude-agent-a1.json'), path.join(ctx.state, 'reclaim', 'claude-.json'));
  assert.equal(run(ctx, { sub: false }), '');
});

test('reclaim file naming another task than the one this subagent is bound to does not block', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1', reclaimBody: { task_id: OTHER_TASK } });
  assert.equal(run(ctx), '');
});

test('subagent bound to no task does not block', () => {
  const ctx = setup({ task: null, reclaimAs: 'claude-agent-a1' });
  assert.equal(run(ctx), '');
});

test('AUTOPILOT_LEASE_RECLAIM_GUARD=off disables the guard', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'off' } }), '');
});

test('garbage stdin does not block', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('default mode warns with context and never denies', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  const out = run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: '' } });
  const j = JSON.parse(out);
  assert.equal(j.hookSpecificOutput.permissionDecision, undefined);
  assert.match(j.hookSpecificOutput.additionalContext, /回收：無進度/);
});

test('deny mode still denies (reverse of the warn default)', () => {
  const ctx = setup({ reclaimAs: 'claude-agent-a1' });
  assert.equal(denied(run(ctx, { env: { AUTOPILOT_LEASE_RECLAIM_GUARD: 'deny' } })), true);
});
