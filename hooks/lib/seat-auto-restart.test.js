'use strict';
require('../tests/isolate-self.js');
// requestAfterHandoff: fake fleet bin records argv. Never talks to a real courier.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { requestAfterHandoff, watchdogSpawnSeconds } = require('./seat-auto-restart.js');
// pause/resume name the seat member explicitly (fleet: an empty target only resolves from the caller's own
// registered-session ancestry, which a fresh session's `fleet` child may not have — see the commit message),
// and BOTH name the pause's owner: the courier lifts only a pause set by the same owner, and --force
// would lift pauses owned by others — so nothing is ever forced.
const pause = ['seat', 'pause', 'worker--claude', '--reason', 'handoff-clear', '--max-min', '10', '--owner', 'handoff-clear'];
const resume = ['seat', 'resume', 'worker--claude', '--owner', 'handoff-clear'];

function rowsOf(dir) {
  const file = path.join(dir, 'clear-log', 'handoff-clear.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}
// seatControl telemetry is best-effort: when the state dir is unreadable/absent the append fails silently and
// the argv stays the contract. Tests that must see rows create the dir first.
function rowsWithTelemetry(dir) {
  try { fs.mkdirSync(path.join(dir, 'state'), { recursive: true }); } catch { /* as-is */ }
  return rowsOf(dir);
}

function fakeFleet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fleet-'));
  const log = path.join(dir, 'argv.log');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const verb = process.argv[2] === 'seat' ? process.argv[3] : process.argv[2];
if (process.env.FAIL_ACTION === verb) process.exit(7);
if (process.argv[2] === 'seat' && process.argv[3] === 'clear') process.stdout.write('seat_clear seat=x result=ok\\n');
if (process.argv[2] === 'pm' && process.argv[3] === 'resume') process.stdout.write('no tasks\\n');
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
      env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') },
      ...extra, // extra.env (when present) replaces the whole env: the spawn tests use it to unset the pin
    });
    return { out, state, addr, fp: path.join(stateDir, 'fingerprint-sid1.json') };
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS;
    else process.env.FLEET_ADDRESS = prev;
  }
}

