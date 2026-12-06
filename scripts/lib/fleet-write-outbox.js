'use strict';
// Hook-side fleet write outbox (R8 S3). A hook never waits for the hub on an advisory write: it appends ONE
// JSON line (the real argv + stdin) to a local append-only journal and returns; a detached drainer
// (scripts/fleet-outbox-drain.js) sends the rows in order and records each id in a second append-only `done`
// journal only after the send succeeded (rc 0).
// State: ${AUTOPILOT_LIVE_DIR || XDG_RUNTIME_DIR/autopilot}/fleet-write-outbox/{outbox.jsonl,done.jsonl,dead.jsonl,
//   drain.lock,kick.stamp}, dir 0700, files 0600. Same base as the hub breaker (fleet-hub-breaker.stateBase).
// Delivery is AT-LEAST-ONCE. `fleet` offers no idempotency key for task/event writes (checked `fleet --help`), so:
//   - every row has a unique id; the drainer records `{id, h, ts}` in done.jsonl only after rc 0, and skips a row
//     whose id is done, and a row whose content hash `h` (bin+argv+stdin) was done in the last 10 min;
//   - a crash between the send and the done mark resends that ONE row on restart. Every moved write is safe to
//     repeat: event emit carries event_id, task update/comment text carries run id / sha.
// Writes the hook reads back (patrol floor-event, advisory-relay claim/verify, finish-triage --accept) are not moved.
// AUTOPILOT_WRITE_OUTBOX=0 -> enqueue() returns {ok:false, why:'off'} and the caller sends synchronously as before.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { stateBase } = require('./fleet-hub-breaker.js');

const MAX_BYTES = 5 * 1024 * 1024;
const KICK_MIN_MS = 5000;
const DEDUPE_MS = 10 * 60 * 1000;

function dir(env = process.env) {
  const d = path.join(stateBase(env), 'fleet-write-outbox');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function paths(env = process.env) {
  const d = dir(env);
  return {
    dir: d,
    outbox: path.join(d, 'outbox.jsonl'),
    done: path.join(d, 'done.jsonl'),
    dead: path.join(d, 'dead.jsonl'),
    lock: path.join(d, 'drain.lock'),
    stamp: path.join(d, 'kick.stamp'),
  };
}

function hashOf(bin, argv, stdin) {
  return crypto.createHash('sha256').update(JSON.stringify([bin, argv, stdin || ''])).digest('hex').slice(0, 24);
}

function readJsonl(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { /* torn line: skip */ }
  }
  return rows;
}

const EMPTY_LOCK_GRACE_MS = 5000;
const APPEND_LOCK_STALE_MS = 5000;

/** Start time of a process (/proc/<pid>/stat field 22), '' where /proc is absent. Tells a reused pid apart. */
function procStart(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19] || '';
  } catch { return ''; }
}

/** A lock file holds `<pid>:<starttime>`. Empty and younger than 5 s = a writer mid-flight = held. */
function lockHeld(lock) {
  try {
    const raw = fs.readFileSync(lock, 'utf8').trim();
    if (!raw) return Date.now() - fs.statSync(lock).mtimeMs < EMPTY_LOCK_GRACE_MS;
    const [pidS, start] = raw.split(':');
    const pid = parseInt(pidS, 10);
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return !start || !procStart(pid) || procStart(pid) === start;
  } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

/** Take the drainer lock atomically: the full content is written to a tmp file, then link()ed to the lock name. */
function takeLock(lock) {
  const tmp = `${lock}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${process.pid}:${procStart(process.pid)}`, { mode: 0o600 });
  try {
    for (let i = 0; i < 3; i++) {
      try { fs.linkSync(tmp, lock); return true; } catch (e) {
        if (!e || e.code !== 'EEXIST') return false;
        if (lockHeld(lock)) return false;
        const moved = `${lock}.${process.pid}.stale`;
        try { fs.renameSync(lock, moved); } catch { continue; } // someone else cleaned it
        if (lockHeld(moved)) { try { fs.linkSync(moved, lock); } catch { /* ignore */ } try { fs.unlinkSync(moved); } catch { /* ignore */ } return false; }
        try { fs.unlinkSync(moved); } catch { /* ignore */ }
      }
    }
    return false;
  } finally { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

function releaseLock(lock) {
  try { if (parseInt(fs.readFileSync(lock, 'utf8'), 10) === process.pid) fs.unlinkSync(lock); } catch { /* ignore */ }
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Short O_EXCL lock shared by enqueue (append) and compact (rewrite): fn() runs alone. Throws if not taken in 500 ms. */
function withAppendLock(p, fn) {
  const lk = `${p.outbox}.lock`;
  const until = Date.now() + 500;
  for (;;) {
    try { fs.closeSync(fs.openSync(lk, 'wx', 0o600)); break; } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lk).mtimeMs > APPEND_LOCK_STALE_MS) fs.unlinkSync(lk); } catch { /* raced */ }
      if (Date.now() > until) throw new Error('append lock busy');
      sleepMs(1);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lk); } catch { /* ignore */ } }
}

