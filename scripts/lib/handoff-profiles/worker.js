'use strict';
// Worker profile: the tasks this seat holds, its worktree and branch, uncommitted change count.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { resolveSeatAddr, taskHeldBy } = require('../seat-addr.js');
const { fleet, quota, gitSource, inFlightSource, taskFilterArgs, ID_RE, clipBytes } = require('./common.js');

const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

function computeWorkCursor(tasks) {
  const items = (tasks || []).map((t) => `${t.task_id || ''}:${t.state || ''}`).sort();
  return `${sha16(items.join('\n'))}:${items.length}`;
}

/** Guard for non-PM seats: any transcript path must resolve inside the seat's own sessionId directory. */
function ownSessionOnly(transcriptPath, sessionId) {
  if (!transcriptPath || !sessionId || typeof transcriptPath !== 'string' || typeof sessionId !== 'string') return false;
  let resolved;
  try { resolved = fs.realpathSync(transcriptPath); }
  catch { resolved = path.resolve(transcriptPath); }
  const parts = resolved.split(path.sep).filter(Boolean);
  return parts.includes(sessionId) || path.basename(resolved, path.extname(resolved)) === sessionId;
}

/** Last operator (user) message of this session's own transcript, clipped to 300 chars; '' when unreadable, other-seat, or absent. */
function lastOperator(transcriptPath, sessionId) {
  return lastOperatorResult(transcriptPath, sessionId).text;
}

/**
 * Like lastOperator, plus a failure marker when a transcriptPath was SUPPLIED
 * but could not yield an operator line. Returns { text, error } where error is
 * null when no transcriptPath was supplied (empty/unset: nothing to recover)
 * and otherwise names the cause: unreadable / not-own-session / no user message.
 * Callers that write a handoff must refuse when the marker is set.
 */
function lastOperatorResult(transcriptPath, sessionId) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return { text: '', error: null };
  if (!ownSessionOnly(transcriptPath, sessionId)) {
    return { text: '', error: `transcript not-own-session: ${transcriptPath} is not inside session ${sessionId || '(unknown)'}'s own directory` };
  }
  let lines;
  try { lines = fs.readFileSync(transcriptPath, 'utf8').split('\n'); }
  catch (e) { return { text: '', error: `transcript unreadable: ${transcriptPath}: ${e.code || e.message}` }; }
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj; try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (!obj || obj.type !== 'user' || !obj.message || typeof obj.message !== 'object') continue;
    const c = obj.message.content;
    let text = null;
    if (typeof c === 'string') text = c.trim() || null;
    else if (Array.isArray(c) && !c.some((b) => b && b.type === 'tool_result')) {
      const joined = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
      text = joined || null;
    }
    if (text) return { text: text.slice(0, 300), error: null };
  }
  return { text: '', error: `transcript has no user message: ${transcriptPath}` };
}

function collect({ seat, timeoutMs, cwd, env, sessionId, transcriptPath }) {
  const o = { timeoutMs, cwd, env, sessionId };
  const sources = {};
  const openIds = [];
  let workCursor = computeWorkCursor([]);
  const useEnv = env || process.env;
  const fullSeat = resolveSeatAddr(seat, useEnv);
  const r = fleet(taskFilterArgs(env), o);
  if (!r.ok) sources.tasks = { status: 'unavailable', reason: r.reason };
  else {
    try {
      const j = JSON.parse(r.stdout);
      const list = Array.isArray(j) ? j : (j.tasks || []);
      if (!fullSeat && list.length) {
        sources.tasks = { status: 'unavailable', reason: 'seat address unresolved: set FLEET_ADDRESS or pass --seat ns/courier/member' };
      } else {
        const mine = list.filter((t) => taskHeldBy(t, seat, useEnv) && !/^(done|accepted|cancel|failed|rejected)/i.test(String(t.state || '')));
        workCursor = computeWorkCursor(mine);
        const rows = mine.map((t) => `${t.task_id || ''} ${t.state || ''} ${t.title || ''}`);
        sources.tasks = { status: 'ok', ...quota(rows, 20) };
        for (const t of mine) if (ID_RE.test(String(t.task_id))) { ID_RE.lastIndex = 0; if (!openIds.includes(t.task_id)) openIds.push(t.task_id); } else ID_RE.lastIndex = 0;
      }
    } catch { sources.tasks = { status: 'unavailable', reason: 'bad json' }; }
  }
  sources.git = gitSource(o);
  sources['在途'] = inFlightSource(o);
  const summary = clipBytes(`worker tasks=${sources.tasks.total === undefined ? 'n/a' : sources.tasks.total} branch=${sources.git.branch || 'n/a'} dirty=${sources.git.dirty_files}`, 160);
  const op = lastOperatorResult(transcriptPath, sessionId);
  return { sources, hub_truncated: false, open_ids: openIds, work_cursor: workCursor, summary, last_operator: op.text, ...(op.error ? { last_operator_error: op.error } : {}) };
}

module.exports = { collect, computeWorkCursor, ownSessionOnly, lastOperator, lastOperatorResult };
