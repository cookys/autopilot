'use strict';
// Hook-side fleet write outbox (R8 S3). A hook never waits for the hub on an advisory write: it appends ONE
// JSON line (the real argv + stdin) to a local append-only journal and returns; a detached drainer
// (scripts/fleet-outbox-drain.js) sends the rows in order and records each id in a second append-only `done`
// journal only after the send succeeded (rc 0).
// State: stateDir(env)/fleet-write-outbox/<seat>/{outbox.jsonl,done.jsonl,dead.jsonl,drain.lock,kick.stamp,
//   flush.lock,flush.stamp,flush-fails.json}, dir 0700, files 0600. <seat> is FLEET_SEAT sanitized
// ([A-Za-z0-9._-] kept, else '_'; missing/empty/./.. -> '_noseat'), so seats on one account never share a queue
// and the queue survives reboots (state dir, not the runtime tmp dir). The legacy shared location under
// stateBase() is never read, moved or deleted. Rows needing seat identity (`send`, `task`) are sent by the seat
// itself via flushSeat() in the foreground; the detached drainer only sends identity-free rows.
// Delivery is AT-LEAST-ONCE. `fleet` offers no idempotency key for task/event writes (checked `fleet --help`), so:
//   - every row has a unique id; the drainer records `{id, h, ts}` in done.jsonl only after rc 0, and skips a row
//     whose id is done, and a row whose content hash `h` (bin+argv+stdin) was DELIVERED (rc 0) in the last 10 min;
//     dup/superseded/dead done records carry no `h`, so a refused row never erases its unsent duplicate;
//   - a crash between the send and the done mark resends that ONE row on restart. Every moved write is safe to
//     repeat: event emit carries event_id, task update/comment text carries run id / sha.
// Writes the hook reads back (patrol floor-event, advisory-relay claim/verify, finish-triage --accept) are not moved.
// A row may carry `after: <row id>`: it is sent only once that row is delivered (done), and is blocked (dead,
// reason `blocked_after:<id>`) when the predecessor is dead or blocked — same in flushSeat and the drainer. Rows
// without `after` behave exactly as before. An optional `purpose` rides the row for the caller's reporting.
// AUTOPILOT_WRITE_OUTBOX=0 -> enqueue() returns {ok:false, why:'off'} and the caller sends synchronously as before.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { stateDir } = require('./state-dir.js');
const breaker = require('./fleet-hub-breaker.js');

const MAX_BYTES = 5 * 1024 * 1024;
const KICK_MIN_MS = 5000;
const DEDUPE_MS = 10 * 60 * 1000;
const DEAD_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_SEAT_FAILS = 8;
const SEAT_SEND_CAP_MS = 1500;
// fleet answers `refused: <reason>` on stderr. Only these reasons can never succeed (dead-letter at once);
// progress text may mention the words, so the match is anchored to the reason field, not a substring.
// `task_unknown` is deliberately NOT terminal: a hub cut off from the seat, or one whose local replica has
// not received the task yet, answers task_unknown too — that row goes through the 8-fails/24 h rule instead.
// `done_when_cmd_evidence_requester_only` IS terminal: the requester-only rule refuses this attach for good.
const DEAD_REFUSAL_RE = /refused: (task_terminal|not_assignee|done_when_cmd_evidence_requester_only)\b/;
// `done_when_evidence_exists` is NOT a failure at all: the evidence this attach would add is already on
// the ticket (a prior attach landed; done-when is idempotent). The row is as good as delivered — it is
// recorded done (with h, so a later duplicate row still dedupes), never counted as a failure, and the
// rows behind it follow it as after a normal success.
const EVIDENCE_EXISTS_RE = /refused: done_when_evidence_exists\b/;
const UNATTRIBUTED_RE = /unattributed/;
/** True when a refused row's stderr is a terminal refusal: the row can never succeed. Shared with the drainer. */
function isTerminalRefusal(stderr) { return DEAD_REFUSAL_RE.test(String(stderr)); }
/** True when the refusal means the row already achieved its effect (the evidence is on the ticket). */
function isEvidenceExistsRefusal(stderr) { return EVIDENCE_EXISTS_RE.test(String(stderr)); }
/** True when the refusal means this process has no seat identity: every row would be refused the same way. */
function isUnattributedRefusal(stderr) { return UNATTRIBUTED_RE.test(String(stderr)); }

