'use strict';

/**
 * fleet-task.js — fleet task verbs: show task JSON, emit one progress line, or mark a task blocked on a target.
 *
 *   show(taskId, { timeoutMs })       ->  { ok: true, task, stdout } | { ok: false, status, timedOut, error }
 *   progress(taskId, text)            ->  { ok: true } | { ok: false, status, error }   (`task update <id> <text>`, used by stage-advance)
 *   comment(taskId, text)             ->  { ok: true } | { ok: false, status, error }   (`task comment <id> <text>`; fleet accepts at most 4,000 bytes)
 *   blocked(taskId, blockedOn, note)  ->  { ok: true } | { ok: false, status, error }
 *   dispatchEnding(taskId, {role, runId, status, sha, log}, {timeoutMs})
 *                                     ->  progress line `[dispatch:<role>] <run_id> <status> sha=<sha|-> log=<path|->`; used by the
 *                                         SubagentStop / TaskStop write-back hook (short timeout, caller swallows failure)
 *   ownerAddress()                    ->  'ns/courier/member' | null
 *
 * Binary: FLEET_BIN, or `fleet` on PATH when that is unset.
 * Verb: `fleet task progress <id> blocked --blocked-on <target> [note]`; target is a member address, a `d-xxxxxxxx`
 * card id or a task id, anything else is refused by fleet with `blocked_on_invalid` (surfaced as the error).
 * Owner address, in order: (1) env FLEET_ADDRESS (any `@session` suffix stripped: --blocked-on takes the bare seat);
 * (2) when CLAUDE_CODE_SESSION_ID is set, `fleet whoami --session <id>` exit 0 -> first stdout line, which must be a
 * `ns/courier/member` triple (stderr, e.g. a courier socket mismatch notice, is ignored; exit 2 `session_unknown` / 3 courier
 * unreachable -> unavailable). Plain `fleet whoami` is not used: from a shell it only ever reports the CLI's own identity
 * (member `fleet-cli`), never the session's seat. null when neither gives a triple (never guessed).
 * Tests point FLEET_BIN at a stub. This module never sends a message.
 * Node >= 20.10, built-ins only.
 */

const { spawnSync } = require('child_process');
const breaker = require('./fleet-hub-breaker.js');
const identityCache = require('./fleet-identity-cache.js');

// A hex run of 32 or more chars is cut to its first 16: fleet refuses any comment/progress
// body carrying one as a secret (`secret_detected` / 'long_hex_run'), and the 40-hex git
// shas and 32-hex claim digests the writeback embeds are exactly that. Fleet task ids (26
// chars, ULID — not a pure hex run) and paths are untouched. Shared with
// scripts/open-decision.js (which imports this instead of keeping its own copy).
const shortHex = (v) => String(v).replace(/[0-9a-fA-F]{32,}/g, (m) => m.slice(0, 16));

// FLEET_BIN, else ~/.local/bin/fleet when it exists (hook processes often lack it on PATH,
// which made the ask-guard whoami fallback fail as seat_unresolved), else `fleet` on PATH.
function bin(env = process.env) {
  if (env.FLEET_BIN) return env.FLEET_BIN;
  const home = String(env.HOME || '');
  if (home) {
    const cand = require('path').join(home, '.local', 'bin', 'fleet');
    if (require('fs').existsSync(cand)) return cand;
  }
  return 'fleet';
}

