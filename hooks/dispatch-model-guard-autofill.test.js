'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HOOK_PATH = path.join(__dirname, 'dispatch-model-guard.js');
const REPORT_PATH = path.join(ROOT, 'scripts', 'brain-tier-report.js');

function baseEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'AUTOPILOT_DISPATCH_MODEL_GUARD_MODE',
    'AUTOPILOT_CHAIR_FAMILY',
    'AUTOPILOT_PACE_FILE',
    'AUTOPILOT_QUOTA_MIRROR',
    'DISPATCH_GUARD_CONFIG_OVERRIDE',
    'DISABLE_AUTOUPDATER',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'CLAUDE_CODE_SUBAGENT_MODEL',
  ]) {
    delete env[key];
  }
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-autofill-state-'));
  return {
    state,
    env: {
      ...env,
      HOME: state,
      AUTOPILOT_STATE_DIR: path.join(state, 'autopilot'),
      AUTOPILOT_GATE_ASSUME_BLOCK: '1',
      AUTOPILOT_MECHANICAL_REROUTE: 'off',
      AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G',
      AUTOPILOT_PARENT_RUN_ID: 'dmg-autofill-test',
      ...extra,
    },
  };
}

function runGuard(payload, env) {
  const res = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
  });
  const stdout = (res.stdout || '').trim();
  return {
    status: res.status,
    stdout,
    stderr: res.stderr || '',
    json: stdout ? JSON.parse(stdout) : null,
  };
}

