#!/usr/bin/env node
'use strict';

// subagent-refill — SubagentStop writes a pending refill; the parent session's
// PostToolUse (no agent_id) or Stop delivers it once and remembers the task.
// SubagentStart consumes that record (younger than 120s) and reports child-start.
// PreToolUse(Agent|Task) appends a pending-start row (Fleet-Task id from the brief, or none).
// When SubagentStart has no fresh delivered record it pops that row and reports child-start.
// UserPromptSubmit reads `fleet patrol floor --json` and, when this seat has startable>0 and
// running children==0, adds additionalContext telling the seat to open a subagent this turn.
// AUTOPILOT_SUBAGENT_REFILL=off|0|false disables the hook.
// AUTOPILOT_AGENT_CHILD_REPORT=off|0|false disables the pending-start queue and the floor nudge.
// The delivered-record child-start path stays on unless AUTOPILOT_SUBAGENT_REFILL is off.
// SubagentStop and SubagentStart never write stdout and always exit 0.
//
// Other harnesses (sources: references/multi-agent-portability.md, src/harness/capabilities/*.json,
// platforms/codex/hooks/hooks.json, platforms/opencode/README.md):
// - Claude Code: can run this hook (PreToolUse, UserPromptSubmit, SubagentStart, SubagentStop).
// - Grok: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop verified (grok 1.0.67 event log).
//   SubagentStart and SubagentStop are not in that verified set, and autopilot hooks.json execution is
//   not verified. PreToolUse queue and the prompt nudge can run; child-start/stop pairing is a gap.
// - Codex: documented events include PreToolUse, UserPromptSubmit, SubagentStart, SubagentStop, but the
//   shipped package only registers PostCompact, Stop and SessionEnd. It cannot run this hook. Live-fire
//   of the documented subagent events is unverified.
// - agy: native SessionStart, PreToolUse, PostToolUse, Stop verified. UserPromptSubmit and Subagent*
//   were not observed. autopilot's hooks/hooks.json is not loaded (agy reads hooks.json at the plugin
//   root). Equivalent hook cannot run as shipped.
// - OpenCode: tool hooks verified; session hooks unavailable (platforms/opencode/README.md). No
//   SubagentStart/Stop equivalent is verified, so the child-start/stop pair cannot run.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TEN_MIN_MS = 10 * 60 * 1000;
const DELIVERED_TTL_MS = 120 * 1000;
const CONSOLE_MAX_BUFFER = 64 * 1024 * 1024;

