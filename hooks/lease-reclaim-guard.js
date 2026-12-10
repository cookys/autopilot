#!/usr/bin/env node
'use strict';

/**
 * lease-reclaim-guard — PreToolUse(.*) [default-on]
 *
 * Lease plan L3: a courier patrol that reclaims a worker with no progress writes
 * `<fleet state dir>/reclaim/<runner id>.json` = {task_id, reason:"no_progress", at_ms, last_progress_ms}.
 * A Claude subagent's runner id is `claude-<agent_id>`. When that file exists, parses, says reason "no_progress" and its
 * task_id equals the Fleet-Task this subagent is bound to, every tool call is denied with
 * 「回收：無進度，立刻結束並回報」 so the subagent can only end.
 * P0 exemption: if that bound task is priority "P0" and not ended (fleet task show --json,
 * ended_at_ms == null), the hook does not deny; it writes one stderr note and allows the call.
 * Lookup failure, timeout, bad JSON or any other priority keeps the existing deny/warn behaviour.
 * Everything else allows: not a subagent, no file, unreadable dir or file, bad JSON, wrong shape, another task_id,
 * a subagent bound to no task. A reclaim file for another runner never matches (the file name is this agent's own id).
 *
 * Mode: AUTOPILOT_LEASE_RECLAIM_GUARD=deny (default; restored after fleet 11faf42ad and autopilot pin 19dceaf3b2 went
 * live, ending the PM 01M9155QT8 warn stop-bleed) | warn | off. warn adds the message as context and never blocks.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const L = require('./lib/lease-lib.js');

const MESSAGE = '回收：無進度，立刻結束並回報';

function mode(env) {
  const v = String(env.AUTOPILOT_LEASE_RECLAIM_GUARD || '').toLowerCase();
  return v === 'off' || v === 'warn' ? v : 'deny';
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
  return MESSAGE;
}

// Returns the deny reason, or '' to allow. Fail-open on every doubt.
function check(payload, env = process.env) {
  try {
    if (!payload || typeof payload !== 'object') return '';
    if (mode(env) === 'off') return '';
    const agentId = L.subagentId(payload);
    if (!agentId) return '';
    const heartbeatDeny = heartbeatReclaim(payload, agentId, env);
    if (heartbeatDeny) return heartbeatDeny;
    // fleet names the reclaim file after the event session id: `claude:<id>` now, `claude-<id>` for older rows.
    let rec;
    for (const name of [L.eventSessionId(agentId), L.runnerId(agentId)]) {
      try {
        rec = JSON.parse(fs.readFileSync(path.join(L.fleetStateDir(env), 'reclaim', `${name}.json`), 'utf8'));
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
    return MESSAGE;
  } catch {
    return '';
  }
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const reason = raw.trim() ? check(JSON.parse(raw)) : '';
    if (reason) {
      const out = mode(process.env) === 'deny'
        ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `[警告，不擋] ${reason}` } };
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
  } catch { /* fail-open */ }
  process.exit(0);
}

module.exports = { check, MESSAGE, mode };
