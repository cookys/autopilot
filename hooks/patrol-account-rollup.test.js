'use strict';
// Fail-open notices roll up once per account: one window, shared by every session and every writer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LIB = path.join(__dirname, 'stop-aggregator-lib.js');
const CAP = path.join(__dirname, '_shared/seat-cap.js');
const HOOK = path.join(__dirname, 'pm-intake-c.js');
const PM = 'ns/courier/pm--claude';

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'patrol-acct-'));
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: path.join(home, 'state'), FLEET_ADDRESS: PM, AUTOPILOT_FLEET_ADDRESS: PM };
  for (const k of ['AUTOPILOT_PATROL_NOTICES', 'AUTOPILOT_PATROL_ROLLUP_STATE', 'AUTOPILOT_PATROL_ROLLUP_MS', 'AUTOPILOT_SEAT_CAP_CHILD']) delete env[k];
  env.PM_CONSTRAINTS_FILE = '';
  const notices = path.join(home, 'state', 'autopilot', 'patrol-notices.jsonl');
  return { home, env, notices };
}
const rows = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const stateFile = (sb) => path.join(path.dirname(sb.notices), 'patrol-rollup.json');

// A "session" = its own live dir (AUTOPILOT_LIVE_DIR) under the same state root.
function liveDir(sb, name) {
  const live = path.join(sb.home, `live-${name}`);
  fs.mkdirSync(live, { recursive: true, mode: 0o700 });
  return live;
}
function session(sb, name, code) {
  return spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20000, env: { ...sb.env, AUTOPILOT_LIVE_DIR: liveDir(sb, name) } });
}
const NOTIFY = (n, gate) => `const {notifyPatrol}=require(${JSON.stringify(LIB)});for(let i=0;i<${n};i++)notifyPatrol(process.env,${JSON.stringify(gate)},'member_failed: x'+i);`;

test('two sessions with different live dirs share one window: 10 fail-opens give 1 line, then exactly 1 rollup', () => {
  const sb = sandbox();
  session(sb, 'a', NOTIFY(5, 'gate-a'));
  session(sb, 'b', NOTIFY(5, 'gate-b'));
  assert.equal(rows(sb.notices).length, 1);
  assert.ok(fs.existsSync(stateFile(sb)), 'rollup state sits beside patrol-notices.jsonl');
  const st = JSON.parse(fs.readFileSync(stateFile(sb), 'utf8'));
  st.window_start_ms = Date.now() - 3600001;
  fs.writeFileSync(stateFile(sb), JSON.stringify(st));
  session(sb, 'b', NOTIFY(1, 'gate-b'));
  const r = rows(sb.notices);
  assert.equal(r.length, 2);
  assert.equal(r[1].gate, 'rollup');
});

test('seat-cap and pm-intake-c fail-opens are counted in the same window', () => {
  const sb = sandbox();
  const hang = path.join(sb.home, 'cap-subject.js');
  fs.writeFileSync(hang, `require(${JSON.stringify(CAP)}).capSelf(__filename);setInterval(()=>{},1e6);`);
  const capEnv = { FLEET_ADDRESS: 'ns/host/ops--claude', AUTOPILOT_FLEET_ADDRESS: 'ns/host/ops--claude', AUTOPILOT_SEAT_CAP_MS: '200' };
  const r1 = spawnSync(process.execPath, [hang], { encoding: 'utf8', timeout: 5000, env: { ...sb.env, ...capEnv, AUTOPILOT_LIVE_DIR: liveDir(sb, 'x') } });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(rows(sb.notices).length, 1);
  const payload = { hook_event_name: 'PreToolUse', tool_name: 'mcp__fleet__reply', tool_input: { text: 'tag: ruling\nsomething', message_id: 'm1' } };
  for (let i = 0; i < 3; i++) {
    spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 20000, env: { ...sb.env, AUTOPILOT_LIVE_DIR: liveDir(sb, `p${i}`) } });
  }
  assert.equal(rows(sb.notices).length, 1, 'pm-intake-c fail-opens suppressed by the seat-cap window');
  assert.ok(JSON.stringify(JSON.parse(fs.readFileSync(stateFile(sb), 'utf8')).suppressed).includes('pm-intake-c'));
});
