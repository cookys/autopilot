'use strict';
// Role defaults when a dispatch names no model and its role file declares
// none: Role: header (then subagent_type) picks the default.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, 'dispatch-model-guard.js');

function runGuard(payload, env = {}) {
  const inherited = { ...process.env };
  for (const key of ['AUTOPILOT_DISPATCH_MODEL_GUARD_MODE', 'AUTOPILOT_CHAIR_FAMILY', 'AUTOPILOT_PACE_FILE', 'AUTOPILOT_QUOTA_MIRROR', 'DISPATCH_GUARD_CONFIG_OVERRIDE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) delete inherited[key];
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-role-default-home-'));
  try {
    const res = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify(payload), encoding: 'utf8',
      env: { ...inherited, AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: '', AUTOPILOT_MECHANICAL_REROUTE: 'off', AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G', AUTOPILOT_PARENT_RUN_ID: 'test-parent-run', ...env, HOME: tmpHome, CLAUDE_CONFIG_DIR: path.join(tmpHome, '.claude') },
    });
    return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json: res.stdout.trim() ? JSON.parse(res.stdout) : null };
  } finally { fs.rmSync(tmpHome, { recursive: true, force: true }); }
}

const dispatch = (prompt, extra = {}) => ({ tool_name: 'Agent', cwd: os.tmpdir(), tool_input: { subagent_type: 'general-purpose', prompt, ...extra } });

test('Role: hands with no model defaults to haiku', () => {
  const res = runGuard(dispatch('Engine: haiku | Role: hands\nDo the mechanical task.'));
  assert.equal(res.status, 0);
  assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'haiku');
  assert.match(res.json.hookSpecificOutput.additionalContext, /Role 預設/);
});

test('Role: planner with no model defaults to sonnet via role default line', () => {
  const res = runGuard(dispatch('Engine: sonnet | Role: planner\nDecompose.'));
  assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'sonnet');
  assert.match(res.json.systemMessage, /依工作種類換成 sonnet/);
});

test('unknown role falls back to the generic sonnet worker default', () => {
  const res = runGuard(dispatch('Engine: sonnet\nDo something.'));
  assert.equal(res.json.hookSpecificOutput.updatedInput.model, 'sonnet');
  assert.match(res.json.systemMessage, /預設 worker 等級/);
});

test('explicit model is untouched by role defaults', () => {
  const res = runGuard(dispatch('Engine: haiku | Role: planner\nDo it.', { model: 'haiku' }));
  assert.equal(res.status, 0);
  assert.equal(res.json, null);
});
