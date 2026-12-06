'use strict';
// One read of `fleet task show <id> --json` for hooks: per-process memo plus a 5 s cross-process entry, keyed by task id.
// Why: Pre and Post guards of one tool call each spawned their own `task show` for the same id (task_accept: 4 spawns).
// A stale read of up to 5 s is accepted; a read after a write to that task is not: forgetTask() runs for every id a hook
// enqueues a write for (fleet-write-outbox.enqueue) and for every id in a fleet write tool's input at the start of PostToolUse.
// Only an ok read (rc 0, whole JSON) is stored, so an unknown/absent verdict never becomes a cached success.
// AUTOPILOT_FLEET_READ_CACHE=0 turns it off.
const cache = require('./fleet-read-cache.js');

const TTL_MS = 5000;
const MEMO = Symbol.for('autopilot.taskShowMemo'); // globalThis: survives the chain's require-cache purge between members
const ID26 = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;

function memo() { return globalThis[MEMO] || (globalThis[MEMO] = new Map()); }
const argvOf = (id) => ['task', 'show', String(id), '--json'];
const keyArgs = (env) => ({ env, bin: 'task-show', ttlMs: TTL_MS });
const enabled = (env) => env.AUTOPILOT_FLEET_READ_CACHE !== '0';

function wholeJson(r) {
  if (!r || r.status !== 0 || r.error || r.signal || typeof r.stdout !== 'string') return false;
  try { JSON.parse(r.stdout); return true; } catch { return false; }
}

// spawn(): () => spawnSync-shaped result, called on a miss.
// immutableOnly: the caller reads only fields an accept/cancel cannot change (title, body, parent, requester). It may use the
// pre-write snapshot kept by forgetTask for 5 s; a reader of state, result, comments, journal, progress or waiting_on must not.
function readTaskShow(id, { env = process.env, spawn, immutableOnly = false }) {
  if (!enabled(env)) return spawn();
  const k = `${env.FLEET_ADDRESS || ''}\u0000${id}`;
  const m = memo().get(k);
  if (m && Date.now() - m.at <= TTL_MS) return m.r;
  const hit = cache.peekEntry(argvOf(id), keyArgs(env));
  if (hit) {
    const r = { status: hit.status, signal: null, stdout: hit.stdout, stderr: '' };
    memo().set(k, { at: Date.now() - hit.ageMs, r });
    return r;
  }
  // The pre-write snapshot is returned but never memoised or promoted: a state reader must still spawn.
  const old = immutableOnly ? cache.peekEntry(argvOf(id), { ...keyArgs(env), stale: true }) : null;
  if (old) return { status: old.status, signal: null, stdout: old.stdout, stderr: '' };
  const r = spawn();
  if (wholeJson(r)) {
    memo().set(k, { at: Date.now(), r });
    cache.storeEntry(argvOf(id), keyArgs(env), r);
  }
  return r;
}

function forgetTask(id, env = process.env) {
  memo().forEach((_v, k) => { if (k.endsWith(`\u0000${id}`)) memo().delete(k); });
  cache.forgetEntry(argvOf(id), keyArgs(env));
}

function forgetTasksIn(value, env = process.env) {
  const ids = new Set(String(typeof value === 'string' ? value : JSON.stringify(value) || '').match(ID26) || []);
  ids.forEach((id) => forgetTask(id, env));
  return [...ids];
}

module.exports = { readTaskShow, forgetTask, forgetTasksIn, TTL_MS };
