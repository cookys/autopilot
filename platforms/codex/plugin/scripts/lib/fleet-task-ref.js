#!/usr/bin/env node
'use strict';

// Shared Fleet-Task reference resolver and fail-soft progress helper (Node built-ins only).
// The PM Console Fleet-Task admission gate (pm-check / resolvePmGate) was removed on PM ruling
// 2026-12-19 (01MA7Q5280E081C83MCY7SBA7E): the 79-block stats showed it pure cost. Ticket-id
// resolution (findTaskId / resolveParentTaskId) is unchanged; the open-state probe below stays
// only for callers that need it.

const { spawnSync } = require('child_process');
const breaker = require('./fleet-hub-breaker.js');
const fs = require('fs');
const path = require('path');

const FLEET_TASK_LINE_RE = /^Fleet-Task:[ \t]*([0-9A-HJKMNP-TV-Z]{26})\b/m;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const CLOSED_STATES = new Set(['done', 'failed', 'cancelled', 'canceled']);

function findTaskId(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = text.replace(/\r\n/g, '\n').match(FLEET_TASK_LINE_RE);
  return m ? m[1] : null;
}

function isValidTaskId(id) {
  return typeof id === 'string' && ULID_RE.test(id.trim());
}

function normalizeStateFromJson(obj, exitStatus) {
  if (!obj || typeof obj !== 'object') return null;
  const errCode = String(obj.error || obj.code || '').trim().toLowerCase();
  const raw = String(
    obj.status || obj.state || (obj.task && (obj.task.status || obj.task.state)) || '',
  ).trim().toLowerCase();

  if (errCode === 'not_found' || raw === 'not_found' || obj.found === false) {
    return 'not_found';
  }
  if (CLOSED_STATES.has(raw)) {
    return 'closed';
  }
  if (exitStatus === 0 && raw) {
    return 'open';
  }
  return null;
}

function checkTaskOpen(id, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 1500;
  const taskId = typeof id === 'string' ? id.trim() : '';
  if (!isValidTaskId(taskId)) {
    return { state: 'not_found' };
  }

  const bin = (opts.bin || process.env.FLEET_BIN || 'fleet').trim() || 'fleet';
  const g = breaker.begin(process.env, bin);
  if (g.open) return { state: 'unavailable', why: 'hub_down' };
  const r = spawnSync(bin, ['task', 'show', taskId, '--json'], {
    encoding: 'utf8',
    timeout: g.probe ? Math.min(timeoutMs, g.probeTimeoutMs) : timeoutMs,
  });
  // A probe is cut at its short cap (500 ms): that is not proof the hub is down, so it reports soft (a slow, alive hub is not locked out).
  breaker.report(process.env, bin, g, Boolean(r.error ? r.error.code === 'ETIMEDOUT' : r.signal), g.probe ? 'soft' : 'hard');

  if (r.error || r.signal) {
    return { state: 'unavailable' };
  }

  const out = typeof r.stdout === 'string' ? r.stdout.trim() : '';
  const err = typeof r.stderr === 'string' ? r.stderr.trim() : '';

  if (out) {
    try {
      const parsed = JSON.parse(out);
      const st = normalizeStateFromJson(parsed, r.status);
      if (st) return { state: st };
    } catch {
      // Fall through to non-JSON / exit status inspection.
    }
  }

  if (r.status !== 0 && /(?:\bnot[ _-]?found\b|no task\b.*\bin this courier\x27?s table)/i.test(`${out}\n${err}`)) {
    return { state: 'not_found' };
  }

  return { state: 'unavailable' };
}

