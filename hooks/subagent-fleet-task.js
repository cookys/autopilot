#!/usr/bin/env node
'use strict';

// subagent-fleet-task — SubagentStop + PostToolUse(TaskStop) + SessionEnd + SessionStart(resume) [default-on]
// TaskStop / SessionEnd / resume also close the seat subagent registry rows via `fleet child end` (hooks/lib/child-close.js).
// Writes ONE fail-soft progress line `[dispatch:<role>] <run_id> <status> sha=<sha|-> log=<path|->` to the Fleet-Task
// named by the subagent's brief (first user message) or, failing that, AUTOPILOT_FLEET_TASK on this process when it
// is a 26-char Crockford id, or, failing that, the session marker's fleet_task_id, when a subagent stops (stopped)
// or is stopped (cancelled). The brief line wins when both the brief and the env var are set. PostToolUse(Agent) at launch never writes.
// Never auto-marks a task done; fleet failure/timeout -> swallowed, exit 0, nothing on stdout.

const fs = require('fs');
const path = require('path');
const { resolveDir, firstUserMessage } = require('./subagent-budget.js');
const { liveBase, readJsonFile } = require('./live-session-lib.js');
const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
const { findTaskId, isValidTaskId } = require('../scripts/lib/fleet-task-ref.js');
const { dispatchEnding, dispatchEndingText, bin: fleetBin } = require('../scripts/lib/fleet-task.js');

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function findSubagentTranscript(payload, agentId) {
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.agent_transcript_path === 'string' && payload.agent_transcript_path) {
    try {
      if (fs.statSync(payload.agent_transcript_path).isFile()) return payload.agent_transcript_path;
    } catch { /* fall through */ }
  }
  if (agentId && SAFE_ID_RE.test(agentId) && typeof payload.transcript_path === 'string' && payload.transcript_path) {
    const dir = resolveDir(payload);
    if (dir) {
      const candidate = path.join(dir, `agent-${agentId}.jsonl`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* fall through */ }
    }
    if (path.basename(payload.transcript_path) === `agent-${agentId}.jsonl`) {
      try {
        if (fs.statSync(payload.transcript_path).isFile()) return payload.transcript_path;
      } catch { /* fall through */ }
    }
  }
  return null;
}

function readTaskIdFromSubagent(payload, agentId) {
  const file = findSubagentTranscript(payload, agentId);
  if (!file) return null;
  try {
    return findTaskId(firstUserMessage(file));
  } catch {
    return null;
  }
}

function readAgentStamp(sessionId, agentId) {
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return null;
  try {
    const file = path.join(liveBase(), 'agents', sanitizeSessionId(sessionId), `${sanitizeSessionId(agentId)}.json`);
    const v = readJsonFile(file);
    return v && v.schema === 'autopilot.agent-activity/1' ? v : null;
  } catch {
    return null;
  }
}

function envTaskId() {
  const id = String(process.env.AUTOPILOT_FLEET_TASK || '').trim();
  return isValidTaskId(id) ? id : null;
}

function markerTaskId(sessionId) {
  try {
    const { readSessionRecord } = require('../scripts/session-mode.js');
    const rec = typeof sessionId === 'string' && sessionId ? readSessionRecord(sessionId) : null;
    const id = rec && typeof rec.fleet_task_id === 'string' ? rec.fleet_task_id.trim() : '';
    return isValidTaskId(id) ? id : null;
  } catch {
    return null;
  }
}

function briefOf(file) {
  try { return file ? firstUserMessage(file) : ''; } catch { return ''; }
}

function roleOf(brief) {
  const m = /^Role:[ \t]*([A-Za-z0-9][A-Za-z0-9._-]{0,63})[ \t]*$/m.exec(brief);
  return m ? m[1] : 'subagent';
}

// Last 40-hex commit sha in the subagent's final assistant text, else '-'.
// Only the tail can hold the final assistant line, so read the last 1 MiB
// instead of the whole transcript (hook-cpu): identical when the file fits,
// and the first partial line of a tail window is never judged.
const LAST_SHA_TAIL_BYTES = 1024 * 1024;
function lastShaOf(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - LAST_SHA_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      if (buf.length) fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift(); // partial line: its head lies before the window
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"assistant"')) continue;
        const found = lines[i].match(/\b[0-9a-f]{40}\b/g);
        if (found) return found[found.length - 1];
        break;
      }
    } finally { fs.closeSync(fd); }
  } catch { /* none */ }
  return '-';
}

