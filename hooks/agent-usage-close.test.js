'use strict';
// Start row plus close row: the daily report counts one done Agent run.
// Both writers are pointed at a mkdtemp (AUTOPILOT_STATE_DIR / AUTOPILOT_LIVE_DIR), never the real state dir.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = path.resolve(__dirname, 'dispatch-model-guard.js');
const CLOSE = path.resolve(__dirname, 'agent-usage-close.js');
const REPORT = path.resolve(__dirname, '..', 'scripts', 'usage-daily-report.js');

function spawnHook(script, payload, env) {
  return spawnSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: 'utf8', env });
}

test('close row after the start row reports done 1 and writes no model text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-close-'));
  const skills = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-close-skills-'));
  const env = { ...process.env };
  delete env.AUTOPILOT_LIVE_DIR;
  env.AUTOPILOT_STATE_DIR = dir;
  env.FLEET_ADDRESS = 'ns/host/worker--claude';
  env.AUTOPILOT_DISPATCH_MODEL_GUARD_MODE = '';
  env.AUTOPILOT_MECHANICAL_REROUTE = 'off';
  env.AUTOPILOT_PARENT_RUN_ID = 'test-parent-run';
  const task = '01M9J9DD2JRV2SR6NNF9FNSJ6N';
  const payload = {
    tool_name: 'Agent',
    tool_use_id: 'toolu_close_1',
    session_id: 'sess-close',
    tool_input: {
      subagent_type: 'Explore',
      model: 'haiku',
      prompt: `Engine: haiku | Role: reviewer | Lane: x | Size: S | Used-by: n/a probe\nFleet-Task: ${task}\nlook`,
    },
  };
  try {
    const start = spawnHook(GUARD, payload, env);
    assert.equal(start.status, 0, start.stderr);
    const done = spawnHook(CLOSE, { ...payload, tool_response: { ok: true } }, env);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, '');
    const file = fs.readdirSync(dir).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
    const rows = fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, 'running');
    assert.equal(rows[1].status, 'done');
    assert.equal(rows[1].run_id, 'toolu_close_1');
    assert.equal(rows[1].entry, 'bare-subagent:Explore');
    assert.equal(rows[1].seat, 'ns/host/worker--claude');
    assert.ok(Number.isInteger(rows[1].ended_at));
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-close-empty-'));
    try {
    const report = spawnSync(process.execPath, [REPORT, '--dir', dir, '--skills-dir', skills, '--json'], {
      encoding: 'utf8',
      env: { ...env, AUTOPILOT_STATE_DIR: empty },
    });
    assert.equal(report.status, 0, report.stderr);
    const j = JSON.parse(report.stdout);
    assert.equal(j.windows['24h'].agent.status.done, 1);
    assert.equal(j.windows['24h'].agent.status.running, 0);
    assert.equal(j.windows['24h'].agent.fleet_task, 1);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(skills, { recursive: true, force: true });
  }
});

test('tool_response.error closes the run as failed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-close-fail-'));
  const env = { ...process.env, AUTOPILOT_STATE_DIR: dir };
  delete env.AUTOPILOT_LIVE_DIR;
  try {
    const payload = {
      tool_name: 'Agent',
      tool_use_id: 'toolu_fail_1',
      session_id: 'sess-f',
      tool_input: { subagent_type: 'Plan', model: 'haiku', prompt: 'Engine: haiku | Role: reviewer | Lane: x | Size: S | Used-by: n/a probe\nplan' },
      tool_response: { error: 'boom' },
    };
    const r = spawnHook(CLOSE, payload, env);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    const file = fs.readdirSync(dir).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
    const row = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8').trim());
    assert.equal(row.status, 'failed');
    assert.equal(row.entry, 'bare-subagent:Plan');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostToolUseFailure and a top-level error close the run as failed', () => {
  const cases = [
    { hook_event_name: 'PostToolUseFailure', tool_use_id: 'toolu_fail_event' },
    { error: 'spawn failed', tool_use_id: 'toolu_fail_top' },
  ];
  for (const extra of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-close-failhook-'));
    const env = { ...process.env, AUTOPILOT_STATE_DIR: dir };
    delete env.AUTOPILOT_LIVE_DIR;
    try {
      const payload = {
        tool_name: 'Task',
        tool_use_id: extra.tool_use_id,
        session_id: 'sess-pf',
        tool_input: { subagent_type: 'Explore', prompt: 'Engine: haiku | Role: reviewer | Lane: x | Size: S | Used-by: n/a probe\nlook' },
        ...extra,
      };
      const r = spawnHook(CLOSE, payload, env);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
      const file = fs.readdirSync(dir).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
      const row = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8').trim());
      assert.equal(row.status, 'failed');
      assert.equal(row.run_id, extra.tool_use_id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('both hook manifests wire agent-usage-close on PostToolUseFailure Agent|Task', () => {
  const files = [
    path.resolve(__dirname, 'hooks.json'),
    path.resolve(__dirname, '..', 'platforms', 'codex', 'plugin', 'profiles', 'baselines', 'claude-hooks.json'),
  ];
  for (const file of files) {
    const hooks = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PostToolUseFailure;
    const block = hooks.find((m) => m.matcher === 'Agent|Task');
    assert.ok(block, file);
    assert.match(block.hooks[0].command, /agent-usage-close\.js$/);
  }
});