// The watchdog spawn is a detached child off the hook path. Every dispatch test here sets
// AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S=0 (the call() helper default) so none is spawned; the spawn
// contract itself is covered by the injected-spawnImpl tests at the bottom of this file.
test('requestAfterHandoff default argv is seat clear', () => {
  const fleet = fakeFleet();
  try {
    const r = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
    assert.equal(r.out && r.out.outcome, 'requested');
    // The handoff-level finally ALWAYS resumes in the same trip (PM 缺陷 01M9W0JH0N): pause + clear +
    // resume, whatever the clear returned. A resume on a seat that was paused and cleared is harmless;
    // the pause must never wait on the new session's SessionStart.
    assert.deepEqual(r.out && fleet.argv(), [pause, [
      'seat', 'clear', r.addr, '--reason', `autopilot handoff-landed t2 fp=${r.fp}`,
    ], resume]);
    assert.equal(r.state.autoRestart.action, 'clear');
    assert.equal(r.state.autoRestart.fp, r.fp);
    assert.equal(r.state.autoRestart.outcome, 'requested');
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

function compactedUnsureCall(fleet, extra) {
  const addr = 'cookys/testhost/worker--claude';
  const prev = process.env.FLEET_ADDRESS;
  process.env.FLEET_ADDRESS = addr;
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const state = { lastContext: 30000, landFire: { t2: { at: 1000, thr: 150000 } }, clearUnknown: { at: Date.now(), fireAt: 1000, count: 1 } };
  try {
    const out = requestAfterHandoff({
      tier: 't2', sid: 'sid1', state, stateDir, config: { autoRestart: true },
      env: { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' },
      ...extra,
    });
    return { out, state };
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
  }
}

test('unsure resend after compaction below thr still sends seat clear', () => {
  const fleet = fakeFleet();
  try {
    const r = compactedUnsureCall(fleet);
    assert.equal(r.out.outcome, 'requested');
    assert.ok(fleet.argv().some((a) => a[0] === 'seat' && a[1] === 'clear'), JSON.stringify(fleet.argv()));
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('unsure resend after compaction still defers on running background work', () => {
  const fleet = fakeFleet();
  try {
    const r = compactedUnsureCall(fleet, { payload: { background_tasks: [{ id: 'sh1', type: 'shell', status: 'running' }] } });
    assert.equal(r.out.outcome, 'deferred');
    assert.deepEqual(fleet.argv(), []);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('requestAfterHandoff auto_action restart sends the original restart command', () => {
  const fleet = fakeFleet();
  try {
    const r = call(fleet, { autoRestart: true, autoAction: 'restart' });
    assert.deepEqual(fleet.argv(), [pause, [
      'seat', 'restart', '--member', r.addr, '--mode', 'fresh', '--source', 'hook',
      '--reason', 'autopilot context-land-gate t2',
    ], resume]); // the handoff-level finally resumes on the accepted restart too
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
    assert.equal(fleet.argv().length, 3); // pause + clear + the handoff-level finally resume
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

test('requestAtBoundary: empty whitelist clears no seat (fail closed)', (t) => {
  t.mock.method(require('../../scripts/lib/fleet-task.js'), 'ownerAddress', () => addr);
  const { requestAtBoundary } = require('./seat-auto-restart.js');
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  try {
    const stateDir = path.join(fleet.dir, 'st0'); fs.mkdirSync(stateDir, { recursive: true });
    const state = {};
    requestAtBoundary({ sid: 's', state, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: [] }, env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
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
    requestAtBoundary({ sid: 's', state, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: inc }, env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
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
  assert.equal(boundaryDecision({}, 100000).clear, true, 'the built-in default is 100k');
  assert.equal(boundaryDecision({}, 99999).clear, false, 'the built-in default is 100k');
  assert.equal(boundaryDecision({ boundaryClearMin: 0 }, 900000).clear, false);
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  const run = (ctx, sub) => {
    const stateDir = path.join(fleet.dir, 'state' + sub);
    fs.mkdirSync(stateDir, { recursive: true });
    return requestAtBoundary({ tier: 'x', sid: 's', state: {}, stateDir, contextTokens: ctx, config: { autoRestart: true, autoRestartInclude: ['worker--claude'], boundaryClearMin: 120000 }, env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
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
// A resolved seat writes markers/cache under userRuntimeBase(env): XDG_RUNTIME_DIR/autopilot when
// that dir is absolute and writable, else /tmp/autopilot-<uid> — HOME never. Tests redirect XDG to a
// private (0700) dir so markers/cache land there, not in the real runtime dir. mkdtempSync already
// creates the dir 0700.
function fakeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'seat-home-'));
}

// pm-resume's clear branch resolves the handoff dir through modelNotePath('x', { env }), which reads
// process.env.AUTOPILOT_MODEL_HANDOFF_DIR and ignores the env argument — so a controlled empty dir
// needs a temporary process.env override, restored in finally.
function withModelHandoffDir(dir, fn) {
  const prev = process.env.AUTOPILOT_MODEL_HANDOFF_DIR;
  process.env.AUTOPILOT_MODEL_HANDOFF_DIR = dir;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_MODEL_HANDOFF_DIR;
    else process.env.AUTOPILOT_MODEL_HANDOFF_DIR = prev;
  }
}
test('N5: a pre-upgrade stamp keyed with the @suffix still holds the cooldown; new stamp is written under the normalised key only', () => {
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude' + SFX;
  const prev = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  // ownerAddress() strips `@suffix` today; force a suffixed address to model the pre-upgrade raw last-segment key
  const ft = require('../../scripts/lib/fleet-task.js'); const realOwner = ft.ownerAddress; ft.ownerAddress = () => addr;
  const stateDir = path.join(fleet.dir, 'st'); fs.mkdirSync(stateDir, { recursive: true });
  const run = () => { const state = {}; requestAfterHandoff({ tier: 't2', sid: 's', state, stateDir, config: { autoRestart: true }, env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } }); return state.autoRestart.outcome; };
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

const RUNNING = [
  { id: 'sh1', type: 'shell', status: 'running', command: 'sleep 40' },
  { id: 'bash1', type: 'bash', status: 'running' },
  { id: 'agent1', type: 'subagent', status: 'running' },
];

test('a landed-handoff clear waits for running shells and subagents, and a leftover stamp alone does not hold it', () => {
  const fleet = fakeFleet();
  try {
    const live = path.join(fleet.dir, 'live');
    fs.mkdirSync(path.join(live, 'agents', 'sid1'), { recursive: true });
    fs.writeFileSync(path.join(live, 'agents', 'sid1', 'agent1.json'), JSON.stringify({ session_id: 'sid1', agent_id: 'agent1' }));
    const r = call(fleet, { autoRestart: true }, { payload: { background_tasks: RUNNING }, env: { ...process.env, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_HANDOFF_ROOT: path.join(fleet.dir, 'hroot'), FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
    assert.equal(r.out.outcome, 'deferred');
    assert.equal(r.state.autoRestart.count, RUNNING.length);
    assert.deepEqual(fleet.argv(), []);
    const done = call(fleet, { autoRestart: true }, { payload: { background_tasks: RUNNING.map((x) => ({ ...x, status: 'completed' })) }, env: { ...process.env, AUTOPILOT_LIVE_DIR: live, AUTOPILOT_HANDOFF_ROOT: path.join(fleet.dir, 'hroot'), FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
    assert.equal(done.out.outcome, 'requested');
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('a monitor beside shells defers, and every running row counts', () => {
  const fleet = fakeFleet();
  try {
    const r = call(fleet, { autoRestart: true }, { payload: { background_tasks: [...RUNNING, { id: 'mon1', type: 'monitor', status: 'pending' }] } });
    assert.equal(r.out.outcome, 'deferred');
    assert.equal(r.state.autoRestart.count, RUNNING.length + 1);
    assert.deepEqual(fleet.argv(), []);
    assert.equal(fs.existsSync(path.join(fleet.dir, 'state', 'autorestart-worker--claude.stamp')), false);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('restart and the boundary clear (no handoff) still hold shells and subagents', () => {
  const { requestAtBoundary } = require('./seat-auto-restart.js');
  const fleet = fakeFleet();
  const prev = process.env.FLEET_ADDRESS;
  try {
    for (const row of RUNNING) {
      const r = call(fleet, { autoRestart: true, autoAction: 'restart' }, { payload: { background_tasks: [row] } });
      assert.equal(r.out.outcome, 'deferred', row.type);
      process.env.FLEET_ADDRESS = 'cookys/testhost/worker--claude';
      const stateDir = path.join(fleet.dir, 'state');
      const out = requestAtBoundary({ sid: 'sid1', state: {}, stateDir, contextTokens: 150000, payload: { background_tasks: [row] }, config: { autoRestart: true, autoRestartInclude: ['worker--claude'] }, env: { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') } });
      assert.equal(out.outcome, 'deferred', row.type);
    }
    assert.deepEqual(fleet.argv(), []);
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('a landed-handoff clear writes background.json (schema 1) beside the handoff: four items, flags, and the clear still goes', () => {
  const fleet = fakeFleet();
  try {
    const hroot = path.join(fleet.dir, 'hroot');
    const payload = {
      background_tasks: [
        { id: 'sh1', type: 'shell', status: 'running', description: 'build' },
        { id: 'sh2', type: 'bash', status: 'running', description: 'test' },
        { id: 'ag1', type: 'subagent', status: 'running', description: 'review' },
        { id: 'sh3', type: 'shell', status: 'completed', description: 'done' },
      ],
      session_crons: [{ id: 'cr1', command: 'hourly sweep' }],
    };
    const r = call(fleet, { autoRestart: true }, {
      payload,
      forceBackground: true,
      env: { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0', AUTOPILOT_HANDOFF_ROOT: hroot },
    });
    assert.equal(r.out.outcome, 'requested');
    assert.ok(fleet.argv().some((a) => a[0] === 'seat' && a[1] === 'clear'), 'the clear itself is not held back by the sidecar write');
    const file = path.join(hroot, 'worker--claude', 'background.json');
    assert.ok(fs.existsSync(file), 'background.json lands in the seat handoff dir');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(v.schema_version, 1);
    assert.equal(v.seat, 'worker--claude');
    assert.equal(v.session_id, 'sid1');
    assert.ok(Date.parse(v.written_at));
    assert.deepEqual(v.items, [
      { kind: 'shell', id: 'sh1', summary: 'build', survives_clear: true },
      { kind: 'shell', id: 'sh2', summary: 'test', survives_clear: true },
      { kind: 'subagent', id: 'ag1', summary: 'review', survives_clear: true },
      { kind: 'cron', id: 'cr1', summary: 'hourly sweep', survives_clear: false },
    ]);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('a landed-handoff clear with no background fields writes "items":null, not a fake empty list', () => {
  const fleet = fakeFleet();
  try {
    const hroot = path.join(fleet.dir, 'hroot');
    const r = call(fleet, { autoRestart: true }, {
      env: { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0', AUTOPILOT_HANDOFF_ROOT: hroot },
    });
    assert.equal(r.out.outcome, 'requested');
    const file = path.join(hroot, 'worker--claude', 'background.json');
    const raw = fs.readFileSync(file, 'utf8');
    assert.match(raw, /"items":null/);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('the boundary clear (no handoff) writes no background.json', () => {
  const { requestAtBoundary } = require('./seat-auto-restart.js');
  const fleet = fakeFleet();
  const prev = process.env.FLEET_ADDRESS;
  try {
    process.env.FLEET_ADDRESS = 'cookys/testhost/worker--claude';
    const hroot = path.join(fleet.dir, 'hroot');
    const out = requestAtBoundary({
      sid: 'sid1', state: {}, stateDir: path.join(fleet.dir, 'state'), contextTokens: 150000,
      payload: { background_tasks: [{ id: 'sh1', type: 'shell', status: 'running' }], session_crons: [{ id: 'cr1' }] },
      config: { autoRestart: true, autoRestartInclude: ['worker--claude'] },
      env: { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0', AUTOPILOT_HANDOFF_ROOT: hroot },
    });
    // a running shell still holds the boundary clear: the point is that no sidecar is written on the way
    assert.equal(out.outcome, 'deferred');
    assert.ok(!fs.existsSync(path.join(hroot, 'worker--claude', 'background.json')));
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('an unrecognised background task type counts as bound (conservative)', () => {
  const fleet = fakeFleet();
  try {
    const weird = { background_tasks: [{ id: 'w1', type: 'future_kind', status: 'running' }] };
    const r = call(fleet, { autoRestart: true }, { payload: weird });
    assert.equal(r.out.outcome, 'deferred');
    assert.equal(r.state.autoRestart.count, 1);
    // a row with no type at all is also bound (cannot tell what it is)
    const bare = call(fleet, { autoRestart: true }, { payload: { background_tasks: [{ id: 'b1', status: 'running' }] } });
    assert.equal(bare.out.outcome, 'deferred');
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('the courier argv carries the full address without any @session suffix (negative control: a suffixed address is refused by fleet with rc=2)', () => {
  const fleet = fakeFleet();
  // A stub that mimics the real courier: a member argument holding `@` is refused with rc=2.
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-fleet-strict-'));
  const log = path.join(stubDir, 'argv.log');
  const strict = path.join(stubDir, 'fleet');
  fs.writeFileSync(strict, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const a = process.argv.slice(2);
const member = a[1] === 'restart' ? a[3] : a[1];
if (member && member.includes('@')) { process.stderr.write('member_not_full_address ... (the full namespace/courier/member address is required)\\n'); process.exit(2); }
if (a[1] === 'clear') process.stdout.write('seat_clear seat=x result=ok\\n');
`, { mode: 0o755 });
  const addr = 'cookys/testhost/worker--claude@gen2';
  const previous = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  try {
    const stateDir = path.join(stubDir, 'state'); fs.mkdirSync(stateDir, { recursive: true });
    const state = {};
    // ownerAddress() strips the suffix in production; force a suffixed address to model a raw one reaching the argv.
    const ft = require('../../scripts/lib/fleet-task.js'); const realOwner = ft.ownerAddress; ft.ownerAddress = () => addr;
    const out = require('./seat-auto-restart.js').requestAfterHandoff({ tier: 't2', sid: 's', state, stateDir, config: { autoRestart: true }, env: { ...process.env, FLEET_BIN: strict,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
    assert.equal(out.outcome, 'requested', `strict courier must accept the argv, got ${JSON.stringify(out)}`);
    const argv = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(argv.shift(), pause);
    assert.equal(argv.length, 2); // clear + the handoff-level finally resume
    assert.ok(!argv[0].some((x) => String(x).includes('@')), `no argv element may carry @: ${JSON.stringify(argv[0])}`);
    assert.deepEqual(argv[0], ['seat', 'clear', 'cookys/testhost/worker--claude', '--reason', `autopilot handoff-landed t2 fp=${path.join(stateDir, 'fingerprint-s.json')}`]);
    assert.deepEqual(argv[1], resume); // the finally resume also carries no @ and names the owner
    ft.ownerAddress = realOwner;
  } finally {
    if (previous === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = previous;
    fs.rmSync(stubDir, { recursive: true, force: true });
  }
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
    const run = () => requestAtBoundary({ sid: 'sid1', state: {}, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: ['worker--claude'] }, env: { ...process.env, AUTOPILOT_LIVE_DIR: live, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
    assert.equal(run().outcome, 'deferred');
    assert.equal(fleet.argv().length, 0);
    fs.writeFileSync(stamp, JSON.stringify({ session_id: 'sid1', agent_id: 'agent1', ended_at: '2026-01-01T00:00:00Z' }));
    assert.equal(run().outcome, 'requested');
  } finally {
    if (previous === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = previous;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('pause failure still sends clear and resumes in the same trip', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const result = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FAIL_ACTION: 'pause' } });
  assert.equal(result.out.outcome, 'requested');
  // The handoff-level finally ALWAYS resumes (PM 缺陷 01M9W0JH0N): even with an accepted clear and a
  // failed pause, the same trip lifts whatever pause state exists — the resume succeeds here.
  assert.deepEqual(fleet.argv().map(a => a[1]), ['pause', 'clear', 'resume']);
});

test('unavailable courier does not record clear_sent', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const result = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: path.join(fleet.dir, 'missing'), AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') } });
  assert.equal(result.out.outcome, 'failed');
  // The clear was never accepted, so the finally ALWAYS resumes in the same trip even though the pause never
  // took (a resume on a seat that was not paused is harmless). The binary is missing, so nothing reaches
  // argv.log: the resume attempt shows up as a resume_failed telemetry row. clear_sent must NOT be recorded.
  assert.deepEqual(fleet.argv(), []);
  const rows = rowsOf(fleet.dir);
  assert.deepEqual(rows.map((r) => r.event), ['pause_failed', 'resume_failed']);
  assert.ok(!rows.some((r) => r.event === 'clear_sent'));
});

// (a) The pause times out (fake fleet hangs past the seat-control timeout): the pause result is unknown, and a
// clear that is not accepted must still resume in the same trip — the handoff level never conditions the
// resume on whether the pause returned success. Red when the finally re-gates on the pause outcome.
test('pause timeout with a failed clear still resumes', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const bin = path.join(fleet.dir, 'fleet-hangpause');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'pause') { setTimeout(() => process.exit(0), 10000); }
if (process.argv[2] === 'seat' && process.argv[3] === 'clear') process.exit(9);
`, { mode: 0o755 });
  const result = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude' } });
  assert.equal(result.out.outcome, 'failed');
  const argv = fleet.argv();
  assert.ok(argv.length >= 3, `expected pause + clear + resume, got ${JSON.stringify(argv)}`);
  assert.deepEqual(argv[0], pause);
  assert.ok(argv[1][1] === 'clear' && argv[1][0] === 'seat', `expected seat clear, got ${JSON.stringify(argv[1])}`);
  assert.ok(argv.some((a) => JSON.stringify(a) === JSON.stringify(resume)), `no resume in argv: ${JSON.stringify(argv)}`);
});

for (const action of ['clear', 'restart']) {
  test(action + ' rejection resumes immediately', (t) => {
    const fleet = fakeFleet();
    t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
    const env = { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FAIL_ACTION: action };
    const result = call(fleet, { autoRestart: true, autoAction: action }, { env });
    assert.equal(result.out.outcome, 'failed');
    assert.deepEqual(fleet.argv().map(a => a[1]), ['pause', action, 'resume']);
    assert.deepEqual(fleet.argv()[2], resume);
  });
}

// (a) `refused:handoff_stale` (exit 2): the seat's current conversation is newer than the note the
// clear would clear. It is a refusal, NOT a failure: outcome 'handoff-stale' with stale: true, no
// autorestart-*.fail stamp, no cooldown stamp, no gave-up — the handoff-level trip still runs in
// full (pause + clear + the finally resume) and the next Stop re-sends after the seat refreshes
// its handoff (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6).
test('refused:handoff_stale: outcome handoff-stale, no fail stamp, no gave-up, full trip', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const bin = path.join(fleet.dir, 'fleet-stale');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'clear') { process.stdout.write('seat_clear seat=x result=refused:handoff_stale\\n'); process.exit(2); }
`, { mode: 0o755 });
  const r = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' } });
  assert.equal(r.out.outcome, 'handoff-stale');
  assert.equal(r.out.stale, true);
  assert.equal(r.out.courier, 'refused:handoff_stale');
  assert.equal(r.state.autoRestart.gaveUp, undefined, 'no gave-up');
  assert.deepEqual(fleet.argv().map((a) => a[1]), ['pause', 'clear', 'resume'], 'pause + clear + the finally resume all in the trip');
  assert.ok(!fs.readdirSync(path.join(fleet.dir, 'state')).some((f) => f.endsWith('.fail')), 'no autorestart-*.fail stamp');
  assert.ok(!fs.existsSync(path.join(fleet.dir, 'state', 'autorestart-worker--claude.stamp')), 'no cooldown stamp: the next Stop re-sends');
});

// (b) An ETIMEDOUT kills the courier child mid-call: the press may or may not have landed, so the
// seat's current session is read back before the trip is judged. A DIFFERENT sid means the clear
// took (requested: clear_sent + cooldown stamp); the same sid or a removed record stays unknown
// WITHOUT the accepted treatment (no clear_sent, no cooldown stamp, no fail stamp) — the fire
// stays open for the next Stop. The clear is sent on the waited path with a small
// AUTOPILOT_CLEAR_TIMEOUT_MS so the hang is measured in milliseconds.
for (const [mode, expect] of [['moved', 'requested'], ['unchanged', 'unknown'], ['removed', 'unknown']]) {
  test(`ETIMEDOUT readback: session ${mode} -> outcome ${expect}`, (t) => {
    const fleet = fakeFleet();
    t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
    const stateDir = path.join(fleet.dir, 'state');
    const sessionFile = path.join(stateDir, 'current-session-worker--claude.json');
    const bin = path.join(fleet.dir, 'fleet-hang');
    fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'clear') {
  const f = ${JSON.stringify(sessionFile)};
  if (process.env.HANG_MODE === 'moved') fs.writeFileSync(f, JSON.stringify({ sid: 'sid2', at: Date.now() }));
  else if (process.env.HANG_MODE === 'removed') fs.rmSync(f, { force: true });
  setTimeout(() => process.exit(0), 3000);
}
`, { mode: 0o755 });
    fs.mkdirSync(stateDir, { recursive: true });
    // The pre-send check passes: the record still names the triggering sid.
    fs.writeFileSync(sessionFile, JSON.stringify({ sid: 'sid1', at: Date.now() }));
    const r = call(fleet, { autoRestart: true }, {
      waited: true,
      env: { ...process.env, FLEET_BIN: bin, HANG_MODE: mode, AUTOPILOT_CLEAR_TIMEOUT_MS: '100', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' },
    });
    assert.equal(r.out.outcome, expect, JSON.stringify(r.out));
    const events = rowsOf(fleet.dir).map((x) => x.event);
    if (mode === 'moved') {
      assert.equal(r.out.courier, 'timeout:cleared:sid2');
      assert.ok(events.includes('clear_sent'), `the moved session proves the clear took: ${events}`);
      assert.ok(fs.existsSync(path.join(stateDir, 'autorestart-worker--claude.stamp')), 'cooldown stamp written (accepted path)');
    } else {
      assert.ok(!events.includes('clear_sent'), `no clear_sent: ${events}`);
      assert.ok(!fs.existsSync(path.join(stateDir, 'autorestart-worker--claude.stamp')), 'no cooldown stamp: retryable on the next Stop');
      assert.equal(r.state.clearUnknown && r.state.clearUnknown.count, 1, 'tracked as an unknown reply: resent at most once');
    }
    assert.ok(!fs.readdirSync(stateDir).some((f) => f.endsWith('.fail')), 'a timeout is never a failure');
    assert.deepEqual(fleet.argv().map((a) => a[1]), ['pause', 'clear', 'resume']);
  });
}

// (a) An exception between the pause and the accepted branch (anything dispatch's try body throws on) must
// still lift the pause: the finally resumes in the same trip. Model the throw with a courier stub that
// kills itself with a signal — the press may or may not have happened, so it is not resent at once.
test('clear killed by a signal (may have been pressed) resumes in the same trip', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const bin = path.join(fleet.dir, 'fleet-signal');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'clear') process.kill(process.pid, 'SIGKILL');
`, { mode: 0o755 });
  const result = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude' } });
  assert.equal(result.out.outcome, 'unknown');
  const verbs = fleet.argv().map(a => a[1]);
  assert.deepEqual(verbs, ['pause', 'clear', 'resume']);
  const rows = rowsOf(fleet.dir);
  assert.deepEqual(rows.map((r) => r.event), ['pause_ok', 'clear_sent', 'resume_ok']);
});

// PM 缺陷 01M9W0JH0N (the updater stalled 10 and 20 min): the handoff-level finally must resume even
// when the clear WAS accepted — the pause must never depend on the new session's SessionStart running.
// Negative control: restore the old `handoff && !accepted` gate in the finally and this goes red.
test('an accepted clear still resumes in the same trip (finally, not the SessionStart handoff)', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const result = call(fleet, { autoRestart: true }, { env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude' } });
  assert.equal(result.out.outcome, 'requested'); // the clear was accepted
  assert.deepEqual(fleet.argv().map(a => a[1]), ['pause', 'clear', 'resume']);
  const rows = rowsOf(fleet.dir);
  assert.deepEqual(rows.map((r) => r.event), ['pause_ok', 'clear_sent', 'resume_ok']);
});

// The owner key must travel with BOTH verbs: the courier lifts only a pause set by the same owner,
// and --force (the old escape) would lift pauses owned by others. The constants above pin this inside
// the full-flow argvs; seatControl probed directly pins each verb on its own.
test('seatControl sends --owner handoff-clear on both pause and resume', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const stateDir = path.join(fleet.dir, 'state');
  const mod = require('./seat-auto-restart.js');
  assert.equal(mod.seatControl('pause', { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'cookys/testhost/worker--claude', 'sid-own'), true);
  assert.equal(mod.seatControl('resume', { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'cookys/testhost/worker--claude', 'sid-own'), true);
  assert.deepEqual(fleet.argv(), [pause, resume]);
});

// Negative control (the 12-15 leak: the watchdog's resume went out without the pause's owner key and
// exited 1 with no stderr): a courier that refuses any `seat resume` missing --owner handoff-clear.
// Drop the key from seatControl's argv and this goes red — the stub enforces the rule the real
// courier enforces, so a lenient stub can no longer hide a dropped owner.
test('resume is refused by a courier that enforces the owner key (negative control)', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const bin = path.join(fleet.dir, 'fleet-owner-gate');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'resume') {
  const i = process.argv.indexOf('--owner');
  if (i === -1 || process.argv[i + 1] !== 'handoff-clear') {
    process.stderr.write('owner_mismatch: a resume lifts only a pause set by the same owner\\n');
    process.exit(1);
  }
}
`, { mode: 0o755 });
  const stateDir = path.join(fleet.dir, 'state');
  const ok = require('./seat-auto-restart.js').seatControl('resume', { ...process.env, FLEET_BIN: bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'cookys/testhost/worker--claude', 'sid-own2');
  assert.equal(ok, true); // without the key this seatControl fails both its attempts and returns false
  assert.deepEqual(fleet.argv(), [resume]);
  assert.deepEqual(rowsOf(fleet.dir).map((r) => r.event), ['resume_ok']);
});

// A failed trip must leave its reason in the journal: the 12-15 resume_failed row carried only an rc,
// so nobody could see WHY the resume was refused. The row now carries the first stderr line (200 cap).
test('resume failure records the first stderr line in the resume_failed row', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const bin = path.join(fleet.dir, 'fleet-failresume');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'resume') {
  process.stderr.write('owner_mismatch: first line\\nsecond line must not be recorded\\n');
  process.exit(9);
}
`, { mode: 0o755 });
  const stateDir = path.join(fleet.dir, 'state');
  const ok = require('./seat-auto-restart.js').seatControl('resume', { ...process.env, FLEET_BIN: bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'cookys/testhost/worker--claude', 'sid-own3');
  assert.equal(ok, false);
  const rows = rowsOf(fleet.dir);
  assert.equal(rows.length, 1); // one row per trip: the internal retry shares it
  assert.equal(rows[0].event, 'resume_failed');
  assert.equal(rows[0].session, 'sid-own3');
  assert.equal(rows[0].rc, 9);
  assert.equal(rows[0].stderr, 'owner_mismatch: first line');
});

function start(fleet, extra = {}) {
  // userRuntimeBase(env) ignores HOME: markers/cache go to XDG_RUNTIME_DIR/autopilot, else
  // /tmp/autopilot-<uid>. Redirect XDG to a private 0700 dir so nothing lands in the real one.
  const home = fakeHome();
  const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: home, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude',
    AUTOPILOT_CONTEXT_BUDGET_DIR: path.join(fleet.dir, 'state'), AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), ...extra };
  // No injected runner: the PM resume goes through the real fakeFleet courier and lands in argv.log.
  // A stub here would hide whether `fleet pm resume` was actually invoked (astra MUTE7: weakened gate).
  const prevClear = process.env.AUTOPILOT_CLEAR_LOG_DIR;
  process.env.AUTOPILOT_CLEAR_LOG_DIR = path.join(fleet.dir, 'clear-log');
  try { require('./pm-resume.js').buildResumeBlock({ source: 'clear', session_id: 'sid2' }, { env }); }
  finally { if (prevClear === undefined) delete process.env.AUTOPILOT_CLEAR_LOG_DIR; else process.env.AUTOPILOT_CLEAR_LOG_DIR = prevClear; }
  return home;
}

// The resume retry fires on any failed resume (spawning error or refusal): first failure, second success.
function startWithResumeRetry(fleet) {
  const home = fakeHome();
  const bin = path.join(fleet.dir, 'fleet-retry');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(fleet.dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'resume') {
  const n = fs.existsSync(${JSON.stringify(path.join(fleet.dir, 'resumes'))}) ? 2 : 1;
  fs.writeFileSync(${JSON.stringify(path.join(fleet.dir, 'resumes'))}, String(n));
  if (n === 1) process.exit(7);
}
if (process.argv[2] === 'seat' && process.argv[3] === 'clear') process.stdout.write('seat_clear seat=x result=ok\\n');
if (process.argv[2] === 'pm' && process.argv[3] === 'resume') process.stdout.write('no tasks\\n');
`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: home, FLEET_BIN: bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude',
    AUTOPILOT_CONTEXT_BUDGET_DIR: path.join(fleet.dir, 'state'), AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') };
  fs.mkdirSync(path.join(fleet.dir, 'state'), { recursive: true });
  const prevClear = process.env.AUTOPILOT_CLEAR_LOG_DIR;
  process.env.AUTOPILOT_CLEAR_LOG_DIR = path.join(fleet.dir, 'clear-log');
  try { require('./pm-resume.js').buildResumeBlock({ source: 'clear', session_id: 'sid2' }, { env }); }
  finally { if (prevClear === undefined) delete process.env.AUTOPILOT_CLEAR_LOG_DIR; else process.env.AUTOPILOT_CLEAR_LOG_DIR = prevClear; }
  return home;
}

test('SessionStart resumes without prior clear and continues on failure', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  start(fleet, { FAIL_ACTION: 'resume' });
  assert.deepEqual(fleet.argv()[0], resume);
  // seatControl retries a failed resume once, so argv[1] is the retry, not the pm resume.
  assert.deepEqual(fleet.argv()[1], resume);
  assert.deepEqual(fleet.argv()[2].slice(0, 2), ['pm', 'resume']);
});

test('SessionStart resume retries once after a failed resume and records resume_ok', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  startWithResumeRetry(fleet);
  const argv = fleet.argv();
  assert.deepEqual(argv.slice(0, 2), [resume, resume]); // two resume spawns: first refused, second accepted
  assert.deepEqual(argv[2], ['pm', 'resume', '--seat', 'worker--claude', '--role', 'member']);
  const rows = rowsOf(fleet.dir);
  assert.deepEqual(rows.map((r) => r.event), ['resume_ok']);
  assert.equal(rows[0].rc, 0);
});

// (c) pm-resume's SessionStart path: a resume that fails BOTH attempts records resume_failed with rc.
test('SessionStart resume failure records resume_failed in handoff-clear.jsonl', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  start(fleet, { FAIL_ACTION: 'resume' }); // every `seat resume` exits 7
  const argv = fleet.argv();
  assert.deepEqual(argv.slice(0, 2), [resume, resume]); // first failure + one retry
  const rows = rowsOf(fleet.dir);
  assert.deepEqual(rows.map((r) => r.event), ['resume_failed']);
  assert.equal(rows[0].rc, 7);
});

// (b) SessionStart resume must not depend on the record dir: resolveLiveDir throws (AUTOPILOT_LIVE_DIR is a
// regular file -> LiveDirRefusedError) and AUTOPILOT_CONTEXT_BUDGET_DIR is absent, so the handoff dir is
// unresolvable. The seat still resolves from FLEET_ADDRESS: the resume goes out (telemetry silently skipped).
// Red when the resume is gated on handoffDir again.
test('SessionStart resume goes out when resolveLiveDir throws and no budget dir is set', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const home = fakeHome();
  const liveDir = path.join(fleet.dir, 'live-is-a-file');
  fs.writeFileSync(liveDir, 'not a directory\n'); // resolveLiveDir refuses a non-directory override
  const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: home, FLEET_BIN: fleet.bin,
    FLEET_ADDRESS: 'cookys/testhost/worker--claude', AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') };
  delete env.AUTOPILOT_CONTEXT_BUDGET_DIR;
  const out = require('./pm-resume.js').buildResumeBlock({ source: 'clear', session_id: 'sid3' }, { env });
  assert.ok(out.includes('<fleet-pm-resume'), `resume block missing: ${out.slice(0, 120)}`);
  // No injected runner: the PM resume goes through the real fakeFleet courier and lands in argv.log.
  assert.deepEqual(fleet.argv(), [resume, ['pm', 'resume', '--seat', 'worker--claude', '--role', 'member']]);
});

test('unresolved seat does not record session_read', (t) => {
  const fleet = fakeFleet();
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const dir = path.join(fleet.dir, 'state');
  fs.mkdirSync(dir);
  require('./pm-resume.js').buildResumeBlock({ source: 'clear', session_id: 'sid2' }, {
    env: { ...process.env, FLEET_ADDRESS: '', FLEET_BIN: path.join(fleet.dir, 'missing'), AUTOPILOT_CONTEXT_BUDGET_DIR: dir, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') },
  });
  // The records are shared by all event kinds now, so look for the one this path must not write.
  assert.deepEqual(rowsOf(fleet.dir).filter((r) => r.event === 'session_read'), []);
});

// Resolved-seat negatives (astra MUTE7 read-negative-control): the unresolved case above exits at
// `if (!seat)` before either recordRead() guard, so it cannot catch a removed guard. These put a
// resolved seat through the file-presence guard (`if (file) recordRead()` in the clear branch) and
// the store kind guard (`if (handoff.kind !== 'none') recordRead()`), asserting no session_read when
// the handoff read yields nothing. Removing either guard in pm-resume.js reddens one of these two.
// The positive control (`appends both events`) proves the same sites DO record when a handoff file
// / store entry exists.
function startNoStoreRead(fleet, extra = {}) {
  const env = { ...process.env, HOME: fakeHome(), FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude',
    AUTOPILOT_CONTEXT_BUDGET_DIR: path.join(fleet.dir, 'state'), AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'), ...extra };
  fs.mkdirSync(path.join(fleet.dir, 'state'), { recursive: true }); // seatControl telemetry lands here
  const prevClear = process.env.AUTOPILOT_CLEAR_LOG_DIR;
  process.env.AUTOPILOT_CLEAR_LOG_DIR = path.join(fleet.dir, 'clear-log');
  try { require('./pm-resume.js').buildResumeBlock({ source: 'clear', session_id: 'sid2' }, { env,
    runner: () => ({ status: 0, stdout: 'no tasks', stderr: '' }) }); }
  finally { if (prevClear === undefined) delete process.env.AUTOPILOT_CLEAR_LOG_DIR; else process.env.AUTOPILOT_CLEAR_LOG_DIR = prevClear; }
}

test('resolved seat with an empty handoff directory does not record session_read', (t) => {
  const fleet = fakeFleet();
  const home = fakeHome();
  t.after(() => { fs.rmSync(fleet.dir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });
  const dir = path.join(fleet.dir, 'state');
  // Store mode (readerMode default): an empty store root and an empty legacy dir make readHandoff
  // return kind 'none', so the store-branch kind guard must suppress the event.
  const legacyDir = path.join(fleet.dir, 'handoff-empty');
  fs.mkdirSync(legacyDir);
  startNoStoreRead(fleet, {
    AUTOPILOT_MODEL_HANDOFF_DIR: legacyDir,
    AUTOPILOT_HANDOFF_ROOT: path.join(fleet.dir, 'store-missing'),
  });
  assert.deepEqual(fleet.argv(), [resume]); // seatControl ran; the guard suppressed session_read
  // seatControl's resume_ok row exists; session_read must not.
  assert.deepEqual(rowsOf(fleet.dir).map((r) => r.event), ['resume_ok']);
});

test('resolved pm seat whose clear-branch handoff directory is empty does not record session_read', (t) => {
  const fleet = fakeFleet();
  const home = fakeHome();
  t.after(() => { fs.rmSync(fleet.dir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });
  const handoffDir = path.join(fleet.dir, 'handoff-empty-pm');
  fs.mkdirSync(handoffDir); // exists, but holds no .md: the file-presence guard must suppress the event
  // Legacy reader mode (store default would take the store branch instead) + an empty store root:
  // readHandoff returns kind 'none', so only the clear-branch file-presence guard is under test.
  // The clear branch resolves the dir via modelNotePath('x', { env }), which ignores the env argument
  // and reads process.env.AUTOPILOT_MODEL_HANDOFF_DIR — hence withModelHandoffDir().
  withModelHandoffDir(handoffDir, () => startNoStoreRead(fleet, {
    AUTOPILOT_HANDOFF_READER: 'legacy',
    AUTOPILOT_HANDOFF_ROOT: path.join(fleet.dir, 'store-missing'),
  }));
  assert.deepEqual(fleet.argv(), [resume]);
  assert.deepEqual(rowsOf(fleet.dir).map((r) => r.event), ['resume_ok']);
});

for (const action of ['clear', 'restart']) {
  test(action + ' appends the events without changing earlier data', (t) => {
    const fleet = fakeFleet();
    t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
    const dir = path.join(fleet.dir, 'state');
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(fleet.dir, 'clear-log'), { recursive: true });
    const file = path.join(fleet.dir, 'clear-log', 'handoff-clear.jsonl');
    fs.writeFileSync(file, '{}\n');
    fs.writeFileSync(path.join(fleet.dir, 'handoff.md'), 'handoff contents');
    call(fleet, { autoRestart: true, autoAction: action });
    start(fleet, { AUTOPILOT_MODEL_HANDOFF_DIR: fleet.dir });
    // The dispatch trip is pause + action + resume (the handoff-level finally, PM 缺陷 01M9W0JH0N);
    // the SessionStart resume is a second, idempotent lift by the new session.
    assert.deepEqual(fleet.argv().slice(0, 4).map(a => a[1]), ['pause', action, 'resume', 'resume']);
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.shift(), {});
    // seatControl telemetry: pause_ok, clear_sent, then the dispatch trip's resume_ok (sid1) and the
    // new session's resume_ok + session_read (sid2) interleave in trip order.
    assert.deepEqual(rows.map(({ ts, ...row }) => {
      assert.ok(Number.isFinite(Date.parse(ts)));
      return row;
    }), [
      { seat: 'worker--claude', event: 'pause_ok', session: 'sid1', rc: 0 },
      { seat: 'worker--claude', event: 'clear_sent', session: 'sid1' },
      { seat: 'worker--claude', event: 'resume_ok', session: 'sid1', rc: 0 },
      { seat: 'worker--claude', event: 'resume_ok', session: 'sid2', rc: 0 },
      { seat: 'worker--claude', event: 'session_read', session: 'sid2' },
    ]);
  });
}

// ── handoff-clear watchdog spawn contract (dispatch side) ──────────────────────────────────────────
// An accepted handoff-level clear spawns scripts/lib/handoff-clear-watchdog.js detached so a seat whose
// new session never starts (the 06:03 updater leak: pause_ok + clear_sent, then silence) is resumed
// after the deadline instead of holding until the pause cap. The spawn is injected here: no real child.
test('dispatch spawns the watchdog after an accepted handoff clear (injected spawnImpl)', () => {
  for (const autoAction of ['clear', 'restart']) {
    const fleet = fakeFleet();
    try {
      const calls = [];
      const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, on() {} }; };
      // call() pins the deadline env to '0' (no real child in the other tests); this test needs the
      // default, so pass a full env without the pin (extra.env replaces the helper's env).
      const env = { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude' };
      delete env.AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S;
      const r = call(fleet, { autoRestart: true, autoAction }, { spawnImpl, env });
      assert.equal(r.out.outcome, 'requested');
      assert.equal(calls.length, 1, `expected exactly one watchdog spawn for ${autoAction}, got ${calls.length}`);
      const { cmd, args, opts } = calls[0];
      assert.equal(cmd, process.execPath);
      assert.match(String(args[0]), /handoff-clear-watchdog\.js$/);
      assert.equal(args[1], path.join(fleet.dir, 'state')); // stateDir
      assert.equal(args[2], 'worker--claude'); // member address (normMember output)
      assert.ok(Number.isFinite(Date.parse(args[3])), `clear_sent ts must be an ISO timestamp: ${args[3]}`);
      assert.equal(args[4], '180'); // default deadline seconds
      assert.equal(opts.detached, true);
      assert.equal(opts.stdio, 'ignore'); // the hook's pipes are never inherited
      const rows = rowsWithTelemetry(fleet.dir);
      const events = rows.map((row) => row.event);
      assert.ok(events.includes('clear_sent'), `clear_sent missing: ${JSON.stringify(events)}`);
      assert.ok(!events.includes('watchdog_spawn_failed'), `unexpected spawn failure row: ${JSON.stringify(events)}`);
    } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
  }
});

test('AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S=0 disables the watchdog spawn', () => {
  const fleet = fakeFleet();
  try {
    const calls = [];
    const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, on() {} }; };
    const r = call(fleet, { autoRestart: true }, { spawnImpl });
    assert.equal(r.out.outcome, 'requested'); // the clear still goes out
    assert.equal(calls.length, 0, `watchdog must not spawn when the env var is 0, got ${calls.length}`);
    const events = rowsOf(fleet.dir).map((row) => row.event);
    assert.ok(events.includes('clear_sent'));
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

// CLEARWD3 finding blocking-lock-open: opening handoff-clear.lock as a FIFO without a reader blocks
// O_WRONLY forever (before the isFile() check could reject it), hanging dispatch past the bounded lock
// wait. With O_NONBLOCK the open fails at once (ENXIO) and withHandoffLock treats the FIFO as an
// unavailable lock: the section runs unlocked (fail-open), fast. Negative control: drop O_NONBLOCK
// from the open flags and this test hangs until the 10 s timeout kills it (red by timeout).
test('withHandoffLock: a FIFO at handoff-clear.lock is refused without blocking (O_NONBLOCK open)', (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  // mkfifo is a POSIX tool; skip the case (not fail) where the platform has none.
  const { spawnSync } = require('node:child_process');
  if (spawnSync('/bin/sh', ['-c', 'command -v mkfifo'], { encoding: 'utf8' }).status !== 0) return;
  const mk = spawnSync('/usr/bin/env', ['mkfifo', lockPath], { timeout: 2000 });
  if (mk.status !== 0) return; // FIFO not creatable here: nothing to test
  assert.ok(fs.statSync(lockPath).isFIFO(), 'fixture must be a FIFO');
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const started = Date.now();
  // The section still runs (fail-open: an unavailable lock never blocks delivery) and returns its value.
  const out = require('./seat-auto-restart.js').withHandoffLock(stateDir, () => 'ran-unlocked');
  assert.equal(out, 'ran-unlocked');
  // Fast: the bounded wait plus a hair — not a hang on the FIFO open.
  assert.ok(Date.now() - started < 2000, `FIFO open must not block (took ${Date.now() - started} ms)`);
});

// CLEARWD3 finding lock-contention-expiry (dispatch side): when a demonstrable holder owns
// handoff-clear.lock past the wait, the section must NOT run blind — the outcome is a retryable
// 'deferred' (reason 'lock-contention'), no pause/clear argv, and the retry flag in
// context-land-gate keeps the fire pending for the next Stop. Negative control: make
// withHandoffLock run the section unlocked on contention (the old behaviour) and this goes red —
// the blind pause/clear lands and the outcome is 'requested'.
test('dispatch: a contended handoff-clear.lock defers the trip instead of running it unlocked', (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  fs.writeFileSync(lockPath, ''); // the holder's `>>` would create it, but stat below needs it first
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const addr = 'cookys/testhost/worker--claude';
  const prev = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  try {
    // A real holder on its own clock: `exec` makes the flock process itself the
    // live lock owner, held far past any bounded wait. A shell holding an
    // inherited fd reads in /proc/locks as an already-exited helper, which the
    // isolation namespace does not show.
    const holder = require('child_process').spawn('/bin/sh', ['-c',
      `exec flock -n "${lockPath}" sleep 6`], { stdio: 'ignore' });
    t.after(() => { try { holder.kill('SIGKILL'); } catch { /* already gone */ } });
    // Wait until the holder's flock shows in /proc/locks (by the lock file's inode): the probe
    // would be indistinguishable from a missing holder otherwise. /proc/locks is Linux-only; on
    // other platforms the holder simply sleeps and the dispatch still meets contention (the
    // assertions hold either way — the wait below only accelerates the common case).
    const inode = String(fs.statSync(lockPath).ino !== undefined ? fs.statSync(lockPath).ino : '');
    let locked = false;
    if (fs.existsSync('/proc/locks')) {
      const until = Date.now() + 5000;
      while (Date.now() < until && !locked) {
        // Re-read every pass: the holder may not have flock'ed yet, so a
        // capture taken before the loop would spin on stale content.
        locked = fs.readFileSync('/proc/locks', 'utf8').includes(`:${inode} `);
        if (!locked) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    } else {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); // no /proc/locks: give the holder a moment
      locked = true;
    }
    assert.ok(locked, 'lock holder never took the lock');
    // The dispatch trip runs NOW: withHandoffLock polls the held lock for LOCK_WAIT_MS (5 s), then
    // reports contention — the section must not have run.
    const state = {};
    const out = require('./seat-auto-restart.js').requestAfterHandoff({
      tier: 't2', sid: 'sid1', state, stateDir, config: { autoRestart: true },
      env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: addr, AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') },
    });
    assert.equal(out.outcome, 'deferred');
    assert.equal(out.deferred, true);
    assert.equal(out.reason, 'lock-contention');
    // Nothing was sent: no pause, no clear, no blind resume — the trip waits for the next Stop.
    assert.deepEqual(fleet.argv(), []);
    const rows = rowsOf(fleet.dir);
    assert.ok(!rows.some((row) => row.event === 'pause_ok' || row.event === 'clear_sent'), `no section rows may land: ${JSON.stringify(rows.map((x) => x.event))}`);
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
  }
});

// Review scenario (supersession-race, dispatch side): the whole handoff trip — pause (pause_ok) -> courier
// clear -> clear_sent + spawn decision — must travel inside ONE handoff-clear.lock critical section, so an
// older watchdog taking the lock never observes a half-written cycle (pause_ok without clear_sent, or the
// spawn decided before clear_sent lands). The lock file's existence after the trip proves the section ran
// under it; the argv order and the telemetry rows prove nothing else moved.
test('dispatch: the handoff trip (pause_ok -> clear -> clear_sent) runs inside one handoff-clear.lock section', () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const r = call(fleet, { autoRestart: true });
    assert.equal(r.out.outcome, 'requested');
    // The lock file exists in the state dir: the section travelled under handoff-clear.lock.
    assert.ok(fs.existsSync(path.join(stateDir, 'handoff-clear.lock')), 'handoff-clear.lock must exist after the trip');
    // Sequential use of the same lock still works (not leaked / not stuck).
    const { withHandoffLock } = require('./seat-auto-restart.js');
    assert.equal(withHandoffLock(stateDir, () => 'held'), 'held');
    // The trip contract itself: pause, clear, then the handoff-level finally resume; pause_ok precedes
    // clear_sent, and clear_sent precedes the same-trip resume_ok (the finally runs after the section body).
    assert.deepEqual(fleet.argv().map((a) => a[1]), ['pause', 'clear', 'resume']);
    const events = rowsWithTelemetry(fleet.dir).map((row) => row.event);
    assert.deepEqual(events.slice(0, 3), ['pause_ok', 'clear_sent', 'resume_ok'], `pause_ok -> clear_sent -> resume_ok: ${JSON.stringify(events)}`);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watchdogSpawnSeconds: the env override resolves the deadline (45 -> 45, unset/invalid -> 180)', () => {
  assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '45' }), 45);
  assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '3600' }), 3600); // upper bound is valid
  assert.equal(watchdogSpawnSeconds({}), 180); // unset: the default
  assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '' }), 180);
  assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: 'abc' }), 180);
  assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '-5' }), 180);
});

// Review scenario 4 (watchdog-timer-overflow): 2147484 s * 1000 exceeds setTimeout's 32-bit ms
// ceiling (~24.9 days), so a spawn with it would never fire — the pause leaks to its cap anyway.
// The env value must be a /^\d+$/ string: 0 is the explicit off switch, 1..3600 is used as-is, and
// EVERYTHING else (exponent forms like "1e-400" — Number() says finite-but-zero — fractions, signs,
// spaces, out-of-range) falls back to the default 180 with exactly one watchdog_timeout_invalid row.
// Negative controls: without the digit gate "1e-400" parses to 0 and silently disables the watchdog;
// without the range check 2147484 resolves as-is and the row is missing.
test('watchdogSpawnSeconds: only /^\\d+$/ in 0..3600 is honoured; everything else -> default 180 + one watchdog_timeout_invalid row', () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '2147484', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    // Fractional seconds are not a valid deadline either: default + row.
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '45.5', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    // Negative controls for the digit gate: "1e-400" parses finite (0) under Number() and would
    // silently disable the watchdog; "-5" and "45.5" carry signs/fractions. All must fall back.
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '1e-400', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    const got = rowsWithTelemetry(fleet.dir);
    const bad = got.filter((row) => row.event === 'watchdog_timeout_invalid');
    assert.equal(bad.length, 3, `expected exactly three invalid rows, got ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(String(bad[0].rc).includes('2147484'), `rc must carry the rejected value: ${JSON.stringify(bad[0])}`);
    assert.ok(String(bad[1].rc).includes('45.5'), `rc must carry the rejected value: ${JSON.stringify(bad[1])}`);
    assert.ok(String(bad[2].rc).includes('1e-400'), `rc must carry the rejected value: ${JSON.stringify(bad[2])}`);
    // No legacy event name survives: every rejection is watchdog_timeout_invalid.
    assert.equal(got.filter((row) => row.event === 'watchdog_timeout_out_of_range').length, 0);
    // A valid override in range resolves without telemetry.
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '30' }, stateDir, 'worker--claude'), 30);
    // 0 stays the explicit off switch: no spawn decision to log.
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' }, stateDir, 'worker--claude'), 0);
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '3600' }, stateDir, 'worker--claude'), 3600); // upper bound still valid
    assert.equal(rowsOf(fleet.dir).filter((row) => row.event === 'watchdog_timeout_invalid').length, 3);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('a throwing spawnImpl only records watchdog_spawn_failed and never changes the return', () => {
  const fleet = fakeFleet();
  try {
    const spawnImpl = () => { throw new Error('ENOENT no such file'); };
    const env = { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),FLEET_ADDRESS: 'cookys/testhost/worker--claude' };
    delete env.AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S;
    const r = call(fleet, { autoRestart: true }, { spawnImpl, env });
    assert.equal(r.out.outcome, 'requested'); // the clear was accepted; the spawn failure changes nothing
    const rows = rowsWithTelemetry(fleet.dir);
    const row = rows.find((x) => x.event === 'watchdog_spawn_failed');
    assert.ok(row, `watchdog_spawn_failed row missing: ${JSON.stringify(rows.map((x) => x.event))}`);
    assert.equal(row.seat, 'worker--claude');
    assert.ok(String(row.rc || '').includes('ENOENT'), `rc should carry the error: ${JSON.stringify(row)}`);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

// CLEARWD3 finding watchdog-whitespace: the override is validated BEFORE any trim — a value padded
// with leading/trailing whitespace (" 45 ", "45\n", "\t45") is INVALID (one watchdog_timeout_invalid
// row, default 180), never silently honoured. Negative control: re-introduce the old
// String(raw).trim() before the /^\d+$/ gate and the padded " 45" resolves as 45 and this goes red.
test('watchdogSpawnSeconds: a whitespace-padded override is invalid — default 180 + one watchdog_timeout_invalid row, no trim', () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: ' 45', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '45 ', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '\t45\n', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    // Whitespace-only is whitespace-padded-invalid too: default 180 + row (only truly empty/unset
    // skips the row — "a value with surrounding whitespace is invalid, use the default").
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '   ', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 180);
    const bad = rowsOf(fleet.dir).filter((row) => row.event === 'watchdog_timeout_invalid');
    assert.equal(bad.length, 4, `expected exactly four invalid rows, got ${JSON.stringify(rowsOf(fleet.dir).map((x) => x.event))}`);
    assert.ok(String(bad[0].rc).includes(' 45'), `rc must carry the rejected value: ${JSON.stringify(bad[0])}`);
    assert.ok(String(bad[1].rc).includes('45 '), `rc must carry the rejected value: ${JSON.stringify(bad[1])}`);
    assert.ok(bad[2].rc.startsWith('\t45\n'), `rc must carry the rejected value: ${JSON.stringify(bad[2])}`); // real tab/newline, shown escaped in JSON
    // A clean unpadded value still resolves as-is (the gate is digits-only, not whitespace-phobia).
    assert.equal(watchdogSpawnSeconds({ AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '45', AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') }, stateDir, 'worker--claude'), 45);
    assert.equal(rowsOf(fleet.dir).filter((row) => row.event === 'watchdog_timeout_invalid').length, 4);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('a boundary-tier clear never spawns the watchdog and never resumes (no pause is taken at that tier)', () => {
  const fleet = fakeFleet();
  const addr = 'cookys/testhost/worker--claude';
  const prev = process.env.FLEET_ADDRESS; process.env.FLEET_ADDRESS = addr;
  try {
    const calls = [];
    const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, on() {} }; };
    const stateDir = path.join(fleet.dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const state = {};
    const { requestAtBoundary } = require('./seat-auto-restart.js');
    requestAtBoundary({ sid: 's', state, stateDir, contextTokens: 150000, config: { autoRestart: true, autoRestartInclude: ['worker--claude'] }, env: { ...process.env, FLEET_BIN: fleet.bin,  AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log'),AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S: '0' }, spawnImpl });
    assert.equal(state.autoRestart.outcome, 'requested');
    assert.equal(calls.length, 0, `boundary tier must not spawn the watchdog, got ${calls.length}`);
    // The boundary tier pauses nothing, so the finally resumes nothing: exactly one courier call.
    assert.deepEqual(fleet.argv().map((a) => a[1]), ['clear']);
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('logDecision writes to AUTOPILOT_CLEAR_LOG_DIR, not the state dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-log-'));
  try {
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const env = { ...process.env, AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'clear-log') };
    require('./seat-auto-restart.js').logDecision(stateDir, 'sid-log', 'skipped', 'not-landed', env);
    assert.equal(fs.existsSync(path.join(stateDir, 'auto-restart.log')), false);
    assert.match(fs.readFileSync(path.join(dir, 'clear-log', 'auto-restart.log'), 'utf8'), /sid-log skipped: not-landed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a pre-existing auto-restart.log in the state dir is moved to the clear-log dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-log-move-'));
  try {
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'auto-restart.log'), 'old-line\n');
    const env = { ...process.env, AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'clear-log') };
    require('./seat-auto-restart.js').logDecision(stateDir, 'sid-move', 'skipped', 'not-landed', env);
    assert.equal(fs.existsSync(path.join(stateDir, 'auto-restart.log')), false);
    const log = fs.readFileSync(path.join(dir, 'clear-log', 'auto-restart.log'), 'utf8');
    assert.match(log, /old-line/);
    assert.match(log, /sid-move skipped: not-landed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('moveOldLog keeps the old record when the new place cannot be written', (t) => {
  const { moveOldLog, clearLogFile } = require('./seat-auto-restart.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state'); fs.mkdirSync(stateDir);
  const old = path.join(stateDir, 'auto-restart.log');
  fs.writeFileSync(old, 'row\n');
  fs.writeFileSync(path.join(dir, 'blocked'), ''); // a file where the directory should go
  moveOldLog(stateDir, 'auto-restart.log', { AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'blocked') });
  assert.equal(fs.readFileSync(old, 'utf8'), 'row\n');
  const env = { AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'clear-log') };
  moveOldLog(stateDir, 'auto-restart.log', env);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.readFileSync(clearLogFile('auto-restart.log', env), 'utf8'), 'row\n');
});

test('moveOldLog puts the claimed record back when an older process recreated the old file and the append fails', (t) => {
  const { moveOldLog } = require('./seat-auto-restart.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'old-log-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state'); fs.mkdirSync(stateDir);
  const old = path.join(stateDir, 'auto-restart.log');
  fs.writeFileSync(old, 'first\n');
  fs.writeFileSync(path.join(dir, 'blocked'), '');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => { rename(from, to); if (from === old) fs.writeFileSync(old, 'late\n'); };
  try { moveOldLog(stateDir, 'auto-restart.log', { AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'blocked') }); } finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(old, 'utf8').split('\n').filter(Boolean).sort(), ['first', 'late']);
  assert.deepEqual(fs.readdirSync(stateDir), ['auto-restart.log']);
});

test('hasRunningBackgroundWork: a running background task defers the clear; a completed one does not', () => {
  const { hasRunningBackgroundWork } = require('./seat-auto-restart.js');
  assert.equal(hasRunningBackgroundWork({ background_tasks: [{ id: 'bg-1', type: 'shell', status: 'running' }] }, null, {}), 1);
  assert.equal(hasRunningBackgroundWork({ background_tasks: [{ id: 'bg-1', type: 'shell', status: 'completed' }] }, null, {}), 0);
  assert.equal(hasRunningBackgroundWork({}, null, {}), 0);
});

test('clear_with_background_include: the boundary clear (no handoff) and restart still hold shells and subagents', () => {
  const { requestAtBoundary, clearsPastBackground } = require('./seat-auto-restart.js');
  const on = { autoRestart: true, autoRestartInclude: ['worker--claude'], clearWithBackgroundInclude: ['worker--claude'] };
  const fleet = fakeFleet();
  const prev = process.env.FLEET_ADDRESS;
  try {
    for (const row of RUNNING) {
      assert.equal(call(fleet, { ...on, autoAction: 'restart' }, { payload: { background_tasks: [row] } }).out.outcome, 'deferred', row.type);
      process.env.FLEET_ADDRESS = 'cookys/testhost/worker--claude';
      const out = requestAtBoundary({ sid: 'sid1', state: {}, stateDir: path.join(fleet.dir, 'state'), contextTokens: 150000, payload: { background_tasks: [row] }, config: on, env: { ...process.env, FLEET_BIN: fleet.bin, AUTOPILOT_CLEAR_LOG_DIR: path.join(fleet.dir, 'clear-log') } });
      assert.equal(out.outcome, 'deferred', row.type);
    }
    assert.deepEqual(fleet.argv(), []);
    assert.equal(clearsPastBackground(on, 'cookys/testhost/worker--claude'), true);
    for (const cfg of [{ ...on, clearWithBackgroundInclude: [] }, { ...on, autoRestart: false }, { ...on, machineHandoff: true }]) {
      assert.equal(clearsPastBackground(cfg, 'cookys/testhost/worker--claude'), false);
    }
  } finally {
    if (prev === undefined) delete process.env.FLEET_ADDRESS; else process.env.FLEET_ADDRESS = prev;
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});
