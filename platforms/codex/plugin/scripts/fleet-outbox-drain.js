#!/usr/bin/env node
'use strict';
// Detached drainer of the hook write outbox (scripts/lib/fleet-write-outbox.js). Single instance (pid lock).
// Sends rows in enqueue order with the real argv; marks a row done (append to done.jsonl) only after rc 0.
// Hub down (timeout / killed): honours the S2 breaker (no spawn while open), backs off 2 s..30 s, never drops.
// A non-hub failure (fleet answered rc != 0) is retried with backoff; after 8 failures the row is parked behind
// rows of other tasks, and dead-lettered only when it is also older than 24 h (AUTOPILOT_OUTBOX_DEAD_AGE_MS). Exits when empty (after compacting) or after 10 min.
// Env (tests): AUTOPILOT_OUTBOX_BACKOFF_MIN_MS / _MAX_MS / _IDLE_EXIT_MS / _SEND_TIMEOUT_MS.
const fs = require('fs');
const { spawnSync } = require('child_process');
const outbox = require('./lib/fleet-write-outbox.js');
const breaker = require('./lib/fleet-hub-breaker.js');

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const MAX_NONHUB_ATTEMPTS = 8;

function append(file, rec) {
  const buf = Buffer.from(`${JSON.stringify(rec)}\n`);
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.writeSync(fd, buf, 0, buf.length); } finally { fs.closeSync(fd); }
}

// All rows done: shrink the journals. enqueue and compact share the append lock, so no hook append can fall
// between the read and the rewrite; the kept rows are written to a tmp file and renamed over the live file.
function compact(env) {
  const p = outbox.paths(env);
  try {
    outbox.withAppendLock(p, () => {
      const doneIds = new Set(outbox.readJsonl(p.done).map((d) => d.id));
      const keep = outbox.readJsonl(p.outbox).filter((r) => r && r.id && !doneIds.has(r.id));
      const tmp = `${p.outbox}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, keep.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
      fs.renameSync(tmp, p.outbox);
      if (!keep.length) fs.writeFileSync(p.done, '', { mode: 0o600 });
    });
  } catch { /* lock busy: compact next round */ }
}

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
  const nonHub = new Map();
  let backoff = minMs;
  try {
    while (Date.now() - started < idleMs) {
      const rows = outbox.pending(env);
      if (!rows.length) { compact(env); if (!outbox.pending(env).length) return 0; continue; }
      let hubDown = false;
      let failedAny = false;
      const parked = new Set(); // task keys of rows that failed 8+ times this pass: same-task rows wait behind
      for (const r of rows) {
        if (r._dup) { append(p.done, { id: r.id, h: r.h, ts: Date.now(), dup: true }); continue; }
        if (parked.has(taskKey(r))) continue;
        const g = breaker.begin(env, r.bin);
        if (g.open) { hubDown = true; break; }
        const res = spawnSync(r.bin, r.argv, {
          input: r.stdin == null ? undefined : r.stdin, encoding: 'utf8', killSignal: 'SIGKILL',
          // A probe send gets the full send timeout: a slow but alive hub must be able to close the breaker.
          timeout: sendMs, stdio: ['pipe', 'ignore', 'ignore'], env: { ...env, ...(r.env || {}) },
        });
        const failed = breaker.isHubFailure({ timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'), signal: res.signal, status: res.status });
        breaker.report(env, r.bin, g, failed);
        if (!res.error && res.status === 0) { append(p.done, { id: r.id, h: r.h, ts: Date.now() }); backoff = minMs; continue; }
        if (failed || (res.error && res.error.code !== 'ENOENT' && res.error.code !== 'EACCES')) { hubDown = true; break; }
        const n = (nonHub.get(r.id) || 0) + 1;
        nonHub.set(r.id, n);
        // Dead-letter only a row that is both old (> 24 h) and has failed >= 8 times: a fast rc 1/2 during a hub
        // outage (connection refused) must not lose the row.
        if (n >= MAX_NONHUB_ATTEMPTS && Date.now() - r.ts > deadAgeMs) { append(p.dead, { ...r, dead_at: Date.now(), status: res.status }); append(p.done, { id: r.id, ts: Date.now(), dead: true }); continue; }
        failedAny = true;
        if (n >= MAX_NONHUB_ATTEMPTS) { parked.add(taskKey(r)); continue; } // to the tail: other tasks may pass
        break; // keep order: retry this row first
      }
      if (failedAny) hubDown = true;
      if (hubDown) { sleep(backoff); backoff = Math.min(maxMs, backoff * 2); }
    }
  } finally {
    outbox.releaseLock(p.lock);
  }
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(); } catch { process.exitCode = 0; }
}
module.exports = { main, compact };
