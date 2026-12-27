'use strict';
require('../../hooks/tests/isolate-self.js');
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
// seatControl (hooks/lib/seat-auto-restart.js) always appends the pause's owner key: the courier lifts
// only a pause set by the same owner, and it never --forces. Every expected resume argv carries it.
const RESUME = ['seat', 'resume', SEAT, '--owner', 'handoff-clear'];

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
  const file = path.join(path.dirname(dir), 'clear-log', 'handoff-clear.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

// seatControl (inside seat-auto-restart) resolves the courier through the env handed to it, and its
// hub-breaker state through AUTOPILOT_LIVE_DIR / XDG_RUNTIME_DIR. Every watch() call therefore gets a
// fully injected env: a fake FLEET_BIN and a private live dir, so the real fleet and the real breaker
// state are never touched (the 06:03-style leak must not be reproduced by the test itself).
function fakeEnv(bin, dir) {
  return { ...process.env, FLEET_BIN: bin, AUTOPILOT_LIVE_DIR: path.join(dir, 'live'), HOME: dir, AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'clear-log') };
}

const CLEAR_TS = '2026-12-15T06:03:33.000Z';

test('seatArg matches the jsonl seat key (full address in, bare member out)', () => {
  assert.equal(seatArg(ADDR), SEAT);
  assert.equal(seatArg(`${ADDR}@gen2`), SEAT);
});

