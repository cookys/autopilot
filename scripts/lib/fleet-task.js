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
  return run(['task', 'update', String(taskId), String(text)]);
}

// One comment line on the task. Never `task update`: the comment family is what readers
// (intake-stats and friends) scan. A failure is returned, never thrown — the caller swallows it.
function comment(taskId, text) {
  return run(['task', 'comment', String(taskId), String(text)]);
}

function oneToken(v) {
  const t = String(v == null ? '' : v).trim().replace(/\s+/g, '_');
  return t || '-';
}

function dispatchEndingText({ role, runId, status, sha, log } = {}) {
  return `[dispatch:${oneToken(role)}] ${oneToken(runId)} ${oneToken(status)} sha=${oneToken(sha)} log=${oneToken(log)}`;
}

function dispatchEnding(taskId, ending = {}, { timeoutMs = 3000 } = {}) {
  const text = dispatchEndingText(ending);
  return run(['task', 'update', String(taskId), text], timeoutMs);
}

function blocked(taskId, blockedOn, note) {
  const args = ['task', 'progress', String(taskId), 'blocked', '--blocked-on', String(blockedOn)];
  if (note) args.push(String(note));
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

module.exports = { invalidateIdentity, show, progress, comment, dispatchEnding, dispatchEndingText, blocked, ownerAddress, whoamiSession, bin };
