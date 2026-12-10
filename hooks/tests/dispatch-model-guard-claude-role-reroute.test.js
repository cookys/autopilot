'use strict';
// claude-impl-foreman-reroute (gate-modes.json mode log): Role implementer/foreman
// on a Claude engine or model is rewritten. Other roles are left alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'dispatch-model-guard.js');

function runGuard(hookPath, payload, extraEnv = {}) {
  const log = path.join(os.tmpdir(), `gate-mode-${process.pid}-${Math.random().toString(16).slice(2)}.jsonl`);
  const res = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      AUTOPILOT_GATE_ASSUME_BLOCK: '',
      AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: '',
      AUTOPILOT_MECHANICAL_REROUTE: 'off',
      AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G',
      AUTOPILOT_PARENT_RUN_ID: 'test-parent-run',
      AUTOPILOT_GATE_MODE_LOG: log,
      ...extraEnv,
    },
  });
  let json = null;
  const stdout = (res.stdout || '').trim();
  if (stdout) json = JSON.parse(stdout.split('\n').filter((l) => l.startsWith('{')).pop());
  const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  try { fs.rmSync(log, { force: true }); } catch { /* temp */ }
  return { status: res.status, stderr: res.stderr || '', json, logged };
}

function agent(role, engine, model = engine) {
  return {
    tool_name: 'Agent',
    cwd: process.cwd(),
    tool_input: {
      model,
      prompt: `Engine: ${engine}\nRole: ${role}\nLane: autopilot\nDo the task.\n`,
    },
  };
}

test('Claude implementer is rewritten off Claude and a log line is written', () => {
  const res = runGuard(HOOK, agent('implementer', 'sonnet'));
  assert.equal(res.status, 0);
  const updated = res.json?.hookSpecificOutput?.updatedInput;
  assert.equal(updated.model, 'Qwen4-35B-A3B');
  assert.match(updated.prompt, /^Engine: Qwen4-35B-A3B/);
  assert.match(res.stderr, /claude-impl-foreman-reroute Role implementer sonnet -> Qwen4-35B-A3B/);
  assert.match(res.logged, /claude-impl-foreman-reroute/);
  assert.equal(res.json?.hookSpecificOutput?.permissionDecision, undefined);
});

test('grok foreman is left unchanged', () => {
  const res = runGuard(HOOK, agent('foreman', 'grok-4.7'));
  assert.equal(res.status, 0);
  assert.equal(res.json?.hookSpecificOutput?.updatedInput, undefined);
  assert.doesNotMatch(res.stderr, /claude-impl-foreman-reroute/);
  assert.equal(res.logged, '');
});

test('integrator and reviewer are not rewritten', () => {
  for (const role of ['integrator', 'reviewer']) {
    const res = runGuard(HOOK, agent(role, 'sonnet'));
    assert.equal(res.status, 0, role);
    const model = res.json?.hookSpecificOutput?.updatedInput?.model;
    assert.notEqual(model, 'Qwen4-35B-A3B', role);
    assert.notEqual(model, 'grok-4.7', role);
    assert.doesNotMatch(res.stderr, /claude-impl-foreman-reroute/);
  }
});

test('negative control: removing the rewrite leaves the Claude implementer red', () => {
  const src = fs.readFileSync(HOOK, 'utf8');
  const mutated = src.replace(
    /function applyClaudeImplForemanReroute\(toolInput\) \{[\s\S]*?\n\}\n\nfunction engineTokenFromPrompt/,
    'function applyClaudeImplForemanReroute() { return null; }\n\nfunction engineTokenFromPrompt',
  );
  assert.notEqual(mutated, src, 'rewrite function was not found to strip');
  assert.match(mutated, /function applyClaudeImplForemanReroute\(\) \{ return null; \}/);
  const copy = path.join(path.dirname(HOOK), `.dispatch-model-guard-reroute-neg-${process.pid}.js`);
  fs.writeFileSync(copy, mutated);
  try {
    const res = runGuard(copy, agent('implementer', 'sonnet'));
    const model = res.json?.hookSpecificOutput?.updatedInput?.model;
    assert.notEqual(model, 'Qwen4-35B-A3B');
    assert.doesNotMatch(res.stderr, /claude-impl-foreman-reroute Role implementer/);
  } finally {
    fs.rmSync(copy, { force: true });
  }
});
