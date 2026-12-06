'use strict';

// Shared argv builders and closers for the fleet seat subagent registry (`fleet child start|end`).
// The retired `fleet patrol floor-event child-start|child-stop` exits 64 and sends nothing, so every close path
// (SubagentStop, TaskStop, SessionEnd, resume) goes through `fleet child end` here.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function endArgs({ address, sessionId, agentId, status = 'ok', now = Date.now(), result }) {
  const a = ['child', 'end', '--seat', address, '--session', sessionId, '--child', agentId,
    '--source', 'in_process', '--engine', 'claude', '--status', status, '--ended-at', String(now)];
  if (result) a.push('--result', result);
  return a;
}

function startArgs({ address, sessionId, agentId, taskId, now = Date.now() }) {
  const a = ['child', 'start', '--seat', address, '--session', sessionId, '--child', agentId];
  if (taskId) a.push('--task', taskId);
  a.push('--source', 'in_process', '--engine', 'claude', '--started-at', String(now));
  return a;
}

function endChild(bin, args, timeoutMs = 1500) {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  return r.error ? null : r.status;
}

// Agent ids of a session's subagent transcripts (`<session dir>/subagents/agent-<id>.jsonl`).
function sessionAgentIds(payload) {
  const tp = payload && payload.transcript_path;
  if (typeof tp !== 'string' || !tp || typeof payload.session_id !== 'string' || !payload.session_id) return [];
  const dir = path.join(path.dirname(tp), payload.session_id, 'subagents');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const ids = [];
  for (const n of names) {
    const m = /^agent-(.+)\.jsonl$/.exec(n);
    if (m && SAFE_ID_RE.test(m[1])) ids.push(m[1]);
  }
  return ids;
}

// Ends every in-process subagent of the session: they cannot outlive the parent process (SessionEnd) or a resume.
// Bounded by `cap` calls and a total `budgetMs` (default 20 s, under the 30 s hook timeout in hooks.json), so a slow
// or hung fleet binary cannot get the hook killed mid-loop. fleet dedups per (seat, session, child), so an
// already-ended child is harmless; children past the budget stay open in the registry.
function closeSession(payload, { bin, address, result, cap = 40, budgetMs = 20000, perCallMs = 1500, now = Date.now }) {
  const deadline = now() + budgetMs;
  let n = 0;
  for (const agentId of sessionAgentIds(payload).slice(0, cap)) {
    const left = deadline - now();
    if (left < 100) break;
    endChild(bin, endArgs({ address, sessionId: payload.session_id, agentId, status: 'killed', result }), Math.min(perCallMs, left));
    n++;
  }
  return n;
}

module.exports = { endArgs, startArgs, endChild, sessionAgentIds, closeSession };
