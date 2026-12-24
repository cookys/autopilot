#!/usr/bin/env node
'use strict';
// Detached drainer of the hook write outbox (scripts/lib/fleet-write-outbox.js). Single instance (pid lock).
// Sends rows in enqueue order with the real argv; marks a row done (append to done.jsonl) only after rc 0.
// Hub down (timeout / killed): honours the S2 breaker (no spawn while open), backs off 2 s..30 s, never drops.
// A non-hub failure (fleet answered rc != 0) parks its taskKey for the rest of the pass, so other tasks and
// children keep flowing; the refused row paces itself in memory (next try after BACKOFF_MIN_MS, doubling up to
// BACKOFF_MAX_MS) and a pass with any success still waits for the nearest next-eligible time, so successes on
// other rows cannot hot-loop hundreds of refused rows. A `refused: task_terminal` rejection dead-letters at
// once (the row can never succeed), other rows dead-letter only when older than 24 h
// (AUTOPILOT_OUTBOX_DEAD_AGE_MS) and failed >= 8 times. Dead rows carry `reason` (stderr, first 300 chars).
// Exits when empty (after compacting) or after 10 min.
// Env (tests): AUTOPILOT_OUTBOX_BACKOFF_MIN_MS / _MAX_MS / _IDLE_EXIT_MS / _SEND_TIMEOUT_MS.
const fs = require('fs');
const { spawnSync } = require('child_process');
const outbox = require('./lib/fleet-write-outbox.js');
const breaker = require('./lib/fleet-hub-breaker.js');

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const MAX_NONHUB_ATTEMPTS = 8;

// Rows of one task or one child keep their order (child start before child end); other rows may pass a parked one.
function taskKey(r) {
  const a = r && r.argv;
  if (!Array.isArray(a) || !a.length) return `row:${r && r.id}`;
  if (a[0] === 'task' && a[2]) return `task:${a[2]}`;
  if (a[0] === 'child') {
    const flag = (k) => { const i = a.indexOf(k); return i >= 0 && i + 1 < a.length ? String(a[i + 1]) : ''; };
    const child = flag('--child');
    if (child) return `child:${flag('--seat')}:${flag('--session')}:${child}`;
  }
  return `row:${r.id}`;
}

