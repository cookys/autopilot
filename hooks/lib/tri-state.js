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
const QUEUE_BACKLOG_MAX = 200;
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

function trimBacklog(qdir, sid, published) {
  let dropped = 0;
  try {
    const escaped = sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^${escaped}\\.\\d+\\.[0-9a-f]{12}\\.jsonl$`);
    const files = [];
    for (const name of fs.readdirSync(qdir)) {
      if (!pattern.test(name)) continue;
      try { files.push({ name, mtime: fs.statSync(path.join(qdir, name)).mtimeMs }); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    let excess = files.length - QUEUE_BACKLOG_MAX;
    files.sort((a, b) => a.mtime - b.mtime || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const file of files) {
      if (excess <= 0) break;
      if (file.name === published) continue;
      try { fs.unlinkSync(path.join(qdir, file.name)); dropped++; }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      excess--;
    }
  } catch { /* cleanup must never affect publication */ }
  if (dropped > 0) {
    try { process.stderr.write(`tri-state: debug dropped ${dropped} advisory-queue files over backlog cap ${sid}\n`); }
    catch { /* logging is best effort too */ }
  }
}

function writeHint(base, sid, gate, text, key, nowMs) {
  const seenDir = path.join(base, 'gate-hints');
  const hash = crypto.createHash('sha256').update(`${gate}\u0000${key === undefined ? text : key}`).digest('hex').slice(0, 24);
  const marker = path.join(seenDir, `${sid}.seen.${hash}`);
  let marked = false;
  try {
    const fd = fs.openSync(marker, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    marked = true;
    fs.closeSync(fd);
    fs.utimesSync(marker, new Date(nowMs), new Date(nowMs));
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      try {
        const age = nowMs - fs.statSync(marker).mtimeMs;
        if (age >= 0 && age < HINT_DEDUPE_MS) return 'deduped';
        fs.utimesSync(marker, new Date(nowMs), new Date(nowMs));
        marked = true;
      } catch { /* a duplicate is safer than losing a hint */ }
    }
  }
  try {
    const prefix = `${sid}.seen.`;
    for (const name of fs.readdirSync(seenDir)) {
      if (!name.startsWith(prefix) || name === `${prefix}${hash}` || !/^[0-9a-f]{24}$/.test(name.slice(prefix.length))) continue;
      const file = path.join(seenDir, name);
      try { if (nowMs - fs.statSync(file).mtimeMs >= HINT_DEDUPE_MS) fs.unlinkSync(file); } catch { /* raced */ }
    }
  } catch { /* cleanup is best effort */ }
  const qdir = path.join(base, 'advisory-queue');
  const name = `${sid}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmp = path.join(qdir, `${name}.tmp`);
  let written = false;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ ts: new Date(nowMs).toISOString(), source: gate, text })}\n`, { mode: 0o600, flag: 'wx' });
    written = true;
    fs.renameSync(tmp, path.join(qdir, `${name}.jsonl`));
    trimBacklog(qdir, sid, `${name}.jsonl`);
    return 'queued';
  } catch (err) {
    if (written || !err || err.code !== 'EEXIST') { try { fs.unlinkSync(tmp); } catch { /* best effort */ } }
    if (marked) { try { fs.unlinkSync(marker); } catch { /* best effort */ } }
    return 'skipped';
  }
}

/**
 * Queue one hint for the session. Returns 'queued' | 'deduped' | 'skipped' (no session id, or the queue is unwritable).
 * key: what identifies "the same content" (default: the text).
 * A per-hash marker deduplicates; each accepted row is published in its own atomic file.
 */
function hint(env, { session, gate, text, key, nowMs = Date.now() }) {
  try {
    if (typeof session !== 'string' || !session || typeof text !== 'string' || !text) return 'skipped';
    const { sanitizeSessionId } = require('../../scripts/lib/live-state-dir.js');
    const sid = sanitizeSessionId(session);
    if (!sid) return 'skipped';
    const base = liveBase();
    const seenDir = path.join(base, 'gate-hints');
    try { fs.mkdirSync(seenDir, { recursive: true, mode: 0o700 }); } catch { /* queue even when markers are unavailable */ }
    fs.mkdirSync(path.join(base, 'advisory-queue'), { recursive: true, mode: 0o700 });
    return writeHint(base, sid, gate, text, key, nowMs);
  } catch { return 'skipped'; }
}

module.exports = {
  FRESH_MS,
  HINT_DEDUPE_MS,
  QUEUE_MAX_ENTRIES,
  QUEUE_BACKLOG_MAX,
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