const posNum = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

// obsfold-1224 (M1/T1): rows enqueued by an OLDER build may still carry long hex in their
// stored argv. shortenRowArgv re-applies lib/fleet-task.js's shortHex to a `task` row's text
// args at send time (the same rule the seatWrite entry applies to new rows), so a legacy row
// cannot walk into a secret_detected refusal and block the rows chained behind it.
// `task done-when ... attach` keeps every arg — its commit argument must stay FULL. The
// require is deferred: fleet-task.js lazily requires fleet-seat-write.js, which requires
// this module — resolving shortHex on first send keeps the cycle out of load order.
let _ftShortHex = null;
function shortenRowArgv(argv) {
  if (!Array.isArray(argv) || argv[0] !== 'task' || argv[1] === 'done-when') return argv;
  if (!_ftShortHex) _ftShortHex = require('./fleet-task.js').shortHex;
  return argv.map((a, i) => (i >= 3 && typeof a === 'string' ? _ftShortHex(a) : a));
}

/** FLEET_SEAT made safe as one directory name; anything unusable becomes '_noseat'. */
function seatName(env = process.env) {
  const s = String((env && env.FLEET_SEAT) || '').replace(/[^A-Za-z0-9._-]/g, '_');
  return s && s !== '.' && s !== '..' ? s : '_noseat';
}

function seatDir(env = process.env) {
  return path.join(stateDir(env), 'fleet-write-outbox', seatName(env));
}

function dir(env = process.env) {
  const d = seatDir(env);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch { /* ignore */ }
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
    flushLock: path.join(d, 'flush.lock'),
    flushStamp: path.join(d, 'flush.stamp'),
    fails: path.join(d, 'flush-fails.json'),
  };
}

