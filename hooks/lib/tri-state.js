'use strict';
/**
 * tri-state — the three verdicts of a gate that judges fleet state (hook-slim plan section 2, PM ruling 01M99DS50K).
 *
 *   pass     the state was read and nothing is wrong.
 *   unknown  the state could not be read, or the read is older than FRESH_MS. A reminder-class gate ALLOWS and writes
 *            one audit row `verdict: unknown_allow` (gate, reason, age of the read). It never blocks a Stop.
 *   block    the state was read at most FRESH_MS ago and it is wrong. The block carries `evidence_at_ms` (when that
 *            read succeeded) and its text ends with evidenceLine(): which source, read at what time, how long ago.
 *
 * Classes (docs/hook-gate-classes.md lists every gate):
 *   reminder      allow-on-unknown. On Stop it is hint-only: the text goes to the advisory queue, never `decision: block`.
 *   action-guard  deny-on-unknown, but it denies only the tool call it guards (PreToolUse); it never blocks a Stop.
 *
 * hint(): one row in the session's advisory queue (hooks/advisory-relay.js hands it to the model on the next
 * UserPromptSubmit). The same gate + text is queued at most once per HINT_DEDUPE_MS per session.
 * Nothing here throws and nothing here starts a process.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FRESH_MS = 60 * 1000;
const HINT_DEDUPE_MS = 10 * 60 * 1000;
const QUEUE_MAX_ENTRIES = 50;
// One shared cold-read budget for Stop reminders (hook-slim): stop-aggregator starts one wall-clock deadline
// before spawning its members so every Stop reminder shares that budget instead of each paying a full 1 s timeout.
const STOP_REMINDER_BUDGET_MS = 200;
const STOP_REMINDER_DEADLINE_ENV = 'AUTOPILOT_STOP_REMINDER_DEADLINE_MS';

function stopReminderDeadline(env = process.env, nowMs = Date.now()) {
  const raw = env && env[STOP_REMINDER_DEADLINE_ENV];
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n) && n > 0) return n;
  }
  return nowMs + STOP_REMINDER_BUDGET_MS;
}

function stopReminderLeftMs(env = process.env, nowMs = Date.now()) {
  return Math.max(0, stopReminderDeadline(env, nowMs) - nowMs);
}

/** True when a read that succeeded at atMs may still back a block at nowMs. */
function fresh(atMs, nowMs = Date.now()) {
  return Number.isFinite(atMs) && atMs <= nowMs + 1000 && nowMs - atMs <= FRESH_MS;
}

