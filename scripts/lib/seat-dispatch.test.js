'use strict';

// Seat dispatch rules. Sandbox HOME only. Pressure comes from a temp directory,
// never from the machine's /proc/pressure. No fleet binary is invoked.
// Run on the build host: node --test scripts/lib/seat-dispatch.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const sd = require('./seat-dispatch');

function pressureDir(cpuLine, memLine) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-dispatch-psi-'));
  fs.writeFileSync(path.join(dir, 'cpu'), cpuLine);
  fs.writeFileSync(path.join(dir, 'memory'), memLine);
  return dir;
}

function psi(avg) {
  return `some avg10=0.00 avg60=${avg} avg300=0.00 total=1\n`;
}

test('slots_cap8_p0_exempt: eight non-P0 running, the ninth P0 is allowed', () => {
  const d = sd.slotDecision({ enabled: true, S: 20, P: 20, L: 8, runningNonP0: 8, priority: 'P0' });
  assert.equal(d.allow, true);
  assert.equal(d.reason, 'p0_exempt');
  assert.equal(d.cap, 8);
});

test('slots_cap8_p0_exempt: eight non-P0 running, the ninth non-P0 is refused', () => {
  const d = sd.slotDecision({ enabled: true, S: 20, P: 20, L: 8, runningNonP0: 8, priority: 'normal' });
  assert.equal(d.allow, false);
  assert.equal(d.reason, 'cap');
  assert.equal(d.cap, 8);
});

test('slots_cap8_p0_exempt: off switch keeps the current allow', () => {
  const d = sd.slotDecision({ enabled: false, S: 20, P: 20, L: 8, runningNonP0: 8, priority: 'normal' });
  assert.equal(d.applied, false);
  assert.equal(d.allow, true);
});

test('handoff_180_250: 180k freezes a new non-P0 and still admits P0', () => {
  const frozen = sd.contextGate({ enabled: true, tokens: 180000, priority: 'normal', dirty: false, inflight: [] });
  assert.equal(frozen.action, 'finish_only');
  assert.equal(frozen.admit, false);
  const p0 = sd.contextGate({ enabled: true, tokens: 180000, priority: 'P0', dirty: false, inflight: [] });
  assert.equal(p0.admit, true);
  const below = sd.contextGate({ enabled: true, tokens: 179999, priority: 'normal', dirty: false, inflight: [] });
  assert.equal(below.action, 'admit');
});

test('p0_blocked_at_handoff: 250k admits P0 before the handoff line is ready', () => {
  const inflight = [{ task_id: 'T1' }];
  const dirty = sd.contextGate({ enabled: true, tokens: 250000, priority: 'P0', dirty: true, inflight });
  assert.equal(dirty.action, 'p0_take');
  assert.equal(dirty.admit, true);
  const missing = sd.contextGate({ enabled: true, tokens: 250000, priority: 'P0', dirty: false, inflight });
  assert.equal(missing.admit, true);
  const held = sd.contextGate({ enabled: true, tokens: 250000, priority: 'normal', dirty: true, inflight });
  assert.equal(held.action, 'wait_line');
  assert.equal(held.admit, false);
});

test('handoff_180_250: 250k waits for the handoff line, then resumes by task id', () => {
  const inflight = [{ task_id: 'T1', worktree: 'wt', progress: 'half' }];
  const dirty = sd.contextGate({ enabled: true, tokens: 250000, priority: 'normal', dirty: true, inflight });
  assert.equal(dirty.action, 'wait_line');
  assert.equal(dirty.admit, false);
  const missing = sd.contextGate({
    enabled: true, tokens: 250000, priority: 'normal', dirty: false, inflight: [{ task_id: 'T1' }],
  });
  assert.equal(missing.action, 'wait_line');
  const ready = sd.contextGate({ enabled: true, tokens: 250000, priority: 'normal', dirty: false, inflight });
  assert.equal(ready.action, 'resume');
  assert.deepEqual(ready.resumeTaskIds, ['T1']);
  assert.equal(ready.interruptHealthy, false);
  const p0 = sd.contextGate({ enabled: true, tokens: 250000, priority: 'P0', dirty: false, inflight });
  assert.equal(p0.action, 'p0_take');
  assert.equal(p0.admit, true);
});

test('lease_reclaim: heartbeat is due at 5 min and reclaim at 15 min', () => {
  const five = sd.leaseTiming(5 * 60 * 1000, true);
  assert.equal(five.heartbeatDue, true);
  assert.equal(five.reclaim, false);
  assert.equal(five.dueMs, 15 * 60 * 1000);
  const fifteen = sd.leaseTiming(15 * 60 * 1000, true);
  assert.equal(fifteen.reclaim, true);
  const early = sd.leaseTiming(5 * 60 * 1000 - 1, true);
  assert.equal(early.heartbeatDue, false);
});

test('lease_reclaim: 14 min without a heartbeat does not reclaim', () => {
  const fourteen = sd.leaseTiming(14 * 60 * 1000, true);
  assert.equal(fourteen.reclaim, false);
  assert.equal(fourteen.heartbeatDue, true);
});

test('lease_reclaim: off switch does not reclaim at 15 min', () => {
  const off = sd.leaseTiming(15 * 60 * 1000, false);
  assert.equal(off.reclaim, false);
  assert.equal(off.heartbeatDue, false);
  assert.equal(off.dueMs, 20 * 60 * 1000);
});

test('clock_rotation_off: four hours records and does not rotate', () => {
  const hit = sd.clockRotation({ enabled: true, ageMs: 4 * 60 * 60 * 1000, taskCount: 1 });
  assert.equal(hit.rotate, false);
  assert.equal(hit.reading.reason, 'age');
});

