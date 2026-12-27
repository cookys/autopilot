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
 * once. When a `resume_ok` for the same seat (same seatArg value) is recorded at or after the clear_sent
 * ts — a resume the pause's own owner (`--owner handoff-clear`) already sent and the courier accepted —
 * the pause is already lifted: exit without sending anything. Read-only telemetry such as
 * `session_read` NEVER counts as a lift (P0-08: only an explicit owner lift event stands the watchdog
 * down; a session merely reading its state did not lift anything). Rows from before this clear (an
 * older cycle's resume) are
 * history and never count. Otherwise send `seat resume <seat>` through
 * seat-auto-restart's seatControl (which records resume_ok / resume_failed itself) and append one
 * `resume_watchdog` row to the same jsonl. The read AND the resume travel under that lock, closing the
 * supersession race: a newer clear accepted between the wait and the resume writes its clear_sent under
 * the same lock, so this stale worker sees it and stands down instead of lifting the new pause.
 * Contended lock is a bounded window, not a permanent deferral: after the deadline this worker retries
 * the lock for up to 60 s (once every 2 s), re-reading the journal on every retry, and lifts the pause
 * only after ACQUIRING the lock and re-reading inside it. If the lock cannot be taken for the whole
 * 60 s, it fails open: the resume goes out UNLOCKED and one `watchdog-lock-timeout-resume` row is
 * recorded — one over-lift is cheaper than a seat paused forever (live case: a seat sat paused far
 * past its deadline because the lock was briefly held). A FAILED resume trip is retried once after
 * 30 s (each failed trip already carries its `resume_failed` row with rc from seatControl; a second
 * failure adds one more row), and the retry re-enters the SAME bounded lock window — re-reading
 * inside the lock and standing down (superseded) when a newer clear_sent landed in the meantime —
 * never a single unlocked attempt. `resume_watchdog` is recorded only when a trip succeeds.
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

function readHandoffRows(stateDir, env = process.env) {
  try {
    const { clearLogFile, moveOldLog } = require('../../hooks/lib/seat-auto-restart.js');
    moveOldLog(stateDir, 'handoff-clear.jsonl', env);
    const file = clearLogFile('handoff-clear.jsonl', env);
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((row) => row && typeof row === 'object');
  } catch { return []; } // no or unreadable jsonl: nothing is known, the watchdog acts (a resume on a
  // seat that was never paused is harmless; a leaked pause holds it until its cap).
}

// A `resume_ok` for the same seat at or after the clear_sent ts: a resume the pause's own owner
// (--owner handoff-clear, sent by seatControl) already sent and the courier accepted, so the pause is
// lifted. Read-only telemetry NEVER counts as a lift (P0-08 owner ruling: only the paused owner's own
// explicit lift event stands a watchdog down — `session_read` is a session merely reading its state;
// after a resume_failed the pause is still held, so the watchdog must resume).
// Rows from before the clear are
// history — an older cycle's 04:00 resume_ok says nothing about a pause this clear created (a stale
// resume_ok must never suppress the backstop for a later clear).
function pauseLifted(rows, seat, clearTs) {
  const clearMs = Date.parse(clearTs);
  return rows.some((row) => {
    if (row.seat !== seat) return false;
    if (row.event !== 'resume_ok') return false;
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
// Contention is bounded and time-boxed: after the deadline this worker retries the lock for up to
// LOCK_ACQUIRE_WINDOW_MS (once every LOCK_RETRY_MS), re-reading the journal on every retry, and lifts
// only after acquiring the lock and re-reading inside it. If the lock cannot be taken for the whole
// window, it fails open — the resume goes out UNLOCKED with one watchdog-lock-timeout-resume row.
// An over-lift is cheaper than a seat paused forever (the old design spent the lock wait out of the
// SAME deadline budget as the initial wait, so after the wait the retry budget was ~0 and a briefly
// held lock meant one watchdog-deferred-lock row and a pause held until its cap). An UNAVAILABLE lock
// (no tool / FIFO) is the fail-open case: the section runs unlocked.
const LOCK_ATTEMPT_MS = 50; // per-attempt lock wait: short; the cadence comes from the retry sleep
const LOCK_ACQUIRE_WINDOW_MS = 60_000; // how long to keep retrying the lock after the deadline
const LOCK_RETRY_MS = 2_000; // retry cadence while a holder owns the lock
const RESUME_RETRY_MS = 30_000; // a failed resume trip is retried once after this much

async function watch({ stateDir, member, clearTs, timeoutSecs, sleepMs = null, env = process.env, retryMs = null, lockWindowMs = null, resumeRetryMs = null } = {}) {
  const seat = seatArg(member);
  if (!stateDir || !seat || !clearTs || !Number.isFinite(timeoutSecs) || timeoutSecs < 0) {
    return { action: 'skip', reason: 'bad-args' };
  }
  // An unparseable clear_ts can never be compared against the jsonl: waiting and then resuming blind
  // could lift a pause this clear never created. Log one row and end without sending.
  if (!Number.isFinite(Date.parse(clearTs))) {
    const { appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
    appendHandoffEvent(stateDir, seat, 'watchdog_bad_ts', undefined, undefined, clearTs, undefined, env);
    return { action: 'skip', reason: 'bad-ts' };
  }
  // Phase 1 — wait out the deadline (dispatch already spent part of it before spawning this worker).
  if (timeoutSecs > 0) {
    const waitMs = Math.max(0, sleepMs === null ? timeoutSecs * 1000 : sleepMs);
    if (waitMs > 0) await sleep(waitMs);
  }
  const { withHandoffLock, seatControl, appendHandoffEvent } = require('../../hooks/lib/seat-auto-restart.js');
  // Stand down when the journal says this worker no longer owns the pause: a newer clear_sent
  // (its own watchdog owns the current pause) or a resume_ok at or after this clear's ts. Read-only
  // telemetry (session_read) never stands a worker down (P0-08).
  const standDown = (fresh) => {
    const newer = fresh.find((row) => row.seat === seat && row.event === 'clear_sent' && Date.parse(row.ts) > Date.parse(clearTs));
    if (newer) {
      appendHandoffEvent(stateDir, seat, 'watchdog_superseded', undefined, undefined, clearTs, undefined, env);
      return { action: 'skip', reason: 'superseded' };
    }
    if (pauseLifted(fresh, seat, clearTs)) return { action: 'skip', reason: 'already-lifted' };
    return null;
  };
  // One resume trip: seatControl records resume_ok / resume_failed (with rc) itself. resume_watchdog
  // is appended ONLY when the trip succeeded — a row for a failed trip would claim a lift that never
  // happened. `pending-retry` means the trip failed and one more trip is due after RESUME_RETRY_MS.
  const attemptResume = (rows) => {
    const stand = standDown(rows);
    if (stand) return stand;
    if (seatControl('resume', env, stateDir, member)) {
      appendHandoffEvent(stateDir, seat, 'resume_watchdog', undefined, undefined, undefined, undefined, env);
      return { action: 'resume' };
    }
    return { action: 'pending-retry' };
  };
  const section = () => attemptResume(readHandoffRows(stateDir, env));
  // The bounded lock acquisition every trip travels (CLEARWD8 retry-lock-bypass): retry the lock
  // for up to lockWindowMs (default 60 s), once every retryMs (default 2 s), re-reading the journal
  // between attempts so a superseding clear_sent or an already-lifted pause ends the wait even
  // without the lock; the decision itself (re-read + resume) runs INSIDE the lock. If the lock
  // cannot be taken for the whole window, it fails open: the resume goes out UNLOCKED and one
  // watchdog-lock-timeout-resume row is recorded — one over-lift is cheaper than a seat paused
  // forever (the live counter-example behind the fail-open design). The 30 s RETRY trip re-enters
  // this SAME window: a single 50 ms attempt that fails open the moment a newer dispatch is
  // mid-write (lock held, clear_sent not yet down) would lift the newer pause — the bug this
  // window closes on the retry path too.
  const runBounded = async () => {
    const windowAt = Date.now() + (lockWindowMs === null ? LOCK_ACQUIRE_WINDOW_MS : lockWindowMs);
    const remainWindow = () => Math.max(0, windowAt - Date.now());
    let attempt = withHandoffLock(stateDir, section, { lockWaitMs: LOCK_ATTEMPT_MS });
    while (attempt === 'lock-contention') {
      const stand = standDown(readHandoffRows(stateDir, env));
      if (stand) return stand;
      const left = remainWindow();
      if (left <= 0) break; // the whole window was spent with a demonstrable holder
      await sleep(Math.min(retryMs === null ? LOCK_RETRY_MS : retryMs, left));
      attempt = withHandoffLock(stateDir, section, { lockWaitMs: Math.min(LOCK_ATTEMPT_MS, left) });
    }
    if (typeof attempt === 'object') return attempt; // resume / stand-down / pending-retry, under the lock
    // The lock stayed held for the whole window: fail open — the pause must not outlive the worker.
    appendHandoffEvent(stateDir, seat, 'watchdog-lock-timeout-resume', undefined, undefined, undefined, undefined, env);
    return attemptResume(readHandoffRows(stateDir, env));
  };
  // The 30 s retry after a failed trip: the SAME bounded lock window as the first trip; a second
  // failed trip is the last one — it already carries its own resume_failed row, and the worker
  // ends as resume-failed.
  const retryAfterDelay = async () => {
    await sleep(resumeRetryMs === null ? RESUME_RETRY_MS : resumeRetryMs);
    const out = await runBounded();
    return out.action === 'pending-retry' ? { action: 'skip', reason: 'resume-failed' } : out;
  };
  const out = await runBounded();
  return out.action === 'pending-retry' ? retryAfterDelay() : out;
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