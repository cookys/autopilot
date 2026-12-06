#!/usr/bin/env node
'use strict';
// Detached drainer of the hook write outbox (scripts/lib/fleet-write-outbox.js). Single instance (pid lock).
// Sends rows in enqueue order with the real argv; marks a row done (append to done.jsonl) only after rc 0.
// Hub down (timeout / killed): honours the S2 breaker (no spawn while open), backs off 2 s..30 s, never drops.
// A non-hub failure (fleet answered rc != 0) is retried up to 8 times, then the row goes to dead.jsonl and the
// queue moves on. Exits when empty (after compacting) or after 10 min.
// Env (tests): AUTOPILOT_OUTBOX_BACKOFF_MIN_MS / _MAX_MS / _IDLE_EXIT_MS / _SEND_TIMEOUT_MS.
const fs = require('fs');
const { spawnSync } = require('child_process');
const outbox = require('./lib/fleet-write-outbox.js');
const breaker = require('./lib/fleet-hub-breaker.js');

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const MAX_NONHUB_ATTEMPTS = 8;

function takeLock(lock) {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch {
      if (outbox.lockHeld(lock)) return false;
      try { fs.unlinkSync(lock); } catch { /* raced */ }
    }
  }
  return false;
}

function append(file, rec) {
  const buf = Buffer.from(`${JSON.stringify(rec)}\n`);
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.writeSync(fd, buf, 0, buf.length); } finally { fs.closeSync(fd); }
}

// All rows done: shrink the journals. A hook may be appending right now: rename, give late writers a moment, then
// put back any row of the old file that is not done (never lose it).
function compact(env) {
  const p = outbox.paths(env);
  const old = `${p.outbox}.${process.pid}.old`;
  try { fs.renameSync(p.outbox, old); } catch { return; }
  sleep(30);
  const doneIds = new Set(outbox.readJsonl(p.done).map((d) => d.id));
  const keep = outbox.readJsonl(old).filter((r) => r && r.id && !doneIds.has(r.id));
  if (keep.length) fs.appendFileSync(p.outbox, keep.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  else try { fs.writeFileSync(p.done, '', { mode: 0o600 }); } catch { /* ignore */ }
  try { fs.unlinkSync(old); } catch { /* ignore */ }
}

function main(env = process.env) {
  const p = outbox.paths(env);
  if (!takeLock(p.lock)) return 0;
  const minMs = num(env.AUTOPILOT_OUTBOX_BACKOFF_MIN_MS, 2000);
  const maxMs = num(env.AUTOPILOT_OUTBOX_BACKOFF_MAX_MS, 30000);
  const idleMs = num(env.AUTOPILOT_OUTBOX_IDLE_EXIT_MS, 10 * 60 * 1000);
  const sendMs = num(env.AUTOPILOT_OUTBOX_SEND_TIMEOUT_MS, 5000);
  const started = Date.now();
  const nonHub = new Map();
  let backoff = minMs;
  try {
    while (Date.now() - started < idleMs) {
      const rows = outbox.pending(env);
      if (!rows.length) { compact(env); if (!outbox.pending(env).length) return 0; continue; }
      let hubDown = false;
      for (const r of rows) {
        if (r._dup) { append(p.done, { id: r.id, h: r.h, ts: Date.now(), dup: true }); continue; }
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
        if (n >= MAX_NONHUB_ATTEMPTS) { append(p.dead, { ...r, dead_at: Date.now(), status: res.status }); append(p.done, { id: r.id, ts: Date.now(), dead: true }); continue; }
        hubDown = true; break; // keep order: retry this row first
      }
      if (hubDown) { sleep(backoff); backoff = Math.min(maxMs, backoff * 2); }
    }
  } finally {
    try { if (fs.readFileSync(p.lock, 'utf8') === String(process.pid)) fs.unlinkSync(p.lock); } catch { /* ignore */ }
  }
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(); } catch { process.exitCode = 0; }
}
module.exports = { main };