/** Start the detached drainer unless one runs or one was started < 5 s ago. Never throws. */
function kick(env = process.env, { force = false } = {}) {
  try {
    if (env.AUTOPILOT_WRITE_OUTBOX_KICK === '0') return false;
    const p = paths(env);
    if (lockHeld(p.lock)) return false;
    if (!force) {
      try { if (Date.now() - fs.statSync(p.stamp).mtimeMs < KICK_MIN_MS) return false; } catch { /* no stamp */ }
    }
    fs.writeFileSync(p.stamp, String(Date.now()), { mode: 0o600 });
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'fleet-outbox-drain.js')], { detached: true, stdio: 'ignore', env });
    child.unref();
    return true;
  } catch { return false; }
}

/**
 * enqueue({bin, argv, stdin?, env?, droppable?}, {env?}) -> {ok:true, id} | {ok:false, why}
 * One O_APPEND write; a failure returns ok:false so the caller falls back to its synchronous send.
 * `env` = extra environment for the replayed spawn (e.g. FLEET_FYI). droppable rows (advisory events) are refused
 * past MAX_BYTES; task writes are never dropped.
 */
function enqueue(row, { env = process.env } = {}) {
  // A queued or sent write to a task makes its cached `task show` stale: drop it first (also when the outbox is off).
  try { require('./task-show-cache.js').forgetTasksIn(row.argv || [], env); } catch { /* cache is optional */ }
  if (env.AUTOPILOT_WRITE_OUTBOX === '0') return { ok: false, why: 'off' };
  let fd;
  try {
    const p = paths(env);
    if (row.droppable) {
      try { if (fs.statSync(p.outbox).size > MAX_BYTES) { kick(env); return { ok: false, why: 'full' }; } } catch { /* absent */ } // kick: wake an exited drainer so the backlog compacts
    }
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    const rec = { id, h: hashOf(row.bin, row.argv, row.stdin), ts: Date.now(), bin: row.bin, argv: row.argv };
    if (row.stdin != null) rec.stdin = row.stdin;
    if (row.env) rec.env = row.env;
    const buf = Buffer.from(`${JSON.stringify(rec)}\n`);
    withAppendLock(p, () => {
      fd = fs.openSync(p.outbox, 'a', 0o600);
      fs.writeSync(fd, buf, 0, buf.length);
      fs.closeSync(fd);
      fd = undefined;
    });
    kick(env);
    return { ok: true, id };
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    return { ok: false, why: e && e.message ? e.message : 'error' };
  }
}

/** Rows still to send, in enqueue order: not done by id, not a content duplicate of a row done < 10 min ago. */
function pending(env = process.env) {
  const p = paths(env);
  const done = readJsonl(p.done);
  const ids = new Set(done.map((d) => d.id));
  const recent = new Set(done.filter((d) => d.h && Date.now() - d.ts < DEDUPE_MS).map((d) => d.h));
  const seen = new Set();
  const firstTs = new Map(); // content hash -> ts of the first pending row with it
  const out = [];
  for (const r of readJsonl(p.outbox)) {
    if (!r || !r.id || ids.has(r.id) || seen.has(r.id)) continue; // seen: the same row appended twice (replay)
    seen.add(r.id);
    const earlier = r.h ? firstTs.get(r.h) : undefined;
    if (r.h && (recent.has(r.h) || (earlier !== undefined && r.ts - earlier < DEDUPE_MS))) { out.push({ ...r, _dup: true }); continue; }
    if (r.h) firstTs.set(r.h, r.ts);
    out.push(r);
  }
  return out;
}

module.exports = { enqueue, kick, pending, paths, readJsonl, lockHeld, takeLock, releaseLock, withAppendLock, procStart, hashOf, MAX_BYTES, DEDUPE_MS };