function disabled() {
  const v = String(process.env.AUTOPILOT_SUBAGENT_REFILL || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

function reportOff() {
  const v = String(process.env.AUTOPILOT_AGENT_CHILD_REPORT || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

function fleetBin() {
  if (process.env.AUTOPILOT_FLEET_BIN) return process.env.AUTOPILOT_FLEET_BIN;
  return require('../scripts/lib/fleet-task.js').bin();
}

function readPayload() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return null;
  }
  if (!raw.trim()) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function refillDir(sessionId) {
  const { liveBase } = require('./live-session-lib.js');
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  return path.join(liveBase(), 'subagent-refill', sanitizeSessionId(sessionId));
}

function audit(sessionId, line) {
  try {
    const sid = typeof sessionId === 'string' && sessionId ? sessionId : 'unknown';
    const file = path.join(refillDir(sid), 'audit.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    /* fail open */
  }
}

// One JSON line per SubagentStop that reached a decision: live subagents, candidates, deficit, call and why.
function auditDecision(sessionId, now, fields) {
  audit(sessionId, JSON.stringify({ ts: new Date(now).toISOString(), ...fields }));
}

function readSuggested(dir, now) {
  const file = path.join(dir, 'suggested.json');
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = null;
  }
  const ids = raw && raw.ids && typeof raw.ids === 'object' && !Array.isArray(raw.ids) ? raw.ids : {};
  const keep = {};
  const recent = new Set();
  for (const [id, ms] of Object.entries(ids)) {
    if (typeof ms === 'number' && now - ms < TEN_MIN_MS) {
      keep[id] = ms;
      recent.add(id);
    }
  }
  return { keep, recent };
}

function writeSuggested(dir, keep) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'suggested.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ids: keep })}\n`);
  fs.renameSync(tmp, file);
}

function writePending(dir, obj) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'pending.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
  fs.renameSync(tmp, file);
}

function deletePending(dir) {
  try {
    fs.unlinkSync(path.join(dir, 'pending.json'));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

// A SubagentStop that started earlier can finish its console query later. Only the
// newest claim may publish pending.json. Each attempt is its own directory
// stop.lock.N (exclusive mkdir of N+1). A holder releases by writing "done" into
// its own directory and never deletes a lock that might still be current. The
// highest N is free when it holds "done" or its mtime is older than
// STOP_LOCK_STALE_MS. Numbers are never removed, so none can be reused (ABA).
const STOP_LOCK_STALE_MS = 10000;
// Two waits plus floor-event (1.5s) and console (4s) must fit the 8s hook timeout.
const STOP_LOCK_WAIT_MS = 500;

function generationFile(dir) {
  return path.join(dir, 'stop-generation');
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function highestStopLock(dir) {
  let max = 0;
  for (const name of fs.readdirSync(dir)) {
    const match = /^stop\.lock\.(\d+)$/.exec(name);
    if (!match) continue;
    const n = Number(match[1]);
    if (n > max) max = n;
  }
  return max;
}

function stopLockFree(dir, n) {
  if (n === 0) return true;
  const lock = path.join(dir, `stop.lock.${n}`);
  if (fs.existsSync(path.join(lock, 'done'))) return true;
  let mtime = Date.now();
  try {
    mtime = fs.statSync(lock).mtimeMs;
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    throw err;
  }
  return Date.now() - mtime > STOP_LOCK_STALE_MS;
}

function withStopLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + STOP_LOCK_WAIT_MS;
  for (;;) {
    const n = highestStopLock(dir);
    if (stopLockFree(dir, n)) {
      const next = n + 1;
      const mine = path.join(dir, `stop.lock.${next}`);
      try {
        fs.mkdirSync(mine);
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
        if (Date.now() > deadline) return false;
        sleepMs(20);
        continue;
      }
      let ran = false;
      try {
        fn();
        ran = true;
      } finally {
        try { fs.writeFileSync(path.join(mine, 'done'), ''); } catch { /* released best-effort */ }
      }
      return ran;
    }
    if (Date.now() > deadline) return false;
    sleepMs(20);
  }
}

// Claim and delete are one critical section. Returns null when the lock cannot be taken (fail open).
function claimStopGeneration(dir) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const claimed = withStopLock(dir, () => {
    fs.writeFileSync(generationFile(dir), token);
    deletePending(dir);
  });
  return claimed ? token : null;
}

// Re-read and write stay inside the lock, so a newer claim cannot land between them.
function publishPendingIfCurrent(dir, gen, pending, keep) {
  let published = false;
  withStopLock(dir, () => {
    let cur = '';
    try {
      cur = fs.readFileSync(generationFile(dir), 'utf8');
    } catch {
      return;
    }
    if (cur !== gen) return;
    writePending(dir, { ...pending, gen });
    if (Object.keys(keep).length) writeSuggested(dir, keep);
    published = true;
  });
  return published;
}

function writeDelivered(dir, obj) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'delivered.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
  fs.renameSync(tmp, file);
}

function noteFloor(sessionId, floor) {
  const floorRc = floor.error ? null : floor.status;
  if (floor.error || (floorRc !== 0 && floorRc !== 3)) {
    const why = floor.error && floor.error.code === 'ETIMEDOUT' ? 'timeout' : `rc ${floorRc}`;
    audit(sessionId, `floor-event ${why}`);
  }
}

function runFleet(binPath, args, timeoutMs, maxBuffer) {
  return spawnSync(binPath, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function onSubagentStop(payload) {
  const sessionId = payload.session_id;
  const agentId = payload.agent_id;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;

  const { ownerAddress } = require('../scripts/lib/fleet-task.js');
  const address = ownerAddress();
  if (!address) return;

  const now = Date.now();
  const floor = runFleet(fleetBin(), [
    'patrol', 'floor-event', 'child-stop',
    '--seat', address,
    '--session', sessionId,
    '--child', agentId,
    '--status', 'ok',
    '--at', String(now),
  ], 1500, 1024 * 1024);
  noteFloor(sessionId, floor);

  // Dropped up front, under the generation claim: a failed or older query must not
  // leave an earlier instruction, and must not republish over a newer conclusion.
  const dir = refillDir(sessionId);
  const gen = claimStopGeneration(dir);
  if (!gen) {
    auditDecision(sessionId, now, { alive: null, candidates: null, deficit: null, decision: 'skip', reason: 'lock_busy' });
    return;
  }

  const consoleRun = runFleet(fleetBin(), ['console', '--json'], 4000, CONSOLE_MAX_BUFFER);
  if (consoleRun.error || consoleRun.status !== 0) {
    const why = consoleRun.error && consoleRun.error.code === 'ETIMEDOUT' ? 'timeout' : `rc ${consoleRun.status}`;
    audit(sessionId, `console ${why}`);
    return;
  }

  let doc;
  try {
    doc = JSON.parse(consoleRun.stdout || '');
  } catch (err) {
    audit(sessionId, `console unparseable ${err.message}`);
    return;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lines) || !Array.isArray(doc.seats)) {
    audit(sessionId, 'console missing lines or seats');
    return;
  }

  const member = address.slice(address.lastIndexOf('/') + 1);
  const line = doc.lines.find((row) => row && row.line_id === member);
  const seat = doc.seats.find((row) => row && row.seat === address);
  if (!line || !seat || !Array.isArray(seat.subagents) || !Array.isArray(line.open)) {
    audit(sessionId, 'console missing line, seat, open or subagents');
    return;
  }

  const { keep, recent } = readSuggested(dir, now);
  const running = seat.subagents.filter((row) => row && row.state === 'running' && row.agent_id !== agentId);
  // Subagents carry only a free-text description, so a task counts as covered when a live one names its id.
  const described = running.map((row) => String(row.description || '')).join('\n');
  const tasks = line.open.filter((row) => {
    if (!row || typeof row.task_id !== 'string' || !row.task_id) return false;
    if (row.state !== 'open' && row.state !== 'queued' && row.state !== 'running') return false;
    if (row.waiting_on || row.blocked_on) return false;
    return true;
  });
  const ready = (Array.isArray(line.ready) ? line.ready : [])
    .filter((row) => row && typeof row.id === 'string' && row.id)
    .map((row) => ({ task_id: row.id, title: row.title, kind: 'ready' }));
  const seen = new Set();
  const candidates = [...tasks.filter((row) => !described.includes(row.task_id)), ...ready].filter((row) => {
    if (seen.has(row.task_id)) return false;
    seen.add(row.task_id);
    return true;
  });
  let deficit = tasks.length + ready.length - running.length;
  let pick = candidates.find((row) => !recent.has(row.task_id));
  // Backlog digestion: a fresh [fill] block on the wake brief lists exactly the tasks to open, one worker each.
  let fillIds = null;
  const fill = fillFromTranscript(payload.transcript_path, now);
  if (fill) {
    const uncovered = fill.tasks.filter((row) => !described.includes(row.task_id));
    const fresh = uncovered.filter((row) => !recent.has(row.task_id));
    candidates.length = 0;
    candidates.push(...uncovered);
    deficit = uncovered.length;
    pick = fresh[0];
    fillIds = fresh.map((row) => ({ task_id: row.task_id, title: row.title }));
  }
  let decision = 'skip';
  let reason = 'no_candidates';
  if (candidates.length) reason = deficit > 0 ? 'already_suggested' : 'no_deficit';
  if (deficit > 0 && pick) {
    const published = publishPendingIfCurrent(dir, gen, {
      task_id: pick.task_id,
      title: typeof pick.title === 'string' ? pick.title : '',
      deficit,
      at_ms: now,
      ...(fillIds ? { kind: 'fill', fill_ids: fillIds.map((row) => row.task_id), fill_titles: fillIds.map((row) => row.title) } : {}),
      ...(!fillIds && pick.kind ? { kind: pick.kind } : {}),
    }, keep);
    decision = published ? 'refill' : 'skip';
    reason = published ? 'picked' : 'superseded';
  }
  auditDecision(sessionId, now, { alive: running.length, candidates: candidates.length, deficit, decision, reason });
}

function fillFromTranscript(transcriptPath, now) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  try {
    const { latestFromTranscript } = require('../scripts/lib/fill-block.js');
    const block = latestFromTranscript(transcriptPath, { now });
    return block && !block.braked && block.tasks.length ? block : null;
  } catch {
    return null;
  }
}

function textFor(pending) {
  if (pending.kind === 'fill') {
    const ids = Array.isArray(pending.fill_ids) ? pending.fill_ids : [];
    const titles = Array.isArray(pending.fill_titles) ? pending.fill_titles : [];
    const list = ids.map((id, i) => `${id}（${String(titles[i] || '').slice(0, 60)}；brief 開頭 Fleet-Task: ${id}）`).join('、');
    return `子代理剛結束，[fill] 清單尚有 ${pending.deficit} 條可開工單未開。請為清單上每個單各開一條子代理，共 ${ids.length} 條：${list}。`;
  }
  const title = String(pending.title || '').slice(0, 80);
  if (pending.kind === 'ready') {
    return `子代理剛結束，本席可開工缺額 ${pending.deficit}。請立刻開下一條子代理處理 backlog READY 列 ${pending.task_id}（${title}）。`;
  }
  return `子代理剛結束，本席可開工單缺額 ${pending.deficit}。請立刻開下一條子代理處理單 ${pending.task_id}（${title}）。新子代理的 brief 開頭帶 Fleet-Task: ${pending.task_id}。`;
}

// One file per queued launch: enqueue is a single exclusive create and pop is a single rename, so
// concurrent hooks never read-modify-write the same bytes and two pops can never take the same row.
function pendingStartDir(dir) {
  return path.join(dir, 'pending-start');
}

function enqueuePendingStart(sessionId, taskId) {
  const qdir = pendingStartDir(refillDir(sessionId));
  fs.mkdirSync(qdir, { recursive: true, mode: 0o700 });
  const at = Date.now();
  const name = `${String(at).padStart(15, '0')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  // Written under a name the queue scan ignores, then renamed in: a pop never sees a half-written row.
  const tmp = path.join(qdir, `.tmp-${name}`);
  fs.writeFileSync(tmp, JSON.stringify({ at_ms: at, task_id: taskId || null }), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, path.join(qdir, name));
}

// Oldest row younger than 120s; older rows are dropped. Missing queue returns null.
function popPendingStart(dir, now) {
  const qdir = pendingStartDir(dir);
  let names;
  try {
    names = fs.readdirSync(qdir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const file = path.join(qdir, name);
    const claim = `${file}.claim-${process.pid}`;
    try {
      fs.renameSync(file, claim);
    } catch {
      continue; // another hook took it
    }
    let row = null;
    try { row = JSON.parse(fs.readFileSync(claim, 'utf8')); } catch { /* torn row */ }
    try { fs.unlinkSync(claim); } catch { /* gone */ }
    if (row && typeof row.at_ms === 'number' && now - row.at_ms < DELIVERED_TTL_MS) return row;
  }
  return null;
}

function markerTaskId(sessionId) {
  try {
    const { readSessionRecord } = require('../scripts/session-mode.js');
    const { isValidTaskId } = require('../scripts/lib/fleet-task-ref.js');
    const rec = readSessionRecord(sessionId);
    const id = rec && typeof rec.fleet_task_id === 'string' ? rec.fleet_task_id.trim() : '';
    return isValidTaskId(id) ? id : null;
  } catch {
    return null;
  }
}

function reportChildStart(sessionId, agentId, taskId, now) {
  const { ownerAddress } = require('../scripts/lib/fleet-task.js');
  const address = ownerAddress();
  if (!address) return;
  const args = [
    'patrol', 'floor-event', 'child-start',
    '--seat', address,
    '--session', sessionId,
    '--child', agentId,
    '--task', taskId,
    '--at-ms', String(now),
  ];
  noteFloor(sessionId, runFleet(fleetBin(), args, 1500, 1024 * 1024));
}

function onPreToolUse(payload) {
  const sessionId = payload.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return;
  const name = payload.tool_name;
  if (name !== 'Agent' && name !== 'Task') return;
  const input = payload.tool_input;
  const prompt = input && typeof input.prompt === 'string' ? input.prompt : '';
  const { findTaskId } = require('../scripts/lib/fleet-task-ref.js');
  enqueuePendingStart(sessionId, findTaskId(prompt));
}

const LIVE_CHILD_MAX_AGE_MS = 6 * 60 * 60 * 1000; // a long tool call must not read as "no child"; only a stamp that never ended and is hours old is dropped

function liveChildCount(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return 0;
  try {
    const { liveBase } = require('./live-session-lib.js');
    const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
    const adir = path.join(liveBase(), 'agents', sanitizeSessionId(sessionId));
    let n = 0;
    for (const name of fs.readdirSync(adir)) {
      if (!name.endsWith('.json')) continue;
      let v;
      try { v = JSON.parse(fs.readFileSync(path.join(adir, name), 'utf8')); } catch { continue; }
      if (!v || v.ended_at) continue;
      const at = Date.parse(v.last_tool_at);
      if (Number.isFinite(at) && Date.now() - at < LIVE_CHILD_MAX_AGE_MS) n += 1;
    }
    return n;
  } catch {
    return 0;
  }
}

function onUserPrompt(payload) {
  const { ownerAddress } = require('../scripts/lib/fleet-task.js');
  const address = ownerAddress();
  if (!address) return;
  const floor = runFleet(fleetBin(), ['patrol', 'floor', '--json'], 1500, 1024 * 1024);
  if (floor.error || floor.status !== 0 || !floor.stdout) return;
  let doc;
  try {
    doc = JSON.parse(floor.stdout);
  } catch {
    return;
  }
  // Real shape: { couriers: [ { seats: [ { seat, startable, productive, ... } ] } ] }.
  // A child that is alive but not yet productive must not draw a second instruction: count this session's live agent stamps.
  if (liveChildCount(payload.session_id) > 0) return;
  const seats = [];
  for (const c of doc && Array.isArray(doc.couriers) ? doc.couriers : []) {
    if (c && Array.isArray(c.seats)) seats.push(...c.seats);
  }
  const member = address.slice(address.lastIndexOf('/') + 1);
  const seat = seats.find((row) => row && (row.seat === address || row.seat === member));
  if (!seat || typeof seat.startable !== 'number' || !(seat.startable > 0)) return;
  if (seat.productive !== 0) return;
  const text = `本席有 ${seat.startable} 張可開工、0 條 child,請當回合開 subagent`;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
  })}\n`);
  void payload;
}

