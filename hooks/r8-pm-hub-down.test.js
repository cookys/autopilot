#!/usr/bin/env node
'use strict';
require('./tests/isolate-self.js');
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
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, AUTOPILOT_LIVE_DIR: path.join(root, 'live'), XDG_RUNTIME_DIR: path.join(root, 'run'), FLEET_BIN: path.join(bin, 'fleet'), FLEET_ADDRESS: 'user/host-e/pm--claude', AUTOPILOT_GUARD_STATS: 'off' };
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
  const code = `const t=Date.now();const r=require(${JSON.stringify(path.join(__dirname, '../scripts/lib/fleet-read-cache.js'))}).cachedFleetRead(['tasks','--all','--json'],{bin:process.env.FLEET_BIN,timeoutMs:5000,env:process.env,probeCapMs:500});console.log(JSON.stringify({ok:r.ok,why:r.why,ms:Date.now()-t}))`;
  const r = spawnSync(process.execPath, ['-e', code], { env: sb.env, encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' });
  const o = JSON.parse(r.stdout);
  assert.equal(o.ok, false);
  assert.equal(o.why, 'timeout');
  assert.ok(o.ms < 1500, `probe took ${o.ms} ms`);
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

// Review of c88fd4e0cc: a cap-cut read on a healthy but slow hub (0.6 s) must not hard-open the breaker.
function slowSandbox() {
  const sb = sandbox();
  fs.writeFileSync(sb.env.FLEET_BIN, `#!/bin/bash
echo "fleet $*" >> ${JSON.stringify(sb.calls)}
sleep 0.6
case "$*" in
  *"task show"*) echo '{"task_id":"01HBENCH0000000000000000XX","state":"running"}';;
  *) echo '[]';;
esac
`, { mode: 0o755 });
  return sb;
}
const stateFiles = (sb) => { const d = path.join(sb.env.AUTOPILOT_LIVE_DIR, 'fleet-hub-breaker'); try { return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => path.join(d, f)); } catch { return []; } };
function node(sb, code) {
  const r = spawnSync(process.execPath, ['-e', code], { env: sb.env, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
  return JSON.parse(r.stdout);
}
const CACHE = path.join(__dirname, '../scripts/lib/fleet-read-cache.js');
const READBACK = path.join(__dirname, '../scripts/lib/pm-readback.js');
const capped = `const r=require(${JSON.stringify(CACHE)}).cachedFleetRead(['tasks','--all','--json'],{bin:process.env.FLEET_BIN,timeoutMs:200,env:process.env,cut:true});console.log(JSON.stringify({ok:r.ok,why:r.why}))`;
const verdict = `const r=require(${JSON.stringify(READBACK)}).showTask('01HBENCH0000000000000000XX',{timeout:5000});console.log(JSON.stringify({ok:r.ok,why:r.why}))`;

test('slow alive hub: a cap-cut advisory read opens only SOFT; a verdict read still succeeds and closes it', () => {
  const sb = slowSandbox();
  const a = node(sb, capped);
  assert.equal(a.ok, false); // cut at 200 ms
  const files = stateFiles(sb);
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(files[0], 'utf8')).level, 'soft');
  const again = node(sb, capped); // advisory short-circuits while soft-open
  assert.equal(again.why, 'hub_down');
  const v = node(sb, verdict); // verdict guard reads live: the hub is up
  assert.equal(v.ok, true, `verdict read must succeed on a 0.6 s hub, got ${JSON.stringify(v)}`);
  assert.equal(stateFiles(sb).length, 0, 'an answered verdict read closes the soft open');
});

test('slow alive hub: after one window the next probe closes the breaker', () => {
  const sb = slowSandbox();
  node(sb, capped);
  const f = stateFiles(sb)[0];
  const s = JSON.parse(fs.readFileSync(f, 'utf8')); s.down_until = Date.now() - 1; fs.writeFileSync(f, JSON.stringify(s));
  const v = node(sb, verdict); // probe: gets VERDICT_SOFT_MS, not the cap
  assert.equal(v.ok, true);
  assert.equal(stateFiles(sb).length, 0);
});

test('hung hub: a verdict read under a soft open returns within the 2 s bar and goes hard', () => {
  const sb = sandbox();
  const t0 = Date.now();
  node(sb, capped.replace('timeoutMs:200', 'timeoutMs:200'));
  const v = node(sb, verdict);
  assert.equal(v.ok, false);
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.equal(JSON.parse(fs.readFileSync(stateFiles(sb)[0], 'utf8')).level, undefined, 'a full verdict timeout is a hard open');
  assert.equal(node(sb, verdict).why !== undefined, true);
});

// Review round 2 of d3fa6b0b0f: a seat that only runs advisory readers (Stop gates, refill) must also recover on a slow
// hub. Its probe after the window gets probeCapMs (bounded by its budget), not the 200 ms per-read cap.
test('slow alive hub: an advisory-only probe with probeCapMs closes the breaker', () => {
  const sb = slowSandbox();
  node(sb, capped);
  const f = stateFiles(sb)[0];
  const s = JSON.parse(fs.readFileSync(f, 'utf8')); s.down_until = Date.now() - 1; fs.writeFileSync(f, JSON.stringify(s));
  const probe = capped.replace('cut:true', 'cut:true,probeCapMs:1500');
  const a = node(sb, probe);
  assert.equal(a.ok, true, `advisory probe must succeed on a 0.6 s hub, got ${JSON.stringify(a)}`);
  assert.equal(stateFiles(sb).length, 0, 'the advisory probe closes the soft open');
});