/** Identity-needing rows: the detached drainer runs as nobody's ancestor, so fleet rejects them unattributed. */
function needsSeat(row) {
  const a = row && row.argv;
  return Array.isArray(a) && a.length > 0 && (a[0] === 'send' || a[0] === 'task');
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

/** A lock file holds `<pid>:<starttime>`. Empty and younger than 5 s = a writer mid-flight = held.
 *  `goneAsNull`: the lock file vanished while reading (released between our link() and this read) -> null,
 *  so the caller retries the acquire instead of renaming a new owner's lock away. */
function lockHeld(lock, goneAsNull = false) {
  try {
    const raw = fs.readFileSync(lock, 'utf8').trim();
    if (!raw) return Date.now() - fs.statSync(lock).mtimeMs < EMPTY_LOCK_GRACE_MS;
    const [pidS, start] = raw.split(':');
    const pid = parseInt(pidS, 10);
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return !start || !procStart(pid) || procStart(pid) === start;
  } catch (e) { if (goneAsNull && e && e.code === 'ENOENT') return null; return Boolean(e && e.code === 'EPERM'); }
}

/** Take the drainer lock atomically: the full content is written to a tmp file, then link()ed to the lock name. */
function takeLock(lock) {
  const tmp = `${lock}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${process.pid}:${procStart(process.pid)}`, { mode: 0o600 });
  try {
    for (let i = 0; i < 3; i++) {
      try { fs.linkSync(tmp, lock); return true; } catch (e) {
        if (!e || e.code !== 'EEXIST') return false;
        const st = lockHeld(lock, true);
        if (st === null) continue; // released meanwhile: link again, never rename a new owner's lock away
        if (st) return false;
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

/** Append one record to a journal, under the append lock shared with compact. */
function appendLocked(p, file, rec) {
  const buf = Buffer.from(`${JSON.stringify(rec)}\n`);
  withAppendLock(p, () => {
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.writeSync(fd, buf, 0, buf.length); } finally { fs.closeSync(fd); }
  });
}

/** All rows done: shrink the journals. enqueue and compact share the append lock, so no hook append can fall
 *  between the read and the rewrite; the kept rows are written to a tmp file and renamed over the live file. */
function compact(env) {
  const p = paths(env);
  try {
    withAppendLock(p, () => {
      const doneIds = new Set(readJsonl(p.done).map((d) => d.id));
      const keep = readJsonl(p.outbox).filter((r) => r && r.id && !doneIds.has(r.id));
      const tmp = `${p.outbox}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, keep.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
      fs.renameSync(tmp, p.outbox);
      if (!keep.length) fs.writeFileSync(p.done, '', { mode: 0o600 });
    });
  } catch { /* lock busy: compact next round */ }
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
      try { if (fs.statSync(p.outbox).size > MAX_BYTES) { if (!needsSeat(row)) kick(env); return { ok: false, why: 'full' }; } } catch { /* absent */ } // kick: wake an exited drainer so the backlog compacts
    }
    const id = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    const rec = { id, h: hashOf(row.bin, row.argv, row.stdin), ts: Date.now(), bin: row.bin, argv: row.argv };
    if (row.stdin != null) rec.stdin = row.stdin;
    if (row.env) rec.env = row.env;
    // Ordered rows (ticket 01M9TH43500T3NVNW7517GKB3V): `after` = the row id this row must
    // follow — flushSeat/the drainer send it only once that row is delivered, and block it
    // when the predecessor is dead or blocked. `purpose` is the human-readable why the
    // caller's result file lists (e.g. ticket-run's writeback / close).
    if (row.after) rec.after = row.after;
    if (row.purpose) rec.purpose = row.purpose;
    const buf = Buffer.from(`${JSON.stringify(rec)}\n`);
    withAppendLock(p, () => {
      fd = fs.openSync(p.outbox, 'a', 0o600);
      fs.writeSync(fd, buf, 0, buf.length);
      fs.closeSync(fd);
      fd = undefined;
    });
    if (!needsSeat(row)) kick(env); // seat rows are sent by flushSeat in this seat's own process, not the drainer
    return { ok: true, id };
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    return { ok: false, why: e && e.message ? e.message : 'error' };
  }
}

/** 'pending' | 'ok' | 'gone' for the row id an `after` field points at: gone = the predecessor
 *  was dead-lettered or blocked, so a dependent row can never be delivered and must be
 *  blocked in its turn (traced, never sent). No done record yet = still pending. */
function afterStateOf(p, afterId) {
  const rec = readJsonl(p.done).find((d) => d && d.id === afterId);
  if (rec) return rec.dead || rec.blocked ? 'gone' : 'ok';
  // No done record: compact() wipes the done journal once the outbox empties, so a predecessor
  // delivered before that compact leaves no done trace at all. The remaining journals decide:
  // still queued in the outbox -> pending; traced in the dead journal (dead or blocked) -> gone;
  // in neither -> delivered and compacted away -> ok.
  if (readJsonl(p.outbox).some((r) => r && r.id === afterId)) return 'pending';
  if (readJsonl(p.dead).some((r) => r && r.id === afterId)) return 'gone';
  return 'ok';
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

/** Like pending(), but never creates the seat dir: a seat with no queue yet reads as [].
 *  Read-only probes (who else is parked?) must not materialize the dir as a side effect. */
function pendingIfPresent(env = process.env) {
  try { if (!fs.statSync(path.join(seatDir(env), 'outbox.jsonl')).size) return []; } catch { return []; }
  return pending(env);
}

/** Per-row seat-send failure counts, keyed by row id; dead-letter at >= 8 failures once older than 24 h. */
function readFails(p) {
  try { const v = JSON.parse(fs.readFileSync(p.fails, 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
function writeFails(p, fails) {
  const tmp = `${p.fails}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(fails), { mode: 0o600 }); fs.renameSync(tmp, p.fails); } catch { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

/**
 * flushSeat(env, {maxRows, budgetMs, minGapMs}) -> result, synchronously, never throws.
 * Seat-identity rows only, sent in the calling (seat) process so fleet attributes them to this seat.
 * Returns {ok, sent, dead, superseded} or {ok:false, why} on an early exit (off, empty, locked, throttled).
 */
function flushSeat(env = process.env, { maxRows = 3, budgetMs = 2000, minGapMs = 0, wroteTask = '' } = {}) {
  try {
    if (env.AUTOPILOT_WRITE_OUTBOX === '0') return { ok: false, why: 'off' };
    const p = paths(env);
    let st;
    try { st = fs.statSync(p.outbox); } catch { return { ok: false, why: 'empty' }; }
    if (!st.size) return { ok: false, why: 'empty' };
    if (!takeLock(p.flushLock)) return { ok: false, why: 'locked' };
    try {
      if (minGapMs > 0) {
        try { if (Date.now() - fs.statSync(p.flushStamp).mtimeMs < minGapMs) return { ok: false, why: 'throttled' }; } catch { /* no stamp yet */ }
      }
      try { fs.writeFileSync(p.flushStamp, String(Date.now()), { mode: 0o600 }); } catch { /* best effort */ }
      const deadline = Date.now() + posNum(budgetMs, 2000);
      let sent = 0, dead = 0, superseded = 0, tried = 0;
      const fails = readFails(p);
      let rows = pending(env).filter((r) => needsSeat(r));
      if (rows.length > 1 || (rows.length && wroteTask)) { // a `task update` for one task: only the newest row is worth sending. Before the
        // content-dup filter: with A,B,A the last A must survive, not be dropped as a dup of the superseded first A.
        const lastIdx = new Map();
        rows.forEach((r, i) => { if (Array.isArray(r.argv) && r.argv[0] === 'task' && r.argv[1] === 'update' && r.argv[2]) lastIdx.set(r.argv[2], i); });
        if (wroteTask) lastIdx.set(wroteTask, -1); // the seat itself just wrote this task: every queued update is older
        rows = rows.filter((r, i) => {
          // Only a row older than this process's start is stale progress: a row enqueued after we started
          // may carry newer content than the write that fired this flush, so it stays.
          if (Array.isArray(r.argv) && r.argv[0] === 'task' && r.argv[1] === 'update' && r.argv[2] && lastIdx.get(r.argv[2]) !== i && (r.ts || 0) < performance.timeOrigin) {
            try { appendLocked(p, p.done, { id: r.id, ts: Date.now(), superseded: true }); superseded += 1; } catch { /* next round */ }
            return false;
          }
          return true;
        });
      }
      // Content duplicates, recomputed on the surviving rows: a row is a dup only when the same content was
      // already delivered (a done record with `h` — written on rc 0 only) or an earlier surviving row is about
      // to deliver it. done records for dup/superseded/dead never carry `h`: a refused row must not erase the
      // never-sent row it was a duplicate of.
      const nowMs = Date.now();
      const recentH = new Set(readJsonl(p.done).filter((d) => d.h && nowMs - d.ts < DEDUPE_MS).map((d) => d.h));
      const seenH = new Set();
      rows = rows.filter((r) => {
        if (r.h && (recentH.has(r.h) || seenH.has(r.h))) {
          try { appendLocked(p, p.done, { id: r.id, ts: Date.now(), dup: true }); } catch { /* next round */ }
          return false;
        }
        if (r.h) seenH.add(r.h);
        return true;
      });
      for (const r of rows) {
        if (sent >= maxRows || Date.now() >= deadline) break;
        if (r.after) {
          // Ordered row: hold its place until the predecessor is delivered; block it for
          // good when the predecessor can never be delivered (dead/blocked). A held row
          // burns neither a send nor budget — it is simply not this flush's yet.
          const afterSt = afterStateOf(p, r.after);
          if (afterSt === 'pending') continue;
          if (afterSt === 'gone') {
            try {
              appendLocked(p, p.dead, { ...r, dead_at: Date.now(), status: null, reason: `blocked_after:${r.after}` });
              appendLocked(p, p.done, { id: r.id, ts: Date.now(), blocked: true, after: r.after });
              dead += 1;
            } catch { /* next round */ }
            continue;
          }
        }
        const remaining = Math.min(SEAT_SEND_CAP_MS, deadline - Date.now());
        if (tried && remaining < 750) break; // too little budget left for a fair try: next flush
        tried += 1;
        const sendArgv = shortenRowArgv(r.argv);
        const g = breaker.begin(env, r.bin);
        if (g.open) break; // hub down: leave the row for a later flush
        const res = spawnSync(r.bin, sendArgv, {
          input: r.stdin == null ? undefined : r.stdin, encoding: 'utf8', killSignal: 'SIGKILL',
          timeout: remaining, stdio: ['pipe', 'ignore', 'pipe'], env: { ...env, ...(r.env || {}) },
        });
        const failed = breaker.isHubFailure({ timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'), signal: res.signal, status: res.status });
        // A failure on the FIRST row is a real hub verdict (it had the full remaining budget to answer);
        // from the second row on, a cut-short send is our own budget, not hub evidence: release, no report.
        if (failed && tried > 1 && remaining < SEAT_SEND_CAP_MS) { breaker.release(env, r.bin, g); break; } // cut short by our own budget: no hub verdict
        breaker.report(env, r.bin, g, failed);
        if (!res.error && res.status === 0) {
          try { appendLocked(p, p.done, { id: r.id, h: r.h, ts: Date.now() }); sent += 1; delete fails[r.id]; } catch { break; }
          continue;
        }
        if (failed || (res.error && res.error.code !== 'ENOENT' && res.error.code !== 'EACCES')) break; // hub unanswered: keep the row, stop
        const stderr = String(res.stderr || '');
        if (isUnattributedRefusal(stderr)) break; // this process has no seat identity: stop the flush, keep every row
        if (isTerminalRefusal(stderr)) {
          const reason = stderr.slice(0, 300);
          try {
            appendLocked(p, p.dead, { ...r, dead_at: Date.now(), status: res.status, reason });
            appendLocked(p, p.done, { id: r.id, ts: Date.now(), dead: true });
            dead += 1; delete fails[r.id];
          } catch { /* next round */ }
          continue;
        }
        if (isEvidenceExistsRefusal(stderr)) {
          // The evidence is already on the ticket: this attach's effect is achieved. Record it
          // done exactly like an rc 0 send (with h — a later duplicate row must dedupe), count
          // it as sent, and let the rows chained behind it proceed.
          try { appendLocked(p, p.done, { id: r.id, h: r.h, ts: Date.now() }); sent += 1; delete fails[r.id]; } catch { break; }
          continue;
        }
        // Other refusal: skip this row, keep it for next time; dead-letter only at >= 8 fails past 24 h.
        const n = ((fails[r.id] && fails[r.id].n) || 0) + 1;
        fails[r.id] = { n, first: (fails[r.id] && fails[r.id].first) || Date.now() };
        if (n >= MAX_SEAT_FAILS && Date.now() - (r.ts || fails[r.id].first) > DEAD_AGE_MS) {
          try {
            appendLocked(p, p.dead, { ...r, dead_at: Date.now(), status: res.status, reason: stderr.slice(0, 300) });
            appendLocked(p, p.done, { id: r.id, ts: Date.now(), dead: true });
            dead += 1; delete fails[r.id];
          } catch { /* next round */ }
        }
      }
      writeFails(p, fails);
      if (!pending(env).length) compact(env);
      return { ok: true, sent, dead, superseded };
    } finally { releaseLock(p.flushLock); }
  } catch { return { ok: false, why: 'error' }; }
}

module.exports = { enqueue, kick, pending, pendingIfPresent, afterStateOf, paths, readJsonl, lockHeld, takeLock, releaseLock, withAppendLock, procStart, hashOf, MAX_BYTES, DEDUPE_MS, needsSeat, seatName, seatDir, compact, flushSeat, appendLocked, isTerminalRefusal, isUnattributedRefusal, isEvidenceExistsRefusal };
