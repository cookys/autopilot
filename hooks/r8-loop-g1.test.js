'use strict';
// R8 code loop g1 (Fleet-Task 01M950229DH5GA5E02NDRJ44C9): breaker probe handling and Stop pre-whoami.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = __dirname;
const breaker = require('../scripts/lib/fleet-hub-breaker.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r8g1-'));
  const live = path.join(root, 'live');
  fs.mkdirSync(live, { recursive: true, mode: 0o700 });
  const fleet = path.join(root, 'fleet');
  const log = path.join(root, 'fleet.log');
  fs.writeFileSync(fleet, `#!/usr/bin/env bash\necho "$*" >> "${log}"\nsleep 5\n`, { mode: 0o755 });
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: path.join(root, 'xdg'), AUTOPILOT_LIVE_DIR: live,
    AUTOPILOT_HOOK_LOG: 'off', FLEET_BIN: fleet, AUTOPILOT_FLEET_BIN: fleet,
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { root, live, fleet, env, calls };
}
// An expired hard open: the next begin() takes the single probe lock.
function expire(b, level) {
  breaker.recordFailure(b.env, b.fleet, level);
  const dir = path.join(b.live, 'fleet-hub-breaker');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(dir, f);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    s.down_until = Date.now() - 1000;
    fs.writeFileSync(file, JSON.stringify(s));
  }
}
const probeLocks = (b) => fs.readdirSync(path.join(b.live, 'fleet-hub-breaker')).filter((f) => f.endsWith('.probe'));
const asEnv = (b) => ({ ...process.env, ...b.env });

test('F1 inbox-drain-gate gives the probe lock back and skips the uncapped read', () => {
  const b = sandbox();
  expire(b);
  const fx = path.join(b.root, 'fx'); fs.mkdirSync(fx);
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'inbox-drain-gate.js')], {
    env: { ...b.env, FLEET_ADDRESS: 'ns/c/pm--claude', AUTOPILOT_PM_INBOX_ADAPTER: `fixture:${fx}` },
    input: JSON.stringify({ session_id: 's1', cwd: b.root, hook_event_name: 'Stop' }), encoding: 'utf8', timeout: 10000,
  });
  assert.deepEqual(probeLocks(b), [], `probe lock leaked ${r.stderr}`);
  assert.match(r.stderr, /hub down/);
});

test('F1 ask-guard gives the probe lock back when the identity comes from the cache', () => {
  const b = sandbox();
  process.env.AUTOPILOT_LIVE_DIR = b.live;
  const sid = 'sess-cache-1';
  require('../scripts/lib/fleet-identity-cache.js').put({ ...b.env }, sid, b.fleet, 'ns/c/m--claude');
  expire(b);
  const code = `const g=require(${JSON.stringify(path.join(HOOKS, 'lib', 'ask-guard.js'))});process.stdout.write(g.seatAddressOf(process.env));`;
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...b.env, CLAUDE_CODE_SESSION_ID: sid }, encoding: 'utf8' });
  assert.equal(r.stdout, 'ns/c/m--claude', r.stderr);
  assert.deepEqual(probeLocks(b), []);
  assert.deepEqual(b.calls(), []);
});

test('F3 subagent-refill: a floor read with no budget left spawns nothing and does not trip the breaker', () => {
  const b = sandbox();
  Object.assign(process.env, b.env);
  expire(b);
  const sr = require('./subagent-refill.js');
  sr.startBudget(1);
  const t = Date.now(); while (Date.now() - t < 5) { /* let the 1 ms budget run out */ }
  const r = sr.runFloor(b.fleet, ['floor'], 1500, 1024);
  assert.equal(r.error.code, 'ETIMEDOUT');
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(probeLocks(b), [], 'probe lock must be released');
  const st = JSON.parse(fs.readFileSync(path.join(b.live, 'fleet-hub-breaker', fs.readdirSync(path.join(b.live, 'fleet-hub-breaker')).find((f) => f.endsWith('.json'))), 'utf8'));
  assert.ok(st.down_until < Date.now(), 'an unspawned read must not reopen the breaker');
});

async function stopRun(b, extraEnv, payload) {
  const sa = require('./stop-aggregator-lib.js');
  const dir = path.join(b.root, 'members'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'native-msg-record.js'), 'process.stdin.resume();process.stdin.on("end",()=>{});\n');
  const env = { ...asEnv(b), ...extraEnv };
  Object.assign(process.env, env);
  const t0 = Date.now();
  await sa.run(JSON.stringify(payload), { env, dir, members: ['native-msg-record'] });
  return Date.now() - t0;
}

test('F4 stop-aggregator: FLEET_ADDRESS in env means no pre-whoami', async () => {
  const b = sandbox();
  await stopRun(b, { FLEET_ADDRESS: 'ns/c/pm--claude' }, { session_id: 'sa-1', hook_event_name: 'Stop' });
  assert.deepEqual(b.calls().filter((c) => c.startsWith('whoami')), []);
});

test('F4 stop-aggregator: an open breaker skips the pre-whoami and a hung hub costs well under 1.5 s', async () => {
  const b = sandbox();
  delete process.env.FLEET_ADDRESS; delete process.env.AUTOPILOT_FLEET_ADDRESS;
  breaker.recordFailure(b.env, b.fleet);
  const open = await stopRun(b, { FLEET_ADDRESS: '', AUTOPILOT_FLEET_ADDRESS: '' }, { session_id: 'sa-2', hook_event_name: 'Stop' });
  assert.deepEqual(b.calls().filter((c) => c.startsWith('whoami')), []);
  assert.ok(open < 1000, `open breaker run took ${open} ms`);
  breaker.recordSuccess(b.env, b.fleet);
  const hung = await stopRun(b, { FLEET_ADDRESS: '', AUTOPILOT_FLEET_ADDRESS: '' }, { session_id: 'sa-3', hook_event_name: 'Stop' });
  assert.ok(hung < 1000, `hung hub pre-whoami took ${hung} ms`);
});
