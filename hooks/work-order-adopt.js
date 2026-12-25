#!/usr/bin/env node
'use strict';

/**
 * work-order-adopt.js — Opt-in PostToolUse hook (stem `work-order-adopt`).
 *
 * Fires on `mcp__fleet__task_progress` and on `Bash` commands invoking
 * `fleet task progress <id>`. Runs `scripts/work-order-adopt.js --task <id> --session-id <sid>`
 * when `<id>` differs from the live session marker's `fleet_task_id`, OR when
 * `fleet_task_id === <id>` has no `stage` yet (e.g. a killed earlier run). Also re-runs adopt for the marker's
 * own task on a later Bash call when its work order is unresolved because the hub was unreadable (wo_hub_unreadable).
 *
 * Contract:
 *   - Default-off; self-gated via hooks/_shared/opt-in.js (`isEnabled('work-order-adopt')`).
 *   - `needsRun(payload, opts)` is the payload-only spawn gate for the multiplexer: it judges from the
 *     payload alone (no writes, no spawns); `handle`'s behaviour is unchanged.
 *   - Never blocks, never writes to stdout, always exits 0 on any error.
 *
 * Node >= 20.10, built-ins only.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { isEnabled } = require('./_shared/opt-in');
const sessionMode = require('../scripts/session-mode');

const OPT_IN_STEM = 'work-order-adopt';
const ADOPT_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'work-order-adopt.js');
const FLEET_TASK_ID_MAX = 64;

// Matches `fleet task progress <id>` at start of command or after shell separators/env assignments.
const BASH_FLEET_PROGRESS_RE =
  /(?:^|[;&|\n]\s*|(?:&&|\|\|)\s*)(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:['"]?[^\s'";&|]*\/)?fleet['"]?\s+task\s+progress\s+(['"]?)([^\s'";&|]+)\1/u;

function isValidTaskId(id) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    !id.startsWith('-') &&
    !/\s/u.test(id) &&
    [...id].length <= FLEET_TASK_ID_MAX
  );
}

function extractTaskId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.is_error === true) return null;

  const toolName = payload.tool_name;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};

  if (toolName === 'mcp__fleet__task_progress') {
    const raw = input.task_id ?? input.id ?? input.taskId ?? input.task;
    const id = typeof raw === 'string' ? raw.trim() : '';
    return isValidTaskId(id) ? id : null;
  }

  if (toolName === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (!cmd) return null;
    const m = BASH_FLEET_PROGRESS_RE.exec(cmd);
    if (!m) return null;
    const id = m[2].trim();
    return isValidTaskId(id) ? id : null;
  }

  return null;
}

function defaultRunAdopt({ taskId, sessionId, cwd }) {
  const args = [ADOPT_SCRIPT, '--task', taskId];
  if (sessionId) args.push('--session-id', sessionId);
  const res = spawnSync(process.execPath, args, {
    cwd: cwd || process.cwd(),
    encoding: 'utf8',
    timeout: 4500,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (res.stderr) {
    try {
      process.stderr.write(res.stderr);
    } catch {
      /* ignore stderr pipe errors */
    }
  }
  return res;
}

// A work order left unresolved because the hub could not be read (session-mode fails closed, PM ruling 01M97VYVM5)
// is re-judged on a later Bash call once HUB_RETRY_MS has passed, so nobody has to remember to re-adopt it.
const HUB_RETRY_MS = 60 * 1000;