test('opus without Model-Reason is allowed as sonnet with every other field verbatim', () => {
  const { state, env } = baseEnv();
  try {
    const toolInput = {
      model: 'opus',
      subagent_type: 'general-purpose',
      description: 'check the tests',
      prompt: 'Engine: opus\nRole: probe\nCost: 最貴的模型，會燒光共用池；只做最難的判斷，讀檔、搜尋、整理一律派 haiku/sonnet subagent\nDo work.',
      unrelated: { nested: ['kept', 2] },
    };
    const res = runGuard({ tool_name: 'Agent', cwd: state, tool_input: toolInput }, env);
    assert.equal(res.status, 0, res.stderr);
    const out = res.json.hookSpecificOutput;
    assert.notEqual(out.permissionDecision, 'deny');
    assert.deepEqual(out.updatedInput, { ...toolInput, model: 'sonnet' });
    assert.equal(out.updatedInput.prompt, toolInput.prompt);
    const advisory = '原本 opus → 換成 sonnet（缺 Model-Reason）；真的需要 opus 就在前 8 行加 Model-Reason: <原因> 重派（brief 內文 Engine: 標頭仍寫 opus，內文不改）';
    assert.ok(out.additionalContext.includes(advisory), out.additionalContext);
    assert.ok(res.stderr.includes(advisory), res.stderr);
    assert.equal(res.json.systemMessage, advisory);
    assert.match(out.additionalContext, /Engine:[^\n]*opus/);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('opus with Model-Reason is allowed on the original model without a rewrite', () => {
  const { state, env } = baseEnv();
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd: state,
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nModel-Reason: design hardest judgment\nDo the hard judgment.',
      },
    }, env);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json, null);
    assert.match(res.stderr, /acknowledged as intentional/);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('opus without Model-Reason and without a registered approval stays denied with no updatedInput', () => {
  const { state, env: base } = baseEnv();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-autofill-bin-'));
  try {
    fs.writeFileSync(path.join(bin, 'fleet'), '#!/bin/sh\ncase "$1" in task) printf \'%s\\n\' \'{"approvals":[]}\' ;; *) exit 1 ;; esac\n', { mode: 0o755 });
    const env = { ...base, PATH: `${bin}:${process.env.PATH}` };
    const res = runGuard({
      tool_name: 'Agent',
      cwd: state,
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: executor\nFleet-Task: 01M7ZDSR7X7C6GVSB6T3Q6YC3G\nLane: autopilot\nDo not modify repository files.\nDo work.',
      },
    }, env);
    assert.equal(res.status, 0, res.stderr);
    const out = res.json.hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny');
    assert.equal(out.updatedInput, undefined);
    assert.match(out.permissionDecisionReason, /registered go approval/);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('non-Claude chair is not rewritten to sonnet', () => {
  const { state, env } = baseEnv({ AUTOPILOT_CHAIR_FAMILY: 'local' });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd: state,
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nDo work.',
      },
    }, env);
    assert.equal(res.status, 0, res.stderr);
    const out = res.json.hookSpecificOutput;
    assert.equal(out.updatedInput, undefined);
    assert.equal(out.permissionDecision, 'deny');
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('downloaded ledger row carries downgraded and brain-tier-report.js still reads it', () => {
  const { state, env } = baseEnv();
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd: state,
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nLane: alpha\nDo work.',
      },
    }, env);
    assert.equal(res.status, 0, res.stderr);
    const ledgerFile = path.join(env.AUTOPILOT_STATE_DIR, 'brain-tier-dispatch.jsonl');
    const rows = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model, 'opus');
    assert.equal(rows[0].reason, null);
    assert.equal(rows[0].allowed, false);
    assert.equal(rows[0].downgraded, 'sonnet');

    const report = spawnSync(process.execPath, [REPORT_PATH, '--text'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /^alpha\t/m);
    assert.match(report.stdout, /\t1$/m);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

// The warn-vs-default pair below shares one input: an opus dispatch with no Model-Reason line.
const missingReasonToolInput = {
  model: 'opus',
  subagent_type: 'general-purpose',
  description: 'check the tests',
  prompt: 'Engine: opus\nRole: probe\nDo work.',
};

test('warn mode keeps the original model: opus without Model-Reason proceeds with the reminder, ledger allowed with no downgraded', () => {
  const { state, env } = baseEnv();
  const cfg = path.join(state, 'guard-config.md');
  fs.writeFileSync(cfg, '- mode: warn\n');
  const warnEnv = { ...env, DISPATCH_GUARD_CONFIG_OVERRIDE: cfg };
  try {
    const res = runGuard({ tool_name: 'Agent', cwd: state, tool_input: { ...missingReasonToolInput } }, warnEnv);
    assert.equal(res.status, 0, res.stderr);
    const out = res.json.hookSpecificOutput;
    assert.notEqual(out.permissionDecision, 'deny');
    // Remind-only host (mode: warn): the model is never rewritten, the dispatch proceeds as sent.
    assert.equal(out.updatedInput, undefined);
    assert.match(res.stderr, /requires its justification/);
    assert.match(out.additionalContext, /requires its justification/);
    const ledgerFile = path.join(warnEnv.AUTOPILOT_STATE_DIR, 'brain-tier-dispatch.jsonl');
    const rows = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model, 'opus');
    assert.equal(rows[0].reason, null);
    assert.equal(rows[0].allowed, true);
    assert.ok(!('downgraded' in rows[0]), 'warn-mode row must not carry downgraded');
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('default mode rewrites the same opus input to sonnet', () => {
  const { state, env } = baseEnv();
  try {
    const toolInput = { ...missingReasonToolInput };
    const res = runGuard({ tool_name: 'Agent', cwd: state, tool_input: toolInput }, env);
    assert.equal(res.status, 0, res.stderr);
    const out = res.json.hookSpecificOutput;
    assert.notEqual(out.permissionDecision, 'deny');
    assert.deepEqual(out.updatedInput, { ...toolInput, model: 'sonnet' });
    assert.ok(out.additionalContext.includes('原本 opus → 換成 sonnet（缺 Model-Reason）'), out.additionalContext);
    assert.equal(res.json.systemMessage, '原本 opus → 換成 sonnet（缺 Model-Reason）；真的需要 opus 就在前 8 行加 Model-Reason: <原因> 重派（brief 內文 Engine: 標頭仍寫 opus，內文不改）');
    const ledgerFile = path.join(env.AUTOPILOT_STATE_DIR, 'brain-tier-dispatch.jsonl');
    const rows = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].allowed, false);
    assert.equal(rows[0].downgraded, 'sonnet');
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
