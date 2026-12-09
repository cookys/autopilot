'use strict';
// requestAfterHandoff: fake fleet bin records argv. Never talks to a real courier.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { requestAfterHandoff } = require('./seat-auto-restart.js');

function fakeFleet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fleet-'));
  const log = path.join(dir, 'argv.log');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o755 });
  return {
    dir,
    bin,
    argv() {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

function call(fleet, config, extra) {
  const addr = 'cookys/testhost/worker--claude';
  const prev = process.env.FLEET_ADDRESS;
  process.env.FLEET_ADDRESS = addr;
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const state = {};
  try {
    const out = requestAfterHandoff({
      tier: 't2',
      sid: 'sid1',
      state,
      stateDir,
      config,
      env: { ...process.env, FLEET_BIN: fleet.bin, FLEET_ADDRESS: addr },
      ...extra,
    });
    return { out, state, addr, fp: path.join(stateDir, 'fingerprint-sid1.json') };
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS;
    else process.env.FLEET_ADDRESS = prev;
  }
}

test('requestAfterHandoff default argv is seat clear', () => {
  const fleet = fakeFleet();
  try {
    const r = call(fleet, { autoRestart: true });
    assert.deepEqual(r.out && fleet.argv(), [[
      'seat', 'clear', r.addr, '--reason', `autopilot handoff-landed t2 fp=${r.fp}`,
    ]]);
    assert.equal(r.state.autoRestart.action, 'clear');
    assert.equal(r.state.autoRestart.fp, r.fp);
    assert.equal(r.state.autoRestart.outcome, 'requested');
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('requestAfterHandoff auto_action restart sends the original restart command', () => {
  const fleet = fakeFleet();
  try {
    const r = call(fleet, { autoRestart: true, autoAction: 'restart' });
    assert.deepEqual(fleet.argv(), [[
      'seat', 'restart', '--member', r.addr, '--mode', 'fresh', '--source', 'hook',
      '--reason', 'autopilot context-land-gate t2',
    ]]);
    assert.equal(r.state.autoRestart.action, 'restart');
    assert.equal(r.state.autoRestart.fp, r.fp);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('requestAfterHandoff sends nothing when auto_restart is false', () => {
  const fleet = fakeFleet();
  try {
    call(fleet, { autoRestart: false });
    assert.deepEqual(fleet.argv(), []);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('requestAfterHandoff sends nothing when the seat is excluded', () => {
  const fleet = fakeFleet();
  try {
    call(fleet, { autoRestart: true, autoRestartExclude: ['worker--claude'] });
    assert.deepEqual(fleet.argv(), []);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});
