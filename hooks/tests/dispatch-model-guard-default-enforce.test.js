#!/usr/bin/env node
require('../../scripts/lib/test-tmp').isolateTmp('dmgde-');
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

// With AUTOPILOT_MECHANICAL_REROUTE unset the mechanical reroute denies (enforce), it does not only log (shadow).
require('../../scripts/lib/test-git-env');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = process.env.HOOK_UNDER_TEST || path.join(__dirname, '..', 'dispatch-model-guard.js');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-default-enforce-'));
const env = {
  PATH: process.env.PATH, HOME: sandbox, AUTOPILOT_PARENT_RUN_ID: 'default-enforce-test',
  AUTOPILOT_STATE_DIR: path.join(sandbox, 'state'), AUTOPILOT_PACE_FILE: path.join(sandbox, 'no-pace.json'),
  AUTOPILOT_SEAT_ROLE: 'pm', FLEET_BIN: '/bin/false',
};
const r = spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify({ tool_name: 'Agent', cwd: sandbox, tool_input: { subagent_type: 'general-purpose', model: 'sonnet', prompt: 'Engine: sonnet\nRole: stats\nLane: x\nDo it.' } }),
  encoding: 'utf8', env,
});
assert.strictEqual(r.status, 0, r.stderr);
const out = JSON.parse(r.stdout).hookSpecificOutput;
assert.strictEqual(out.permissionDecision, 'deny', 'env unset must enforce');
assert.ok(out.permissionDecisionReason.includes('Role: implementer'));

// Override still passes under the default (legitimate dispatch is not denied).
const ok = spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify({ tool_name: 'Agent', cwd: sandbox, tool_input: { subagent_type: 'general-purpose', model: 'sonnet', prompt: 'Engine: sonnet\nRole: stats\nRole: implementer\nLane: x\nDo it.' } }),
  encoding: 'utf8', env,
});
assert.ok(!/"permissionDecision":"deny"/.test(ok.stdout), ok.stdout);
process.stdout.write('ok default-enforce\n');