function onSubagentStart(payload) {
  const sessionId = payload.session_id;
  const agentId = payload.agent_id;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;
  const dir = refillDir(sessionId);
  const file = path.join(dir, 'delivered.json');
  const now = Date.now();
  // Both inputs are taken by one atomic rename each, before any fleet call, so concurrent starts never share a row.
  const entry = reportOff() ? null : popPendingStart(dir, now);
  const rowTask = entry && typeof entry.task_id === 'string' && entry.task_id ? entry.task_id : null;
  let rec = null;
  try {
    rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    rec = null;
  }
  const fresh = rec && typeof rec.at_ms === 'number' && now - rec.at_ms < DELIVERED_TTL_MS
    && typeof rec.task_id === 'string' && rec.task_id;
  let deliveredTask = null;
  if (fresh) {
    // A fill delivery names several tasks: each SubagentStart takes one and leaves the rest.
    const more = Array.isArray(rec.task_ids) ? rec.task_ids.filter((id) => typeof id === 'string' && id) : [];
    const ids = more.length ? more : [rec.task_id];
    // The launch's own brief names the task; the delivery only supplies one when the brief does not.
    const startTask = rowTask ? (ids.includes(rowTask) ? rowTask : null) : ids[0];
    if (startTask) {
      const claim = `${file}.claim-${process.pid}`;
      let claimed = false;
      try {
        fs.renameSync(file, claim);
        claimed = true;
      } catch { /* another start took the record */ }
      if (claimed) {
        try { fs.unlinkSync(claim); } catch { /* gone */ }
        const rest = ids.filter((id, i) => i !== ids.indexOf(startTask));
        if (rest.length) writeDelivered(dir, { task_id: rest[0], task_ids: rest, at_ms: rec.at_ms });
        deliveredTask = startTask;
      }
    }
  }
  let taskId = rowTask || deliveredTask;
  if (!taskId && entry) taskId = markerTaskId(sessionId);
  if (!taskId) {
    if (entry) audit(sessionId, 'child-start skipped no task');
    return;
  }
  reportChildStart(sessionId, agentId, taskId, now);
}

