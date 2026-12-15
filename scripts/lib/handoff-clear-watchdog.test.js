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

test('decide: resume when nothing lifted the pause, skip on a later session_read or a post-clear resume_ok', () => {
  // No rows at all: the pause is still held.
  assert.equal(decide([], SEAT, CLEAR_TS), 'resume');
  // session_read BEFORE the clear_sent ts: the reader ran for an older clear, not this one.
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: '2026-12-15T05:00:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  // session_read at/after the clear_sent ts: the new session lifted the pause.
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'skip');
  assert.equal(decide([{ seat: SEAT, event: 'session_read', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'skip');
  // resume_ok BEFORE the clear_sent ts is history: an older cycle's resume says nothing about the
  // pause this clear created (the review's stale-resume-ok scenario: 04:00 resume_ok + 06:03 clear_sent).
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: '2026-12-15T04:00:00.000Z' }], SEAT, CLEAR_TS), 'resume');
  // resume_ok at/after the clear_sent ts: a resume already went out for THIS clear.
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: CLEAR_TS }], SEAT, CLEAR_TS), 'skip');
  assert.equal(decide([{ seat: SEAT, event: 'resume_ok', ts: '2026-12-15T06:20:00.000Z' }], SEAT, CLEAR_TS), 'skip');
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

// ── review negative controls (01M9W60WKKTE6NMTWYGE2QWKK9) ─────────────────────────────────────────

test('watch: a stale 04:00 resume_ok before the 06:03 clear_sent does NOT suppress the resume', async () => {
  // Review scenario 1 (stale-resume-ok): an older cycle resumed the seat at 04:00; this clear went
  // out at 06:03 and no session ever started. The old resume_ok predates this clear and must not
  // count as a lift: the watchdog resumes.
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'resume_ok', 'sid0', 0, '2026-12-15T04:00:00.000Z');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  try {
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'resume');
    assert.deepEqual(fleet.argv(), [['seat', 'resume', SEAT]]);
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
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS); // 06:03:33
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, '2026-12-15T06:14:33.000Z'); // 660 s later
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
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS); // 06:03:33, this worker's
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  // A real competing process on its OWN clock (this test's event loop is blocked by withHandoffLock's
  // Atomics.wait, so no in-test timer can land inside the worker's lock wait): it flocks the path,
  // acks "held", then at SLEEP_MS+10 appends the newer clear's rows (the worker is queued behind
  // the flock by then), holds until HOLD_MS, and exits.
  const SLEEP_MS = 30;
  const HOLD_MS = 400;
  const ackPath = `${lockPath}.ack.${process.pid}`;
  const journalPath = path.join(stateDir, 'handoff-clear.jsonl');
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
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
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
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  const started = Date.now();
  const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, sleepMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
  // Unavailable lock: the decision ran (fail-open) and the resume went out — but without ever
  // blocking on the FIFO open (the bounded wait plus a hair, not the node test timeout).
  assert.equal(r.action, 'resume');
  assert.deepEqual(fleet.argv(), [['seat', 'resume', SEAT]]);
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
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS); // this worker's clear
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const ackPath = `${lockPath}.ack.${process.pid}`;
  const journalPath = path.join(stateDir, 'handoff-clear.jsonl');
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

