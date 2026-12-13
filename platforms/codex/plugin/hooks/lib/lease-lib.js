'use strict';

// Shared helpers for the lease hooks (lease-progress-emit.js, lease-reclaim-guard.js).
// Plan: fleet docs/plans/2026-12-04-lease-productive.md sections 2, 3.
// The runner id of a Claude subagent is `claude-<agent_id>`: it is the session_id of its progress events and the file
// name of its reclaim file `<fleet state dir>/reclaim/claude-<agent_id>.json`.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function fleetStateDir(env = process.env) {
  const over = env.AUTOPILOT_FLEET_STATE_DIR;
  if (typeof over === 'string' && path.isAbsolute(over)) return over;
  const home = typeof env.HOME === 'string' && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  return path.join(home, '.local', 'state', 'fleet');
}

function subagentId(payload) {
  const id = payload && typeof payload.agent_id === 'string' ? payload.agent_id.trim() : '';
  return SAFE_ID_RE.test(id) ? id : '';
}

// Local file-name key (heartbeat, progress, accepted flag, legacy reclaim file name).
function runnerId(agentId) {
  return `claude-${agentId}`;
}

// The fleet-side session id of a Claude subagent: the same `claude:<id>` form `fleet child start|end` writes, so
// lease_view folds start, progress and end events into one session (a `claude-` progress row left the `claude:` row
// without progress, which expired it 20 min after start and raised p0_no_progress on a live worker).
function eventSessionId(agentId) {
  return `claude:${agentId}`;
}

// The one canonical runner id for a Claude subagent: the hyphen form `claude-<agent_id>`. Both spellings name the
// same runner — `claude:<id>` is the fleet-side session id, `claude-<id>` the local file-name key — so anything that
// counts runners (reclaim grouping, reclaim-guard.jsonl) canonicalizes first, or one agent reads as two.
function canonicalRunnerId(id) {
  const s = typeof id === 'string' ? id.trim() : '';
  return s.startsWith('claude:') ? `claude-${s.slice('claude:'.length)}` : s;
}

// The Fleet-Task a subagent is bound to: its brief (first user message), else the session marker. Null when unbound.
function boundTaskId(payload) {
  try {
    const sft = require('../subagent-fleet-task.js');
    const agentId = subagentId(payload);
    const fromBrief = agentId ? sft.readTaskIdFromSubagent(payload, agentId) : null;
    return fromBrief || sft.markerTaskId(payload.session_id) || null;
  } catch {
    return null;
  }
}

function fleetBin(env = process.env) {
  if (env.FLEET_BIN) return env.FLEET_BIN;
  const home = String(env.HOME || '');
  if (home) {
    const cand = path.join(home, '.local', 'bin', 'fleet');
    if (fs.existsSync(cand)) return cand;
  }
  return 'fleet';
}

module.exports = { SAFE_ID_RE, fleetStateDir, subagentId, runnerId, eventSessionId, canonicalRunnerId, boundTaskId, fleetBin };
