'use strict';
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, 'dispatch-model-guard.js');

function runGuard(payload, env = {}) {
  // Hermetic seat/config env: the hook resolves seat and chair from ANTHROPIC_* /
  // AUTOPILOT_CHAIR_FAMILY and reads DISPATCH_GUARD_CONFIG_OVERRIDE, so a caller shell
  // behind a local proxy would flip these cases onto the non-Claude-seat path. Same
  // strip list as dispatch-model-guard-autofill.test.js baseEnv().
  const inherited = { ...process.env };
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
    delete inherited[key];
  }
  const res = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...inherited,
      AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: '',
      AUTOPILOT_MECHANICAL_REROUTE: 'off',
      AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G',
      AUTOPILOT_PARENT_RUN_ID: 'test-parent-run', // a child run is not re-gated on the live state of a real fleet task
      ...env,
    },
  });
  let json = null;
  const stdout = (res.stdout || '').trim();
  if (stdout) {
    json = JSON.parse(stdout);
  }
  return { status: res.status, stdout, stderr: res.stderr || '', json };
}

function makeTempRepo(agentFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-agent-model-'));
  const agentsDir = path.join(dir, 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  for (const [name, content] of Object.entries(agentFiles)) {
    fs.writeFileSync(path.join(agentsDir, `${name}.md`), content, 'utf8');
  }
  return dir;
}

test('allows dispatch when model is omitted and agent frontmatter declares model: sonnet', () => {
  const cwd = makeTempRepo({
    'custom-worker': '---\nname: custom-worker\nmodel: sonnet\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: {
        subagent_type: 'custom-worker',
        prompt: 'Engine: sonnet\nDo the task.',
      },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json, null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('opus/fable Model-Reason check downgrades frontmatter opus to sonnet when no reason is given', () => {
  const cwd = makeTempRepo({
    'opus-reviewer': '---\nname: opus-reviewer\nmodel: opus\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: {
        subagent_type: 'opus-reviewer',
        prompt: 'Engine: opus (intentional: test)\nReview this.',
      },
    });
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.prompt, 'Engine: opus (intentional: test)\nReview this.');
    assert.match(res.json?.hookSpecificOutput?.additionalContext || '', /真的需要 opus 就在前 8 行加 Model-Reason/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('falls back to worker-level default when agent frontmatter has no model and call omits model', () => {
  const cwd = makeTempRepo({
    'no-model-agent': '---\nname: no-model-agent\ndescription: no model\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: {
        subagent_type: 'no-model-agent',
        prompt: 'Do the task.',
      },
    });
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny'); // the worker-default path rewrites the input and no longer states an explicit allow
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('explicit caller model overrides agent frontmatter model and downgrades opus without Model-Reason', () => {
  const cwd = makeTempRepo({
    'sonnet-agent': '---\nname: sonnet-agent\nmodel: sonnet\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: {
        subagent_type: 'sonnet-agent',
        model: 'opus',
        prompt: 'Engine: sonnet\nDo the task.',
      },
    });
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.prompt, 'Engine: sonnet\nDo the task.');
    // h07 (e607fcff1d / b97005aef3) deleted the Engine-header mismatch deny; caller opus
    // without a Model-Reason now downgrades to sonnet and names the original model 'opus'.
    assert.match(res.json?.hookSpecificOutput?.additionalContext || '', /真的需要 opus /);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

function makeTree(files) {
  const base = path.join(__dirname, '..', '.scratch');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'dmg-agent-model-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return dir;
}

test('resolves model by frontmatter name when filename differs', () => {
  const cwd = makeTree({
    '.git/HEAD': 'ref: refs/heads/develop\n',
    'agents/renamed-file.md': '---\nname: dmg-renamed-role\nmodel: haiku\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg-renamed-role', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json, null, 'frontmatter haiku should not trigger the sonnet rewrite');
    assert.doesNotMatch(res.stderr, /預設 worker 等級 sonnet/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('same-name file with a different name falls back to scanning by frontmatter name', () => {
  const cwd = makeTree({
    '.git/HEAD': 'ref: refs/heads/develop\n',
    'agents/dmg-mismatch-role.md': '---\nname: some-other-role\nmodel: opus\n---\nBody\n',
    'agents/actual-file.md': '---\nname: dmg-mismatch-role\nmodel: haiku\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg-mismatch-role', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json, null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('resolves agent frontmatter from a subdirectory cwd up to the repo root', () => {
  const cwd = makeTree({
    '.git/HEAD': 'ref: refs/heads/develop\n',
    '.claude/agents/dmg-subdir-role.md': '---\nname: dmg-subdir-role\nmodel: haiku\n---\nBody\n',
    'sub/deep/keep': '',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd: path.join(cwd, 'sub', 'deep'),
      tool_input: { subagent_type: 'dmg-subdir-role', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json, null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('reports missing agent file when no agent file is found anywhere', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n' });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg-missing-role', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    const text = `${res.stderr}\n${res.json?.hookSpecificOutput?.additionalContext || ''}`;
    assert.match(text, /找不到角色檔 dmg-missing-role/);
    assert.match(text, /改用 sonnet/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('first matching agent file without a model wins over a farther file with a model', () => {
  const cwd = makeTree({
    '.git/HEAD': 'ref: refs/heads/develop\n',
    'sub/agents/dmg-shadow-role.md': '---\nname: dmg-shadow-role\ndescription: nearer, no model\n---\nBody\n',
    'agents/dmg-shadow-role.md': '---\nname: dmg-shadow-role\nmodel: haiku\n---\nBody\n',
    'sub/deep/keep': '',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd: path.join(cwd, 'sub', 'deep'),
      tool_input: { subagent_type: 'dmg-shadow-role', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    const text = `${res.stderr}\n${res.json?.hookSpecificOutput?.additionalContext || ''}`;
    assert.match(text, /預設 worker 等級 sonnet/);
    assert.doesNotMatch(text, /找不到角色檔/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('unsafe subagent_type rejected by filename safety check reports missing agent file', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n' });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg/bad-role', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    const text = `${res.stderr}\n${res.json?.hookSpecificOutput?.additionalContext || ''}`;
    assert.match(text, /找不到角色檔 dmg\/bad-role/);
    assert.match(text, /改用 sonnet/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('builtin types do not report a missing agent file', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n' });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'general-purpose', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    const text = `${res.stderr}\n${res.json?.hookSpecificOutput?.additionalContext || ''}`;
    assert.doesNotMatch(text, /找不到角色檔/);
    assert.match(text, /預設 worker 等級 sonnet/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('M11: an allowed Agent dispatch leaves a ledger row with role, subagent_type, model, usd (usd unknown = null)', () => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-ledger-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_use_id: 'toolu_m11probe',
      tool_input: { subagent_type: 'general-purpose', model: 'haiku', description: 'x', prompt: 'Engine: haiku | Role: reviewer | Lane: x | Size: S | Used-by: n/a probe\nhi' },
    }, { AUTOPILOT_LIVE_DIR: live });
    assert.equal(res.status, 0);
    const file = fs.readdirSync(live).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
    assert.ok(file, 'ledger file written');
    const row = JSON.parse(fs.readFileSync(path.join(live, file), 'utf8').trim().split('\n').pop());
    assert.equal(row.run_id, 'toolu_m11probe');
    assert.equal(row.role, 'reviewer');
    assert.equal(row.subagent_type, 'general-purpose');
    assert.equal(row.model, 'haiku');
    assert.equal(row.usd, null);
  } finally {
    fs.rmSync(live, { recursive: true, force: true });
  }
});
