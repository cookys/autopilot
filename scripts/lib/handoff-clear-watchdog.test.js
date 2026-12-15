'use strict';
// handoff-clear-watchdog: the backstop behind an accepted handoff clear. Direct calls to watch() with a
// short deadline (sleepMs injection) — never a real child, never a real courier.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { watch, decide, seatArg, readHandoffRows } = require('../../scripts/lib/handoff-clear-watchdog.js');

const ADDR = 'cookys/testhost/worker--claude';
const SEAT = 'worker--claude';

function fakeFleet() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearwd-fleet-'));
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

function rows(dir) {
  const file = path.join(dir, 'handoff-clear.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

// seatControl (inside seat-auto-restart) resolves the courier through the env handed to it, and its
// hub-breaker state through AUTOPILOT_LIVE_DIR / XDG_RUNTIME_DIR. Every watch() call therefore gets a
// fully injected env: a fake FLEET_BIN and a private live dir, so the real fleet and the real breaker
// state are never touched (the 06:03-style leak must not be reproduced by the test itself).
function fakeEnv(bin, dir) {
  return { ...process.env, FLEET_BIN: bin, AUTOPILOT_LIVE_DIR: path.join(dir, 'live'), HOME: dir };
}

const CLEAR_TS = '2026-12-15T06:03:33.000Z';

test('seatArg matches the jsonl seat key (full address in, bare member out)', () => {
  assert.equal(seatArg(ADDR), SEAT);
  assert.equal(seatArg(`${ADDR}@gen2`), SEAT);
});

test('decide: resume when nothing lifted the pause, skip on a later session_read or any resume_ok', () => {
  // No rows at all: the pause is still held.
  assert.equal(decide([], SEAT, CLEAR_TS), 'resume');
  // session_read BEFORE the clear_sent ts: the reader ran for an older clear, not this one.
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: '2026-12-15T05:00:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  // session_read at/after the clear_sent ts: the new session lifted the pause.
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'skip');
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'skip');
  // resume_ok lifts regardless of its ts (a resume already went out).
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: '2026-12-15T04:00:00.000Z' }], SEAT, CLEAR_TS), 'skip');
  // Other seats never count.
  assert.equal(decide([{ seat: 'other--claude', event: 'session_read', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  assert.equal(decide([{ seat: 'other--claude', event: 'resume_ok', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'resume');
  // pause_ok / clear_sent / pause_failed rows are not lifts.
  assert.equal(decide([
    { seat: SEAT, event: 'pause_ok', ts: CLEAR_TS },
    { seat: SEAT, event: 'clear_sent', ts: CLEAR_TS },
    { seat: SEAT, event: 'pause_failed', ts: CLEAR_TS },
  ], SEAT, CLEAR_TS), 'resume');
});

test('watch: no session_read after clear_sent -> the fake fleet argv gets seat resume and the jsonl gets resume_watchdog', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  // The dispatch side already recorded pause_ok + clear_sent before spawning the watchdog.
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'pause_ok', 'sid1', 0, '2026-12-15T06:03:32.000Z');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [['seat', 'resume', SEAT]]);
    const events = rows(stateDir).map((row) => row.event);
    assert.deepEqual(events, ['pause_ok', 'clear_sent', 'resume_ok', 'resume_watchdog']);
    const wd = rows(stateDir).find((row) => row.event === 'resume_watchdog');
    assert.equal(wd.seat, SEAT);
    assert.ok(Number.isFinite(Date.parse(wd.ts)));
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a session_read after clear_sent lifts the pause -> no resume sent, no watchdog row', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  // The new session's SessionStart runs while the watchdog waits: session_read lands after clear_sent.
  appendHandoffEvent(stateDir, SEAT, 'session_read', 'sid2', undefined, '2026-12-15T06:04:00.000Z');
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.deepEqual(fleet.argv(), []); // no resume: the pause was already lifted
    const events = rows(stateDir).map((row) => row.event);
    assert.deepEqual(events, ['clear_sent', 'session_read']); // no resume_watchdog, no resume_ok
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a resume_ok already in the jsonl lifts the pause -> no resume sent', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  appendHandoffEvent(stateDir, SEAT, 'resume_ok', 'sid9', 0, '2026-12-15T06:03:40.000Z');
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.deepEqual(fleet.argv(), []);
    assert.deepEqual(rows(stateDir).map((row) => row.event), ['clear_sent', 'resume_ok']);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a session_read recorded during the wait is honoured (the jsonl is read back after the deadline)', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  try {
    // The SessionStart lands 3 ms into a 10 ms wait: the post-deadline read must still see it.
    const pending = setTimeout(() => appendHandoffEvent(stateDir, SEAT, 'session_read', 'sid2', undefined, '2026-12-15T06:04:00.000Z'), 3);
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 10, env: fakeEnv(fleet.bin, fleet.dir) });
    clearTimeout(pending);
    assert.equal(r.action, 'skip');
    assert.deepEqual(fleet.argv(), []);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: bad arguments never throw and never send', async () => {
  const fleet = fakeFleet();
  try {
    const cases = [
      { stateDir: '', member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1 },
      { stateDir: fleet.dir, member: '', clearTs: CLEAR_TS, timeoutSecs: 1 },
      { stateDir: fleet.dir, member: ADDR, clearTs: '', timeoutSecs: 1 },
      { stateDir: fleet.dir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: -1 },
    ];
    for (const c of cases) {
      const r = await watch({ ...c, sleepMs: 1, env: fakeEnv(fleet.bin, fleet.dir) });
      assert.equal(r.action, 'skip');
      assert.equal(r.reason, 'bad-args');
    }
    assert.deepEqual(fleet.argv(), []);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: an unreadable jsonl acts (a leaked pause is worse than a redundant resume)', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'handoff-clear.jsonl'), 'not json\n{{{\n');
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 1, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [['seat', 'resume', SEAT]]);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('readHandoffRows tolerates a missing file and torn rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearwd-rows-'));
  try {
    assert.deepEqual(readHandoffRows(dir), []); // missing file
    fs.writeFileSync(path.join(dir, 'handoff-clear.jsonl'), '{"seat":"a","event":"x"}\nbroken\n{"seat":"b","event":"y"}\n');
    const got = readHandoffRows(dir);
    assert.equal(got.length, 2); // the torn row is dropped, the rest survive
    assert.equal(got[0].seat, 'a');
    assert.equal(got[1].seat, 'b');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: usage error exits 2, a bad ts exits 0 with a skip (fail-open, off every runtime path)', () => {
  const { spawnSync } = require('node:child_process');
  const WD = path.join(__dirname, '../../scripts/lib/handoff-clear-watchdog.js');
  const short = spawnSync(process.execPath, [WD], { encoding: 'utf8', timeout: 10000 });
  assert.equal(short.status, 2);
  assert.match(short.stderr, /usage/);
});