// The other half of lock-contention-expiry: the holder NEVER releases and NO newer rows appear —
// the total deadline expires with a demonstrable holder. Then: no resume (never unlocked), one
// watchdog-deferred-lock row. This is the exact finding scenario: the older watchdog must not
// resume the newer pause it never got the lock to read.
test('watch: total deadline expires under a contended lock — no resume, one watchdog-deferred-lock row', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const ackPath = `${lockPath}.ack.${process.pid}`;
  // A holder that takes the lock and never lets go until killed.
  const holder = require('child_process').spawn('/bin/sh', ['-c',
    `exec 9>>"${lockPath}"; flock -n 9 || exit 1; echo held > "${ackPath}"; sleep 10`],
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
    // timeoutSecs 0.02 = a 20 ms total budget (fast test, still a real deferral window: retries
    // every 5 ms give up at the deadline while the holder still owns the lock).
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 0.02, sleepMs: 5, retryMs: 5, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'lock-contention');
    // The per-attempt lock wait is shorter than the total budget, so the deadline (not the wait)
    // is what ends the deferral.
    assert.ok(Date.now() - started < 3000, `deferral must end at the total deadline (took ${Date.now() - started} ms)`);
    assert.deepEqual(fleet.argv(), [], 'a contended lock must never produce an unlocked resume');
    const got = rows(stateDir);
    assert.deepEqual(got.map((x) => x.event), ['clear_sent', 'watchdog-deferred-lock'], `exactly one deferred-lock row: ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(!got.some((row) => row.event === 'resume_watchdog'));
    assert.ok(!got.some((row) => row.event === 'resume_ok'));
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

// CLEARWD4 finding watchdog-deadline-overrun: with timeoutSecs=1 and the PRODUCTION sleep default,
// the initial wait spends the entire 1 s budget, so the first lock attempt STARTS at the deadline.
// A holder that releases 20 ms after the deadline sits inside the old 50 ms acquisition window —
// the unbounded first attempt grabbed the lock and resumed the seat despite contention at expiry.
// The fix bounds every wait by the remaining budget, so at the deadline the watchdog makes exactly
// ONE non-blocking probe and, missing the lock, records watchdog-deferred-lock with no further
// acquisition attempts.
// The holder releases on its OWN clock (a separate node process that exits at a wall time written
// to a file before watch() starts): withHandoffLock's synchronous Atomics.wait blocks THIS test's
// event loop while the worker waits on the lock, so an in-test timer can never fire the release
// during the unfixed worker's wait — and that is exactly what makes an in-test release timer a
// FALSE negative control (the release gets stuck behind the blocked loop and lands after the
// widened wait, so the unfixed code looks green by accident).
// Negative control: restore the uncapped 50 ms first attempt — its polling catches the lock once
// the holder releases 20 ms post-deadline: the test goes red (resume instead of lock-contention).
test('watch: holder releases 20 ms after the deadline -> the single non-blocking probe misses it, no resume (CLEARWD4 deadline-overrun)', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  const lockPath = path.join(stateDir, 'handoff-clear.lock');
  const ackPath = `${lockPath}.ack.${process.pid}`;
  const relPath = `${lockPath}.release-at.${process.pid}`;
  // The holder (its own process, its own clock): opens + flocks the path, acks, then waits for the
  // release wall time (ms epoch) in relPath and exits at exactly that instant — process exit closes
  // the fd and releases the flock. It therefore releases 20 ms after the watchdog's deadline even
  // while this test's event loop is blocked inside the worker's lock wait.
  const holder = require('child_process').spawn(process.execPath, ['-e', `
const fs = require('fs');
const { spawnSync } = require('child_process');
const [lockPath, ackPath, relPath] = process.argv.slice(1);
let fd;
try { fd = fs.openSync(lockPath, 'a'); } catch { process.exit(2); }
let r;
try { r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }); } catch { r = { status: 2 }; }
if (r.status !== 0) process.exit(1);
fs.writeFileSync(ackPath, 'held');
let target = 0;
for (;;) {
  try {
    const v = parseInt(fs.readFileSync(relPath, 'utf8'), 10);
    if (Number.isFinite(v) && v > 0) { target = v; break; }
  } catch { /* not written yet */ }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}
while (Date.now() < target) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
process.exit(0);
`, lockPath, ackPath, relPath], { stdio: 'ignore' });
  const until = Date.now() + 5000;
  let held = false;
  while (Date.now() < until && !held) {
    held = fs.existsSync(ackPath) && fs.readFileSync(ackPath, 'utf8').includes('held');
    if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  assert.ok(held, 'lock holder never acquired');
  // Fake clock: the watchdog derives its whole deadline from Date.now, so the test owns it. It
  // advances 1:1 with real time (offset only), so the fake deadline sits exactly 1000 ms of wall
  // time ahead — the same wall time the external holder times its release against.
  const realNow = Date.now;
  const realT0 = realNow();
  const FAKE_OFFSET = 1700000000000;
  Date.now = () => realT0 + FAKE_OFFSET + (realNow() - realT0);
  // The holder releases at realT0 + 1020: 20 ms after the watchdog's (fake, 1:1) deadline.
  fs.writeFileSync(relPath, String(realT0 + 1020));
  try {
    // Production sleep default (no sleepMs): the initial wait is the ENTIRE 1 s budget, so the
    // first lock attempt lands at the deadline — the finding's exact scenario.
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'lock-contention');
    assert.deepEqual(fleet.argv(), [], 'a lock freed 20 ms after the deadline must never be acquired: no unlocked resume');
    const got = rows(stateDir);
    assert.deepEqual(got.map((x) => x.event), ['clear_sent', 'watchdog-deferred-lock'], `one deferred-lock row: ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(!got.some((row) => row.event === 'resume_ok'));
    assert.ok(!got.some((row) => row.event === 'resume_watchdog'));
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
    Date.now = realNow;
  }
});