function hhmmss(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Fixed last line of a block: what was read and when. */
function evidenceLine(source, atMs, nowMs = Date.now()) {
  return `依據：${source || '讀取結果'} 產生於 ${hhmmss(atMs)}（${Math.max(0, Math.round((nowMs - atMs) / 1000))} 秒前）`;
}

/**
 * Total gate for one member verdict. member = {unknown?, evidence_at_ms?, requireEvidence?}.
 * Returns {verdict: 'block'} or {verdict: 'unknown', why}. A block survives only when it is not marked unknown and,
 * where evidence is given or required, that evidence is fresh.
 */
function judgeBlock(member, nowMs = Date.now()) {
  if (member.unknown) return { verdict: 'unknown', why: 'member reported unknown state' };
  const at = member.evidence_at_ms;
  if (at === undefined || at === null) {
    return member.requireEvidence ? { verdict: 'unknown', why: 'block without evidence_at_ms' } : { verdict: 'block' };
  }
  if (!fresh(Number(at), nowMs)) return { verdict: 'unknown', why: `evidence is ${Math.round((nowMs - Number(at)) / 1000)} s old (limit ${FRESH_MS / 1000} s)` };
  return { verdict: 'block' };
}

/** One audit row for an unknown that was allowed. extra may carry age_ms / session / task. */
function auditUnknownAllow(env, gate, why, extra = {}) {
  try {
    const agg = require('../stop-aggregator-lib.js');
    agg.appendRow(agg.auditPath(env), { at: new Date().toISOString(), session: null, task: null, ...extra, gate, verdict: 'unknown_allow', reason: `unknown_allow: ${why}` });
    return true;
  } catch { return false; }
}

function liveBase() {
  return require('../../scripts/lib/live-state-dir.js').resolveLiveDir({ warn: () => {} }).base;
}

function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

function readLockToken(file) {
  return String(fs.readFileSync(file, 'utf8')).trim();
}

function tokenPid(token) {
  const pid = Number(String(token || '').split('.')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return !(e && e.code === 'ESRCH'); }
}

// ENOENT means the lock vanished between the stat and the read (the holder released, or a
// waiter is about to create it). That is not a dead holder: return false so the caller retries
// the create instead of unlinking a lock another process just made.
function hintHolderGone(lock) {
  let pid;
  try { pid = tokenPid(readLockToken(lock)); }
  catch { return false; }
  if (pid === null) return false;
  return !pidAlive(pid);
}

// Per-session lock around the seen file and the queue. A dead holder is taken over at once;
// a lock older than HINT_LOCK_STALE_MS is taken over too, by renaming that exact file to a
// unique tombstone and rechecking its pid/token. Waiters retry until HINT_LOCK_WAIT_MS.
// Only past that bound does the caller fall open to the unlocked update (acquireHintLock
// returns null). 45 waiters polling every 5 ms overrun the old 200 ms bound and the unlocked
// write drops rows, so the bound covers that burst.
const HINT_LOCK_WAIT_MS = 1500;
const HINT_LOCK_STALE_MS = 2000;

function acquireHintLock(lock) {
  const deadline = Date.now() + HINT_LOCK_WAIT_MS;
  const giveUp = () => Date.now() >= deadline;
  for (;;) {
    const token = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try { fs.writeSync(fd, token); } catch { /* token only helps a later takeover */ }
      return { fd, lock, token };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        if (giveUp()) return null;
        sleepMs(5);
        continue;
      }
      let observed = null;
      let stale = false;
      try {
        const st = fs.statSync(lock);
        observed = readLockToken(lock);
        stale = Date.now() - st.mtimeMs > HINT_LOCK_STALE_MS || hintHolderGone(lock);
      } catch (e) {
        if (e && e.code === 'ENOENT') continue;
        if (giveUp()) return null;
        sleepMs(5);
        continue;
      }
      if (stale) {
        const tomb = `${lock}.tomb.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        try { fs.renameSync(lock, tomb); }
        catch {
          if (giveUp()) return null;
          sleepMs(5);
          continue;
        }
        let moved = null;
        try { moved = readLockToken(tomb); } catch { moved = null; }
        if (moved !== observed) {
          try { fs.renameSync(tomb, lock); } catch { /* a newer lock owns the path */ }
          if (giveUp()) return null;
          sleepMs(5);
          continue;
        }
        try { fs.unlinkSync(tomb); } catch { /* already gone */ }
        continue;
      }
      if (giveUp()) return null;
      sleepMs(5);
    }
  }
}

function releaseHintLock(held) {
  if (!held) return;
  try { fs.closeSync(held.fd); } catch { /* already closed */ }
  // A stale takeover may already own this path. Unlink only while it still holds our token.
  try {
    if (readLockToken(held.lock) === held.token) fs.unlinkSync(held.lock);
  } catch { /* taken over or already gone */ }
}

function writeHint(base, sid, gate, text, key, nowMs) {
  const seenFile = path.join(base, 'gate-hints', `${sid}.json`);
  let seen = {};
  try { const j = JSON.parse(fs.readFileSync(seenFile, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) seen = j; } catch { /* first hint */ }
  const h = crypto.createHash('sha256').update(`${gate}\u0000${key === undefined ? text : key}`).digest('hex').slice(0, 24);
  if (Number.isFinite(seen[h]) && nowMs - seen[h] >= 0 && nowMs - seen[h] < HINT_DEDUPE_MS) return 'deduped';
  for (const k of Object.keys(seen)) if (!(nowMs - seen[k] < HINT_DEDUPE_MS)) delete seen[k];
  seen[h] = nowMs;
  const qfile = path.join(base, 'advisory-queue', `${sid}.jsonl`);
  let rows = [];
  try { rows = fs.readFileSync(qfile, 'utf8').split('\n').filter(Boolean); } catch { rows = []; }
  rows.push(JSON.stringify({ ts: new Date(nowMs).toISOString(), source: gate, text }));
  const tmp = `${qfile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${rows.slice(-QUEUE_MAX_ENTRIES).join('\n')}\n`, { mode: 0o600 });
  fs.renameSync(tmp, qfile);
  const stmp = `${seenFile}.tmp.${process.pid}`;
  fs.writeFileSync(stmp, JSON.stringify(seen), { mode: 0o600 });
  fs.renameSync(stmp, seenFile);
  return 'queued';
}

/**
 * Queue one hint for the session. Returns 'queued' | 'deduped' | 'skipped' (no session id, or the queue is unwritable).
 * key: what identifies "the same content" (default: the text).
 * The seen file and the advisory-queue row are one read-modify-write under a per-session lock, so two
 * gates of the same session cannot drop a row and then have dedupe hide it. Waiters retry until
 * HINT_LOCK_WAIT_MS. Only after that bound is the update left to the unlocked write.
 */
function hint(env, { session, gate, text, key, nowMs = Date.now() }) {
  try {
    if (typeof session !== 'string' || !session || typeof text !== 'string' || !text) return 'skipped';
    const { sanitizeSessionId } = require('../../scripts/lib/live-state-dir.js');
    const sid = sanitizeSessionId(session);
    if (!sid) return 'skipped';
    const base = liveBase();
    const seenDir = path.join(base, 'gate-hints');
    fs.mkdirSync(seenDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(base, 'advisory-queue'), { recursive: true, mode: 0o700 });
    const held = acquireHintLock(path.join(seenDir, `${sid}.lock`));
    try { return writeHint(base, sid, gate, text, key, nowMs); }
    finally { releaseHintLock(held); }
  } catch { return 'skipped'; }
}

module.exports = {
  FRESH_MS,
  HINT_DEDUPE_MS,
  STOP_REMINDER_BUDGET_MS,
  STOP_REMINDER_DEADLINE_ENV,
  stopReminderDeadline,
  stopReminderLeftMs,
  fresh,
  evidenceLine,
  judgeBlock,
  auditUnknownAllow,
  hint,
};
