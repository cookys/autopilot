'use strict';
/**
 * handoff-clear-watchdog — the backstop behind a handoff-level clear that the courier accepted.
 *
 * seat-auto-restart's dispatch() pauses the seat before `seat clear` and hands the pause over to the new
 * session's SessionStart (pm-resume seatControl('resume')) when the clear is accepted (outcome 'requested',
 * clear_sent recorded). When no new session ever starts, the pause would hold the seat until its own cap:
 * the watchdog closes that leak. dispatch() spawns this worker detached right after the accepted clear;
 * this file is its entry point.
 *
 * usage: node handoff-clear-watchdog.js <state-dir> <member-address> <clear-sent-ts> <timeout-secs>
 *
 * Behaviour: wait `timeout-secs` (the deadline was already spent by the time dispatch spawned this), then
 * under the same handoff-clear.lock the dispatch side writes under, read <state-dir>/handoff-clear.jsonl
 * once. When a `session_read` or `resume_ok` for the same seat
 * (same seatArg value) is recorded at or after the clear_sent ts, the pause is lifted or already
 * lifted: exit without sending anything. Rows from before this clear (an older cycle's resume) are
 * history and never count. Otherwise send `seat resume <seat>` through
 * seat-auto-restart's seatControl (which records resume_ok / resume_failed itself) and append one
 * `resume_watchdog` row to the same jsonl. The read AND the resume travel under that lock, closing the
 * supersession race: a newer clear accepted between the wait and the resume writes its clear_sent under
 * the same lock, so this stale worker sees it and stands down instead of lifting the new pause.
 * When the lock is contended (a demonstrable holder) this worker never decides unlocked: it defers,
 * re-reading the journal on every retry, until the holder releases or the total deadline expires — at
 * that point one `watchdog-deferred-lock` row is recorded and no resume is sent.
 * Fail-open: a bad argument, an unreadable jsonl or a throwing seatControl
 * never throws and never blocks anything — this runs detached, off every hook's runtime path.
 *
 * AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S overrides the timeout at the dispatch() spawn site (default 180;
 * 0 disables the spawn there); the CLI takes the resolved seconds as argv.
 */
const fs = require('fs');
const path = require('path');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Same seat key seat-auto-restart writes into handoff-clear.jsonl: the full address with any `@suffix`
// stripped, last `/` segment only. seatControl compares on this value, so the watchdog must too.
function seatArg(addr) { return String(addr || '').trim().replace(/@.*$/, '').split('/').pop(); }

function readHandoffRows(stateDir) {
  try {
    const file = path.join(stateDir, 'handoff-clear.jsonl');
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((row) => row && typeof row === 'object');
  } catch { return []; } // no or unreadable jsonl: nothing is known, the watchdog acts (a resume on a
  // seat that was never paused is harmless; a leaked pause holds it until its cap).
}

// A `session_read` OR `resume_ok` for the same seat at or after the clear_sent ts: the handoff reader
// ran for THIS clear, or a resume already lifted the pause since it. Rows from before the clear are
// history — an older cycle's 04:00 resume_ok says nothing about a pause this clear created (a stale
// resume_ok must never suppress the backstop for a later clear).
function pauseLifted(rows, seat, clearTs) {
  const clearMs = Date.parse(clearTs);
  return rows.some((row) => {
    if (row.seat !== seat) return false;
    if (row.event !== 'session_read' && row.event !== 'resume_ok') return false;
    const rowMs = Date.parse(row.ts);
    return Number.isFinite(clearMs) && Number.isFinite(rowMs) && rowMs >= clearMs;
  });
}

// Pure decision, no IO: `resume` when the pause must be lifted, `skip` when the jsonl already shows it lifted.
function decide(rows, seat, clearTs) {
  return pauseLifted(rows, seat, clearTs) ? 'skip' : 'resume';
}

