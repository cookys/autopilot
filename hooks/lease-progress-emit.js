#!/usr/bin/env node
'use strict';

/**
 * lease-progress-emit — PostToolUse(Bash) + PostToolUseFailure(Bash) + SubagentStart + PreToolUse [default-on]
 *
 * Lease plan L3 (Claude subagent side): a successful `git commit` or a finished test command is verifiable progress.
 * Emits one `autopilot.agent-event/1` event to `fleet event emit`: state=stage, detail
 *   `progress:commit <sha16>`  or  `progress:test <cmd> rc=<n>`.
 * Only for a subagent (payload.agent_id) or a session whose marker binds a Fleet-Task, and only when a Fleet-Task is
 * bound. Tool-call counts and output sizes are never progress. A 40-hex sha is cut to 16 (fleet refuses 40).
 * Missing fleet, any failure -> fail-open, exit 0, nothing on stdout.
 *
 * Also sends the lease-opening `accepted` event once per subagent (state=accepted, task_id from the brief's
 * `Fleet-Task:` or `unbound`, lease_due_ms = now + AUTOPILOT_LEASE_DUE_MIN minutes, default 20). SubagentStart sends it
 * only when the task resolves; the first PreToolUse sends it regardless (`unbound` when unresolved). A per-agent flag
 * file under <fleet state dir>/lease-accepted/ dedupes.
 *
 * Opt-out: AUTOPILOT_LEASE_PROGRESS=off
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { splitShellSegments, isTestOrCheckSegment } = require('./lib/shell-test-segments.js');
const L = require('./lib/lease-lib.js');

const DETAIL_MAX = 200;
const GIT_COMMIT_RE = /^(?:\S+=\S*\s+)*git\s+(?:-[Cc]\s+\S+\s+|--no-pager\s+)*commit(?:\s|$)/;
const WRAPPER_RE = /^(?:(?:nice(?:\s+-n\s*\d+)?|nohup|time|env)\s+|(?:timeout|gtimeout)\s+\S+\s+|heavy-run\b[^\n]*?--\s+|\S+=\S*\s+)+/;

function sixteenHex(text) {
  return String(text).replace(/\b[0-9a-f]{17,64}\b/gi, (m) => m.slice(0, 16));
}

function parseRc(payload) {
  const ev = String(payload.hook_event_name || '');
  const resp = payload.tool_response && typeof payload.tool_response === 'object' ? payload.tool_response : {};
  for (const k of ['exit_code', 'exitCode', 'returnCode', 'rc']) {
    if (Number.isInteger(resp[k])) return resp[k];
  }
  if (ev !== 'PostToolUseFailure') return 0;
  const text = [payload.error, typeof payload.tool_response === 'string' ? payload.tool_response : ''].join(' ');
  const m = /Exit code (\d+)/i.exec(text);
  return m ? Number(m[1]) : 1;
}

function repoDirOf(command, cwd) {
  const m = /(?:^|\s)git\s+-C\s+(\S+)/.exec(command) || /(?:^|[;&|]\s*)cd\s+(\S+)\s*(?:&&|;)/.exec(command);
  if (m) {
    const p = m[1].replace(/^['"]|['"]$/g, '');
    return path.isAbsolute(p) ? p : path.resolve(cwd || '.', p);
  }
  return cwd || process.cwd();
}

function commitSha16(command, payload) {
  const out = payload.tool_response && typeof payload.tool_response === 'object'
    ? String(payload.tool_response.stdout || '') : String(payload.tool_response || '');
  const m = /\[[^\]\n]*?\s([0-9a-f]{7,40})\]/.exec(out);
  const ref = m ? m[1] : 'HEAD';
  const r = spawnSync('git', ['-C', repoDirOf(command, payload.cwd), 'rev-parse', ref], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  const full = r.status === 0 ? String(r.stdout).trim() : '';
  return /^[0-9a-f]{40,64}$/.test(full) ? full.slice(0, 16) : '';
}

// Returns the detail string for this tool call, or '' when it is not progress.
function progressDetail(payload) {
  const command = payload.tool_input && typeof payload.tool_input.command === 'string' ? payload.tool_input.command : '';
  if (!command.trim()) return '';
  const rc = parseRc(payload);
  const segs = splitShellSegments(command);
  if (rc === 0 && segs.some((s) => GIT_COMMIT_RE.test(s) && !/--dry-run/.test(s))) {
    const sha = commitSha16(command, payload);
    if (sha) return `progress:commit ${sha}`;
    return '';
  }
  const bare = segs.map((s) => s.replace(WRAPPER_RE, '').replace(/\s+/g, ' ').trim());
  const cmdSeg = bare.find((s) => s && isTestOrCheckSegment(s));
  if (!cmdSeg) return '';
  const cmd = sixteenHex(cmdSeg).slice(0, 120);
  return `progress:test ${cmd} rc=${rc}`.slice(0, DETAIL_MAX);
}

// Advisory progress write: append to the local outbox (R8 S3; the drainer sends it, in order, once the hub answers).
// Falls back to the old synchronous send only when the outbox cannot be written (or AUTOPILOT_WRITE_OUTBOX=0).
function sendEvent(ev, env) {
  const bin = L.fleetBin(env);
  const input = `${JSON.stringify(ev)}\n`;
  const q = require('../scripts/lib/fleet-write-outbox.js').enqueue({ bin, argv: ['event', 'emit'], stdin: input, droppable: true }, { env });
  if (q.ok) return { event: ev, ok: true, queued: true };
  const r = spawnSync(bin, ['event', 'emit'], { input, encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'ignore', 'ignore'], env });
  return { event: ev, ok: !r.error && r.status === 0 };
}

function seatOf(payload, env) {
  const addr = String(env.FLEET_ADDRESS || env.AUTOPILOT_FLEET_ADDRESS || '').trim().replace(/@.*$/, '');
  if (addr) return addr;
  try {
    const { whoamiSession } = require('../scripts/lib/fleet-task.js');
    const r = whoamiSession(payload.session_id, { binPath: L.fleetBin(env), env });
    if (r.ok) return r.address;
  } catch { /* unresolved */ }
  return 'unknown';
}