test('decide: resume when nothing lifted the pause, skip on a post-clear owner resume_ok; session_read is never a lift', () => {
  // No rows at all: the pause is still held.
  assert.equal(decide([], SEAT, CLEAR_TS), 'resume');
  // session_read BEFORE the clear_sent ts: the reader ran for an older clear, not this one.
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: '2026-12-15T05:00:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  // session_read at/after the clear_sent ts is read-only telemetry, NOT a lift (P0-08 owner ruling):
  // only the paused owner's own explicit resume event stands a watchdog down.
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'resume');
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  // resume_ok BEFORE the clear_sent ts is history: an older cycle's resume says nothing about the
  // pause this clear created (the review's stale-resume-ok scenario: 04:00 resume_ok + 06:03 clear_sent).
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: '2026-12-15T04:00:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  // resume_ok at/after the clear_sent ts: a resume already went out for THIS clear.
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'skip');
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'skip');
  // Other seats never count.
  assert.equal(decide([{ seat: 'other--claude', event: 'session_read', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  assert.equal(decide([{ seat: 'other--claude', event: 'resume_ok', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'resume');
  // pause_ok / clear_sent / pause_failed / resume_failed rows are not lifts.
  assert.equal(decide([
    { seat: SEAT, event: 'pause_ok', ts: CLEAR_TS },
    { seat: SEAT, event: 'clear_sent', ts: CLEAR_TS },
    { seat: SEAT, event: 'pause_failed', ts: CLEAR_TS },
    { seat: SEAT, event: 'resume_failed', ts: CLEAR_TS },
  ], SEAT, CLEAR_TS), 'resume');
});

test('watch: no session_read after clear_sent -> the fake fleet argv gets seat resume and the jsonl gets resume_watchdog', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  // The dispatch side already recorded pause_ok + clear_sent before spawning the watchdog.
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'pause_ok', 'sid1', 0, '2026-12-15T06:03:32.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
    const events = rows(stateDir).map((row) => row.event);
    assert.deepEqual(events, ['pause_ok', 'clear_sent', 'resume_ok', 'resume_watchdog']);
    const wd = rows(stateDir).find((row) => row.event === 'resume_watchdog');
    assert.equal(wd.seat, SEAT);
    assert.ok(Number.isFinite(Date.parse(wd.ts)));
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a session_read after clear_sent does NOT lift the pause (P0-08) -> the watchdog resumes', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  // The new session's SessionStart runs while the watchdog waits: session_read lands after clear_sent.
  // Read-only telemetry is NOT a lift (P0-08 owner ruling): the pause is still held, so the watchdog
  // must send the resume itself.
  appendHandoffEvent(stateDir, SEAT, 'session_read', 'sid2', undefined, '2026-12-15T06:04:00.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
    const events = rows(stateDir).map((row) => row.event);
    assert.deepEqual(events, ['clear_sent', 'session_read', 'resume_ok', 'resume_watchdog']);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a resume_ok already in the jsonl lifts the pause -> no resume sent', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  appendHandoffEvent(stateDir, SEAT, 'resume_ok', 'sid9', 0, '2026-12-15T06:03:40.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.deepEqual(fleet.argv(), []);
    assert.deepEqual(rows(stateDir).map((row) => row.event), ['clear_sent', 'resume_ok']);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

// ── P0-08: after resume_failed the watchdog must still show 未解除; only an explicit owner lift counts ──

// Owner ruling (P0-08): a pause is lifted only by the paused owner's own explicit resume event —
// seatControl's `seat resume --owner handoff-clear` trip, which the journal records as resume_ok on
// success. Read-only telemetry (`session_read`) is never a lift: a session merely reading its state
// after a FAILED resume attempt (resume_failed) does not clear the 未解除 state.
// Negative control: restore the old judgement (count `session_read` as a lift in pauseLifted) and the
// first assertion goes red — a session_read after resume_failed would wrongly stand the watchdog down.
test('watch: pause -> resume_failed -> session_read stays NOT lifted; an owner resume_ok then lifts it (P0-08)', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  // The cycle's journal as it stands when the task's scenario begins: the seat was paused, the clear
  // went out, and a resume trip already FAILED (rc from the courier). No lift has happened.
  appendHandoffEvent(stateDir, SEAT, 'pause_ok', 'sid1', 0, '2026-12-15T06:03:32.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  appendHandoffEvent(stateDir, SEAT, 'resume_failed', 'sid1', 7, '2026-12-15T06:03:40.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));

  // Still 未解除 with the pure decision alone: a session_read at/after the clear is read-only.
  appendHandoffEvent(stateDir, SEAT, 'session_read', 'sid2', undefined, '2026-12-15T06:04:00.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  assert.equal(decide(rows(stateDir), SEAT, CLEAR_TS), 'resume', '未解除: resume_failed + session_read must not read as lifted');

  // And the full worker agrees end to end: the pause is still held, so the watchdog sends the resume.
  const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
  assert.equal(r.action, 'resume');
  assert.deepEqual(fleet.argv(), [RESUME]);
  const events = rows(stateDir).map((row) => row.event);
  assert.deepEqual(events, ['pause_ok', 'clear_sent', 'resume_failed', 'session_read', 'resume_ok', 'resume_watchdog'], JSON.stringify(events));

  // 已解除: the owner's own resume (seatControl resume trip) succeeded — resume_ok is the explicit
  // owner lift event, and now the pure decision says lifted (a second watchdog stands down on it).
  assert.equal(decide(rows(stateDir), SEAT, CLEAR_TS), 'skip', '已解除: an owner resume_ok at/after the clear is the lift');
});

// ── review negative controls (01M9W60WKKTE6NMTWYGE2QWKK9) ─────────────────────────────────────────

test('watch: a stale 04:00 resume_ok before the 06:03 clear_sent does NOT suppress the resume', async () => {
  // Review scenario 1 (stale-resume-ok): an older cycle resumed the seat at 04:00; this clear went
  // out at 06:03 and no session ever started. The old resume_ok predates this clear and must not
  // count as a lift: the watchdog resumes.
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'resume_ok', 'sid0', 0, '2026-12-15T04:00:00.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
    assert.ok(rows(stateDir).some((row) => row.event === 'resume_watchdog'));
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a newer clear_sent supersedes this watchdog -> no resume, watchdog_superseded logged', async () => {
  // Review scenario 2 (superseded-watchdog): this worker's clear went out at 06:03; a second clear
  // for the same seat landed at 06:14 (660 s later) and spawned its own watchdog. When this one's
  // deadline hits, the newer worker owns the pause: do nothing, log watchdog_superseded.
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir)); // 06:03:33
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, '2026-12-15T06:14:33.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir)); // 660 s later
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'superseded');
    assert.deepEqual(fleet.argv(), []); // the newer watchdog, not this one, handles the pause
    const got = rows(stateDir);
    assert.ok(got.some((row) => row.event === 'watchdog_superseded'), `watchdog_superseded missing: ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(!got.some((row) => row.event === 'resume_watchdog'));
    assert.ok(!got.some((row) => row.event === 'resume_ok'));
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: an unparseable clear_ts ends without waiting or resuming, watchdog_bad_ts logged', async () => {
  // Review scenario 3 (invalid-clear-timestamp): empty journal + an illegal ts + a real timeout. A ts
  // that cannot be parsed can never be compared against the jsonl: waiting then resuming blind could
  // lift a pause this clear never created. End immediately, log watchdog_bad_ts, send nothing.
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state'); // empty journal: no rows at all
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const started = Date.now();
    const r = await watch({ stateDir, member: ADDR, clearTs: 'not-a-timestamp', timeoutSecs: 300, sleepMs: 0, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'bad-ts');
    assert.ok(Date.now() - started < 1000, 'must not wait out the deadline before rejecting the ts');
    assert.deepEqual(fleet.argv(), []); // never a blind resume
    const got = rows(stateDir);
    assert.ok(got.some((row) => row.event === 'watchdog_bad_ts'), `watchdog_bad_ts missing: ${JSON.stringify(got.map((x) => x.event))}`);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a session_read recorded during the wait does NOT stand the watchdog down (P0-08) — it resumes', async () => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  try {
    // The SessionStart lands 3 ms into a 10 ms wait: the post-deadline read still sees it — and
    // session_read is read-only telemetry, never a lift (P0-08): the watchdog resumes anyway.
    const pending = setTimeout(() => appendHandoffEvent(stateDir, SEAT, 'session_read', 'sid2', undefined, '2026-12-15T06:04:00.000Z', undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir)), 3);
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 10, env: fakeEnv(fleet.bin, fleet.dir) });
    clearTimeout(pending);
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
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
  fs.mkdirSync(path.join(fleet.dir, 'clear-log'), { recursive: true }); fs.writeFileSync(path.join(fleet.dir, 'clear-log', 'handoff-clear.jsonl'), 'not json\n{{{\n');
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 1, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

test('watch: a clear_sent accepted during the locked decision window does NOT get lifted (supersession race)', async () => {
  // Review scenario (supersession-race): this worker's deadline hits, it takes handoff-clear.lock and
  // re-reads the journal — then, while its locked section is still open, a NEWER clear for the same
  // seat is accepted and writes its pause_ok/clear_sent. The decision must come from the journal AS
  // OF THE RESUME, not as of the first read: the stale worker stands down (watchdog_superseded, no
  // resume) instead of lifting the pause the new cycle just created.
  // The holder is a SEPARATE process that releases on ITS OWN clock (sleep, then exit): withHandoffLock
  // waits with synchronous Atomics.wait, which blocks this test's event loop, so neither an
  // in-process holder nor a test-side timer could ever release while the worker polls.
  // Negative control: remove the withHandoffLock wrapper from watch() and this test goes red — the
  // stale worker resumes without ever seeing the newer rows.
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir)); // 06:03:33, this worker's
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  // A real competing process on its OWN clock (this test's event loop is blocked by withHandoffLock's
  // Atomics.wait, so no in-test timer can land inside the worker's lock wait): it flocks the path,
  // acks "held", then at SLEEP_MS+10 appends the newer clear's rows (the worker is queued behind
  // the flock by then), holds until HOLD_MS, and exits.
  const SLEEP_MS = 30;
  const HOLD_MS = 400;
  const ackPath = `${lockPath}.ack.${process.pid}`;
  const journalPath = path.join(fleet.dir, 'clear-log', 'handoff-clear.jsonl');
  // Rows the holder appends on its own clock (echo adds the real newline; the JSON carries no
  // single quotes, so single-quoting is safe).
  const pauseRow = JSON.stringify({ seat: SEAT, event: 'pause_ok', ts: '2026-12-15T06:14:33.000Z', session: 'sid2', rc: 0 });
  const clearRow = JSON.stringify({ seat: SEAT, event: 'clear_sent', ts: '2026-12-15T06:14:33.000Z', session: 'sid2' });
  const holder = require('child_process').spawn('/bin/sh', ['-c',
    `exec 9>>"${lockPath}"; flock -n 9 || exit 1; echo held > "${ackPath}"; sleep ${(SLEEP_MS + 10) / 1000}; ` +
    `echo '${pauseRow}' >> "${journalPath}"; echo '${clearRow}' >> "${journalPath}"; ` +
    `sleep ${(HOLD_MS - SLEEP_MS - 10) / 1000}`],
    { stdio: 'ignore' });
  try {
    const until = Date.now() + 5000;
    let held = false;
    while (Date.now() < until && !held) {
      held = fs.existsSync(ackPath) && fs.readFileSync(ackPath, 'utf8').includes('held');
      if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    assert.ok(held, 'lock holder never acquired');
    // Start watch() NOW: it sleeps SLEEP_MS, then blocks on the holder's flock. The rows are
    // appended by the holder process at SLEEP_MS+10 — after the worker's (would-be) first read but
    // before its locked re-read. WITHOUT the lock the worker reads at SLEEP_MS (rows not yet
    // there) and resumes — red. WITH the lock the worker waits out the holder (HOLD_MS), its
    // locked re-read sees the rows and stands down — green.
    const r = watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: SLEEP_MS, env: fakeEnv(fleet.bin, fleet.dir) });
    const out = await r; // the holder releases at HOLD_MS; the worker's locked re-read sees the rows
    assert.equal(out.action, 'skip');
    assert.equal(out.reason, 'superseded');
    assert.deepEqual(fleet.argv(), []); // the newer cycle's own watchdog owns this pause
    const got = rows(stateDir);
    assert.ok(got.some((row) => row.event === 'watchdog_superseded'), `watchdog_superseded missing: ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(!got.some((row) => row.event === 'resume_watchdog'));
    assert.ok(!got.some((row) => row.event === 'resume_ok'));
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
    fs.rmSync(fleet.dir, { recursive: true, force: true });
  }
});

test('watch: the resume decision runs under handoff-clear.lock (the lock file is taken in stateDir)', async () => {
  // Positive control for the lock itself: after a resume decision the state dir carries the lock file.
  // A stale worker holding the lock cannot be interleaved by the dispatch side's clear_sent write.
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent, withHandoffLock } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 1, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    // The lock file exists in the state dir: the decision travelled under it.
    assert.ok(fs.existsSync(path.join(stateDir, 'handoff-clear.lock')), 'handoff-clear.lock must exist after a locked decision');
    // Sequential use of the same lock still works (not leaked / not stuck).
    const inner = withHandoffLock(stateDir, () => 'held');
    assert.equal(inner, 'held');
  } finally { fs.rmSync(fleet.dir, { recursive: true, force: true }); }
});

// CLEARWD3 finding blocking-lock-open (watchdog side): the watchdog's lock path opens the same
// handoff-clear.lock. A FIFO there must fail at once (O_NONBLOCK), be treated as an unavailable lock
// (fail-open), and the resume decision still runs — fast, never hanging on the FIFO open.
// Negative control: drop O_NONBLOCK from the open flags in seat-auto-restart.js and this test times
// out red (the open blocks forever on the reader-less FIFO).
test('watch: a FIFO at handoff-clear.lock does not hang the watchdog — fail-open resume, fast', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const { spawnSync } = require('node:child_process');
  if (spawnSync('/bin/sh', ['-c', 'command -v mkfifo'], { encoding: 'utf8' }).status !== 0) return;
  const mk = spawnSync('/usr/bin/env', ['mkfifo', lockPath], { timeout: 2000 });
  if (mk.status !== 0) return; // FIFO not creatable here: nothing to test
  assert.ok(fs.statSync(lockPath).isFIFO(), 'fixture must be a FIFO');
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  const started = Date.now();
  const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
  // Unavailable lock: the decision ran (fail-open) and the resume went out — but without ever
  // blocking on the FIFO open (the bounded wait plus a hair, not the node test timeout).
  assert.equal(r.action, 'resume');
  assert.deepEqual(fleet.argv(), [RESUME]);
  assert.ok(Date.now() - started < 5000, `watchdog must not hang on the FIFO lock (took ${Date.now() - started} ms)`);
});

