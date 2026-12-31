'use strict';
require('../../scripts/lib/test-tmp').isolateTmp('dmgo-');
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
// BL-0533: "Claude pool overloaded" needs EVERY real Claude pool at the ceiling; a pool with headroom or a pseudo row
// (no reading, e.g. ALERT_CAPACITY_STALE) must not block a mechanical Claude subagent.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = path.resolve(__dirname, '..', 'dispatch-model-guard.js');
const TASK = '01M8F0D8E9F7K4GPR06452VPZJ';

function runWith(rows, { checkLog, paceFields, missing, seat } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-ov-'));
  const pace = path.join(home, 'pace.json');
  if (!missing) fs.writeFileSync(pace, JSON.stringify({ schema: 'pace.v1', generated_at: new Date().toISOString(), rows,
    hetero_reserve: { pct: 50 }, ...paceFields }));
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 'state'), XDG_RUNTIME_DIR: path.join(home, 'run'),
    AUTOPILOT_STATE_DIR: path.join(home, 'astate'), AUTOPILOT_HOOK_LOG: path.join(home, 'hook-log.jsonl'),
    AUTOPILOT_PACE_FILE: pace, AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: 'enforce' };
  for (const k of ['AUTOPILOT_SEAT_ROLE', 'FLEET_ADDRESS', 'CLAUDE_CODE_SESSION_ID', 'AUTOPILOT_SESSION_ID', 'AUTOPILOT_DISPATCH_MODEL_GUARD_PRIVATE_LANES']) delete env[k];
  fs.mkdirSync(path.join(home, 'astate'), { recursive: true });
  const stub = path.join(home, 'fleet');
  fs.writeFileSync(stub, "#!/bin/sh\necho '{\"status\":\"in_progress\"}'\n", { mode: 0o755 });
  env.FLEET_BIN = stub;
  if (seat) env.FLEET_SEAT = seat;
  const toolInput = { subagent_type: 'general-purpose', model: 'sonnet',
    prompt: `Engine: sonnet\nRole: implementer\nLane: autopilot\nFleet-Task: ${TASK}\nedit a file` };
  const r = spawnSync('node', [GUARD], { input: JSON.stringify({ tool_name: 'Agent', hook_event_name: 'PreToolUse', cwd: home, tool_input: toolInput }), env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  if (checkLog) {
    const log = path.join(env.AUTOPILOT_STATE_DIR, 'mechanical-reroute-shadow.jsonl');
    const records = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
    checkLog(records.filter(record => record.rule === 'claude_pool_overload'));
  }
  fs.rmSync(home, { recursive: true, force: true });
  return r.stdout;
}
const row = (pool, used_pct, status = 'ok', cls = 'claude') => ({ pool, class: cls, used_pct, status });

test('every Claude pool at the ceiling: overloaded message', () => {
  assert.match(runWith([row('a', 100, 'WARN_ahead'), row('b', 100, 'WARN_ahead')]), /Claude pool is overloaded/);
});
test('one Claude pool with headroom: not overloaded (negative control for the old any-row rule)', () => {
  assert.doesNotMatch(runWith([row('singularaion', 86, 'WARN_ahead'), row('Stranity', 67)]), /Claude pool is overloaded/);
});
test('pseudo rows without a reading (ALERT_CAPACITY_STALE) never overload', () => {
  assert.doesNotMatch(runWith([row('Stranity', 67), row('capacity headroom', null, 'ALERT_CAPACITY_STALE')]), /Claude pool is overloaded/);
  assert.doesNotMatch(runWith([row('capacity headroom', null, 'ALERT_CAPACITY_STALE')]), /Claude pool is overloaded/);
});

// BL-0534: a brief without a Lane: header takes the session's own lane (cwd ~/projects/<repo>[-dev] or AUTOPILOT_LANE)
// instead of "(unregistered)" = private.
function runLane(cwdName, extraEnv = {}, withLaneHeader = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-ln-'));
  const cwd = path.join(home, 'projects', cwdName); fs.mkdirSync(cwd, { recursive: true });
  const pace = path.join(home, 'pace.json');
  fs.writeFileSync(pace, JSON.stringify({ schema: 'pace.v1', generated_at: new Date().toISOString(), hetero_reserve: { pct: 50 },
    burn_more: { targets_in_order: ['codex'] }, rows: [{ pool: 'a', class: 'claude', used_pct: 100, status: 'WARN_ahead' }] }));
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 'state'), XDG_RUNTIME_DIR: path.join(home, 'run'),
    AUTOPILOT_STATE_DIR: path.join(home, 'astate'), AUTOPILOT_HOOK_LOG: path.join(home, 'hook-log.jsonl'),
    AUTOPILOT_PACE_FILE: pace, AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: 'enforce', ...extraEnv };
  for (const k of ['AUTOPILOT_SEAT_ROLE', 'FLEET_ADDRESS', 'CLAUDE_CODE_SESSION_ID', 'AUTOPILOT_SESSION_ID', 'AUTOPILOT_DISPATCH_MODEL_GUARD_PRIVATE_LANES']) if (!(k in extraEnv)) delete env[k];
  if (!('AUTOPILOT_LANE' in extraEnv)) delete env.AUTOPILOT_LANE;
  fs.mkdirSync(path.join(home, 'astate'), { recursive: true });
  const stub = path.join(home, 'fleet');
  fs.writeFileSync(stub, "#!/bin/sh\necho '{\"status\":\"in_progress\"}'\n", { mode: 0o755 });
  env.FLEET_BIN = stub;
  const prompt = `Engine: sonnet\nRole: implementer\n${withLaneHeader ? 'Lane: autopilot\n' : ''}Fleet-Task: ${TASK}\nedit a file`;
  const r = spawnSync('node', [GUARD], { cwd, input: JSON.stringify({ tool_name: 'Agent', hook_event_name: 'PreToolUse', cwd, tool_input: { subagent_type: 'general-purpose', model: 'sonnet', prompt } }), env, encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
test('no Lane: header in an autopilot checkout is an internal lane, not private', () => {
  const out = runLane('autopilot-dev');
  assert.match(out, /Claude pool is overloaded/);
  assert.doesNotMatch(out, /private lane/);
  assert.doesNotMatch(runLane('autopilot'), /private lane/);
  assert.doesNotMatch(runLane('elsewhere', { AUTOPILOT_LANE: 'autopilot' }), /private lane/);
});
test('negative control: an unregistered repo directory and the private-demo lane stay Claude-only', () => {
  assert.match(runLane('some-unregistered-repo'), /private lane \(some-unregistered-repo\)/);
  assert.match(runLane('private-demo'), /private lane \(private-demo\)/);
});

test('one exhausted pool plus an uncertain real reading allows and records both pools', () => {
  for (const uncertain of [row('b', null, 'stale'), row('b', 100, 'stale'), row('b', '100')]) {
    const output = runWith([row('a', 100), uncertain, row('rebalance example', null)], {
      checkLog(records) {
        assert.strictEqual(records.length, 1);
        assert.strictEqual(records[0].reason, 'uncertain_pool_reading');
        assert.deepStrictEqual(records[0].rows.map(r => r.pool), ['a', 'b']);
      },
    });
    assert.doesNotMatch(output, /"permissionDecision":"deny"/);
  }
});

test('an explicitly matched seat with fresh headroom and no alert allows', () => {
  const own = { ...row('b', 30), seat: 'build' };
  assert.doesNotMatch(runWith([row('a', 100), own], { seat: 'build' }), /"permissionDecision":"deny"/);
});

test('pace alerts below 100% are not full: allow', () => {
  const own = { ...row('b', 30, 'ALERT_ahead'), seat: 'build' };
  assert.doesNotMatch(runWith([row('a', 100), own], { seat: 'build' }), /"permissionDecision":"deny"/);
  assert.doesNotMatch(runWith([row('a', 99, 'ALERT_ahead')]), /"permissionDecision":"deny"/);
});

test('all full pools deny with each reading in the message and log', () => {
  const seen_at = new Date().toISOString();
  const rows = [row('alpha', 100), row('beta', 100, 'ALERT_ahead')].map(r => ({ ...r, seen_at }));
  const output = runWith([...rows, row('capacity headroom', null), row('alpha burn', null)], {
    checkLog(records) {
      assert.strictEqual(records.length, 1);
      assert.strictEqual(records[0].action, 'deny');
      assert.deepStrictEqual(records[0].rows, rows.map(({ class: cls, ...reading }) => reading));
    },
  });
  const decision = JSON.parse(output).hookSpecificOutput;
  assert.strictEqual(decision.permissionDecision, 'deny');
  for (const r of rows) {
    assert.ok(decision.permissionDecisionReason.includes(`${r.pool} used_pct=${r.used_pct} status=${r.status} seen_at=${seen_at}`));
  }
});

test('a missing, expired, or stale pace file allows', () => {
  for (const options of [{ missing: true }, { paceFields: { stale: true } }, { paceFields: { generated_at: '2000-01-01T00:00:00Z' } }]) {
    assert.doesNotMatch(runWith([row('a', 100)], options), /"permissionDecision":"deny"/);
  }
});