function buildEvent(payload, detail, taskId, env = process.env) {
  const agentId = L.subagentId(payload);
  const rid = agentId ? L.eventSessionId(agentId) : `claude:${String(payload.session_id || 'nosession')}`;
  const ts = Date.now();
  return {
    schema: 'autopilot.agent-event/1',
    ts,
    seat: seatOf(payload, env),
    session_id: rid,
    runner: 'claude',
    agent_kind: agentId ? 'subagent' : 'dispatch',
    lane: env.AUTOPILOT_LANE || 'autopilot',
    state: 'stage',
    seq: ts,
    event_id: `${rid}-${ts}`,
    run_id: rid,
    stage: 'build',
    task_id: taskId,
    detail,
  };
}

function dueMs(env = process.env) {
  const m = Number(env.AUTOPILOT_LEASE_DUE_MIN);
  if (Number.isFinite(m) && m > 0) return m * 60000;
  // Seat dispatch on: the lease is reclaimed after 15 minutes without a heartbeat.
  if (require('../scripts/lib/seat-dispatch').enabled(env)) return 15 * 60000;
  return 20 * 60000;
}

function buildAcceptedEvent(payload, taskId, env = process.env, now = Date.now()) {
  const ev = buildEvent(payload, 'accepted', taskId, env);
  ev.ts = now;
  ev.seq = now;
  ev.event_id = `${ev.session_id}-accepted-${now}`;
  ev.state = 'accepted';
  ev.stage = 'accepted';
  ev.lease_due_ms = now + dueMs(env);
  return ev;
}

// One `accepted` event per subagent. Returns null when nothing was sent.
function handleAccepted(payload, env = process.env, now = Date.now()) {
  const agentId = L.subagentId(payload);
  if (!agentId) return null;
  const ev0 = String(payload.hook_event_name || '');
  const flag = path.join(L.fleetStateDir(env), 'lease-accepted', L.runnerId(agentId));
  if (fs.existsSync(flag)) return null; // already sent: do not open the subagent transcript
  const resolved = L.boundTaskId(payload);
  if (!resolved && ev0 !== 'PreToolUse') return null; // SubagentStart: brief not readable yet, wait for the first tool call; do not write the flag
  try {
    fs.mkdirSync(path.dirname(flag), { recursive: true });
    fs.writeFileSync(flag, `${now}\n`, { flag: 'wx' });
  } catch { return null; } // already sent (or state dir unwritable: fail-open, send nothing)
  const ev = buildAcceptedEvent(payload, resolved || 'unbound', env, now);
  const seatDispatch = require('../scripts/lib/seat-dispatch');
  if (seatDispatch.enabled(env)) {
    try { seatDispatch.writeHeartbeat(L.fleetStateDir(env), agentId, now); } catch { /* fail-open */ }
  }
  return sendEvent(ev, env);
}

