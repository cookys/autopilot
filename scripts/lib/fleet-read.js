'use strict';

// fleet-read.js — the ONE shared read path for seat task listings: which fleet binary, how to slice
// the JSON document out of a possibly warning-decorated stdout, and how to check the envelope.
// Extracted from release-wait-backfill.js (ticket-reconcile.js consumes the same helpers); keep
// the two callers on this module instead of copying the trio again.
//
//   fleetBin(env)                 -> $FLEET_BIN, else lib/fleet-task.js bin() ($HOME/.local/bin/fleet
//                                   when it exists, else `fleet` on PATH).
//   sliceJson(stdout)             -> first `{` through the last `}` parsed as JSON, else null.
//   readTasks(fleetBin, seat, opts) -> { ok: true, tasks } | { ok: false, error, code }
//                                   `fleet tasks --assignee <seat> --json --envelope`; the envelope
//                                   must carry complete:true at the top level (the frozen fleet
//                                   status-envelope contract; incomplete = the list is cut).
//   readTask(fleetBin, taskId, opts) -> { ok: true, task } | { ok: false, error, code }
//                                   ONE ticket: `fleet task show <id> --json`, sliced the same way
//                                   (courier warning lines may precede the document). Never guesses.
// Node >= 20.10, built-ins only. Never writes.

const { spawnSync } = require('child_process');
const fleetTask = require('./fleet-task.js');

const FLEET_TIMEOUT_MS = 15000;

function fleetBin(env = process.env) {
  if (env.FLEET_BIN) return env.FLEET_BIN;
  return fleetTask.bin(env);
}

// Slice the JSON document out of a possibly warning-decorated stdout:
// first `{` through the last `}`.
function sliceJson(stdout) {
  const s = String(stdout == null ? '' : stdout);
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

// opts: { timeoutMs, maxBuffer } — busy seats list hundreds of tickets (> the 1 MiB default),
// so the default maxBuffer is 256 MiB like the first caller's.
function readTasks(binary, seat, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : FLEET_TIMEOUT_MS;
  const maxBuffer = Number.isFinite(opts.maxBuffer) && opts.maxBuffer > 0 ? opts.maxBuffer : 256 * 1024 * 1024;
  const result = spawnSync(binary, ['tasks', '--assignee', String(seat), '--json', '--envelope'], {
    encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer,
  });
  if (result.error) return { ok: false, error: `fleet tasks failed: ${result.error.message}`, code: 3 };
  if (result.status !== 0) return { ok: false, error: `fleet tasks exited ${result.status}`, code: 3 };
  const doc = sliceJson(result.stdout);
  if (!doc) return { ok: false, error: 'fleet tasks output is not readable JSON', code: 3 };
  // The frozen status-envelope contract (fleet repo docs/status-envelope.md) puts `complete` at
  // the TOP LEVEL of the `tasks --json --envelope` document, and exit 3/4 means "unknown, never
  // empty". A cut list is refused here — returning its partial rows would hand a reconciler a
  // disposition table built over a partial ticket list. Fail-closed: a flat document must carry
  // complete === true (a missing or non-boolean value is NOT a complete list; {"truncated":true}
  // alone is not completeness); the legacy nested envelope.complete === true is a fallback ONLY
  // when the top-level field is absent, and a present-but-not-true nested envelope stays refused
  // exactly as before.
  if (doc.envelope && doc.envelope.complete !== true) {
    return { ok: false, error: 'fleet envelope incomplete: ticket list is not complete', code: 3 };
  }
  const topLevelComplete = Object.prototype.hasOwnProperty.call(doc, 'complete')
    ? doc.complete === true
    : Boolean(doc.envelope && doc.envelope.complete === true);
  if (!topLevelComplete) {
    return { ok: false, error: 'fleet envelope incomplete: ticket list is not complete', code: 3 };
  }
  return { ok: true, tasks: Array.isArray(doc.tasks) ? doc.tasks : [] };
}

// One ticket, read the same way as the list: warning-decorated stdout is sliced, an unreadable
// document is an error (never an empty task). The caller decides what to do with the row.
function readTask(binary, taskId, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : FLEET_TIMEOUT_MS;
  const result = spawnSync(binary, ['task', 'show', String(taskId), '--json'], {
    encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) return { ok: false, error: `fleet task show failed: ${result.error.message}`, code: 3 };
  if (result.status !== 0) return { ok: false, error: `fleet task show exited ${result.status}`, code: 3 };
  const doc = sliceJson(result.stdout);
  if (!doc || Array.isArray(doc)) return { ok: false, error: 'fleet task show output is not readable JSON', code: 3 };
  return { ok: true, task: doc };
}

module.exports = { fleetBin, sliceJson, readTasks, readTask };