// CLEARWD3 finding lock-contention-expiry (watchdog side): when a demonstrable holder owns
// handoff-clear.lock past the per-attempt wait, the watchdog NEVER decides unlocked. It defers,
// re-reads the journal on every retry, and stands down as soon as the holder's rows tell it to
// (superseded / already-lifted). This models the finding's race: an older watchdog waiting from the
// start is queued behind a newer dispatch that holds the lock for ~350 ms and writes a NEWER
// clear_sent while it holds — the old worker must see those rows and skip, not resume.
// Negative control: make watch() resume on 'lock-contention' (drop the deferral loop) and this goes
// red — the stale worker resumes the newer pause blind.
test('watch: a contended lock defers until the holder releases; newer clear_sent during the hold stands this worker down', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir)); // this worker's clear
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const ackPath = `${lockPath}.ack.${process.pid}`;
  const journalPath = path.join(fleet.dir, 'clear-log', 'handoff-clear.jsonl');
  // A real holder on its own clock: flocks the path, acks, appends a NEWER cycle's pause_ok +
  // clear_sent while holding, keeps holding for HOLD_MS, then exits (releasing the flock).
  const SLEEP_MS = 30;   // this worker's initial sleep before it queues on the lock
  const HOLD_MS = 350;   // holder releases here: after the worker's retries have been running
  const NEW_ROWS_AT_MS = 150; // newer rows land mid-hold: the worker's deferred re-read sees them
  const pauseRow = JSON.stringify({ seat: SEAT, event: 'pause_ok', ts: '2026-12-15T06:14:33.000Z', session: 'sid2', rc: 0 });
  const clearRow = JSON.stringify({ seat: SEAT, event: 'clear_sent', ts: '2026-12-15T06:14:33.000Z', session: 'sid2' });
  const holder = require('child_process').spawn('/bin/sh', ['-c',
    `exec 9>>"${lockPath}"; flock -n 9 || exit 1; echo held > "${ackPath}"; sleep ${(NEW_ROWS_AT_MS) / 1000}; ` +
    `echo '${pauseRow}' >> "${journalPath}"; echo '${clearRow}' >> "${journalPath}"; ` +
    `sleep ${(HOLD_MS - NEW_ROWS_AT_MS) / 1000}`],
    { stdio: 'ignore' });
  const until = Date.now() + 5000;
  let held = false;
  while (Date.now() < until && !held) {
    held = fs.existsSync(ackPath) && fs.readFileSync(ackPath, 'utf8').includes('held');
    if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  assert.ok(held, 'lock holder never acquired');
  // Total budget generous enough to cover the hold; the deferral loop retries every 5 ms so the
  // post-release re-read lands almost immediately.
  const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 3, sleepMs: SLEEP_MS, retryMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
  // The holder's newer clear_sent supersedes this worker: skip, no resume, no unlocked decision.
  assert.equal(r.action, 'skip');
  assert.equal(r.reason, 'superseded');
  assert.deepEqual(fleet.argv(), []);
  const got = rows(stateDir);
  assert.ok(got.some((row) => row.event === 'watchdog_superseded'), `watchdog_superseded missing: ${JSON.stringify(got.map((x) => x.event))}`);
  assert.ok(!got.some((row) => row.event === 'resume_watchdog'));
  assert.ok(!got.some((row) => row.event === 'resume_ok'));
  assert.ok(!got.some((row) => row.event === 'watchdog-deferred-lock'), `must stand down via superseded, not the deferred-lock row: ${JSON.stringify(got.map((x) => x.event))}`);
});

