'use strict';
// Seat / session / fleet task / entry on the Agent dispatch_usage start row.
// Ledger dir is a mkdtemp: ledgerDir uses AUTOPILOT_LIVE_DIR only when AUTOPILOT_STATE_DIR is unset.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, 'dispatch-model-guard.js');

function runGuard(payload, env) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: '',
      AUTOPILOT_MECHANICAL_REROUTE: 'off',
      AUTOPILOT_PARENT_RUN_ID: 'test-parent-run',
      ...env,
    },
  });
  return res;
}

test('Agent dispatch row carries seat, requester session, fleet task and entry', () => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-seat-'));
  const task = '01M9J9DD2JRV2SR6NNF9FNSJ6N';
  try {
    const res = runGuard({
      tool_name: 'Agent',
      tool_use_id: 'toolu_seatprobe',
      session_id: 'sess-seat-1',
      tool_input: {
        subagent_type: 'autopilot:reviewer',
        model: 'haiku',
        prompt: `Engine: haiku | Role: reviewer | Lane: x | Size: S | Used-by: n/a probe\nFleet-Task: ${task}\nDo the task.`,
      },
    }, {
      AUTOPILOT_STATE_DIR: '',
      AUTOPILOT_LIVE_DIR: live,
      FLEET_ADDRESS: 'ns/host/worker--claude',
      FLEET_MEMBER: 'should-not-win',
    });
    assert.equal(res.status, 0, res.stderr);
    const file = fs.readdirSync(live).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
    assert.ok(file, 'ledger file written under AUTOPILOT_LIVE_DIR');
    const row = JSON.parse(fs.readFileSync(path.join(live, file), 'utf8').trim().split('\n').pop());
    assert.equal(row.seat, 'ns/host/worker--claude');
    assert.equal(row.requester.session_id, 'sess-seat-1');
    assert.equal(row.fleet_task, task);
    assert.equal(row.entry, 'autopilot-agent:autopilot:reviewer');
    assert.equal(row.status, 'running');
    assert.equal(row.ended_at, null);
  } finally {
    fs.rmSync(live, { recursive: true, force: true });
  }
});

test('seat falls back to FLEET_MEMBER when FLEET_ADDRESS is unset; empty type is bare general-purpose', () => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-seatm-'));
  try {
    const res = runGuard({
      tool_name: 'Task',
      tool_use_id: 'toolu_member',
      session_id: 'sess-2',
      tool_input: { model: 'haiku', prompt: 'Engine: haiku | Role: reviewer | Lane: x | Size: S | Used-by: n/a probe\nlook' },
    }, { AUTOPILOT_STATE_DIR: '', AUTOPILOT_LIVE_DIR: live, FLEET_ADDRESS: '', FLEET_MEMBER: 'ns/host/pm--claude' });
    assert.equal(res.status, 0, res.stderr);
    const file = fs.readdirSync(live).find((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n));
    const row = JSON.parse(fs.readFileSync(path.join(live, file), 'utf8').trim().split('\n').pop());
    assert.equal(row.seat, 'ns/host/pm--claude');
    assert.equal(row.entry, 'bare-subagent:general-purpose');
    assert.equal(row.fleet_task, null);
  } finally {
    fs.rmSync(live, { recursive: true, force: true });
  }
});
