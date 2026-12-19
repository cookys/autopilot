'use strict';
// claude-worker-agent-block (gate-modes.json mode block, incident 01M9G8HYGK5QMZEYGHQC4Q681A):
// Agent/Task worker roles and a missing Role are denied. Read-only roles and
// read-only subagent types are allowed. The negative test strips the rule.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'dispatch-model-guard.js');
const PASS_FOREMAN = 'bash scripts/dispatch-hetero.sh --runner grok --model grok-4.7 --effort low';
const PASS_LOCAL_LINE = '--runner cc-shim --model qwen4-a3b --endpoint qwen4_35b_local --sandbox bwrap';
// The deny message must also point read-only work at the haiku read-only roles instead of
// the main line doing it itself (PM ruling 01M9GFNFQP95F049K5GY9V6MY7, 2026-12-10).
const READONLY_HINT = '查資料、製表這類唯讀工作可以用 haiku 的唯讀角色（probe、hands），不要改由主線自己做。';

function runGuard(hookPath, payload, extraEnv = {}) {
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
      ...extraEnv,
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

// claude-native OAuth failure exemption (fleet 01MA7EM0TY094ZEMSZSREM6AR0, 2026-12-19): a
// sonnet model with Role foreman on the Claude Agent tool passes — the sonnet foreman can only
// be spawned by the Agent tool when dispatch-hetero claude-native OAuth is down. Implementer
// and every non-sonnet model stay denied; other brief-header checks are untouched.
function assertWorkerAllow(res, label) {
  assert.equal(res.status, 0, label);
  assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny', label);
  assert.doesNotMatch(res.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/, label);
}

test('Agent + Role foreman on sonnet passes (claude-native OAuth failure exemption)', () => {
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', model: 'sonnet' })), 'sonnet+foreman');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', model: 'claude-sonnet-4-5' })), 'claude-sonnet-4-5+foreman');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', model: 'claude-sonnet-5-5' })), 'claude-sonnet-5-5+foreman');
});

test('Role foreman on a model that merely contains "sonnet" stays denied (g1 substring fix)', () => {
  // The exemption matches the WHOLE model string; a delimited or embedded "sonnet" token
  // inside another model name is not the sonnet model (grok g1 sonnet-token-substring).
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'opus-sonnet' })), 'opus-sonnet+foreman');
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'haiku/sonnet' })), 'haiku/sonnet+foreman');
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'claude-opus-sonnet-4' })), 'claude-opus-sonnet-4+foreman');
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'notsonnet' })), 'notsonnet+foreman');
});

test('Role foreman on a non-sonnet model stays denied', () => {
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'fable' })), 'fable+foreman');
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'opus' })), 'opus+foreman');
  assertDenied(runGuard(HOOK, agent({ role: 'foreman', model: 'haiku' })), 'haiku+foreman');
  // Model unspecified (empty): not the sonnet exemption — still denied.
  const noModel = agent({ role: 'foreman', model: 'sonnet' });
  noModel.tool_input.model = '';
  noModel.tool_input.prompt = noModel.tool_input.prompt.replace(/^Engine: \S+$/m, 'Engine:');
  assertDenied(runGuard(HOOK, noModel), 'no-model+foreman');
});

test('Role implementer on sonnet stays denied (standing local-engine rule)', () => {
  // Negative control pair: this is the sonnet+implementer deny, already asserted at the top of
  // this file; re-asserted here so the exemption block reads as one decision table.
  assertDenied(runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })), 'sonnet+implementer');
  assertDenied(runGuard(HOOK, agent({ role: 'implementer', model: 'claude-sonnet-4-5' })), 'claude-sonnet+implementer');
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

