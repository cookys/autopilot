'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { engineReadings } = require('../lib/quota-table');
const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-quota-skip-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const put = (name, value) => { const file = path.join(tmp, name); fs.writeFileSync(file, value); return file; };
const bin = put('bin', '#!/bin/sh\nexit 0\n');
fs.chmodSync(bin, 0o755);
const config = put('config', '{}');
const routing = put('routing', '| Role | Model | Mode |\n|------|-------|------|\n');
const future = Date.now() + 86400000;
const row = (alias, pct) => ({ kind: 'harness', harness: 'grok', alias, seven_day_pct: pct,
  last_read_ms: Date.now(), windows: [{ kind: 'seven_day', used_pct: pct, resets_at_ms: future }] });
function resolve(rows, extra = {}) {
  const quota = put('quota', JSON.stringify(rows));
  const env = { ...process.env, HOME: tmp, AUTOPILOT_HOME: tmp, ENGINE_CAPABILITY_DIR: tmp,
    ENGINE_CAPABILITY_FILE: path.join(tmp, 'capability'), AUTOPILOT_CONFIG_FILE: config,
    MODEL_ROUTING_CONFIG_OVERRIDE: routing, AUTOPILOT_FLEET_QUOTA_JSON_FILE: quota,
    AUTOPILOT_FLEET_BIN: path.join(tmp, 'missing'), AUTOPILOT_LOCAL_FIRST: '0',
    AUTOPILOT_POOL_MECH_ROUTE: '0', AUTOPILOT_CURSOR_BROKER_SOCK: path.join(tmp, 'missing.sock'),
    GROK_BIN: bin, CURSOR_AGENT_BIN: bin, CODEX_BIN: bin, CLAUDE_BIN: bin, ...extra };
  const r = spawnSync('bash', [path.join(root, 'scripts/resolve-dispatch.sh'), '--role', 'foreman'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}
test('full grok falls to cursor', () => assert.equal(resolve([row('a', 100)]).runner, 'cursor'));
test('full grok and exhausted cursor fall to claude-native', () => {
  const cap = put('cursor-cap', JSON.stringify({ event_id: 1, runner: 'cursor', observed_at: new Date().toISOString(), capability: { quota: { status: 'exhausted', ttl_seconds: 3600 } } }) + '\n');
  const seat = resolve([row('a', 100)], { ENGINE_CAPABILITY_FILE: cap });
  assert.equal(seat.runner, 'claude-native'); assert.equal(seat.model, 'claude-sonnet-5-6');
  assert.equal(seat.effort, 'medium'); assert.equal(seat.source, 'default');
});
test('blocking grok, cursor and claude-native falls to codex (last rung)', () => {
  const seat = resolve([], { AUTOPILOT_FOREMAN_SKIP: 'grok,cursor,claude-native' });
  assert.equal(seat.runner, 'codex'); assert.equal(seat.model, 'gpt-6.1-terra');
});
test('an unread account leaves grok available', () => assert.equal(resolve([row('a', 100), row('b', null)]).runner, 'grok'));
test('skip first three selects claude', () => { const seat = resolve([], { AUTOPILOT_FOREMAN_SKIP: 'grok,cursor,codex' }); assert.equal(seat.runner, 'claude-native'); assert.equal(seat.model, 'claude-sonnet-5-6'); });
test('engine readings choose the available account', () => assert.equal(engineReadings([row('a', 100), row('b', 40)]).get('grok').used_pct, 40));