// Exclusive create is the one step two concurrent hooks cannot both pass.
function reserve(dir, taskId, now) {
  const file = path.join(dir, `sent-${taskId.replace(/[^A-Za-z0-9_-]/g, '_')}`);
  try {
    if (now - fs.statSync(file).mtimeMs >= TEN_MIN_MS) fs.unlinkSync(file);
  } catch { /* not reserved yet */ }
  try {
    fs.writeFileSync(file, '', { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

function deliver(payload, event) {
  if (event === 'PostToolUse' && payload.agent_id) return;
  const sessionId = payload.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return;
  const dir = refillDir(sessionId);
  const pendingFile = path.join(dir, 'pending.json');
  try {
    if (!fs.statSync(pendingFile).isFile()) return;
  } catch {
    return;
  }
  const claim = `${pendingFile}.claim-${process.pid}`;
  try {
    fs.renameSync(pendingFile, claim);
  } catch {
    return;
  }
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(claim, 'utf8'));
  } catch (err) {
    try { fs.unlinkSync(claim); } catch { /* gone */ }
    audit(sessionId, `pending unreadable ${err.message}`);
    return;
  }
  try { fs.unlinkSync(claim); } catch { /* gone */ }
  const now = Date.now();
  if (!pending || typeof pending.at_ms !== 'number' || now - pending.at_ms >= TEN_MIN_MS) return;
  if (typeof pending.task_id !== 'string' || !pending.task_id) return;
  // Fence: a publisher whose lock was taken over while it was paused can still write.
  if (pending.gen) {
    let current = '';
    try { current = fs.readFileSync(generationFile(dir), 'utf8'); } catch { return; }
    if (pending.gen !== current) return;
  }
  const { keep, recent } = readSuggested(dir, now);
  let taken = [pending.task_id];
  if (pending.kind === 'fill') {
    const ids = Array.isArray(pending.fill_ids) ? pending.fill_ids.filter((id) => typeof id === 'string' && id) : [];
    taken = ids.filter((id) => !recent.has(id) && reserve(dir, id, now));
    if (!taken.length) return;
    pending = { ...pending, fill_titles: (pending.fill_titles || []).filter((_, i) => taken.includes(ids[i])), fill_ids: taken, deficit: taken.length };
  } else if (recent.has(pending.task_id) || !reserve(dir, pending.task_id, now)) {
    return;
  }
  for (const id of taken) keep[id] = now;
  writeSuggested(dir, keep);
  const text = textFor(pending);
  if (event === 'Stop') {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: text }));
  } else {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text },
    }));
  }
  if (pending.kind === 'fill') writeDelivered(dir, { task_id: taken[0], task_ids: taken, at_ms: now });
  else if (pending.kind !== 'ready') writeDelivered(dir, { task_id: pending.task_id, at_ms: now });
}

function main() {
  const payload = readPayload();
  if (!payload) return;
  const event = payload.hook_event_name;
  if (event === 'PreToolUse' || event === 'UserPromptSubmit') {
    if (disabled() || reportOff()) return;
    try {
      if (event === 'PreToolUse') onPreToolUse(payload);
      else onUserPrompt(payload);
    } catch (err) {
      audit(payload.session_id, `${event} ${err.message}`);
    }
    return;
  }
  if (disabled()) return;
  if (event === 'SubagentStop') {
    try {
      onSubagentStop(payload);
    } catch (err) {
      audit(payload.session_id, `subagent-stop ${err.message}`);
    }
    return;
  }
  if (event === 'SubagentStart') {
    try {
      onSubagentStart(payload);
    } catch (err) {
      audit(payload.session_id, `subagent-start ${err.message}`);
    }
    return;
  }
  if (event === 'PostToolUse' || event === 'Stop') {
    try {
      deliver(payload, event);
    } catch (err) {
      audit(payload.session_id, `deliver ${err.message}`);
    }
  }
}

if (require.main === module) {
  try {
    main();
  } catch {
    /* fail open */
  }
  process.exit(0);
}