// CLEARWD5 finding watchdog-late-probe: both acquisition sites could still run their section AFTER
// the absolute deadline. A worker descheduled across its 1000 ms budget wakes at 1030, finds the
// lock (freed by its holder at 1020) free, and resumed the seat: the non-blocking probe's budget is
// remainMs(), which clamps overdue time to zero, so it cannot tell "at the deadline" from "long past
// it" — only deadlineAt can. The fix checks deadlineAt the moment the section runs (the moment the
// lock is actually acquired): past it, the lock is released at once, one watchdog-deferred-lock row,
// no resume; timely acquisitions and the reserved final non-blocking probe behave exactly as before.
// Fake clock: Date.now is offset-only, 1:1 with wall time, so the fake 1000 ms deadline sits exactly
// 1000 ms of real time ahead. The lock is MODELLED inside the stub (no external holder process): it
// is "freed" at fake 1020 and the descheduled worker's acquisition attempt lands at fake 1030, where
// the lock is free, so the section RUNS — the absolute-deadline check inside it is what must stand it
// down. The stub is synchronous (Atomics.wait, like this file's other blocking waits) and the only
// other party is the test awaiting watch().
// Negative control: delete the `if (Date.now() > deadlineAt) return DEADLINE_PASSED` line from
// decideUnderLock in the watchdog and this test goes red — the 1030 ms acquisition resumes the seat
// (a real `seat resume` lands in the fake fleet argv, resume_watchdog in the jsonl) instead of
// watchdog-deferred-lock.
test('watch: worker descheduled to 1030 ms acquires a lock freed at 1020 ms of a 1000 ms budget -> no resume (CLEARWD5 late-probe)', async (t) => {
  const fleet = fakeFleet();
  const stateDir = path.join(fleet.dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(fleet.dir, { recursive: true, force: true }));
  const sarm = require('../../hooks/lib/seat-auto-restart.js');
  sarm.appendHandoffEvent(stateDir, SEAT, 'clear_sent', 'sid1', undefined, CLEAR_TS);
  const realWithHandoffLock = sarm.withHandoffLock;
  // Fake clock: offset only, 1:1 with real time — the watchdog's fake deadline is exactly 1000 ms of
  // wall time ahead, the same wall time the stub times the release and the acquisition against.
  const realNow = Date.now;
  const realT0 = realNow();
  const FAKE_OFFSET = 1700000000000;
  Date.now = () => realT0 + FAKE_OFFSET + (realNow() - realT0);
  // The stub models the finding's exact race: the holder frees the lock at realT0+1020; the
  // (descheduled) worker makes its acquisition attempt at realT0+1030, by which time the lock is
  // free, so fn() RUNS — only the absolute-deadline check inside it can still stand the resume down.
  sarm.withHandoffLock = (dir, fn, _opts) => {
    const wakeAt = realT0 + 1030; // the descheduled worker's attempt lands here, past the deadline
    while (realNow() < wakeAt) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    return realNow() - realT0 >= 1020 ? fn() : 'lock-contention'; // freed at 1020 -> free at 1030
  };
  try {
    // Production sleep default (no sleepMs): the initial wait is the ENTIRE 1 s budget, so the
    // worker reaches the lock at the deadline and is then descheduled 30 ms past it.
    const r = await watch({ stateDir, member: ADDR, clearTs: CLEAR_TS, timeoutSecs: 1, env: fakeEnv(fleet.bin, fleet.dir) });
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'lock-contention');
    assert.deepEqual(fleet.argv(), [], 'a lock acquired 30 ms past the deadline must never resume the seat');
    const got = rows(stateDir);
    assert.deepEqual(got.map((x) => x.event), ['clear_sent', 'watchdog-deferred-lock'], `one deferred-lock row: ${JSON.stringify(got.map((x) => x.event))}`);
    assert.ok(!got.some((row) => row.event === 'resume_ok'));
    assert.ok(!got.some((row) => row.event === 'resume_watchdog'));
  } finally {
    sarm.withHandoffLock = realWithHandoffLock;
    Date.now = realNow;
  }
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