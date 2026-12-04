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
 * Everything else allows: not a subagent, no file, unreadable dir or file, bad JSON, wrong shape, another task_id,
 * a subagent bound to no task. A reclaim file for another runner never matches (the file name is this agent's own id).
 *
 * Mode: AUTOPILOT_LEASE_RECLAIM_GUARD=warn (default, PM 01M9155QT8 stop-bleed: a fresh subagent was reclaimed on a stale
 * last_progress_ms) | deny | off. warn adds the message as context and never blocks; flip the default back to deny
 * once fleet 11faf42ad and the autopilot-side fix are live.
 */

const fs = require('fs');
const path = require('path');
const L = require('./lib/lease-lib.js');

const MESSAGE = '回收：無進度，立刻結束並回報';

function mode(env) {
  const v = String(env.AUTOPILOT_LEASE_RECLAIM_GUARD || '').toLowerCase();
  return v === 'off' || v === 'deny' ? v : 'warn';
}

// Returns the deny reason, or '' to allow. Fail-open on every doubt.
function check(payload, env = process.env) {
  try {
    if (!payload || typeof payload !== 'object') return '';
    if (mode(env) === 'off') return '';
    const agentId = L.subagentId(payload);
    if (!agentId) return '';
    const file = path.join(L.fleetStateDir(env), 'reclaim', `${L.runnerId(agentId)}.json`);
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return '';
    }
    if (!rec || typeof rec !== 'object' || rec.reason !== 'no_progress') return '';
    if (typeof rec.task_id !== 'string' || !rec.task_id) return '';
    if (L.boundTaskId(payload) !== rec.task_id) return '';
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
