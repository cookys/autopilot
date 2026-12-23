#!/usr/bin/env node
'use strict';

/**
 * lease-reclaim-guard — PreToolUse(.*) [default-on]
 *
 * Lease plan L3: a courier patrol that reclaims a worker with no progress writes
 * `<fleet state dir>/reclaim/<runner id>.json` = {task_id, reason:"no_progress", at_ms, last_progress_ms}.
 * A Claude subagent's runner id is `claude-<agent_id>`. When that file exists, parses, says reason "no_progress" and its
 * task_id equals the Fleet-Task this subagent is bound to, the guard fires: in deny mode every tool call is denied
 * with 「回收：無進度，立刻結束並回報」 so the subagent can only end.
 * P0 exemption: if that bound task is priority "P0" and not ended (fleet task show --json,
 * ended_at_ms == null), the hook does not deny; it writes one stderr note and allows the call.
 * lookup failure, timeout, bad JSON or any other priority keeps the deny/warn verdict; the hook fails open
 * (allows) when the evidence itself is missing or unreadable.
 * Everything else allows: not a subagent, no file, unreadable dir or file, bad JSON, wrong shape, another task_id,
 * a subagent bound to no task. A reclaim file for another runner never matches (the file name is this agent's own id).
 *
 * Mode: AUTOPILOT_LEASE_RECLAIM_GUARD=deny | warn (default) | off. deny blocks the call with the reclaim message.
 * warn records the would-be reclaim to reclaim-guard.jsonl and lets the call through silently — no model-visible
 * output at all, so a subagent that is still working is never told to stop; off disables the guard.
 * Default warn (PM ruling msg 01MA58VTX6): the reclaim guard only logs, it never blocks. Only an explicit
 * `deny` enforces; `off` disables. Any other value, unset included, falls back to `warn`.
 *
 * Every would-be reclaim — file path and heartbeat path alike — appends one JSONL row to
 * <fleet state dir>/reclaim-guard.jsonl: {at, runner_id, task_id, mode, last_progress_ms, has_live_bg}.
 * has_live_bg: true when a live background shell or fleet watch of this session is visible (payload
 * background_tasks, or a bg-quiet receipt of the session with no completion yet); false when at least one of
 * those sources was checkable and holds nothing live; null when no source was checkable — never guessed.
 * The log is diagnostics only: a failed append never changes the verdict.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const L = require('./lib/lease-lib.js');

const MESSAGE = '回收：無進度，立刻結束並回報';

// Diagnostics state for the current check() call: the progress stamp of the reclaim that just fired, and the
// runner id of the matched reclaim file (null on the heartbeat path). Set by check(), read by the CLI entry.
let lastProgressMs = null;
let lastRunnerId = null;

function mode(env) {
  const v = String(env.AUTOPILOT_LEASE_RECLAIM_GUARD || '').toLowerCase();
  // Default warn (PM ruling msg 01MA58VTX6): the reclaim guard only warns, it never blocks. Only an explicit
  // `deny` enforces; `off` disables. Empty, unset and any other value fall back to `warn`.
  return v === 'deny' || v === 'off' ? v : 'warn';
}

// Returns 'p0' | 'parked' when fleet task show succeeds and the ticket is exempt, else ''.
function isExempt(taskId, env) {
  try {
    const r = require('../scripts/lib/task-show-cache.js').readTaskShow(taskId, { env, bin: L.fleetBin(env), spawn: () => spawnSync(L.fleetBin(env), ['task', 'show', taskId, '--json'], {
      encoding: 'utf8', timeout: 3000, env, maxBuffer: 8 * 1024 * 1024,
    }) });
    if (!r || r.status !== 0 || typeof r.stdout !== 'string') return '';
    const obj = JSON.parse(r.stdout);
    if (obj.priority === 'P0' && obj.ended_at_ms === null) return 'p0';
    // fleet task show --json gives waiting_on as {raw, kind}; older shapes give the raw string.
    const w = obj.waiting_on && typeof obj.waiting_on === 'object' ? obj.waiting_on.raw : obj.waiting_on;
    if (obj.state === 'waiting' && typeof w === 'string' && /^[a-z_]+:\S/.test(w)) return 'parked';
    return '';
  } catch {
    return '';
  }
}

function writeExemptNote(taskId, reason) {
  const note = reason === 'p0'
    ? `lease-reclaim-guard: P0 task ${taskId} exempt from reclaim\n`
    : `lease-reclaim-guard: task ${taskId} parked (waiting) exempt from reclaim\n`;
  process.stderr.write(note);
}

// Seat dispatch on: 15 minutes after the last heartbeat, reclaim this subagent.
// No heartbeat file means this rule does not apply (the reclaim file below still can).
function heartbeatReclaim(payload, agentId, env) {
  const seatDispatch = require('../scripts/lib/seat-dispatch');
  if (!seatDispatch.enabled(env)) return '';
  const stateDir = L.fleetStateDir(env);
  const opened = seatDispatch.readHeartbeat(stateDir, agentId);
  if (opened === null) return '';
  const progressAt = seatDispatch.readProgress(stateDir, agentId);
  if (!seatDispatch.reclaimDue(opened, progressAt, Date.now())) return '';
  const taskId = L.boundTaskId(payload);
  if (!taskId) return '';
  const exempt = isExempt(taskId, env);
  if (exempt) {
    writeExemptNote(taskId, exempt);
    return '';
  }
  lastProgressMs = progressAt;
  return MESSAGE;
}

// Returns the deny reason, or '' to allow. Fail-open on every doubt.
function check(payload, env = process.env) {
  try {
    if (!payload || typeof payload !== 'object') return '';
    lastProgressMs = null;
    lastRunnerId = null;
    if (mode(env) === 'off') return '';
    const agentId = L.subagentId(payload);
    if (!agentId) return '';
    const heartbeatDeny = heartbeatReclaim(payload, agentId, env);
    if (heartbeatDeny) return heartbeatDeny;
    // fleet names the reclaim file after the event session id: `claude:<id>` now, `claude-<id>` for older rows.
    let rec;
    let matchedName = null;
    for (const name of [L.eventSessionId(agentId), L.runnerId(agentId)]) {
      try {
        rec = JSON.parse(fs.readFileSync(path.join(L.fleetStateDir(env), 'reclaim', `${name}.json`), 'utf8'));
        matchedName = name;
        break;
      } catch { /* try the next name */ }
    }
    if (rec === undefined) return '';
    if (!rec || typeof rec !== 'object' || rec.reason !== 'no_progress') return '';
    if (typeof rec.task_id !== 'string' || !rec.task_id) return '';
    if (L.boundTaskId(payload) !== rec.task_id) return '';
    const exempt = isExempt(rec.task_id, env);
    if (exempt) {
      writeExemptNote(rec.task_id, exempt);
      return '';
    }
    lastProgressMs = typeof rec.last_progress_ms === 'number' ? rec.last_progress_ms : null;
    lastRunnerId = L.canonicalRunnerId(matchedName); // one canonical id: the colon and hyphen forms are one runner
    return MESSAGE;
  } catch {
    return '';
  }
}