function writeBack(payload, agentId, status) {
  const transcript = findSubagentTranscript(payload, agentId);
  const brief = briefOf(transcript);
  const taskId = findTaskId(brief) || envTaskId() || markerTaskId(payload.session_id);
  if (!taskId) return;
  const t = Number(process.env.AUTOPILOT_FLEET_WRITEBACK_TIMEOUT_MS);
  try {
    const ending = {
      role: roleOf(brief),
      runId: agentId,
      status,
      sha: transcript ? lastShaOf(transcript) : '-',
      log: transcript || '-',
    };
    // R8 S3: the write-back goes to the local outbox (text carries run id + status, so a replay is harmless);
    // synchronous send only when the outbox cannot be written.
    const text = dispatchEndingText(ending);
    const q = require('../scripts/lib/fleet-write-outbox.js').enqueue({ bin: fleetBin(), argv: ['task', 'update', String(taskId), text] });
    if (!q.ok) dispatchEnding(taskId, ending, Number.isFinite(t) && t > 0 ? { timeoutMs: t } : {});
  } catch { /* fail-soft */ }
}

// TaskStop never fires SubagentStop, so the registry row is closed here.
function closeRegistry(payload, agentId) {
  try {
    const { ownerAddress } = require('../scripts/lib/fleet-task.js');
    const address = ownerAddress();
    if (!address || typeof payload.session_id !== 'string' || !payload.session_id) return;
    const cc = require('./lib/child-close.js');
    cc.endChild(fleetBin(), cc.endArgs({ address, sessionId: payload.session_id, agentId, status: 'killed', result: 'task_stop' }));
  } catch { /* fail-soft */ }
}

// Only SubagentStop and PostToolUse(TaskStop) write; PostToolUse(Agent) at launch never does.
function handleHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  const ev = String(payload.hook_event_name || '');

  if (ev === 'PostToolUse' || payload.tool_name === 'TaskStop') {
    if (payload.tool_name !== 'TaskStop') return;
    const ti = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
    const taskIdArg = typeof ti.task_id === 'string' ? ti.task_id.trim() : '';
    if (!taskIdArg || !SAFE_ID_RE.test(taskIdArg)) return;
    // Non-subagent TaskStop (e.g. background bash) is ignored.
    if (!findSubagentTranscript(payload, taskIdArg) && !readAgentStamp(payload.session_id, taskIdArg)) return;
    // writeBack first: it only enqueues to the local outbox, so a slow registry close cannot cut it off.
    writeBack(payload, taskIdArg, 'cancelled');
    closeRegistry(payload, taskIdArg);
    return;
  }

  // A session ending, or resuming (its old in-process subagents died with the parent process), closes every row.
  if (ev === 'SessionEnd' || (ev === 'SessionStart' && payload.source === 'resume')) {
    try {
      const address = require('../scripts/lib/fleet-task.js').ownerAddress();
      if (address) require('./lib/child-close.js').closeSession(payload, { bin: fleetBin(), address, result: ev === 'SessionEnd' ? 'session_end' : 'parent_gone' });
    } catch { /* fail-soft */ }
    return;
  }

  if (ev === 'SubagentStop' || (typeof payload.agent_id === 'string' && payload.agent_id && !payload.tool_name)) {
    const agentId = typeof payload.agent_id === 'string' ? payload.agent_id.trim() : '';
    if (!agentId || !SAFE_ID_RE.test(agentId)) return;
    writeBack(payload, agentId, 'stopped');
  }
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw.trim() ? JSON.parse(raw) : {};
    handleHookPayload(payload);
  } catch (e) {
    try { process.stderr.write(`subagent-fleet-task: ${e && e.message ? e.message : e} (fail-open)\n`); } catch { /* ignore */ }
  }
  process.exit(0);
}

module.exports = { handleHookPayload, findSubagentTranscript, readTaskIdFromSubagent, markerTaskId };