// Hub-down breaker: reads (opts.read) return {ok:false, hubDown:true, error:'hub_down'} without spawning while it is open.
// Writes are never short-circuited (they report into it: a write timeout opens it, an answered write closes a probe).
function run(args, timeoutMs = 15000, opts = {}) {
  const b = bin();
  const g = breaker.begin(process.env, b);
  if (g.open && opts.read) return { ok: false, status: null, timedOut: false, hubDown: true, error: 'hub_down' };
  const to = timeoutMs; // the probe uses the caller's own timeout: a slow but alive hub must be able to close the breaker
  const r = spawnSync(b, args, {
    encoding: 'utf8',
    timeout: to,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  breaker.report(process.env, b, g, Boolean(r.error ? (r.error.code === 'ETIMEDOUT') : r.signal));
  if (r.error) {
    const timedOut = r.error.code === 'ETIMEDOUT';
    return {
      ok: false,
      status: null,
      timedOut,
      error: timedOut ? `timed out after ${to}ms` : r.error.message,
    };
  }
  if (r.signal) {
    return { ok: false, status: null, timedOut: false, error: `signal ${r.signal}` };
  }
  if (r.status !== 0) {
    const detail = (r.stderr || '').trim().split('\n')[0];
    return { ok: false, status: r.status, timedOut: false, error: detail || `exit ${r.status}`, stdout: r.stdout };
  }
  return { ok: true, stdout: r.stdout };
}

function show(taskId, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 1500;
  const r = run(['task', 'show', String(taskId), '--json'], timeoutMs, { read: true });
  if (!r.ok) return r;
  let task;
  try {
    task = JSON.parse(r.stdout || '');
  } catch (err) {
    return { ok: false, status: 0, timedOut: false, error: `invalid JSON (${err.message})` };
  }
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    return { ok: false, status: 0, timedOut: false, error: 'invalid task JSON object' };
  }
  return { ok: true, task, stdout: r.stdout };
}

function progress(taskId, text) {
  return run(['task', 'update', String(taskId), shortHex(text)]);
}

// One comment line on the task. Never `task update`: the comment family is what readers
// (intake-stats and friends) scan. A failure is returned, never thrown — the caller swallows it.
// opts.seatQueue (detached-run writes, ticket 01M9TH43500T3NVNW7517GKB3V): the comment goes
// through lib/fleet-seat-write.js — direct first, and ONLY a seat-identity refusal
// (seat_mismatch / unattributed) parks the row in the write outbox for the seat's next
// foreground flush. Every other refusal is returned as before, nothing queued. BOTH paths
// send shortHex(text): fleet refuses any argv that carries a 32+ hex run, and the queued
// row must carry exactly the text the direct path would have sent.
function comment(taskId, text, opts = {}) {
  if (opts.seatQueue) {
    const seatWrite = require('./fleet-seat-write.js');
    return seatWrite.seatWrite({
      argv: ['task', 'comment', String(taskId), shortHex(text)],
      purpose: opts.purpose || 'writeback',
      timeoutMs: opts.timeoutMs,
    });
  }
  return run(['task', 'comment', String(taskId), shortHex(text)]);
}

// ---- verified writeback (plan 2026-12-16 deliverable 3) -------------------------------
// fleet has NO write idempotency key (fleet-write-outbox.js documents this), so the key lives
// IN the comment text and the readback path re-reads the ticket's own comments before any
// retry. `fleet task comment` has no --file flag; the text is a single argv element, so a
// multi-line comment body stays one argument.
function writebackKey(runId, taskId, version) {
  // The key line itself is fleet text: the 32-hex claim digest inside it would be refused
  // as a secret, and the truncated key is what the on-ticket comparison matches below.
  return shortHex(`[writeback] key=${runId}|${taskId}|${version}`);
}

// Comments of the task as texts ("" when the ticket carries none). Never throws.
function readComments(taskId, opts = {}) {
  const s = show(taskId, opts);
  if (!s.ok) return { ok: false, reason: s.timedOut ? 'timeout' : 'unreadable', error: s.error };
  const task = s.task && typeof s.task.task === 'object' && s.task.task !== null ? s.task.task : s.task;
  if (!task || !Array.isArray(task.comments)) return { ok: false, reason: 'unreadable', error: 'task show carries no comments array' };
  return { ok: true, comments: task.comments.map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean) };
}

// Idempotent writeback: READ the ticket's comments FIRST, then comment once — no write is ever
// blind. `verify` runs before the read and decides success/exception from the fresh show;
// `text` carries the key line (writebackKey) as its first line, and a comment is skipped when a
// SUCCESSFUL read already carries a comment whose FIRST line equals the key (a substring match
// would read key ...|rev-1 as present inside ...|rev-10). A write with an UNKNOWN outcome
// (timeout / signal / hub down) reads again: the key on the ticket means the write landed (no
// duplicate); a second comment goes out ONLY when that new read succeeded AND the key is
// absent — a failed or incomplete read after an unknown outcome returns {ok:false} (no second
// comment), so a timeout that landed can never be duplicated by the retry. Every refusal
// returns {ok:false} — the caller never treats a refused writeback as a delivered result.
function writebackVerified(taskId, runId, version, text, verify, opts = {}) {
  const key = writebackKey(runId, taskId, version);
  if (!verify || typeof verify !== 'function') return { ok: false, reason: 'no_verifier', key };
  let v;
  try {
    v = verify();
  } catch (err) {
    v = { ok: false, reason: 'verify_failed', detail: err && err.message ? err.message : String(err) };
  }
  if (!v || v.ok !== true) {
    return { ok: false, key, verdict: null, exception: (v && v.reason) || 'verify_failed', detail: (v && v.detail) || null, comments: 0 };
  }
  const keyLine = (c) => String(c).split('\n')[0].trim() === key;
  const body = `${key}\n${text}`;
  // Read BEFORE any comment: a re-run whose comment already landed is recognized here and
  // reports the delivery without posting a second [writeback] line.
  const pre = readComments(taskId, { timeoutMs: opts.readTimeoutMs });
  if (pre.ok && pre.comments.some(keyLine)) {
    return { ok: true, key, verdict: v.verdict || null, comments: 0, already_present: true };
  }
  const first = comment(taskId, body, opts);
  // obsfin-1224: a QUEUED comment reports the parked row's id as write_id — the caller's
  // result record carries it, and the close binds itself to that row (row.after) so it can
  // never run ahead of a writeback that the foreground flush later rejects. A direct send
  // needs no binding (it landed); null keeps the field explicit either way.
  if (first.ok) return { ok: true, key, verdict: v.verdict || null, comments: 1, write_mode: first.mode || 'direct', write_id: first.mode === 'queued' ? first.id : null };
  // Unknown outcome: a spawn timeout, the hub breaker, a killed/no-status write, or a
  // timeout exit code (124). Anything else (a definite fleet error with a status) is a
  // real failure: report it, never retry.
  const unknown = Boolean(first.timedOut) || Boolean(first.hubDown) || !first.status || first.status === 124;
  if (!unknown) return { ok: false, reason: 'comment_failed', error: first.error, key };
  // Unknown outcome: check the ticket before retrying (never blind-retry). The retry needs a
  // SUCCESSFUL new read that lacks the key; a read that failed (or came back without the
  // comments array) leaves the outcome unknown — a second comment on top of a landed write
  // would duplicate it — so report ok:false and let the caller treat the writeback as
  // undelivered instead.
  const rc = readComments(taskId, { timeoutMs: opts.readTimeoutMs });
  if (!rc.ok) return { ok: false, reason: 'comment_timeout_unconfirmed', error: rc.error || rc.reason || 'read_failed', key, retried: false };
  if (rc.comments.some(keyLine)) {
    return { ok: true, key, verdict: v.verdict || null, comments: 0, already_present: true };
  }
  const second = comment(taskId, body, opts);
  if (second.ok) return { ok: true, key, verdict: v.verdict || null, comments: 1, retried: true, write_mode: second.mode || 'direct', write_id: second.mode === 'queued' ? second.id : null };
  return { ok: false, reason: 'comment_timeout_unconfirmed', error: second.error, key, retried: true };
}

