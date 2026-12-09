'use strict';

// PM-seat dedupe of subagent-budget allow-line additionalContext.
// Sandbox HOME / XDG / state. No inherited FLEET_* (a fake address is set per case).

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK = path.join(__dirname, 'subagent-budget.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-dedupe-'));
  const home = path.join(root, 'home');
  const xdg = path.join(root, 'xdg');
  const live = path.join(root, 'live');
  const state = path.join(root, 'state');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  return { root, home, xdg, live, state };
}

function turn(id, iso) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: iso,
    message: { id, model: 'sonnet', usage: { input_tokens: 10, output_tokens: 10 } },
  });
}

function agentFile(dir, name, turns) {
  fs.mkdirSync(dir, { recursive: true });
  const user = JSON.stringify({ type: 'user', message: { role: 'user', content: 'Lane: alpha\nwork' } });
  fs.writeFileSync(path.join(dir, name), [user, ...turns].join('\n') + '\n');
}

function pmRepo(box) {
  const repo = path.join(box.root, 'pm-repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/x\n');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }));
  return repo;
}

function run(box, { address, session, prompt, transcript, mode, cwd }) {
  const env = {
    PATH: process.env.PATH,
    HOME: box.home,
    XDG_RUNTIME_DIR: box.xdg,
    AUTOPILOT_STATE_DIR: box.state,
    AUTOPILOT_LIVE_DIR: box.live,
    AUTOPILOT_HOOK_LOG: 'off',
    AUTOPILOT_AGENT_ACTIVITY: '0',
    AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX: '0',
    AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX: '1',
    AUTOPILOT_TICKET_BUDGET: '0',
    AUTOPILOT_CONFIG_FILE: path.join(box.home, 'no-config.json'),
  };
  if (address) env.FLEET_ADDRESS = address;
  if (mode) env.AUTOPILOT_SUBAGENT_BUDGET_MODE = mode;
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    session_id: session,
    transcript_path: transcript,
    cwd: cwd || box.home,
    tool_input: { prompt, description: 'alpha', subagent_type: 'general' },
  };
  return spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', env, timeout: 20000 });
}

test('PM allow: numbers-only change is suppressed; a deny still emits', () => {
  const box = sandbox();
  try {
    const dir = path.join(box.root, 'sess', 'subagents');
    const iso = new Date().toISOString();
    agentFile(dir, 'agent-a.jsonl', [turn('m1', iso)]);
    const transcript = path.join(box.root, 'main.jsonl');
    fs.writeFileSync(transcript, '');
    const address = 'test/courier/pm--claude';
    const a = run(box, { address, session: 'sess', prompt: 'do work', transcript });
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /additionalContext/);
    assert.match(a.stdout, /last 60 min 1 subagent turns/);
    agentFile(dir, 'agent-b.jsonl', [turn('m2', iso), turn('m3', iso)]);
    const b = run(box, { address, session: 'sess', prompt: 'do work again', transcript });
    assert.equal(b.status, 0, b.stderr);
    assert.equal(b.stdout, '');
    const repo = pmRepo(box);
    const deny1 = run(box, {
      session: 'sess',
      prompt: 'Engine: grok\nno lane here',
      transcript,
      mode: 'remind',
      cwd: repo,
    });
    const deny2 = run(box, {
      session: 'sess',
      prompt: 'Engine: grok\nno lane here',
      transcript,
      mode: 'remind',
      cwd: repo,
    });
    assert.equal(deny1.status, 0, deny1.stderr);
    assert.match(deny1.stdout, /permissionDecision":"deny/);
    assert.match(deny2.stdout, /permissionDecision":"deny/);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('non-PM allow: both number-different lines emit and no dedupe file is written', () => {
  const box = sandbox();
  try {
    const dir = path.join(box.root, 'sess2', 'subagents');
    const iso = new Date().toISOString();
    agentFile(dir, 'agent-a.jsonl', [turn('m1', iso)]);
    const transcript = path.join(box.root, 'main2.jsonl');
    fs.writeFileSync(transcript, '');
    const address = 'test/courier/worker--claude';
    const a = run(box, { address, session: 'sess2', prompt: 'do work', transcript });
    assert.match(a.stdout, /additionalContext/);
    agentFile(dir, 'agent-b.jsonl', [turn('m2', iso)]);
    const b = run(box, { address, session: 'sess2', prompt: 'do work again', transcript });
    assert.match(b.stdout, /additionalContext/);
    assert.match(b.stdout, /last 60 min/);
    const under = run(box, {
      address, session: 'sess-under', prompt: 'quiet', transcript, mode: 'warn',
    });
    assert.equal(under.status, 0, under.stderr);
    assert.equal(under.stdout, '');
    assert.equal(fs.existsSync(path.join(box.xdg, 'autopilot', 'advisory-dedupe')), false);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});
