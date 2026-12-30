'use strict';

// Local engines (routing-table.json implementer_engines with "local": true) do not count toward the
// lane-dispatch / lane-turn / root-hour ceilings, and a deny opens no owner panel card.
// Sandbox HOME / XDG / state; no inherited FLEET_*.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK = path.join(__dirname, 'subagent-budget.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-local-'));
  const home = path.join(root, 'home');
  const xdg = path.join(root, 'xdg');
  const live = path.join(root, 'live');
  const state = path.join(root, 'state');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  return { root, home, xdg, live, state };
}

function agentFile(dir, name, engine, lane, iso) {
  fs.mkdirSync(dir, { recursive: true });
  const user = JSON.stringify({ type: 'user', message: { role: 'user', content: `Engine: ${engine}\nLane: ${lane}\nwork` } });
  const turn = JSON.stringify({
    type: 'assistant',
    timestamp: iso,
    message: { id: `m-${name}`, model: engine, usage: { input_tokens: 10, output_tokens: 10 } },
  });
  fs.writeFileSync(path.join(dir, name), [user, turn].join('\n') + '\n');
}

function run(box, { session, prompt }) {
  const transcript = path.join(box.root, `${session}.jsonl`);
  fs.writeFileSync(transcript, '');
  const env = {
    PATH: process.env.PATH,
    HOME: box.home,
    XDG_RUNTIME_DIR: box.xdg,
    AUTOPILOT_STATE_DIR: box.state,
    AUTOPILOT_LIVE_DIR: box.live,
    AUTOPILOT_HOOK_LOG: 'off',
    AUTOPILOT_AGENT_ACTIVITY: '0',
    AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX: '0',
    AUTOPILOT_SUBAGENT_BUDGET_MODE: 'remind',
    AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX: '2',
    AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX: '2',
    AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX: '2',
    AUTOPILOT_TICKET_BUDGET: '0',
    AUTOPILOT_CONFIG_FILE: path.join(box.home, 'no-config.json'),
  };
  const payload = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    session_id: session,
    transcript_path: transcript,
    cwd: box.home,
    tool_input: { prompt, description: 'x', subagent_type: 'general' },
  };
  return spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', env, timeout: 20000 });
}

test('local engine: 50 prior dispatches do not trigger; cloud engine with 50 does', () => {
  const box = sandbox();
  try {
    const iso = new Date().toISOString();
    const localDir = path.join(box.root, 'localsess', 'subagents');
    for (let i = 0; i < 50; i++) agentFile(localDir, `agent-l${i}.jsonl`, 'glimmer-1.5', 'locallane', iso);
    const local = run(box, { session: 'localsess', prompt: 'Engine: glimmer-1.5\nLane: locallane\ngo' });
    assert.equal(local.status, 0, local.stderr);
    assert.doesNotMatch(local.stdout, /permissionDecision":"deny/);
    // alias of a local engine also counts as local
    const alias = run(box, { session: 'localsess', prompt: 'Engine: qwen4\nLane: locallane\ngo' });
    assert.doesNotMatch(alias.stdout, /permissionDecision":"deny/);

    const cloudDir = path.join(box.root, 'cloudsess', 'subagents');
    for (let i = 0; i < 50; i++) agentFile(cloudDir, `agent-c${i}.jsonl`, 'sonnet', 'cloudlane', iso);
    const cloud = run(box, { session: 'cloudsess', prompt: 'Engine: sonnet\nLane: cloudlane\ngo' });
    assert.equal(cloud.status, 0, cloud.stderr);
    assert.match(cloud.stdout, /permissionDecision":"deny/);
    assert.match(cloud.stdout, /Budget-Ack:/);
    assert.match(cloud.stdout, /report to the PM/);
    assert.match(cloud.stdout, /要調上限找 PM/);
    // a deny opens no decision card: no cards pointer dir under the live state
    assert.equal(fs.existsSync(path.join(box.live, 'subagent-budget', 'cards')), false);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('Budget-Ack with >= 8 chars still passes a cloud deny', () => {
  const box = sandbox();
  try {
    const iso = new Date().toISOString();
    const dir = path.join(box.root, 'acksess', 'subagents');
    for (let i = 0; i < 5; i++) agentFile(dir, `agent-a${i}.jsonl`, 'sonnet', 'acklane', iso);
    const ack = run(box, { session: 'acksess', prompt: 'Engine: sonnet\nLane: acklane\nBudget-Ack: urgent ship needed\nwork' });
    assert.equal(ack.status, 0, ack.stderr);
    assert.doesNotMatch(ack.stdout, /permissionDecision":"deny/);
    const weak = run(box, { session: 'acksess', prompt: 'Engine: sonnet\nLane: acklane\nBudget-Ack: short\nwork' });
    assert.match(weak.stdout, /permissionDecision":"deny/);
    assert.match(weak.stdout, /at least 8 characters/);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('unknown engine counts as before', () => {
  const box = sandbox();
  try {
    const iso = new Date().toISOString();
    const dir = path.join(box.root, 'unk sess', 'subagents');
    for (let i = 0; i < 5; i++) agentFile(dir, `agent-u${i}.jsonl`, 'mystery-engine', 'unklane', iso);
    const r = run(box, { session: 'unk sess', prompt: 'Engine: mystery-engine\nLane: unklane\ngo' });
    assert.match(r.stdout, /permissionDecision":"deny/);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});