function oneToken(v) {
  const t = String(v == null ? '' : v).trim().replace(/\s+/g, '_');
  return t || '-';
}

function dispatchEndingText({ role, runId, status, sha, log } = {}) {
  return shortHex(`[dispatch:${oneToken(role)}] ${oneToken(runId)} ${oneToken(status)} sha=${oneToken(sha)} log=${oneToken(log)}`);
}

function dispatchEnding(taskId, ending = {}, { timeoutMs = 3000 } = {}) {
  const text = dispatchEndingText(ending);
  return run(['task', 'update', String(taskId), text], timeoutMs);
}

function blocked(taskId, blockedOn, note) {
  const args = ['task', 'progress', String(taskId), 'blocked', '--blocked-on', String(blockedOn)];
  if (note) args.push(shortHex(note));
  return run(args);
}

const ADDR_RE = /^[^/\s]+\/[^/\s]+\/[^/\s]+$/;

// Per-process memo (successes and failures): one hook process asks `fleet whoami` at most once per session id + bin.
const whoamiMemo = new Map();

function whoamiSession(sid, opts = {}) {
  const s = String(sid || '').trim();
  if (!s) return { ok: false, reason: 'no_session', address: null };
  const key = `${opts.binPath || bin()}\u0001${s}\u0001${(opts.env || process.env).FLEET_ADDRESS || ''}`;
  if (!whoamiMemo.has(key)) whoamiMemo.set(key, whoamiSessionRaw(s, opts));
  return whoamiMemo.get(key);
}

function whoamiSessionRaw(s, { binPath = bin(), timeoutMs = 3000, env = process.env } = {}) {
  const cached = identityCache.get(env, s, binPath);
  if (cached) return { ok: true, reason: 'ok', address: cached, cached: true };
  const failed = identityCache.getFail(env, s, binPath);
  if (failed) return { ok: false, reason: failed.reason, status: failed.status, address: null, cached: true };
  const r = spawnSync(binPath, ['whoami', '--session', s], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  if (r.error) {
    identityCache.putFail(env, s, binPath, 'error');
    return { ok: false, reason: 'error', address: null };
  }
  if (r.signal || r.status !== 0) {
    const reason = r.status === 2 ? 'session_unknown' : 'unresolved';
    identityCache.putFail(env, s, binPath, reason, r.status);
    return { ok: false, reason, status: r.status, address: null };
  }
  const first = (r.stdout || '').split('\n')[0].trim().replace(/@.*$/, '');
  if (ADDR_RE.test(first)) {
    identityCache.put(env, s, binPath, first);
    return { ok: true, reason: 'ok', address: first };
  }
  identityCache.putFail(env, s, binPath, 'unresolved', 0);
  return { ok: false, reason: 'unresolved', status: 0, address: null };
}

function ownerAddress() {
  const env = (process.env.FLEET_ADDRESS || '').trim().replace(/@.*$/, '');
  if (ADDR_RE.test(env)) return env;
  const r = whoamiSession(process.env.CLAUDE_CODE_SESSION_ID);
  return r.ok ? r.address : null;
}

// Drop a session's cached identity (SessionStart: the session may have been resumed on another seat).
function invalidateIdentity(sid, { binPath = bin(), env = process.env } = {}) {
  const s = String(sid || '').trim();
  if (s) identityCache.invalidate(env, s, binPath);
}

module.exports = { invalidateIdentity, show, progress, comment, dispatchEnding, dispatchEndingText, blocked, ownerAddress, whoamiSession, bin, shortHex, writebackKey, readComments, writebackVerified };
