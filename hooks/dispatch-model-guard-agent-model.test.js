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
  // The guard now also searches the user-level agents dir ($CLAUDE_CONFIG_DIR/agents,
  // else $HOME/.claude/agents): pin an empty home unless the caller supplied one,
  // so a real config dir can never shadow these fixtures.
  const tmpHome = env.HOME ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-agent-home-'));
  let res;
  try {
    res = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        ...inherited,
        AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: '',
        AUTOPILOT_MECHANICAL_REROUTE: 'off',
        AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G',
        AUTOPILOT_PARENT_RUN_ID: 'test-parent-run', // a child run is not re-gated on the live state of a real fleet task
        ...env,
        HOME: env.HOME || tmpHome,
        CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || (tmpHome ? path.join(tmpHome, '.claude') : inherited.CLAUDE_CONFIG_DIR),
      },
    });
  } finally {
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  }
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
    assert.match(res.json?.hookSpecificOutput?.additionalContext || '', /原本 opus → 換成 sonnet（缺 Model-Reason）/);
    assert.equal(res.json?.systemMessage, res.json?.hookSpecificOutput?.additionalContext?.split('\n').find((l) => l.startsWith('原本 opus →')));
    assert.match(res.stderr, /原本 opus → 換成 sonnet（缺 Model-Reason）/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('opus/fable Model-Reason downgrade keeps the Engine: header note in the change line', () => {
  const cwd = makeTree({
    '.git/HEAD': 'ref: refs/heads/develop\n',
    'agents/dmg-engine-note.md': '---\nname: dmg-engine-note\nmodel: fable\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: {
        subagent_type: 'dmg-engine-note',
        prompt: 'Engine: fable (intentional: test)\nReview this.',
      },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    const line = '原本 fable → 換成 sonnet（缺 Model-Reason）；真的需要 fable 就在前 8 行加 Model-Reason: <原因> 重派（brief 內文 Engine: 標頭仍寫 fable，內文不改）';
    assert.ok((res.json?.hookSpecificOutput?.additionalContext || '').includes(line), res.json?.hookSpecificOutput?.additionalContext);
    assert.ok(res.stderr.includes(line), res.stderr);
    assert.equal(res.json?.systemMessage, line);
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
    // Caller opus without a Model-Reason now downgrades to sonnet, naming the original model.
    assert.match(res.json?.hookSpecificOutput?.additionalContext || '', /原本 opus → 換成 sonnet（缺 Model-Reason）/);
    assert.match(res.json?.hookSpecificOutput?.additionalContext || '', /真的需要 opus 就在前 8 行加 Model-Reason/);
    assert.equal(res.json?.systemMessage, res.json?.hookSpecificOutput?.additionalContext?.split('\n').find((l) => l.startsWith('原本 opus →')));
    assert.match(res.stderr, /原本 opus → 換成 sonnet（缺 Model-Reason）/);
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

// --- resolution tiers (no model filled): prefixed plugin roles + user-level agents ---

test('resolves a prefixed plugin role from the user-level agents dir (CLAUDE_CONFIG_DIR/agents)', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n', 'keep': '' });
  const home = makeTree({
    'cfg/agents/my-plugin-role.md': '---\nname: my-plugin-role\nmodel: haiku\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'some-plugin:my-plugin-role', prompt: 'Do the task.' },
    }, { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'cfg') });
    assert.equal(res.status, 0);
    assert.equal(res.json, null, 'user-level role haiku should not trigger the sonnet rewrite');
    assert.doesNotMatch(res.stderr, /已換型號|預設 worker 等級 sonnet/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('user-level role file wins over the plugin agents dir for the same name', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n', 'keep': '' });
  const home = makeTree({
    'cfg/agents/dmg-user-wins.md': '---\nname: dmg-user-wins\nmodel: haiku\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg-user-wins', prompt: 'Do the task.' },
    }, { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'cfg') });
    assert.equal(res.status, 0);
    assert.equal(res.json, null, 'user-level haiku should win over the plugin agents dir');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resolves a plugin-prefixed role by its frontmatter name from the plugin agents dir', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n', 'keep': '' });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'autopilot:probe', prompt: 'Do the task.' },
    });
    assert.equal(res.status, 0);
    assert.equal(res.json, null, 'autopilot:probe resolves to haiku from the plugin agents dir');
    assert.doesNotMatch(res.stderr, /已換型號|預設 worker 等級 sonnet/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('user-level role without a model falls back to sonnet with the unified change line', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n', 'keep': '' });
  const home = makeTree({
    'cfg/agents/dmg-user-nomodel.md': '---\nname: dmg-user-nomodel\ndescription: no model\n---\nBody\n',
  });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg-user-nomodel', prompt: 'Do the task.' },
    }, { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'cfg') });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    const line = '沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）';
    assert.ok((res.stderr + '\n' + (res.json?.hookSpecificOutput?.additionalContext || '')).includes(line), res.stderr);
    assert.equal(res.json?.systemMessage, line);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('no model and no role file anywhere falls back to sonnet with the unified change line', () => {
  const cwd = makeTree({ '.git/HEAD': 'ref: refs/heads/develop\n', 'keep': '' });
  const home = makeTree({ 'keep': '' });
  try {
    const res = runGuard({
      tool_name: 'Agent',
      cwd,
      tool_input: { subagent_type: 'dmg-nowhere-role', prompt: 'Do the task.' },
    }, { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'cfg') });
    assert.equal(res.status, 0);
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    const line = '沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）';
    assert.ok((res.stderr + '\n' + (res.json?.hookSpecificOutput?.additionalContext || '')).includes(line), res.stderr);
    assert.equal(res.json?.systemMessage, line);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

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
    assert.match(text, /沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）/);
    assert.equal(res.json?.systemMessage, '沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）');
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
    assert.match(text, /沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）/);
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
    assert.match(text, /沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）/);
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
    assert.match(text, /沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// Opus Model-Reason category gate (2026-12): the reason must START with a justification
// category word; anything else takes the missing-reason sonnet downgrade.
test('opus Model-Reason not opening with a justification category downgrades to sonnet', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-cat-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nModel-Reason: 實作一個函式\nDo work.',
      },
    }, { AUTOPILOT_STATE_DIR: state });
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    assert.match(
      res.json?.hookSpecificOutput?.additionalContext || '',
      /設計、取捨、根因（同一問題兩次沒修好）、操作員指定/,
    );
    const row = JSON.parse(fs.readFileSync(path.join(state, 'brain-tier-dispatch.jsonl'), 'utf8').trim());
    assert.equal(row.reason, '實作一個函式');
    assert.equal(row.allowed, false);
    assert.equal(row.downgraded, 'sonnet');
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('opus Model-Reason opening with a justification category stays on opus', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-cat-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nModel-Reason: 設計 X 的介面\nDo work.',
      },
    }, { AUTOPILOT_STATE_DIR: state });
    assert.equal(res.status, 0);
    assert.equal(res.json, null); // silent allow, no rewrite
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('fable keeps the any-non-empty Model-Reason rule', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-cat-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_input: {
        model: 'fable',
        prompt: 'Engine: fable\nRole: probe\nModel-Reason: 實作一個函式\nDo work.',
      },
    }, { AUTOPILOT_STATE_DIR: state });
    assert.equal(res.status, 0);
    assert.equal(res.json, null); // silent allow on fable, no downgrade
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('no agents/*.md frontmatter declares model: opus', () => {
  const agentsDir = path.resolve(__dirname, '..', 'agents');
  for (const name of fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(agentsDir, name), 'utf8');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    const frontmatter = m ? m[1] : '';
    const modelLine = frontmatter.match(/^\s*model\s*:\s*(.+?)\s*$/m);
    const model = modelLine ? modelLine[1].replace(/^['"]|['"]$/g, '') : '';
    assert.doesNotMatch(model, /opus/i, `${name} frontmatter model must not be opus`);
  }
});

// Opus Model-Reason category gate (2026-12): the reason must START with a justification
// category word; anything else takes the missing-reason sonnet downgrade.
test('opus Model-Reason not opening with a justification category downgrades to sonnet', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-cat-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nModel-Reason: 實作一個函式\nDo work.',
      },
    }, { AUTOPILOT_STATE_DIR: state });
    assert.equal(res.status, 0);
    assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(res.json?.hookSpecificOutput?.updatedInput?.model, 'sonnet');
    assert.match(
      res.json?.hookSpecificOutput?.additionalContext || '',
      /設計、取捨、根因（同一問題兩次沒修好）、操作員指定/,
    );
    const row = JSON.parse(fs.readFileSync(path.join(state, 'brain-tier-dispatch.jsonl'), 'utf8').trim());
    assert.equal(row.reason, '實作一個函式');
    assert.equal(row.allowed, false);
    assert.equal(row.downgraded, 'sonnet');
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('opus Model-Reason opening with a justification category stays on opus', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-cat-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_input: {
        model: 'opus',
        prompt: 'Engine: opus\nRole: probe\nModel-Reason: 設計 X 的介面\nDo work.',
      },
    }, { AUTOPILOT_STATE_DIR: state });
    assert.equal(res.status, 0);
    assert.equal(res.json, null); // silent allow, no rewrite
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('fable keeps the any-non-empty Model-Reason rule', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-cat-'));
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_input: {
        model: 'fable',
        prompt: 'Engine: fable\nRole: probe\nModel-Reason: 實作一個函式\nDo work.',
      },
    }, { AUTOPILOT_STATE_DIR: state });
    assert.equal(res.status, 0);
    assert.equal(res.json, null); // silent allow on fable, no downgrade
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('no agents/*.md frontmatter declares model: opus', () => {
  const agentsDir = path.resolve(__dirname, '..', 'agents');
  for (const name of fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(agentsDir, name), 'utf8');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    const frontmatter = m ? m[1] : '';
    const modelLine = frontmatter.match(/^\s*model\s*:\s*(.+?)\s*$/m);
    const model = modelLine ? modelLine[1].replace(/^['"]|['"]$/g, '') : '';
    assert.doesNotMatch(model, /opus/i, `${name} frontmatter model must not be opus`);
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
