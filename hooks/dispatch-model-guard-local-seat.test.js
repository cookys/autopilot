'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const HOOK_PATH = path.join(__dirname, 'dispatch-model-guard.js');

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ['AUTOPILOT_DISPATCH_MODEL_GUARD_MODE','AUTOPILOT_CHAIR_FAMILY','AUTOPILOT_PACE_FILE','AUTOPILOT_QUOTA_MIRROR','DISPATCH_GUARD_CONFIG_OVERRIDE','DISABLE_AUTOUPDATER','ANTHROPIC_BASE_URL','ANTHROPIC_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','CLAUDE_CODE_SUBAGENT_MODEL']) delete env[key];
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-local-seat-'));
  return { state, env: { ...env, HOME: state, AUTOPILOT_STATE_DIR: path.join(state, 'autopilot'), AUTOPILOT_GATE_ASSUME_BLOCK: '1', AUTOPILOT_MECHANICAL_REROUTE: 'off', AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G', AUTOPILOT_PARENT_RUN_ID: 'dmg-local-seat-test', ...extra } };
}
function runGuard(payload, env) {
  const res = spawnSync(process.execPath, [HOOK_PATH], { input: JSON.stringify(payload), encoding: 'utf8', env });
  const stdout = (res.stdout || '').trim();
  return { status: res.status, stderr: res.stderr || '', json: stdout ? JSON.parse(stdout) : null };
}
function makeRepo(agentFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-local-repo-'));
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  for (const [n, c] of Object.entries(agentFiles)) fs.writeFileSync(path.join(dir, 'agents', `${n}.md`), c, 'utf8');
  return dir;
}
const LOCAL = { ANTHROPIC_MODEL: 'qwen4-a3b' };

test('local seat: explicit Claude model drops the model field, other fields verbatim', () => {
  const { state, env } = baseEnv(LOCAL);
  try {
    const toolInput = { model: 'sonnet', subagent_type: 'general-purpose', prompt: 'Engine: sonnet\nDo work.' };
    const res = runGuard({ tool_name: 'Agent', cwd: state, tool_input: toolInput }, env);
    assert.equal(res.status, 0, res.stderr);
    const out = res.json.hookSpecificOutput;
    assert.notEqual(out.permissionDecision, 'deny');
    const { model: _m, ...rest } = toolInput;
    assert.deepEqual(out.updatedInput, rest);
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});

test('local seat: agent frontmatter Claude model drops the model field', () => {
  const cwd = makeRepo({ 'haiku-worker': '---\nname: haiku-worker\nmodel: haiku\n---\nBody\n' });
  const { state, env } = baseEnv(LOCAL);
  try {
    const toolInput = { subagent_type: 'haiku-worker', prompt: 'Do work.' };
    const res = runGuard({ tool_name: 'Agent', cwd, tool_input: toolInput }, env);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!('model' in res.json.hookSpecificOutput.updatedInput));
    assert.deepEqual(res.json.hookSpecificOutput.updatedInput, { subagent_type: 'haiku-worker', prompt: 'Do work.' });
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); }
});

test('local seat: opus without Model-Reason drops model, not sonnet', () => {
  const { state, env } = baseEnv(LOCAL);
  try {
    const toolInput = { model: 'opus', subagent_type: 'general-purpose', prompt: 'Engine: opus\nDo work.' };
    const res = runGuard({ tool_name: 'Agent', cwd: state, tool_input: toolInput }, env);
    assert.equal(res.status, 0, res.stderr);
    assert.notEqual(res.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(!('model' in res.json.hookSpecificOutput.updatedInput));
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});

test('local seat: non-Claude explicit model is left untouched', () => {
  const { state, env } = baseEnv(LOCAL);
  try {
    const res = runGuard({ tool_name: 'Agent', cwd: state, tool_input: { model: 'qwen4-a3b', subagent_type: 'general-purpose', prompt: 'Do work.' } }, env);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json, null);
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});

test('Claude seat reverse: explicit sonnet and opus handling unchanged', () => {
  const { state, env } = baseEnv({ ANTHROPIC_MODEL: 'claude-sonnet-5-6' });
  try {
    const sonnet = runGuard({ tool_name: 'Agent', cwd: state, tool_input: { model: 'sonnet', subagent_type: 'general-purpose', prompt: 'Do work.' } }, env);
    assert.equal(sonnet.status, 0, sonnet.stderr);
    assert.equal(sonnet.json, null);
    const opus = runGuard({ tool_name: 'Agent', cwd: state, tool_input: { model: 'opus', subagent_type: 'general-purpose', prompt: 'Engine: opus\nDo work.' } }, env);
    assert.equal(opus.json.hookSpecificOutput.updatedInput.model, 'sonnet');
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});
