'use strict';
// pm-force: PM-seat forced bypass of the guard hooks (Fleet-Task 01M9REQBEPA0D22J8S571AVPSF).
//
// The three required cases, driven against pm-terminal-call-guard with a real blocked accept:
//   1. PM seat + non-empty reason -> the call passes and the audit file gains one line.
//   2. a non-PM seat carrying the same flag -> still blocked, block message gains `pm_force_not_pm`.
//   3. PM seat without a reason (empty/absent) -> still blocked.
// Plus the lib unit cases (seat test, reason extraction from Bash/MCP, audit write) and the
// fleet-send-work-order-guard first-line binding cases from the appended scope.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(ROOT, 'hooks');
const pmForce = require(path.join(HOOKS, 'lib', 'pm-force.js'));

const ID26 = '01M7RSNEWJ85N4906CNC4Z3QFX'; // valid Crockford base32, 26 chars
const PM = 'ns/pm/pm--claude';
const WORKER = 'ns/host/worker--claude';

// A Bash command pm-terminal-call-guard refuses regardless of task state or gate mode: two terminal
// calls in one command ("一個指令內有 2 個終態呼叫"). Both ids are canonical 26-char, so no prefix
// resolve or task read happens before the count problem is raised — a deterministic red case.
function twoCalls(force) {
  const suffix = force ? ` --pm-force "${force}"` : '';
  return `fleet task accept ${ID26}; fleet task reject ${ID26}${suffix}`;
}

// Run the real guard as a child with a throwaway HOME/AUTOPILOT_HOME so the audit lands in a temp dir
// and no config/readback is enabled. Returns the spawnSync result.
function runGuard({ command, seat, home }) {
  const stdin = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, session_id: 'pm-force-test' });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AUTOPILOT_HOME: home,
    AUTOPILOT_CONFIG_FILE: path.join(home, 'no-such-config.json'),
    XDG_STATE_HOME: path.join(home, 'xdg-state'),
    XDG_RUNTIME_DIR: path.join(home, 'xdg-runtime'),
    FLEET_ADDRESS: seat,
    AUTOPILOT_HOOK_LOG: 'off',
  };
  return spawnSync(process.execPath, [path.join(HOOKS, 'pm-terminal-call-guard.js')], { input: stdin, encoding: 'utf8', env });
}

function auditLines(home) {
  const file = path.join(home, 'state', 'pm-force-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function withHome(name, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), name));
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('pm-force lib: seat test, reason extraction, and audit write', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-force-lib-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // isPmSeat: member `pm--claude` from either env var; host suffix ignored; anything else is not PM.
  assert.equal(pmForce.isPmSeat({ FLEET_ADDRESS: PM }), true);
  assert.equal(pmForce.isPmSeat({ FLEET_ADDRESS: WORKER }), false);
  assert.equal(pmForce.isPmSeat({ AUTOPILOT_FLEET_ADDRESS: 'x/y/pm--claude@host' }), true);
  assert.equal(pmForce.isPmSeat({ FLEET_ADDRESS: 'x/y/pm--claude@host' }), true);
  assert.equal(pmForce.isPmSeat({}), false);

  // forceReason: Bash `--pm-force "…"` / `--pm-force=…`, MCP `pm_force`; empty and whitespace-only are absent.
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force "operator says go"` }), 'operator says go');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force=glued` }), 'glued');
  assert.equal(pmForce.forceReason('mcp__fleet__task_accept', { task_id: ID26, pm_force: 'mcp reason' }), 'mcp reason');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26}` }), '');
  assert.equal(pmForce.forceReason('Bash', { command: `fleet task accept ${ID26} --pm-force ""` }), '');
  assert.equal(pmForce.forceReason('mcp__fleet__task_accept', { task_id: ID26, pm_force: '   ' }), '');

  // decision: bypass only for PM + non-empty reason; notPm tags a non-PM that carries the flag.
  assert.equal(pmForce.decision('Bash', { command: twoCalls('go') }, { FLEET_ADDRESS: PM }).bypass, true);
  assert.equal(pmForce.decision('Bash', { command: twoCalls('go') }, { FLEET_ADDRESS: WORKER }).notPm, true);
  assert.equal(pmForce.decision('Bash', { command: twoCalls('go') }, { FLEET_ADDRESS: WORKER }).bypass, false);
  assert.equal(pmForce.decision('Bash', { command: twoCalls() }, { FLEET_ADDRESS: PM }).bypass, false);

  // audit: one JSON line at ${AUTOPILOT_HOME}/state/pm-force-audit.jsonl.
  const file = pmForce.audit({ actor: 'pm--claude', op: 'Bash', bypassed: ['pm-terminal-call-guard'], reason: 'r' }, { AUTOPILOT_HOME: home, FLEET_ADDRESS: PM });
  assert.equal(file, pmForce.auditFile({ AUTOPILOT_HOME: home }));
  const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(row.bypassed, ['pm-terminal-call-guard']);
  assert.equal(row.reason, 'r');
  assert.equal(row.actor, 'pm--claude');
  assert.equal(row.op, 'Bash');
  assert.ok(row.at);
});

test('PM seat with a reason passes a blocked accept and writes one audit line', () => {
  withHome('pm-force-accept-', (home) => {
    const r = runGuard({ command: twoCalls('operator override'), seat: PM, home });
    assert.equal(r.status, 0, `expected allow (exit 0), got ${r.status}: ${r.stderr}`);
    const lines = auditLines(home);
    assert.equal(lines.length, 1, `expected one audit line, got ${JSON.stringify(lines)}`);
    assert.equal(lines[0].bypassed, ['pm-terminal-call-guard']);
    assert.equal(lines[0].reason, 'operator override');
    assert.equal(lines[0].actor, 'pm--claude');
  });
});

test('a non-PM seat with the same flag is still blocked and tagged pm_force_not_pm', () => {
  withHome('pm-force-notpm-', (home) => {
    const r = runGuard({ command: twoCalls('operator override'), seat: WORKER, home });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}`);
    assert.match(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(home).length, 0, 'no audit line for a non-PM');
  });
});

test('PM seat without a reason is still blocked', () => {
  withHome('pm-force-noreason-', (home) => {
    const r = runGuard({ command: twoCalls(), seat: PM, home });
    assert.equal(r.status, 2, `expected block (exit 2), got ${r.status}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /pm_force_not_pm/);
    assert.equal(auditLines(home).length, 0);
  });
});

test('fleet-send-work-order-guard: first-line binding (appended scope)', () => {
  const guard = require(path.join(HOOKS, 'fleet-send-work-order-guard.js'));
  const call = (content) => guard.decide({
    tool_name: 'mcp__fleet__send',
    tool_input: { to: 'ns/hostC/gpu-lead--claude', content },
  }, {});

  // A 26-char task id on the first line is already bound: no [no-task: …] needed.
  assert.equal(call(`${ID26}\n請回報 run id`), null);
  // A first-line [no-task: 理由] marker binds a message that has no task id.
  assert.equal(call('[no-task: 純裁示]\n請回報 run id'), null);
  // Neither a first-line id nor a first-line [no-task: …]: still a work order, so it is blocked.
  const blocked = call('請回報 run id');
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
});