function readPromptText(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function resolveParentTaskId({ fleetTaskArg = '', text = '', env = process.env, trailer = '' } = {}) {
  const cli = String(fleetTaskArg || '').trim();
  if (isValidTaskId(cli)) return cli;
  const envFleet = String(env.AUTOPILOT_FLEET_TASK || '').trim();
  if (isValidTaskId(envFleet)) return envFleet;
  if (envFleet !== 'none') {
    const upstream = String(env.AUTOPILOT_UPSTREAM_TASK_ID || '').trim();
    if (isValidTaskId(upstream)) return upstream;
  }
  const fromText = findTaskId(text);
  if (fromText) return fromText;
  // Last source: the commit's FORMAL Fleet-Task trailer (git trailer parsing only — the
  // caller reads it, never a scan of the commit message). Malformed counts as absent.
  // Several trailers: the first valid one, same as dispatch-review's binder.
  return String(trailer || '').split('\n').map((v) => v.trim()).find((v) => isValidTaskId(v)) || null;
}

function emitProgressFailSoft(taskId, text) {
  if (!isValidTaskId(taskId) || !text) return;
  try {
    const fleetTask = require(path.join(__dirname, 'fleet-task.js'));
    fleetTask.progress(String(taskId).trim(), String(text));
  } catch {
    // Fail-soft: never affect caller stdout or exit code.
  }
}

function parseCliFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--') && i + 1 < argv.length) {
      out[k.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

function cli(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (cmd === 'find-in-file') {
    const id = findTaskId(readPromptText(argv[1]));
    if (id) process.stdout.write(id + '\n');
    return 0;
  }
  if (cmd === 'check-open') {
    const res = checkTaskOpen(argv[1] || '');
    process.stdout.write(JSON.stringify(res) + '\n');
    return 0;
  }
  if (cmd === 'resolve-parent') {
    const f = parseCliFlags(argv.slice(1));
    // --env-fleet-task / --env-upstream pin the env sample: a caller that has ALREADY
    // exported a commit trailer into AUTOPILOT_UPSTREAM_TASK_ID (dispatch-review's usage-ledger
    // bind) passes its PRE-export values, so the trailer stays the last source. Absent flags
    // fall back to process.env (01MAM0R0VPY0HVC4S2QRNDB1TK review r2).
    const env = {
      AUTOPILOT_FLEET_TASK: f['env-fleet-task'] !== undefined ? f['env-fleet-task'] : process.env.AUTOPILOT_FLEET_TASK,
      AUTOPILOT_UPSTREAM_TASK_ID: f['env-upstream'] !== undefined ? f['env-upstream'] : process.env.AUTOPILOT_UPSTREAM_TASK_ID,
    };
    const id = resolveParentTaskId({
      fleetTaskArg: f['fleet-task'] || '',
      text: readPromptText(f['prompt-file'] || ''),
      trailer: f['trailer'] || '',
      env,
    });
    if (id) process.stdout.write(id + '\n');
    return 0;
  }
  if (cmd === 'progress') {
    emitProgressFailSoft(argv[1] || '', argv[2] || '');
    return 0;
  }
  if (cmd === 'comment') {
    // Hard-signal variant of the fail-soft progress write: `fleet task comment <id> <text>` is
    // state-independent, so it lands on a ticket in ANY state (a `task update` progress line is
    // refused live — next_step_required, or the ticket not running — and a swallowed refusal is
    // how the start note went missing, 01MAAFWRG6WC769C2Z9JP4C0QX). The refusal comes back on
    // stderr with a nonzero exit so the caller can surface it; success is silent with exit 0.
    const id = String(argv[1] || '').trim();
    const text = String(argv[2] || '');
    if (!isValidTaskId(id) || !text) {
      process.stderr.write('fleet-task-ref: comment requires a 26-char task id and non-empty text\n');
      return 2;
    }
    let r;
    try {
      r = require(path.join(__dirname, 'fleet-task.js')).comment(id, text);
    } catch (err) {
      process.stderr.write(`${(err && err.message) || err}\n`);
      return 1;
    }
    if (r.ok) return 0;
    process.stderr.write(`${r.error || (r.status != null ? `exit ${r.status}` : 'write failed')}\n`);
    return 1;
  }
  process.stderr.write('usage: fleet-task-ref.js <find-in-file|check-open|resolve-parent|progress|comment>\n');
  return 2;
}

if (require.main === module) {
  process.exit(cli());
}

module.exports = {
  FLEET_TASK_LINE_RE,
  ULID_RE,
  findTaskId,
  isValidTaskId,
  checkTaskOpen,
  resolveParentTaskId,
  emitProgressFailSoft,
};
