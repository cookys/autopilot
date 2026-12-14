'use strict';
// claude-worker-agent-block (gate-modes.json mode block, incident 01M9G8HYGK5QMZEYGHQC4Q681A):
// Agent/Task worker roles and a missing Role are denied. Read-only roles and
// read-only subagent types are allowed. The negative test strips the rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'dispatch-model-guard.js');
const PASS_FOREMAN = 'bash scripts/dispatch-hetero.sh --runner grok --model grok-4.7 --effort low';
const PASS_LOCAL_LINE = '--runner cc-shim --model qwen4-a3b --endpoint qwen4_35b_local --sandbox bwrap';
// The deny message must also point read-only work at the haiku read-only roles instead of
// the main line doing it itself (PM ruling 01M9GFNFQP95F049K5GY9V6MY7, 2026-12-10).
const READONLY_HINT = '查資料、製表這類唯讀工作可以用 haiku 的唯讀角色（probe、hands），不要改由主線自己做。';

function runGuard(hookPath, payload) {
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
      AUTOPILOT_GATE_MODE_CLAUDE_WORKER_AGENT_BLOCK: '',
    },
  });
  let json = null;
  const stdout = (res.stdout || '').trim();
  if (stdout) json = JSON.parse(stdout.split('\n').filter((l) => l.startsWith('{')).pop());
  return { status: res.status, stderr: res.stderr || '', json };
}

function agent({ role, subagentType, tool = 'Agent', model = 'haiku' } = {}) {
  const lines = [`Engine: ${model}`];
  if (role) lines.push(`Role: ${role}`);
  lines.push('Lane: autopilot', 'Size: S', 'Used-by: n/a probe', 'Do the task.');
  return {
    tool_name: tool,
    cwd: process.cwd(),
    tool_input: {
      model,
      ...(subagentType ? { subagent_type: subagentType } : {}),
      prompt: `${lines.join('\n')}\n`,
    },
  };
}

function assertDenied(res, label) {
  assert.equal(res.status, 0, label);
  assert.equal(res.json?.hookSpecificOutput?.permissionDecision, 'deny', label);
  const reason = res.json?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.match(reason, /claude-worker-agent-block/, label);
  assert.match(reason, new RegExp(PASS_FOREMAN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label);
  assert.match(reason, new RegExp(PASS_LOCAL_LINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label);
  // The haiku read-only-role hint follows the two pass lines (grok, then local engine).
  const localAt = reason.indexOf(PASS_LOCAL_LINE);
  const hintAt = reason.indexOf(READONLY_HINT);
  assert.ok(localAt >= 0 && hintAt > localAt, `${label}: hint missing or not after the local pass line`);
}

test('Agent + Role implementer is denied with both hetero pass lines', () => {
  assertDenied(runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })), 'implementer');
});

test('Agent with no Role is denied as a worker', () => {
  assertDenied(runGuard(HOOK, agent({ model: 'sonnet' })), 'no-role');
});

test('Task + Role foreman is denied', () => {
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', tool: 'Task', model: 'grok-4.7' })), 'foreman');
});

test('Agent + subagent_type autopilot:probe is allowed', () => {
  const res = runGuard(HOOK, agent({ subagentType: 'autopilot:probe' }));
  assert.equal(res.status, 0);
  assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('Agent + Role reviewer is allowed', () => {
  const res = runGuard(HOOK, agent({ role: 'reviewer' }));
  assert.equal(res.status, 0);
  assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(res.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
});

test('Agent + Role ar-analyst is allowed (read-only role); a write role still denies with a complete header', () => {
  // 01M9SR06SA6PV9V5EFM8JR9RHA: read-only roles (ar-analyst included) pass the worker gate on the
  // Claude Agent tool. The no-relaxation ruling only ever covered worker-role widening.
  const byRole = runGuard(HOOK, agent({ role: 'ar-analyst' }));
  assert.equal(byRole.status, 0);
  assert.notEqual(byRole.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(byRole.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
  const withType = runGuard(HOOK, agent({ role: 'ar-analyst', subagentType: 'autopilot:probe' }));
  assert.equal(withType.status, 0);
  assert.notEqual(withType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  // Negative control: the deny path still fires for a worker role, and now carries a complete
  // paste-ready header (01M9SR06SA6PV9V5EFM8JR9RHA): every line the sibling checks demands.
  assertDenied(runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })), 'implementer header');
  const reason = runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })).json?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.match(reason, /會過的完整 brief 標頭/);
  assert.match(reason, /^Engine: sonnet$/m);
  assert.match(reason, /^Role: implementer$/m);
  assert.match(reason, /^Lane: autopilot$/m);
  assert.match(reason, /^Size: S$/m);
  assert.match(reason, /^Used-by: /m);
  assert.match(reason, /^Fleet-Task: /m);
});

test('Agent + Role debugger and subagent_type autopilot:debugger are allowed', () => {
  const byRole = runGuard(HOOK, agent({ role: 'debugger' }));
  assert.equal(byRole.status, 0);
  assert.notEqual(byRole.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(byRole.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
  const byType = runGuard(HOOK, agent({ subagentType: 'autopilot:debugger' }));
  assert.equal(byType.status, 0);
  assert.notEqual(byType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(byType.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
});

test('negative control: stripping the rule lets the implementer deny case through', () => {
  // How to verify: this copies the hook, replaces applyClaudeWorkerAgentBlock with a
  // no-op, and asserts the implementer payload is no longer denied. That is the red
  // the deny tests would show if the rule were removed.
  const src = fs.readFileSync(HOOK, 'utf8');
  const mutated = src.replace(
    /function applyClaudeWorkerAgentBlock\(toolName, toolInput\) \{[\s\S]*?\n\}\n\nfunction engineTokenFromPrompt/,
    'function applyClaudeWorkerAgentBlock() {}\n\nfunction engineTokenFromPrompt',
  );
  assert.notEqual(mutated, src, 'block function was not found to strip');
  const copy = path.join(path.dirname(HOOK), `.dispatch-model-guard-block-neg-${process.pid}.js`);
  fs.writeFileSync(copy, mutated);
  try {
    const res = runGuard(copy, agent({ role: 'implementer', model: 'sonnet' }));
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.doesNotMatch(res.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
  } finally {
    fs.rmSync(copy, { force: true });
  }
});