// `env` defaults to process.env (the detached child's own environment). seatControl's courier resolves
// FLEET_BIN through the env it is handed, so tests inject a fake bin here instead of mutating
// process.env: a stray real `fleet` on the host must never answer the watchdog's resume.
//
// The post-wait read AND the resume travel under the same handoff-clear.lock the dispatch side writes
// pause_ok/clear_sent under (withHandoffLock): without the lock, a newer clear accepted between this
// worker's journal read and its seatControl would be lifted by this stale worker.
// Lock contention is told apart from an unavailable lock (CLEARWD3 finding lock-contention-expiry):
// when withHandoffLock reports 'lock-contention' a demonstrable holder owns the critical section, so
// this worker NEVER decides unlocked — it defers, re-reads the journal on every retry, and keeps
// retrying until the holder releases or the total deadline (timeout-secs, measured from spawn time)
// expires; at that point it logs one watchdog-deferred-lock row and ends without resuming. An
// UNAVAILABLE lock (no tool / FIFO) is the fail-open case: the section runs unlocked.
// The total deadline is ONE budget for the whole worker (CLEARWD4 finding watchdog-deadline-overrun):
// every wait — the initial wait, each retry sleep, each per-attempt lock wait — is capped by the
// REMAINING budget. At the deadline the last acquisition attempt collapses to lockWaitMs 0, i.e. one
// NON-BLOCKING probe: the section runs only if the lock is free at that instant (and re-reads inside
// it), and once the deadline has passed no further acquisition attempt is made. An acquisition that
// LANDS after the deadline (a worker descheduled across it waking to a since-freed lock) is rejected
// the moment the section runs — the lock is released at once, one watchdog-deferred-lock row, no
// resume (watchdog-late-probe): remainMs() clamps overdue time to zero, so only the absolute
// deadlineAt can tell "at the deadline" from "long past it".
const LOCK_RETRY_MS = 100; // deferred retry cadence while a holder owns the lock
const LOCK_ATTEMPT_MS = 50; // per-attempt lock wait: short, and always min'ed against the remaining budget in watch()
const DEADLINE_PASSED = 'deadline-passed'; // the section began AFTER the absolute deadline: released at once, no decision