// Every would-be reclaim (deny or warn) logs one row to <fleet state dir>/reclaim-guard.jsonl. Diagnostics only:
// a failed append never changes the verdict.
// has_live_bg, from what the hook call itself carries (no transcript reading: that would spend the very tokens
// this change saves):
//   true  — the payload lists a background task of this session still not finished (`background_tasks`, the
//           harness field other hooks read; PreToolUse normally omits it), or this session has a bg-quiet
//           receipts dir (XDG_RUNTIME_DIR/autopilot/bg-quiet/<session>/) holding a meta with no completion
//           receipt (`.ok`/`.fail`/`.swept`) yet;
//   false — at least one source was checkable and holds no live background work (the payload lists no live
//           background task, or the session's receipts dir exists and holds no unfinished receipt);
//   null  — no source was checkable (unusable or empty session id, and no `background_tasks` field). Never guessed.
const BG_DONE = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'error']);
const BG_RECEIPT = /^bg-[A-Za-z0-9._-]+\.json$/;
const BG_RECEIPT_DONE = ['.ok', '.fail', '.swept'];

function bgQuietLive(sid, env) {
  try {
    const dir = path.join(String(env.XDG_RUNTIME_DIR || '/dev/shm'), 'autopilot', 'bg-quiet', sid);
    for (const n of fs.readdirSync(dir)) {
      if (!BG_RECEIPT.test(n)) continue;
      const id = n.slice(0, -'.json'.length);
      if (BG_RECEIPT_DONE.some((sfx) => fs.existsSync(path.join(dir, id + sfx)))) continue;
      return true; // meta without a completion receipt: the job has not finished
    }
    return false;
  } catch {
    return null; // receipts dir missing/unreadable: this source is unusable
  }
}

function liveBgOf(payload, env) {
  // background_tasks is read first and independently of the session id: a payload that names a live background task
  // is evidence even when the session id is unusable, and must not short-circuit to null.
  const fromTasks = Array.isArray(payload && payload.background_tasks)
    ? (payload.background_tasks.some((row) => row && typeof row.id === 'string' && row.id
      && !BG_DONE.has(String(row.status || '').toLowerCase())) ? true : false)
    : null;
  if (fromTasks === true) return true;
  const sid = String((payload && payload.session_id) || '').trim();
  const sidUsable = Boolean(sid) && /^[A-Za-z0-9._:-]{1,128}$/.test(sid);
  const fromReceipts = sidUsable ? bgQuietLive(sid, env) : null;
  if (fromReceipts === true) return true;
  // A missing receipts dir is not evidence of absence: answer false only when a source was checkable.
  if (fromTasks !== null) return false;
  return fromReceipts; // null: no source was checkable (no background_tasks field, receipts dir not locatable)
}

function logWouldReclaim(payload, runnerId, env) {
  try {
    const m = mode(env);
    if (m === 'off') return;
    const row = {
      at: new Date().toISOString(),
      runner_id: L.canonicalRunnerId(runnerId) || L.canonicalRunnerId(L.runnerId(L.subagentId(payload) || '')),
      task_id: L.boundTaskId(payload) || null,
      mode: m,
      last_progress_ms: lastProgressMs,
      has_live_bg: liveBgOf(payload, env),
    };
    const dir = L.fleetStateDir(env);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'reclaim-guard.jsonl'), `${JSON.stringify(row)}\n`);
  } catch { /* diagnostics only */ }
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw.trim() ? JSON.parse(raw) : null;
    const reason = payload ? check(payload) : '';
    if (reason && mode(process.env) !== 'off') logWouldReclaim(payload, lastRunnerId, process.env);
    // warn (default) stays silent: no model-visible output, the call just proceeds. A 「立刻結束」 context line here
    // made still-working subagents stop (the re-woken ones see it on every tool call, their stamps lag a round
    // behind); only an explicit deny answers on stdout.
    if (reason && mode(process.env) === 'deny') {
      const out = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  } catch { /* fail-open */ }
  process.exit(0);
}

module.exports = { check, MESSAGE, mode, logWouldReclaim };
