'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'convergence-readout.js');
test('G4 readout reports observed values and marks missing or invalid samples unverified', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-readout-'));
  try {
    const fleet = path.join(dir, 'fleet.json');
    const state = path.join(dir, 'state.json');
    const events = path.join(dir, 'g4.json');
    fs.writeFileSync(fleet, '[]');
    const run = () => spawnSync(process.execPath, [script, '--fleet-json', fleet, '--state', state, '--g4-events', events], { encoding: 'utf8' });
    fs.writeFileSync(events, JSON.stringify({ downgrade: { observations: 4, count: 0 }, unlock: { observations: 2, seconds: 3.5 }, conflict: { observations: 3, count: 1 } }));
    let r = run();
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /G4 降版=0.*閘門結束到解鎖秒數=3\.5.*並行寫入衝突=1/);
    fs.writeFileSync(events, JSON.stringify({ downgrade: { observations: 0, count: 0 }, unlock: { observations: 1, seconds: -1 }, conflict: { observations: 2, count: 3 } }));
    r = run();
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /降版=未驗.*解鎖秒數=未驗.*並行寫入衝突=未驗/);
    r = spawnSync(process.execPath, [script, '--g4-only'], { encoding: 'utf8', env: { ...process.env, AUTOPILOT_FLEET_BIN: path.join(dir, 'must-not-run') } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /降版=未驗.*解鎖秒數=未驗.*並行寫入衝突=未驗/);
    fs.unlinkSync(events);
    r = run();
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /降版=未驗.*解鎖秒數=未驗.*並行寫入衝突=未驗/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