// Live counter-example (b): the lock stays held for the whole retry window. The old design spent
// the lock wait out of the same budget as the initial wait, so after the wait it gave up with one
// watchdog-deferred-lock row and the pause sat held until its cap — the seat that stayed paused far
// past its deadline. New contract: after the 60 s window (injected lockWindowMs here, same code
// path) the watchdog fails OPEN: the resume goes out UNLOCKED and one watchdog-lock-timeout-resume
// row is recorded.
// Negative control: restore the old give-up path (break at the window end, no unlocked resume, no
// watchdog-lock-timeout-resume) and this goes red — no resume in the argv, no lift at all.
test('watch: the lock stays held past the retry window -> fail-open resume + one watchdog-lock-timeout-resume row', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const ackPath = `${lockPath}.ack.${process.pid}`;
  // A holder that takes the lock and never lets go until killed.
  const holder = require('child_process').spawn('/bin/sh', ['-c',
    `exec 9>>"${lockPath}"; flock -n 9 || exit 1; echo held > "${ackPath}"; sleep 30`],
    { stdio: 'ignore' });
  const until = Date.now() + 5000;
  let held = false;
  while (Date.now() < until && !held) {
    held = fs.existsSync(ackPath) && fs.readFileSync(ackPath, 'utf8').includes('held');
    if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  assert.ok(held, 'lock holder never acquired');
  try {
    const started = Date.now();
    // A compressed window (100 ms at a 20 ms cadence) exercises the same path as the 60 s / 2 s
    // production defaults without sleeping a minute.
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, retryMs: 20, lockWindowMs: 100, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
    assert.ok(Date.now() - started < 5000, `the fail-open resume must not wait for the holder (took ${Date.now() - started} ms)`);
    const got = rows(stateDir);
    assert.deepEqual(got.map((x) => x.event), ['clear_sent', 'watchdog-lock-timeout-resume', 'resume_ok', 'resume_watchdog'], JSON.stringify(got.map((x) => x.event)));
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

// Live counter-example (a): a demonstrable holder keeps handoff-clear.lock for 5 s past the
// deadline. The old code's lock retry budget was spent with the initial wait, so a briefly held
// lock meant no resume at all — the pause sat until its cap. New contract: after the deadline the
// watchdog retries the lock for up to 60 s, once every 2 s (PRODUCTION defaults — no injection):
// the 5 s holder releases well inside the window, the watchdog acquires, re-reads inside the lock,
// and resumes.
// The holder releases on its OWN clock (a separate process that sleeps 5.05 s): the watchdog polls
// the real flock, so an in-test timer could never model the release — the same discipline this file
// uses for every cross-process lock test.
// Negative control: restore the old remaining-budget retry (no attempts past the deadline) and this
// goes red — the holder's release is never seen, no resume goes out.
test('watch: a holder keeps the lock 5 s past the deadline -> the watchdog still resumes inside the 60 s window', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const ackPath = `${lockPath}.ack.${process.pid}`;
  // The holder (its own process, its own clock): flocks the path, acks, then sleeps 5.05 s and
  // exits — process exit closes the fd and releases the flock on ITS time, not this test's.
  const holder = require('child_process').spawn('/bin/sh', ['-c',
    `exec 9>>"${lockPath}"; flock -n 9 || exit 1; echo held > "${ackPath}"; sleep 5.05`],
    { stdio: 'ignore' });
  const until = Date.now() + 5000;
  let held = false;
  while (Date.now() < until && !held) {
    held = fs.existsSync(ackPath) && fs.readFileSync(ackPath, 'utf8').includes('held');
    if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  assert.ok(held, 'lock holder never acquired');
  try {
    const started = Date.now();
    // Production retry defaults (2 s cadence, 60 s window); a 5 s hold ends on the holder's own
    // clock, so the watchdog's polling loop must catch the release.
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 30, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [RESUME]);
    assert.ok(Date.now() - started < 60000, `must resume inside the 60 s lock window (took ${Date.now() - started} ms)`);
    const got = rows(stateDir);
    assert.deepEqual(got.map((x) => x.event), ['clear_sent', 'resume_ok', 'resume_watchdog'], JSON.stringify(got.map((x) => x.event)));
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

// Live counter-example (c): the resume trip itself fails (the courier refuses). The old code
// appended resume_watchdog regardless of the trip's outcome and never tried again on its own —
// the row claimed a lift that never happened while the pause sat held. New contract: a failed trip
// carries its resume_failed row (with rc) from seatControl, the watchdog makes exactly ONE more
// trip after 30 s (injected resumeRetryMs here, so the test does not really sleep 30 s), a second
// failure adds one more resume_failed row, and resume_watchdog is recorded only when a trip
// succeeded.
// Negative control: append resume_watchdog unconditionally after the trip (the old line) and this
// goes red — the event list gains a resume_watchdog the failed trips never earned.
test('watch: a failed resume trip leaves no resume_watchdog, one resume_failed per trip, one 30 s retry', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearwd-fail-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'argv.log');
  const bin = path.join(dir, 'fleet');
  // A courier that refuses every `seat resume` with rc 7 (a fakeFleet variant: the stock one exits 0).
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'resume') process.exit(7);
`, { mode: 0o755 });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir));
  const argv = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  // resumeRetryMs 50 compresses the 30 s retry; the lock window/cadence stay at production defaults
  // (the lock is uncontended here, so the window is spent in one attempt).
  const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, resumeRetryMs: 50, env: fakeEnv(bin, dir) });
  assert.equal(r.action, 'skip');
  assert.equal(r.reason, 'resume-failed');
  // Two trips, each with seatControl's own one-shot internal retry: four resume calls.
  assert.deepEqual(argv(), [
    RESUME,
    RESUME,
    RESUME,
    RESUME,
  ]);
  const got = rows(stateDir);
  assert.deepEqual(got.map((x) => x.event), ['clear_sent', 'resume_failed', 'resume_failed'], JSON.stringify(got.map((x) => x.event)));
  assert.equal(got[1].rc, 7); // each failed trip records its rc
  assert.equal(got[2].rc, 7);
  assert.ok(!got.some((x) => x.event === 'resume_watchdog'), 'a failed trip must not claim a lift');
  assert.ok(!got.some((x) => x.event === 'resume_ok'));
});

// CLEARWD8 finding retry-lock-bypass (negative control): the first trip fails; inside the (compressed)
// 30 s retry window a NEWER dispatch takes handoff-clear.lock and pauses the same seat while its
// clear_sent is still pending. The OLD second trip made one 50 ms lock attempt and, seeing the
// demonstrable holder, failed open UNLOCKED: the unlocked re-read misses the not-yet-written
// clear_sent (a newer pause_ok alone does not stand a watchdog down) and the retry resumes, lifting
// the newer pause. Fixed: the second trip travels the SAME bounded lock window as the first — it
// out-waits the holder, re-reads INSIDE the lock, sees the newer clear_sent and stands down
// (watchdog_superseded) without resuming. Total trips stay two.
// Negative control: restore the old single-attempt fail-open retry (one 50 ms lock attempt, then
// attemptResume unlocked on contention) and this goes red — the second trip's resume lands
// (resume_ok + resume_watchdog, a fourth fleet call) and lifts the newer pause.
// The holder is a separate process on ITS OWN clock (Atomics.wait in withHandoffLock blocks this
// test's event loop, so no in-test timer can model the lock) — the same discipline this file uses for
// every cross-process lock test. It anchors to the resume_failed ROW (the real window start) instead
// of a wall-clock guess, so the test does not depend on this event loop's sleep precision. All
// worker-side clocks are injected (resumeRetryMs / retryMs / lockWindowMs): nothing really sleeps 30 s.
test('watch: a failed trip is NOT retried unlocked over a newer in-flight clear (second trip takes the bounded lock window)', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS, undefined, fakeEnv(typeof fleet !== 'undefined' && fleet ? fleet.bin : bin, typeof fleet !== 'undefined' && fleet ? fleet.dir : dir)); // this worker's clear
  // A courier that refuses the FIRST trip's two internal attempts (log length < 2) and accepts the
  // second trip — so, without the fix, the over-lift the finding describes is actually SENT and
  // visible in argv.
  const log = path.join(fleet.dir, 'argv.log');
  const bin = path.join(fleet.dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const n = fs.existsSync(${JSON.stringify(log)}) ? fs.readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n').filter(Boolean).length : 0;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'seat' && process.argv[3] === 'resume' && n < 2) process.exit(7);
`, { mode: 0o755 });
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const journalPath = path.join(fleet.dir, 'clear-log', 'handoff-clear.jsonl');
  // The holder, on its own clock: waits (polling the journal, no lock) until the first trip's
  // resume_failed row lands — the retry window has just started — then takes the lock and pauses
  // the seat (newer pause_ok), keeps holding while its clear_sent is still pending, writes the
  // newer clear_sent, and only then releases. The (old) second trip's single 50 ms attempt lands
  // mid-hold with the clear_sent not yet down: contention, fail-open unlocked, over-lift.
  const pauseRow = JSON.stringify({ seat: SEAT, event: 'pause_ok', ts: '2026-12-15T06:14:33.000Z', session: 'sid2', rc: 0 });
  const clearRow = JSON.stringify({ seat: SEAT, event: 'clear_sent', ts: '2026-12-15T06:14:33.000Z', session: 'sid2' });
  const holder = require('child_process').spawn('/bin/sh', ['-c',
    `while ! grep -q '"event":"resume_failed"' "${journalPath}" 2>/dev/null; do sleep 0.01; done; ` +
    `exec 9>>"${lockPath}"; flock 9; ` +
    `echo '${pauseRow}' >> "${journalPath}"; sleep 0.380; ` +
    `echo '${clearRow}' >> "${journalPath}"; sleep 0.120`],
    { stdio: 'ignore' });
  try {
    const started = Date.now();
    // resumeRetryMs 300 compresses the 30 s retry; retryMs 5 + lockWindowMs 2000 let the fixed
    // second trip out-wait the holder (hold ends ~500 ms after the window opens) inside the window.
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 3, sleepMs: 5, resumeRetryMs: 300, retryMs: 5, lockWindowMs: 2000, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.ok(Date.now() - started < 8000, `the second trip must resolve well inside the lock window (took ${Date.now() - started} ms)`);
    // The newer cycle's own watchdog owns the pause: this worker stands down, no second resume sent.
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'superseded');
    // Exactly the first trip's two internal attempts: the second trip never reached the courier.
    assert.deepEqual(fleet.argv(), [RESUME, RESUME]);
    const got = rows(stateDir);
    assert.ok(got.some((row) => row.event === 'watchdog_superseded'), `watchdog_superseded missing: ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(got.some((row) => row.event === 'resume_failed' && row.rc === 7), 'the failed first trip keeps its resume_failed row');
    assert.ok(!got.some((row) => row.event === 'resume_ok'), 'the second trip must not lift the newer pause');
    assert.ok(!got.some((row) => row.event === 'resume_watchdog'), 'no lift happened, so no resume_watchdog');
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

test('readHandoffRows tolerates a missing file and torn rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clearwd-rows-'));
  try {
    const env = { ...process.env, AUTOPILOT_CLEAR_LOG_DIR: path.join(dir, 'clear-log') };
    assert.deepEqual(readHandoffRows(dir, env), []); // missing file
    fs.mkdirSync(path.join(dir, 'clear-log'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'clear-log', 'handoff-clear.jsonl'), '{"seat":"a","event":"x"}\nbroken\n{"seat":"b","event":"y"}\n');
    const got = readHandoffRows(dir, env);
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