// One judgment, two consumers (retryHubUnreadable and needsRun), so the condition lives in one place.
// States:
//   'due'        marker carries a hub-unreadable, unresolved work order and HUB_RETRY_MS has passed
//                (carries `target` and `record`);
//   'wait'       same flag, inside the retry window;
//   'unreadable' the marker file exists but does not parse — a broken state the hook must see for itself;
//   'absent'     nothing to retry (not Bash, no writable target, or no flagged record).
// Pure read: no writes, no spawns.
function hubRetryState(payload, opts) {
  if (!payload || payload.tool_name !== 'Bash') return { state: 'absent' };
  const payloadSid =
    typeof payload.session_id === 'string' && payload.session_id.trim() ? payload.session_id.trim() : undefined;
  const target = sessionMode.resolveMarkerWriteTarget({ payloadId: payloadSid });
  if (target.refused || !target.id) return { state: 'absent' };
  const current = sessionMode.readSessionRecord(target.id);
  if (!current) {
    // readSessionRecord conflates absent, corrupt and expired; only the corrupt case must fail open.
    let corrupt = false;
    try {
      const raw = fs.readFileSync(
        path.join(sessionMode.markerDir(), `${sessionMode.normalizeSessionId(target.id)}.json`),
        'utf8',
      );
      JSON.parse(raw);
    } catch (e) {
      corrupt = e && e.code !== 'ENOENT';
    }
    if (corrupt) return { state: 'unreadable' };
    return { state: 'absent' };
  }
  if (current.wo_hub_unreadable !== true || current.wo_state !== 'unresolved' || !isValidTaskId(current.fleet_task_id)) {
    return { state: 'not_flagged' };
  }
  const now = opts && typeof opts.now === 'number' ? opts.now : Date.now();
  const last = Date.parse(current.wo_fetched_at || '');
  if (Number.isFinite(last) && now - last < HUB_RETRY_MS) return { state: 'wait' };
  return { state: 'due', target, record: current };
}

function retryHubUnreadable(payload, opts) {
  const state = hubRetryState(payload, opts);
  if (state.state !== 'due') {
    return { adopted: false, reason: state.state === 'wait' ? 'hub_retry_wait' : 'not_task_progress' };
  }
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const runner = typeof opts.runAdopt === 'function' ? opts.runAdopt : defaultRunAdopt;
  runner({ taskId: state.record.fleet_task_id, sessionId: state.target.id, cwd });
  return { adopted: true, taskId: state.record.fleet_task_id, sessionId: state.target.id, reason: 'hub_recovery_retry' };
}

// Spawn gate for callers that would otherwise start this hook for every Bash call
// (01MA6CR59EE13MR5XBR6A7CWF4): judge from the payload alone — no writes, no spawns.
// True when a task id is in the payload, or when the marker's hub-recovery retry is due
// (or the marker file is corrupt: the hook must look at it). Any exception runs the hook:
// a broken judgment must never skip real work.
function needsRun(payload, opts) {
  try {
    if (extractTaskId(payload)) return true;
    if (!payload || payload.tool_name !== 'Bash') return false;
    const state = hubRetryState(payload, opts);
    return state.state === 'due' || state.state === 'unreadable';
  } catch (_e) {
    return true;
  }
}

function handle(payload, opts = {}) {
  if (!isEnabled(OPT_IN_STEM)) {
    return { adopted: false, reason: 'opt_in_off' };
  }
  const taskId = extractTaskId(payload);
  if (!taskId) return retryHubUnreadable(payload, opts);

  const payloadSid =
    payload && typeof payload.session_id === 'string' && payload.session_id.trim()
      ? payload.session_id.trim()
      : undefined;
  const target = sessionMode.resolveMarkerWriteTarget({ payloadId: payloadSid });
  if (target.refused || !target.id) {
    return { adopted: false, reason: 'unresolved_session' };
  }

  const current = sessionMode.readSessionRecord(target.id);
  if (
    current &&
    current.fleet_task_id === taskId &&
    typeof current.stage === 'string' &&
    current.stage.length > 0 &&
    current.wo_hub_unreadable !== true
  ) {
    return { adopted: false, reason: 'same_task_id' };
  }

  const cwd = payload && typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const runner = typeof opts.runAdopt === 'function' ? opts.runAdopt : defaultRunAdopt;
  runner({ taskId, sessionId: target.id, cwd });
  return { adopted: true, taskId, sessionId: target.id };
}

function main() {
  try {
    if (!isEnabled(OPT_IN_STEM)) return;
    let raw = '';
    try {
      raw = fs.readFileSync(0, 'utf8');
    } catch {
      return;
    }
    if (!raw || !raw.trim()) return;
    const payload = JSON.parse(raw);
    handle(payload);
  } catch {
    // Fail-open: never block, never emit stdout, always exit 0.
  }
}

if (require.main === module) {
  main();
  process.exit(0);
}

module.exports = {
  OPT_IN_STEM,
  extractTaskId,
  handle,
  needsRun,
};