function main(env = process.env) {
  const p = outbox.paths(env);
  if (!outbox.takeLock(p.lock)) return 0;
  const minMs = num(env.AUTOPILOT_OUTBOX_BACKOFF_MIN_MS, 2000);
  const maxMs = num(env.AUTOPILOT_OUTBOX_BACKOFF_MAX_MS, 30000);
  const idleMs = num(env.AUTOPILOT_OUTBOX_IDLE_EXIT_MS, 10 * 60 * 1000);
  const sendMs = num(env.AUTOPILOT_OUTBOX_SEND_TIMEOUT_MS, 5000);
  const started = Date.now();
  const deadAgeMs = num(env.AUTOPILOT_OUTBOX_DEAD_AGE_MS, 24 * 60 * 60 * 1000);
  const nonHub = new Map(); // row id -> { n, due, iv }: refusal count, next eligible ts, current interval
  let backoff = minMs;
  try {
    while (Date.now() - started < idleMs) {
      // Seat-identity rows (`send`, `task`) are sent by flushSeat in the seat's own process: the detached
      // drainer has no fleet ancestry, so fleet rejects them unattributed. Only identity-free rows drain here.
      const rows = outbox.pending(env).filter((r) => !outbox.needsSeat(r));
      if (!rows.length) {
        outbox.compact(env);
        try { fs.unlinkSync(p.stamp); } catch { /* absent */ } // clean exit: the next enqueue may kick at once
        outbox.releaseLock(p.lock);
        if (!outbox.pending(env).some((r) => !outbox.needsSeat(r)) || !outbox.takeLock(p.lock)) return 0;
        continue;
      } // nothing identity-free left: seat rows are flushSeat's, never spin
      let hubDown = false;
      let anySuccess = false;
      let nearestDue = Infinity; // next eligible ts among the rows held back this pass
      const parked = new Set(); // task keys rejected (or not yet due) this pass: their rows wait, others flow
      for (const r of rows) {
        // dup/superseded/dead done records never carry `h`: only an rc 0 send may seed the content dedupe,
        // else a dup mark would erase the never-sent row it duplicates (10 min of lost sends).
        if (r._dup) { outbox.appendLocked(p, p.done, { id: r.id, ts: Date.now(), dup: true }); continue; }
        const key = taskKey(r);
        // Ordered row (`after`): hold until the predecessor is delivered; block it for good
        // when the predecessor is dead or blocked — same rule flushSeat applies to seat rows.
        if (r.after) {
          const afterSt = outbox.afterStateOf(p, r.after);
          if (afterSt === 'pending') { parked.add(key); nearestDue = Math.min(nearestDue, Date.now() + minMs); continue; }
          if (afterSt === 'gone') {
            outbox.appendLocked(p, p.dead, { ...r, dead_at: Date.now(), status: null, reason: `blocked_after:${r.after}` });
            outbox.appendLocked(p, p.done, { id: r.id, ts: Date.now(), blocked: true, after: r.after });
            continue;
          }
        }
        if (parked.has(key)) continue;
        const st = nonHub.get(r.id);
        if (st && Date.now() < st.due) { parked.add(key); nearestDue = Math.min(nearestDue, st.due); continue; } // not due: held, its taskKey waits with it
        const g = breaker.begin(env, r.bin);
        if (g.open) { hubDown = true; break; }
        const res = spawnSync(r.bin, r.argv, {
          input: r.stdin == null ? undefined : r.stdin, encoding: 'utf8', killSignal: 'SIGKILL',
          // A probe send gets the full send timeout: a slow but alive hub must be able to close the breaker.
          timeout: sendMs, stdio: ['pipe', 'ignore', 'pipe'], env: { ...env, ...(r.env || {}) },
        });
        const failed = breaker.isHubFailure({ timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'), signal: res.signal, status: res.status });
        breaker.report(env, r.bin, g, failed);
        if (!res.error && res.status === 0) { outbox.appendLocked(p, p.done, { id: r.id, h: r.h, ts: Date.now() }); anySuccess = true; continue; }
        if (failed || (res.error && res.error.code !== 'ENOENT' && res.error.code !== 'EACCES')) { hubDown = true; break; }
        const reason = String(res.stderr || '').slice(0, 300);
        const fst = nonHub.get(r.id) || { n: 0, due: 0, iv: minMs };
        fst.n += 1;
        // task_terminal (as the refused reason): the task is finished, so this row can never succeed:
        // dead-letter at once, no 24 h wait. Other refusals dead-letter only when both old (> 24 h) and
        // failed >= 8 times: a fast rc 1/2 during a hub outage (connection refused) must not lose the row.
        if (outbox.isTerminalRefusal(reason) || (fst.n >= MAX_NONHUB_ATTEMPTS && Date.now() - r.ts > deadAgeMs)) {
          outbox.appendLocked(p, p.dead, { ...r, dead_at: Date.now(), status: res.status, reason });
          outbox.appendLocked(p, p.done, { id: r.id, ts: Date.now(), dead: true });
          nonHub.delete(r.id);
          continue;
        }
        // Refused rows pace themselves in memory: next try after minMs, doubling up to maxMs, so a stream of
        // successes on other rows cannot re-spam every refused row each pass.
        fst.due = Date.now() + fst.iv;
        nearestDue = Math.min(nearestDue, fst.due);
        fst.iv = Math.min(maxMs, fst.iv * 2);
        nonHub.set(r.id, fst);
        parked.add(taskKey(r)); // park this taskKey for the rest of the pass; other tasks/children still flow
      }
      // A success only resets the wait to the minimum; the pass still falls through to the wait below, so rows
      // held on their own next-eligible time are not retried hot. A pass with no success (hub down or a parked
      // row) grows the backoff; a dup-only pass made progress, so fall through to the next pass.
      if (anySuccess) backoff = minMs;
      if (hubDown || parked.size) {
        sleep(Math.max(50, Math.min(nearestDue - Date.now(), backoff)));
        backoff = Math.min(maxMs, backoff * 2);
      }
    }
  } finally {
    outbox.releaseLock(p.lock);
  }
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(); } catch { process.exitCode = 0; }
}
module.exports = { main, compact: outbox.compact };
