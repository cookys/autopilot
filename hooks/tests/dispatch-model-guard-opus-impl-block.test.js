#!/usr/bin/env node
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

require('../../scripts/lib/test-git-env');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DENY } = require('../lib/opus-impl-block.js');

const HOOK = process.env.HOOK_UNDER_TEST || path.join(__dirname, '..', 'dispatch-model-guard.js');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-impl-block-'));

function run(toolName, toolInput) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: toolName, cwd: sandbox, tool_input: toolInput }),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: sandbox,
      AUTOPILOT_PARENT_RUN_ID: 'opus-impl-block-test',
      AUTOPILOT_ACCOUNTS_DIR: path.join(sandbox, 'accounts'),
      AUTOPILOT_STATE_DIR: path.join(sandbox, 'state'),
      AUTOPILOT_PACE_FILE: path.join(sandbox, 'absent-pace.json'),
    },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  if (!r.stdout.trim()) return {};
  return JSON.parse(r.stdout).hookSpecificOutput || {};
}

const header = (engine, role, extra = '') =>
  `Engine: ${engine} | Role: ${role} | Lane: autopilot | Size: S\nUsed-by: n/a test\nFleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\n${extra}Write the code.`;

const cases = [];
const t = (name, fn) => cases.push([name, fn]);

t('BLOCK Agent Engine opus Role implementer', () => {
  const out = run('Agent', { prompt: header('opus', 'implementer') });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK fleet dispatch class inventory Engine fable', () => {
  const out = run('mcp__fleet__dispatch', { class: 'inventory', task: header('fable', 'reviewer') });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK Agent model=opus Role hands (prompt Engine opus)', () => {
  const out = run('Agent', { model: 'opus', prompt: header('opus', 'hands') });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('ALLOW Engine haiku whose note mentions opus', () => {
  const out = run('Agent', { model: 'haiku', prompt: header('haiku (intentional: cheaper than opus)', 'implementer') });
  assert.notStrictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK Engine Opus 5.5 written with a space', () => {
  const out = run('Agent', { prompt: header('Opus 5.5 (intentional: hard)', 'implementer') });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('ALLOW Engine-Exception d-0123abcd', () => {
  const out = run('Agent', { prompt: header('opus', 'implementer', 'Engine-Exception: d-0123abcd\n') });
  assert.notStrictEqual(out.permissionDecisionReason, DENY);
});

t('ALLOW Engine sonnet Role implementer (foreman)', () => {
  const out = run('Agent', { model: 'sonnet', prompt: header('sonnet', 'implementer') });
  assert.notStrictEqual(out.permissionDecisionReason, DENY);
});

t('ALLOW Engine grok-4.7 low', () => {
  const out = run('Agent', { prompt: header('grok-4.7 low', 'implementer') });
  assert.notStrictEqual(out.permissionDecisionReason, DENY);
});

t('ALLOW Role reviewer Engine opus', () => {
  const out = run('Agent', { model: 'opus', prompt: header('opus', 'reviewer') });
  assert.notStrictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK Engine opus (intentional: x) without Engine-Exception', () => {
  const out = run('Agent', { prompt: `Engine: opus (intentional: need the strongest model)\nRole: implementer\nModel-Reason: strongest\nLane: autopilot | Size: S\nFleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nWrite the code.` });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK mcp__fleet__dispatch class implement Engine claude-opus-5-5 on a seat with no SEAT_ROLE', () => {
  const out = run('mcp__fleet__dispatch', { class: 'implement', task: header('claude-opus-5-5', 'chat') });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('ALLOW mcp__fleet__dispatch with 26-char msg id Engine-Exception', () => {
  const out = run('mcp__fleet__dispatch', { class: 'implement', task: header('fable', 'implementer', 'Engine-Exception: 01M95ZAMFPABCDEFGHJKMNPQRS\n') });
  assert.notStrictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK mcp__fleet__dispatch Role implementer Engine opus (no class), task field', () => {
  const out = run('mcp__fleet__dispatch', { task: header('opus', 'implementer') });
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK mcp__fleet__dispatch brief in content field', () => {
  const out = run('mcp__fleet__dispatch', { content: header('opus', 'implementer') });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK mcp__fleet__dispatch Role foreman (maps to implement) Engine opus', () => {
  const out = run('mcp__fleet__dispatch', { task: 'Engine: opus\nRole: foreman\nWrite code.' });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK markdown bold Engine/Role on Agent', () => {
  const out = run('Agent', { prompt: '**Engine:** opus\n**Role:** implementer\nLane: x\nWrite code.' });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK markdown bold / backtick Engine/Role on fleet dispatch', () => {
  const out = run('mcp__fleet__dispatch', { task: '- **Engine:** `opus`\n- __Role__: implementer\nWrite code.' });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('BLOCK Engine and Role on line 20 of the brief', () => {
  const pad = Array.from({ length: 19 }, (_, i) => `Note-${i}: x`).join('\n');
  const out = run('Agent', { prompt: `${pad}\nEngine: opus | Role: implementer\nWrite code.` });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('lowercase 26-letter word is not an Engine-Exception', () => {
  const out = run('Agent', { prompt: header('opus', 'implementer', 'Engine-Exception: abcdefghjkmnpqrstvwxyzabcd\n') });
  assert.strictEqual(out.permissionDecisionReason, DENY);
});

t('hooks.json registers mcp__fleet__dispatch on the dispatch-model-guard matcher exactly once', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks.json'), 'utf8'));
  const entries = cfg.hooks.PreToolUse.filter((e) => e.hooks.some((h) => h.command.includes('dispatch-model-guard.js')));
  assert.strictEqual(entries.length, 1);
  assert.ok(entries[0].matcher.split('|').includes('mcp__fleet__dispatch'), entries[0].matcher);
});

const executionRoles = ['implementer', 'decision-writer', 'doc-writer', 'review-fix', 'fixer'];
const inputs = {
  Agent: prompt => ({ prompt }),
  mcp__fleet__dispatch: task => ({ task }),
};

for (const [tool, input] of Object.entries(inputs)) {
  for (const role of executionRoles) {
    t(`BLOCK ${tool} fable ${role} with one routing instruction`, () => {
      const out = run(tool, input(header('fable', role)));
      assert.strictEqual(out.permissionDecision, 'deny');
      assert.match(out.permissionDecisionReason, /^[^\n]*astra 或 neon 或本地模型[^\n]*$/);
    });
  }
}

for (const [tool, input] of Object.entries(inputs)) {
  for (const engine of ['gpt-6-astra', 'neon', 'qwen', 'local']) {
    for (const role of executionRoles) {
      t(`ALLOW ${tool} ${engine} ${role}`, () => {
        assert.notStrictEqual(run(tool, input(header(engine, role))).permissionDecision, 'deny');
      });
    }
  }
}

for (const [tool, input] of Object.entries(inputs)) {
  for (const role of ['judge', 'architect', 'debug']) {
    t(`ALLOW ${tool} fable ${role}`, () => {
      assert.notStrictEqual(run(tool, input(header('fable', role))).permissionDecision, 'deny');
    });
  }
}

let failed = 0;
for (const [name, fn] of cases) {
  try {
    fn();
    process.stdout.write(`ok ${name}\n`);
  } catch (err) {
    failed += 1;
    process.stderr.write(`FAIL ${name}\n${err.stack}\n`);
  }
}
if (failed) process.exit(1);
