#!/usr/bin/env node
'use strict';
// R8 PM-seat follow-up: with the hub hung, PM-path hub reads must return under the cap through their existing
// unknown / fail-open path. Fake fleet and inbox-cli sleep forever; the breaker state is written by the real library.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const breaker = require('../scripts/lib/fleet-hub-breaker.js');
const HOOK = path.join(__dirname, 'inbox-drain-gate.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-pm-'));
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const calls = path.join(root, 'calls.log');
  for (const n of ['fleet', 'inbox-cli']) {
    fs.writeFileSync(path.join(bin, n), `#!/bin/bash\necho "${n} $*" >> ${JSON.stringify(calls)}\nexec sleep 30\n`, { mode: 0o755 });
  }
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, AUTOPILOT_LIVE_DIR: path.join(root, 'live'), XDG_RUNTIME_DIR: path.join(root, 'run'), FLEET_BIN: path.join(bin, 'fleet'), FLEET_ADDRESS: 'cookys/aimax395/pm--claude', AUTOPILOT_GUARD_STATS: 'off' };
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { recursive: true });
  return { root, env, calls };
}
const calls = (sb) => (fs.existsSync(sb.calls) ? fs.readFileSync(sb.calls, 'utf8') : '');
const payload = (sb) => JSON.stringify({ hook_event_name: 'Stop', session_id: 's1', cwd: sb.root });

test('inbox-drain-gate: breaker open returns at once, no inbox-cli spawn, no block (fail-open)', () => {
  const sb = sandbox();
  breaker.recordFailure(sb.env, sb.env.FLEET_BIN);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [HOOK], { input: payload(sb), env: sb.env, encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.ok(ms < 1500, `took ${ms} ms`);
  assert.equal(calls(sb), '');
});

test('negative control: breaker off, the same hung hub makes the gate spawn inbox-cli and wait', () => {
  const sb = sandbox();
  breaker.recordFailure(sb.env, sb.env.FLEET_BIN);
  const r = spawnSync(process.execPath, [HOOK], { input: payload(sb), env: { ...sb.env, AUTOPILOT_HUB_BREAKER: '0' }, encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL' });
  assert.ok(/inbox-cli/.test(calls(sb)), 'inbox-cli was spawned');
  assert.ok(r.error, 'it was still waiting on the hung hub when killed');
});

test('read cache: the breaker probe is capped by probeCapMs, not the caller timeout', () => {
  const sb = sandbox();
  breaker.recordFailure(sb.env, sb.env.FLEET_BIN);
  const dir = path.join(sb.env.AUTOPILOT_LIVE_DIR, 'fleet-hub-breaker');
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) fs.writeFileSync(path.join(dir, f), JSON.stringify({ opened_at: 1, down_until: 2 }));
  const code = `const t=Date.now();const r=require(${JSON.stringify(path.join(__dirname, '../scripts/lib/fleet-read-cache.js'))}).cachedFleetRead(['tasks','--all','--json'],{bin:process.env.FLEET_BIN,timeoutMs:5000,env:process.env,probeCapMs:250});console.log(JSON.stringify({ok:r.ok,why:r.why,ms:Date.now()-t}))`;
  const r = spawnSync(process.execPath, ['-e', code], { env: sb.env, encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' });
  const o = JSON.parse(r.stdout);
  assert.equal(o.ok, false);
  assert.equal(o.why, 'timeout');
  assert.ok(o.ms < 1000, `probe took ${o.ms} ms`);
});

test('pm-readback showTask: breaker open -> unknown at once, no fleet spawn (fail-closed guards keep blocking)', () => {
  const sb = sandbox();
  breaker.recordFailure(sb.env, sb.env.FLEET_BIN);
  const code = `const t=Date.now();const r=require(${JSON.stringify(path.join(__dirname, '../scripts/lib/pm-readback.js'))}).showTask('01HBENCH0000000000000000XX',{timeout:5000});console.log(JSON.stringify({ok:r.ok,unknown:r.unknown,ms:Date.now()-t}))`;
  const r = spawnSync(process.execPath, ['-e', code], { env: sb.env, encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' });
  const o = JSON.parse(r.stdout);
  assert.equal(o.ok, false);
  assert.equal(o.unknown, true);
  assert.ok(o.ms < 1000, `took ${o.ms} ms`);
  assert.equal(calls(sb), '');
});
