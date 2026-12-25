'use strict';
// claude-worker-agent-block was the worker-role deny on the Claude Agent/Task tool
// (gate-modes.json mode block, incident 01M9G8HYGK5QMZEYGHQC4Q681A). It is deleted
// (operator ruling 2026-12-19, fleet 01MA7R9VKDB3BBTVEJJW4R13CZ): worker Roles now pass.
// What remains of the old gate here: the executor conditional gate (a valid brief is
// required for Role executor) and the negative-control pin that the worker deny is gone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'dispatch-model-guard.js');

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

function assertWorkerAllow(res, label) {
  assert.equal(res.status, 0, label);
  assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny', label);
  assert.doesNotMatch(res.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/, label);
}

test('worker roles pass the Claude Agent tool (claude-worker-agent-block deleted, 01MA7R9VKDB3BBTVEJJW4R13CZ)', () => {
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'implementer', model: 'sonnet' })), 'implementer');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'implementer', model: 'claude-sonnet-4-5' })), 'claude-sonnet+implementer');
  assertWorkerAllow(runGuard(HOOK, agent({ model: 'sonnet' })), 'no-role');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', tool: 'Task', model: 'grok-4.7' })), 'foreman');
  // The sonnet-foreman exemption models pass too; with the worker deny gone there is no
  // worker-role deny left to distinguish them (the opus/fable cost-line and engine-header
  // checks are untouched and still run on their own terms).
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', model: 'sonnet' })), 'sonnet+foreman');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', model: 'claude-sonnet-4-5' })), 'claude-sonnet-4-5+foreman');
  // Models that merely contain "sonnet" are no longer special-cased by a worker gate; they
  // fall through to the untouched opus/fable and cost-line checks like any other model.
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'foreman', model: 'notsonnet' })), 'notsonnet+foreman');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'ar-analyst' })), 'ar-analyst role-only');
  assertWorkerAllow(runGuard(HOOK, agent({ role: 'case-owner' })), 'role-only case-owner');
});

test('negative control: the worker deny is really gone from the hook', () => {
  // The deleted rule left no deny path naming claude-worker-agent-block except the executor
  // gate's own message; a worker Role must not hit either. If the deny is ever reinstated,
  // one of the payloads above fails first; this pin catches a partial re-add.
  const src = fs.readFileSync(HOOK, 'utf8');
  assert.ok(!/applyClaudeWorkerAgentBlock/.test(src), 'applyClaudeWorkerAgentBlock must stay deleted');
  assert.ok(!/CLAUDE_WORKER_ALLOW_ROLES|CLAUDE_WORKER_ALLOW_TYPES/.test(src), 'worker allow lists must stay deleted');
  assert.ok(!/Foreman and implementer go through hetero dispatch/.test(src), 'worker deny message must stay deleted');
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

test('Agent + Role ar-analyst with subagent_type autopilot:probe is allowed', () => {
  const withType = runGuard(HOOK, agent({ role: 'ar-analyst', subagentType: 'autopilot:probe' }));
  assert.equal(withType.status, 0);
  assert.notEqual(withType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(withType.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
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

test('Agent + subagent_type autopilot:case-owner is allowed (追件監督, 01MA2H9B1SG4K6VAHM81KAK597)', () => {
  // Dispatch-authorized but file-edit-free: the spawn passes with the subagent_type so
  // agents/case-owner.md frontmatter (no Write/Edit/Agent) is loaded.
  const byType = runGuard(HOOK, agent({ subagentType: 'autopilot:case-owner' }));
  assert.equal(byType.status, 0);
  assert.notEqual(byType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(byType.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
});

test('Agent + subagent_type autopilot:foreman is allowed (通用工頭, 01MAPJVKYHJSPXXBVYZZX37ENZ)', () => {
  // Dispatch-authorized batch foreman: the spawn passes with the subagent_type so
  // agents/foreman.md frontmatter (sonnet, no Skill/Agent/ToolSearch) is loaded, and the
  // guard neither denies it nor rewrites its model (Role: foreman is not implementer/author).
  const byType = runGuard(HOOK, agent({ subagentType: 'autopilot:foreman' }));
  assert.equal(byType.status, 0);
  assert.notEqual(byType.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.doesNotMatch(byType.json?.hookSpecificOutput?.permissionDecisionReason || '', /claude-worker-agent-block/);
  const byRole = runGuard(HOOK, agent({ role: 'foreman', subagentType: 'autopilot:foreman' }));
  assert.equal(byRole.status, 0);
  assert.notEqual(byRole.json?.hookSpecificOutput?.permissionDecision, 'deny');
});