async function watch({ stateDir, member, clearTs, timeoutSecs, sleepMs = null, env = process.env, retryMs = null } = {}) {
  const seat = seatArg(member);
  if (!stateDir || !seat || !clearTs || !Number.isFinite(timeoutSecs) || timeoutSecs < 0) {
    return { action: 'skip', reason: 'bad-args' };
  }
  // An unparseable clear_ts can never be compared against the jsonl: waiting and then resuming blind
  // could lift a pause this clear never created. Log one row and end without sending.
  if (!Number.isFinite(Date.parse(clearTs))) {
    const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
    appendHandoffEvent(stateDir, seat, 'watchdog_bad_ts', undefined, undefined, clearTs);
    return { action: 'skip', reason: 'bad-ts' };
  }
  // The total deadline is the spawn-time timeout-secs budget (dispatch already spent part of it) and
  // it is the ONE clock for the whole worker: the initial wait below and every lock wait in the
  // deferral loop are capped by the REMAINING budget, so the watchdog's own wall-clock bound never
  // grows (CLEARWD4 finding watchdog-deadline-overrun).
  const deadlineAt = Date.now() + timeoutSecs * 1000;
  const remainMs = () => Math.max(0, deadlineAt - Date.now());
  if (timeoutSecs > 0) {
    const waitMs = Math.min(sleepMs === null ? timeoutSecs * 1000 : sleepMs, remainMs());
    if (waitMs > 0) await sleep(waitMs);
  }
  const { withHandoffLock } = require('../../hooks/lib/seat-auto-restart.js');
  const decideUnderLock = () => {
    // Absolute deadline, checked the moment the section runs — the moment the lock is actually
    // acquired (or the fail-open unlocked run): a worker descheduled across its deadline can wake to
    // a since-freed lock and would otherwise resume on a budget remainMs() has clamped to zero
    // (watchdog-late-probe). Past deadlineAt the section stands down at once and the lock is
    // released; exactly at the deadline the reserved final non-blocking probe still acts.
    if (Date.now() > deadlineAt) return DEADLINE_PASSED;
    // Re-read inside the lock: the rows may have changed since any earlier read, and holding the lock
    // is what keeps a newer clear's pause_ok/clear_sent from interleaving with this decision.
    const rows = readHandoffRows(stateDir);
    // A newer clear_sent for the same seat means a later dispatch already spawned its own watchdog, which
    // owns the current pause: this stale worker does nothing and says so (watchdog_superseded).
    const newer = rows.find((row) => row.seat === seat && row.event === 'clear_sent' && Date.parse(row.ts) > Date.parse(clearTs));
    if (newer) {
      const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
      appendHandoffEvent(stateDir, seat, 'watchdog_superseded', undefined, undefined, clearTs);
      return { action: 'skip', reason: 'superseded' };
    }
    if (decide(rows, seat, clearTs) === 'skip') return { action: 'skip', reason: 'already-lifted' };
    const { seatControl, appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
    seatControl('resume', env, stateDir, member); // records resume_ok / resume_failed itself
    appendHandoffEvent(stateDir, seat, 'resume_watchdog');
    return { action: 'resume' };
  };
  // The per-attempt lock wait is min'ed against the remaining budget: while budget is left the
  // attempt keeps its short LOCK_ATTEMPT_MS window, and at the deadline it collapses to 0 — with
  // lockWaitMs 0 withHandoffLock makes exactly ONE non-blocking attempt (no polling): the section
  // runs, re-reading the journal inside the lock, only if the lock is free at that instant.
  let attempt = withHandoffLock(stateDir, decideUnderLock, { lockWaitMs: Math.min(LOCK_ATTEMPT_MS, remainMs()) });
  // Contention deferral: re-read on every retry (a superseding clear_sent or an already-lifted pause
  // ends the loop even without the lock); never resume without the lock; every wait stays inside the
  // remaining budget, and once the deadline is reached the loop breaks BEFORE any further attempt.
  while (attempt === 'lock-contention') {
    const fresh = readHandoffRows(stateDir);
    if (fresh.some((row) => row.seat === seat && row.event === 'clear_sent' && Date.parse(row.ts) > Date.parse(clearTs))) {
      const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
      appendHandoffEvent(stateDir, seat, 'watchdog_superseded', undefined, undefined, clearTs);
      return { action: 'skip', reason: 'superseded' };
    }
    if (pauseLifted(fresh, seat, clearTs)) return { action: 'skip', reason: 'already-lifted' };
    if (remainMs() <= 0) break; // deadline reached: the last attempt was the single non-blocking probe — no further lock attempts
    await sleep(Math.min(retryMs === null ? LOCK_RETRY_MS : retryMs, remainMs()));
    attempt = withHandoffLock(stateDir, decideUnderLock, { lockWaitMs: Math.min(LOCK_ATTEMPT_MS, remainMs()) });
  }
  if (attempt === 'lock-contention' || attempt === DEADLINE_PASSED) {
    // The section never decided: either the total deadline expired with a demonstrable holder still
    // owning the lock, or the lock was only acquired AFTER the absolute deadline and the section
    // released it at once without deciding (watchdog-late-probe). The pause stays put, the newer
    // cycle's watchdog (or the seat's own cap) owns it. One telemetry row, no resume.
    const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
    appendHandoffEvent(stateDir, seat, 'watchdog-deferred-lock');
    return { action: 'skip', reason: 'lock-contention' };
  }
  return attempt;
}

async function main(argv = process.argv.slice(2)) {
  const [stateDir, member, clearTs, timeoutRaw] = argv;
  const timeoutSecs = Number(timeoutRaw);
  try {
    if (argv.length < 4 || !Number.isFinite(timeoutSecs) || timeoutSecs < 0) {
      process.stderr.write('handoff-clear-watchdog: usage: <state-dir> <member-address> <clear-sent-ts> <timeout-secs>\n');
      return 2;
    }
    const r = await watch({ stateDir, member, clearTs, timeoutSecs });
    process.stdout.write(`handoff-clear-watchdog: ${JSON.stringify(r)}\n`);
    return 0;
  } catch (e) {
    // Fail-open: the watchdog is a backstop, never a blocker.
    process.stderr.write(`handoff-clear-watchdog: ${String((e && e.message) || e).slice(0, 200)}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then((rc) => process.exit(rc));
}

module.exports = { watch, decide, seatArg, readHandoffRows };