test('clock_rotation_off: forty tasks record and do not rotate', () => {
  const hit = sd.clockRotation({ enabled: true, ageMs: 1000, taskCount: 40 });
  assert.equal(hit.rotate, false);
  assert.equal(hit.reading.reason, 'tasks');
});

test('clock_rotation_off: under both thresholds nothing is recorded and nothing rotates', () => {
  const quiet = sd.clockRotation({ enabled: true, ageMs: 4 * 60 * 60 * 1000 - 1, taskCount: 39 });
  assert.equal(quiet.rotate, false);
  assert.equal(quiet.reading, null);
});

test('psi_low: both some avg60 at most 20 yields L 8', () => {
  const dir = pressureDir(psi('20.00'), psi('19.00'));
  const band = sd.bandFromDir(dir, 'linux');
  assert.equal(band, 'low');
  assert.equal(sd.loadLimit({ band, runningNonP0: 3, shrinkMinutes: 0 }).L, 8);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('psi_mid: either some avg60 in (20, 40] holds the running count', () => {
  const dir = pressureDir(psi('21.00'), psi('10.00'));
  const band = sd.bandFromDir(dir, 'linux');
  assert.equal(band, 'mid');
  const lim = sd.loadLimit({ band, runningNonP0: 3, shrinkMinutes: 5 });
  assert.equal(lim.L, 3);
  assert.equal(lim.stopAgentId, null);
  const edgeDir = pressureDir(psi('40.00'), psi('0.00'));
  assert.equal(sd.bandFromDir(edgeDir, 'linux'), 'mid');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(edgeDir, { recursive: true, force: true });
});

test('psi_high: either some avg60 above 40 shrinks one per minute and stops the latest non-P0', () => {
  const dir = pressureDir(psi('40.01'), psi('0.00'));
  const band = sd.bandFromDir(dir, 'linux');
  assert.equal(band, 'high');
  const running = [
    { id: 'early', priority: 'normal', startedMs: 1 },
    { id: 'p0', priority: 'P0', startedMs: 9 },
    { id: 'late', priority: 'normal', startedMs: 5 },
  ];
  const lim = sd.loadLimit({ band, runningNonP0: 4, shrinkMinutes: 1, running });
  assert.equal(lim.L, 3);
  assert.equal(lim.stopAgentId, 'late');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('windows pressure: injected probe feeds the existing bands; failure fails open low', () => {
  const ok = sd.measureWin32({
    command: '',
    spawnImpl: () => ({ status: 0, stdout: '96 50\n' }),
  });
  assert.equal(ok.band, 'high');
  assert.equal(ok.warning, null);
  const mid = sd.measureWin32({
    command: '',
    spawnImpl: () => ({ status: 0, stdout: '81 40\n' }),
  });
  assert.equal(mid.band, 'mid');
  const low = sd.hostBand({
    env: { AUTOPILOT_SEAT_DISPATCH_PLATFORM: 'win32', AUTOPILOT_SEAT_DISPATCH_WIN_PROBE: 'probe' },
    platform: 'linux',
    spawnImpl: () => ({ status: 0, stdout: '10 50\n' }),
  });
  assert.equal(low.band, 'low');
  const failed = sd.measureWin32({
    command: '',
    spawnImpl: () => { throw new Error('timeout'); },
  });
  assert.equal(failed.band, 'low');
  assert.match(failed.warning, /fail-open low/);
  const bad = sd.measureWin32({
    command: '',
    spawnImpl: () => ({ status: 1, stdout: '' }),
  });
  assert.equal(bad.band, 'low');
  assert.ok(bad.warning);
});

test('silent lease: unrelated calls at 6, 12 and 18 min leave A reclaimable at 15', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-dispatch-hb-'));
  const t0 = 1700000000000;
  sd.writeHeartbeat(dir, 'A', t0);
  for (const min of [6, 12, 18]) {
    const now = t0 + min * 60 * 1000;
    assert.deepEqual(sd.catchUpHeartbeats(dir, now), []);
    assert.deepEqual(sd.catchUpHeartbeats(dir, now, { agentId: 'B', kind: 'PostToolUse' }), []);
    assert.deepEqual(sd.catchUpHeartbeats(dir, now, { agentId: 'A', kind: 'Stop' }), []);
  }
  assert.equal(sd.readHeartbeat(dir, 'A'), t0);
  assert.equal(sd.reclaimDue(t0, null, t0 + 15 * 60 * 1000), true);
  const own = sd.catchUpHeartbeats(dir, t0 + 6 * 60 * 1000, { agentId: 'A', kind: 'PreToolUse' });
  assert.deepEqual(own, ['A']);
  assert.equal(sd.readHeartbeat(dir, 'A'), t0 + 6 * 60 * 1000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('psi windows: CPU and available memory map onto the same three bands', () => {
  assert.equal(sd.bandFromReadings({ platform: 'win32', cpuAvg60: 80, memAvailPct: 15 }), 'low');
  assert.equal(sd.bandFromReadings({ platform: 'win32', cpuAvg60: 80.01, memAvailPct: 50 }), 'mid');
  assert.equal(sd.bandFromReadings({ platform: 'win32', cpuAvg60: 10, memAvailPct: 14.9 }), 'mid');
  assert.equal(sd.bandFromReadings({ platform: 'win32', cpuAvg60: 95.01, memAvailPct: 50 }), 'high');
  assert.equal(sd.bandFromReadings({ platform: 'win32', cpuAvg60: 10, memAvailPct: 4.9 }), 'high');
});