test('Agent + Role ar-analyst alone is denied; with subagent_type autopilot:probe it passes', () => {
  // No-relaxation (frozen ruling, restored by the 01M9SR06SA6PV9V5EFM8JR9RHA review fix): the
  // ar-analyst role-only case must stay denied (claude-worker-agent-block); only the
  // autopilot:probe subagent_type is an allowed pass. Re-widening the role set turns this red.
  const withType = runGuard(HOOK, agent({ role: 'ar-analyst', subagentType: 'autopilot:probe' }));
  assert.equal(withType.status, 0);
  assert.notEqual(withType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(withType.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
  assertDenied(runGuard(HOOK, agent({ role: 'ar-analyst' })), 'ar-analyst role-only');
});

test('worker deny carries a paste-ready header whose Role passes the same gate; the suggested route is tested against it', () => {
  // 01M9SR06SA6PV9V5EFM8JR9RHA review fix: the deny's suggested header must not copy the denied
  // worker role — that header would deny again. It labels the worker role explicitly and carries
  // an allowed read-only role. The suggested route is exercised against the real gate here.
  const reason = runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })).json?.hookSpecificOutput?.permissionDecisionReason || '';
  assert.match(reason, /會過的完整 brief 標頭/);
  assert.match(reason, /^Engine: sonnet$/m);
  // The suggested Role is an allowed read-only role, never the denied worker role.
  assert.match(reason, /^Role: probe$/m);
  assert.doesNotMatch(reason, /^Role: implementer$/m);
  assert.match(reason, /^Lane: autopilot$/m);
  assert.match(reason, /^Size: S$/m);
  assert.match(reason, /^Used-by: /m);
  assert.match(reason, /^Fleet-Task: /m);
  // The worker label is explicit: a worker Role on the Claude Agent tool is the denial itself.
  assert.match(reason, /Worker 角色不能放在 Claude Agent 工具上/);
  // Test the suggested route against its actual gate: extract the printed header (the lines
  // after the label) and re-dispatch it as an Agent payload. With the read-only Role it must
  // pass this very gate.
  const afterLabel = reason.slice(reason.indexOf('會過的完整 brief 標頭'));
  const header = afterLabel.slice(afterLabel.indexOf('\n') + 1).split('\n會過的那一行指令')[0];
  const suggestedRole = /^Role: (\S+)$/m.exec(header);
  assert.ok(suggestedRole, `no Role line in suggested header: ${header}`);
  const recheck = runGuard(HOOK, {
    tool_name: 'Agent',
    cwd: process.cwd(),
    tool_input: { model: 'sonnet', prompt: `${header}\n` },
  });
  assert.notEqual(recheck.json?.hookSpecificOutput?.permissionDecision, 'deny',
    `suggested header still denied: ${recheck.json?.hookSpecificOutput?.permissionDecisionReason}`);
  // Negative control of the control: the same header with the denied worker role restored is
  // denied again — proving the suggested Role is what makes the route pass, not the gate being off.
  const workerHeader = header.replace(/^Role: \S+$/m, 'Role: implementer');
  const workerRecheck = runGuard(HOOK, {
    tool_name: 'Agent',
    cwd: process.cwd(),
    tool_input: { model: 'sonnet', prompt: `${workerHeader}\n` },
  });
  assert.equal(workerRecheck.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(workerRecheck.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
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

// All approval reads use a PATH stub, never the live fleet.
test('executor resolves its fleet seat when AUTOPILOT_SEAT is absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-fleet-seat-'));
  try {
    fs.writeFileSync(path.join(dir, 'fleet'), '#!/bin/sh\ncase "$1" in\n  task) printf \'%s\\n\' \'{"approvals":[{"executors":["ns/c/m"]}]}\' ;;\n  whoami) printf \'%s\\n\' \'{"address":"ns/c/fleet-cli","namespace":"ns","courier":"c","member":"fleet-cli"}\' ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o755 });
    const payload = agent({ role: 'executor' });
    payload.tool_input.prompt += 'Fleet-Task: 01M9Z97TG9ZPWHJAVY3YNPRRQN\nDo not modify repository files.\n';
    const result = runGuard(HOOK, payload, { PATH: `${dir}:${process.env.PATH}`, AUTOPILOT_SEAT: '', FLEET_SEAT: 'm' });
    assert.notEqual(result.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(result.stderr, /executor allowed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('executor requires go and a single host lane', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-fleet-'));
  try {
    fs.writeFileSync(path.join(dir, 'fleet'), '#!/bin/sh\nprintf "%s\\n" "$APPROVAL_JSON"\n', { mode: 0o755 });
    const env = { PATH: `${dir}:${process.env.PATH}`, AUTOPILOT_SEAT: 'test/host/seat', APPROVAL_JSON: '{"approvals":[{"executors":["test/host/seat"]}],"matched":true}' };
    const payload = agent({ role: 'executor' });
    payload.tool_input.prompt += 'Fleet-Task: 01M9Z97TG9ZPWHJAVY3YNPRRQN\nDo not modify repository files.\n';
    const allowed = runGuard(HOOK, payload, env);
    assert.notEqual(allowed.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(allowed.stderr, /orchestrator-edit-gate intercepts its repo Edit\/Write\/NotebookEdit/);
    const noGo = runGuard(HOOK, payload, { ...env, APPROVAL_JSON: '{"approvals":[],"matched":false}' });
    assert.match(noGo.json?.hookSpecificOutput?.permissionDecisionReason || '', /registered go approval/);
    const multi = structuredClone(payload);
    multi.tool_input.prompt = multi.tool_input.prompt.replace('Lane: autopilot', 'Lane: host1, host2');
    assert.match(runGuard(HOOK, multi, env).json?.hookSpecificOutput?.permissionDecisionReason || '', /Lane must name exactly one host/);
    assert.match(runGuard(HOOK, payload, { ...env, AUTOPILOT_SEAT: 'other/seat' }).json?.hookSpecificOutput?.permissionDecisionReason || '', /approval for dispatching seat/);
    // Round-1 fix: match ALL Fleet-Task lines, then validate. An invalid or extra
    // Fleet-Task header alongside the valid one must deny, not slip past the filter.
    const multiTask = structuredClone(payload);
    multiTask.tool_input.prompt = multiTask.tool_input.prompt.replace(
      'Fleet-Task: 01M9Z97TG9ZPWHJAVY3YNPRRQN',
      'Fleet-Task: NOT-A-VALID-TASK-ID-XX\nFleet-Task: 01M9Z97TG9ZPWHJAVY3YNPRRQN',
    );
    assert.match(runGuard(HOOK, multiTask, env).json?.hookSpecificOutput?.permissionDecisionReason || '', /exactly one valid Fleet-Task/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Agent + subagent_type autopilot:case-owner is allowed; role-only case-owner is denied (追件監督, 01MA2H9B1SG4K6VAHM81KAK597)', () => {
  // Dispatch-authorized but file-edit-free: the spawn passes only as subagent_type
  // autopilot:case-owner, so agents/case-owner.md frontmatter (no Write/Edit/Agent) is loaded.
  const byType = runGuard(HOOK, agent({ subagentType: 'autopilot:case-owner' }));
  assert.equal(byType.status, 0);
  assert.notEqual(byType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(byType.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
  // Round-1 review fix (bypass class of ar-analyst): a role-only spawn would clear this gate
  // without ever loading agents/case-owner.md, keeping full Write/Edit/Agent tools — deny it.
  assertDenied(runGuard(HOOK, agent({ role: 'case-owner' })), 'role-only case-owner denied (frontmatter bypass)');
  assertDenied(runGuard(HOOK, agent({ role: 'case-owner', subagentType: 'general-purpose' })), 'role-only case-owner with general-purpose denied');
  // Negative control: widening the allow list must not wave through the worker roles —
  // the pre-existing implementer/foreman denials in this file are the red if that breaks.
  assertDenied(runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })), 'implementer still denied');
});
