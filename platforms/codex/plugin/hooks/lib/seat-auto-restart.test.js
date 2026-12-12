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

test('auto_restart_include does NOT gate the T2/T3 full-context clear (negative control: seat off the list is still cleared)', () => {
  const fleet = fakeFleet();
  try {
    const r = call(fleet, { autoRestart: true, autoRestartInclude: ['someone-else--claude'] }, { tier: 't3' });
    assert.equal(r.state.autoRestart.outcome, 'requested');
    assert.equal(fleet.argv().length, 1);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('seatIncluded normalises both sides: bare name, full address and @suffix all match', () => {
  const { seatIncluded } = require('./seat-auto-restart.js');
  assert.equal(seatIncluded({ autoRestartInclude: [] }, 'x--claude'), false);
  assert.equal(seatIncluded({}, 'x--claude'), false);
  assert.equal(seatIncluded({ autoRestartInclude: ['worker--claude'] }, 'cookys/h/worker--claude@sess'), true);
  assert.equal(seatIncluded({ autoRestartInclude: ['cookys/h/worker--claude'] }, 'worker--claude'), true);
  assert.equal(seatIncluded({ autoRestartInclude: ['worker--claude@abc'] }, 'worker--claude'), true);
  assert.equal(seatIncluded({ autoRestartInclude: ['other--claude'] }, 'worker--claude'), false);
});

test('requestAtBoundary: empty whitelist clears no seat (fail closed)', () => {
  const { requestAtBoundary } = require('./seat-auto-restart.js');
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  try {
    const stateDir = path.join(fleet.dir, 'st0'); fs.mkdirSync(stateDir, { recursive: true });
    const state = {};
    requestAtBoundary({ sid: 's', state, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: [] }, env: { ...process.env, FLEET_BIN: fleet.bin, FLEET_ADDRESS: addr } });
    assert.equal(state.autoRestart.outcome, 'skip-not-included');
    assert.deepEqual(fleet.argv(), []);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('requestAtBoundary: seat off a non-empty whitelist is skipped, seat on it is cleared', () => {
  const { requestAtBoundary } = require('./seat-auto-restart.js');
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  const prev = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  const run = (inc, sub) => {
    const stateDir = path.join(fleet.dir, 'st' + sub); fs.mkdirSync(stateDir, { recursive: true });
    const state = {};
    requestAtBoundary({ sid: 's', state, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: inc }, env: { ...process.env, FLEET_BIN: fleet.bin, FLEET_ADDRESS: addr } });
    return state.autoRestart.outcome;
  };
  try {
    assert.equal(run(['someone-else--claude'], 'a'), 'skip-not-included');
    assert.deepEqual(fleet.argv(), []);
    assert.equal(run(['worker--claude'], 'b'), 'requested');
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('boundaryDecision / requestAtBoundary: >= 120k clears, < 120k does not, 0 disables', () => {
  const { boundaryDecision, requestAtBoundary } = require('./seat-auto-restart.js');
  assert.equal(boundaryDecision({ boundaryClearMin: 120000 }, 120000).clear, true);
  assert.equal(boundaryDecision({ boundaryClearMin: 120000 }, 119999).clear, false);
  assert.equal(boundaryDecision({}, 130000).clear, true);
  assert.equal(boundaryDecision({ boundaryClearMin: 0 }, 900000).clear, false);
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  const run = (ctx, sub) => {
    const stateDir = path.join(fleet.dir, 'state' + sub);
    fs.mkdirSync(stateDir, { recursive: true });
    return requestAtBoundary({ tier: 'x', sid: 's', state: {}, stateDir, contextTokens: ctx, config: { autoRestart: true, autoRestartInclude: ['worker--claude'], boundaryClearMin: 120000 }, env: { ...process.env, FLEET_BIN: fleet.bin, FLEET_ADDRESS: addr } });
  };
  const prev = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  try {
    assert.equal(run(100000, 'a').outcome, 'skip-below-min');
    assert.deepEqual(fleet.argv(), []);
    assert.equal(run(125000, 'b').outcome, 'requested');
    assert.equal(fleet.argv()[0][1], 'clear');
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

const SFX = '@' + 'gen2';
test('N5: a pre-upgrade stamp keyed with the @suffix still holds the cooldown; new stamp is written under the normalised key only', () => {
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude' + SFX;
  const prev = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  // ownerAddress() strips `@suffix` today; force a suffixed address to model the pre-upgrade raw last-segment key
  const ft = require('../../scripts/lib/fleet-task.js'); const realOwner = ft.ownerAddress; ft.ownerAddress = () => addr;
  const stateDir = path.join(fleet.dir, 'st'); fs.mkdirSync(stateDir, { recursive: true });
  const run = () => { const state = {}; requestAfterHandoff({ tier: 't2', sid: 's', state, stateDir, config: { autoRestart: true }, env: { ...process.env, FLEET_BIN: fleet.bin, FLEET_ADDRESS: addr } }); return state.autoRestart.outcome; };
  try {
    fs.writeFileSync(path.join(stateDir, 'autorestart-worker--claude' + SFX + '.stamp'), String(Date.now()));
    assert.equal(run(), 'skip-cooldown');
    assert.deepEqual(fleet.argv(), []);
    fs.rmSync(path.join(stateDir, 'autorestart-worker--claude' + SFX + '.stamp'));
    assert.equal(run(), 'requested');
    assert.ok(fs.existsSync(path.join(stateDir, 'autorestart-worker--claude.stamp')));
    assert.ok(!fs.existsSync(path.join(stateDir, 'autorestart-worker--claude' + SFX + '.stamp')));
  } finally {
    ft.ownerAddress = realOwner;
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('background work defers the request without cooldown and retries after completion', () => {
  const fleet = fakeFleet();
  try {
    const running = { background_tasks: [{ id: 'shell1', type: 'bash', status: 'running' }] };
    const first = call(fleet, { autoRestart: true }, { payload: running });
    assert.equal(first.out.outcome, 'deferred');
    assert.equal(first.state.autoRestart.reason, 'background_work');
    assert.equal(first.state.autoRestart.count, 1);
    assert.equal(first.state.autoRestart.deferred, true);
    assert.deepEqual(fleet.argv(), []);
    assert.equal(fs.existsSync(path.join(fleet.dir, 'state', 'autorestart-worker--claude.stamp')), false);
    const done = call(fleet, { autoRestart: true }, { payload: { background_tasks: [{ id: 'shell1', status: 'completed' }] } });
    assert.equal(done.out.outcome, 'requested');
    assert.equal(fleet.argv().length, 1);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('session agent stamps defer boundary clear until ended, ignoring other sessions', () => {
  const { requestAtBoundary } = require('./seat-auto-restart.js');
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  const previous = process.env.FLEET_ADDRESS;
  process.env.FLEET_ADDRESS = addr;
  try {
    const live = path.join(fleet.dir, 'live');
    const agents = path.join(live, 'agents', 'sid1');
    fs.mkdirSync(agents, { recursive: true });
    const stamp = path.join(agents, 'agent1.json');
    fs.writeFileSync(stamp, JSON.stringify({ session_id: 'sid1', agent_id: 'agent1' }));
    const stateDir = path.join(fleet.dir, 'state'); fs.mkdirSync(stateDir);
    const run = () => requestAtBoundary({ sid: 'sid1', state: {}, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: ['worker--claude'] }, env: { ...process.env, AUTOPILOT_LIVE_DIR: live, FLEET_BIN: fleet.bin } });
    assert.equal(run().outcome, 'deferred');
    assert.equal(fleet.argv().length, 0);
    fs.writeFileSync(stamp, JSON.stringify({ session_id: 'sid1', agent_id: 'agent1', ended_at: '2026-01-01T00:00:00Z' }));
    assert.equal(run().outcome, 'requested');
  } finally {
    if (previous === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = previous;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});
