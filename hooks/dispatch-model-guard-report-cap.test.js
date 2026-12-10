process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, 'dispatch-model-guard.js');
const { REPORT_CAP_RULE } = require('./lib/brief-header-template.js');

const LANE_BRIEF = [
  'Engine: haiku',
  'Role: implementer',
  'Lane: probe',
  'Size: S',
  'Used-by: n/a internal',
  'Do the task.',
].join('\n');

function runGuard(payload, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-report-cap-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-report-cap-cwd-'));
  try {
    const res = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      cwd,
      env: {
        ...process.env,
        HOME: home,
        AUTOPILOT_DISPATCH_MODEL_GUARD_MODE: '',
        AUTOPILOT_MECHANICAL_REROUTE: 'off',
        AUTOPILOT_FLEET_TASK: '01M7ZDSR7X7C6GVSB6T3Q6YC3G',
        AUTOPILOT_PARENT_RUN_ID: 'test-parent-run',
        ...env,
      },
    });
    let json = null;
    const stdout = (res.stdout || '').trim();
    if (stdout) {
      json = JSON.parse(stdout);
    }
    return { status: res.status, stdout, stderr: res.stderr || '', json };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function additionalContext(res) {
  return res.json?.hookSpecificOutput?.additionalContext || '';
}

test('autopilot brief without the report-cap rule gets an advisory and is not denied', () => {
  const res = runGuard({
    tool_name: 'Agent',
    tool_input: {
      model: 'haiku',
      subagent_type: 'general-purpose',
      prompt: LANE_BRIEF,
    },
  });
  assert.equal(res.status, 0);
  assert.notEqual(res.json?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(additionalContext(res), /Report-cap:/);
  assert.match(additionalContext(res), /final report <=1200 chars/);
});

test('autopilot brief that already states the canonical rule gets no Report-cap advisory', () => {
  const res = runGuard({
    tool_name: 'Agent',
    tool_input: {
      model: 'haiku',
      subagent_type: 'general-purpose',
      prompt: `${LANE_BRIEF}\n${REPORT_CAP_RULE}`,
    },
  });
  assert.equal(res.status, 0);
  assert.equal(additionalContext(res).includes('Report-cap:'), false);
});

test('a brief with no Lane: line gets no Report-cap advisory', () => {
  const res = runGuard({
    tool_name: 'Agent',
    tool_input: {
      model: 'haiku',
      subagent_type: 'general-purpose',
      prompt: 'Engine: haiku\nDo the task with no lane.',
    },
  });
  assert.equal(res.status, 0);
  assert.equal(additionalContext(res).includes('Report-cap:'), false);
});

test('an unrelated 1200 chars phrase does not suppress the Report-cap advisory', () => {
  const res = runGuard({
    tool_name: 'Agent',
    tool_input: {
      model: 'haiku',
      subagent_type: 'general-purpose',
      prompt: `${LANE_BRIEF}\nCreate a fixture of 1200 chars for the parser test.`,
    },
  });
  assert.equal(res.status, 0);
  assert.match(additionalContext(res), /Report-cap:/);
});

test('PM seat: the Report-cap advisory is said once per session, a new session says it again', () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'dmg-rc-state-'));
  const env = { FLEET_ADDRESS: 'test/courier/pm--claude', AUTOPILOT_STATE_DIR: state, XDG_RUNTIME_DIR: state };
  const mk = (sid) => ({ session_id: sid, tool_name: 'Agent', tool_input: { model: 'haiku', subagent_type: 'general-purpose', prompt: LANE_BRIEF } });
  try {
    const first = runGuard(mk('pm-sess-1'), env);
    const second = runGuard(mk('pm-sess-1'), env);
    const other = runGuard(mk('pm-sess-2'), env);
    assert.match(additionalContext(first), /Report-cap:/);
    assert.equal(additionalContext(second).includes('Report-cap:'), false);
    assert.match(additionalContext(other), /Report-cap:/);
    // negative control: dedupe off restores the repeat
    const off = runGuard(mk('pm-sess-1'), { ...env, AUTOPILOT_ADVISORY_DEDUPE: 'off' });
    assert.match(additionalContext(off), /Report-cap:/);
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});
