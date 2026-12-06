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
const keyArgs = (env, bin = 'fleet') => ({ env, bin: 'task-show', binPath: String(bin), ttlMs: TTL_MS });
const enabled = (env) => env.AUTOPILOT_FLEET_READ_CACHE !== '0';

function wholeJson(r) {
  if (!r || r.status !== 0 || r.error || r.signal || typeof r.stdout !== 'string') return false;
  try { JSON.parse(r.stdout); return true; } catch { return false; }
}

// spawn(): () => spawnSync-shaped result, called on a miss. bin: the fleet binary the spawn uses (an entry read through
// another bin is never served).
// Default (verdict readers of state, result, comments, ended_at, waiting_on): only this process's memo, which is fresh per hook
// event; a write by another seat or process is never hidden behind the 5 s file entry.
// immutableOnly: the caller reads only fields an accept/cancel cannot change (title, body, parent, requester): it may also use
// the file entry and the pre-write snapshot kept by forgetTask.
function readTaskShow(id, { env = process.env, spawn, bin = 'fleet', immutableOnly = false }) {
  if (!enabled(env)) return spawn();
  const k = `${env.FLEET_ADDRESS || ''}\u0000${id}`;
  const ka = keyArgs(env, bin);
  const m = memo().get(k);
  if (m && m.bin === bin && Date.now() - m.at <= TTL_MS) return m.r;
  if (immutableOnly) {
    const hit = cache.peekEntry(argvOf(id), ka) || cache.peekEntry(argvOf(id), { ...ka, stale: true });
    if (hit) return { status: hit.status, signal: null, stdout: hit.stdout, stderr: '' };
  }
  const gen = cache.genOf(argvOf(id), ka);
  const r = spawn();
  // A forget (write) that landed while this read was in flight leaves pre-write data: return it, store nothing.
  if (wholeJson(r) && cache.genOf(argvOf(id), ka) === gen) {
    memo().set(k, { at: Date.now(), r, bin });
    cache.storeEntry(argvOf(id), ka, r);
  }
  return r;
}

function forgetTask(id, env = process.env) {
  memo().forEach((_v, k) => { if (k.endsWith(`\u0000${id}`)) memo().delete(k); });
  cache.forgetEntry(argvOf(id), keyArgs(env));
  // (the entry key is bin-independent; the bin is checked on read)
}

function forgetTasksIn(value, env = process.env) {
  const ids = new Set(String(typeof value === 'string' ? value : JSON.stringify(value) || '').match(ID26) || []);
  ids.forEach((id) => forgetTask(id, env));
  return [...ids];
}

module.exports = { readTaskShow, forgetTask, forgetTasksIn, TTL_MS };