// One heartbeat event at most every 5 minutes after the lease was written.
function handleHeartbeat(payload, env = process.env, now = Date.now()) {
  const seatDispatch = require('../scripts/lib/seat-dispatch');
  if (!seatDispatch.enabled(env)) return null;
  const agentId = L.subagentId(payload);
  if (!agentId) return null;
  const opened = seatDispatch.readHeartbeat(L.fleetStateDir(env), agentId);
  if (opened === null) return null;
  const timing = seatDispatch.leaseTiming(now - opened, true);
  if (!timing.heartbeatDue) return null;
  try { seatDispatch.writeHeartbeat(L.fleetStateDir(env), agentId, now); } catch { return null; }
  const taskId = L.boundTaskId(payload) || 'unbound';
  const ev = buildEvent(payload, 'heartbeat', taskId, env);
  ev.ts = now;
  ev.seq = now;
  ev.state = 'heartbeat';
  ev.stage = 'heartbeat';
  ev.event_id = `${ev.session_id}-heartbeat-${now}`;
  return sendEvent(ev, env);
}

function handle(payload, env = process.env, now = Date.now()) {
  // Every invocation, not only SubagentStart / PreToolUse: refresh live leases
  // and record a progress stamp when this call itself is a progress event.
  if (payload && typeof payload === 'object' && String(env.AUTOPILOT_LEASE_PROGRESS || '').toLowerCase() !== 'off') {
    try {
      const seatDispatch = require('../scripts/lib/seat-dispatch');
      if (seatDispatch.enabled(env)) {
        const agentId = L.subagentId(payload);
        const eventName = String(payload.hook_event_name || '');
        let kind = '';
        if (agentId && payload.tool_name === 'Bash' && progressDetail(payload)) {
          seatDispatch.writeProgress(L.fleetStateDir(env), agentId, now);
          kind = 'progress';
        } else if (agentId && (eventName === 'PreToolUse' || eventName === 'PostToolUse')) {
          kind = eventName;
        }
        if (kind) {
          seatDispatch.catchUpHeartbeats(L.fleetStateDir(env), now, { agentId, kind });
        }
      }
    } catch { /* fail-open */ }
  }
  if (payload && typeof payload === 'object' && (payload.hook_event_name === 'SubagentStart' || payload.hook_event_name === 'PreToolUse')) {
    if (String(env.AUTOPILOT_LEASE_PROGRESS || '').toLowerCase() === 'off') return null;
    return handleAccepted(payload, env) || handleHeartbeat(payload, env);
  }
  if (!payload || typeof payload !== 'object' || payload.tool_name !== 'Bash') return null;
  if (String(env.AUTOPILOT_LEASE_PROGRESS || '').toLowerCase() === 'off') return null;
  // PostToolUse(Bash) only: flush this seat's identity-needing rows (20 s throttle) before the progress send.
  try { require('../scripts/lib/fleet-write-outbox.js').flushSeat(env, { maxRows: 2, budgetMs: 1500, minGapMs: 20000 }); } catch { /* fail-open */ }
  const detail = progressDetail(payload);
  if (!detail) return null;
  const taskId = L.boundTaskId(payload);
  if (!taskId) return null;
  const ev = buildEvent(payload, detail, taskId, env);
  return sendEvent(ev, env);
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (raw.trim()) handle(JSON.parse(raw));
  } catch (e) {
    try { process.stderr.write(`lease-progress-emit: ${e && e.message ? e.message : e} (fail-open)\n`); } catch { /* ignore */ }
  }
  process.exit(0);
}

function runHook(stdin) {
  try {
    if (typeof stdin === 'string' && stdin.trim()) {
      const p = JSON.parse(stdin);
      if (p && typeof p === 'object') handle(p);
    }
  } catch (e) {
    try { process.stderr.write(`lease-progress-emit: ${e && e.message ? e.message : e} (fail-open)\n`); } catch { /* ignore */ }
  }
  return 0;
}

module.exports = { handle, handleAccepted, handleHeartbeat, buildAcceptedEvent, dueMs, progressDetail, buildEvent, parseRc, sixteenHex, runHook };
