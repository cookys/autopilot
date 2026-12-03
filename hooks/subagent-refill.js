#!/usr/bin/env node
'use strict';

// subagent-refill — SubagentStop writes a pending refill; the parent session's
// PostToolUse (no agent_id) or Stop delivers it once and remembers the task.
// SubagentStart consumes that record (younger than 120s) and reports child-start.
// AUTOPILOT_SUBAGENT_REFILL=off|0|false disables it.
// SubagentStop and SubagentStart never write stdout and always exit 0.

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
// STOP_LOCK_STALE_MS. Numbers at least 10 below the one just acquired are pruned.
const STOP_LOCK_STALE_MS = 10000;
// Two waits plus floor-event (1.5s) and console (4s) must fit the 8s hook timeout.
const STOP_LOCK_WAIT_MS = 500;
const STOP_LOCK_PRUNE_GAP = 10;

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

function pruneOldStopLocks(dir, acquired) {
  const floor = acquired - STOP_LOCK_PRUNE_GAP;
  if (floor < 1) return;
  for (const name of fs.readdirSync(dir)) {
    const match = /^stop\.lock\.(\d+)$/.exec(name);
    if (!match || Number(match[1]) > floor) continue;
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch { /* raced */ }
  }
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
      pruneOldStopLocks(dir, next);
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
function publishPendingIfCurrent(dir, token, pending, keep) {
  withStopLock(dir, () => {
    let cur = '';
    try {
      cur = fs.readFileSync(generationFile(dir), 'utf8');
    } catch {
      return;
    }
    if (cur !== token) return;
    writePending(dir, { ...pending, gen: token });
    if (Object.keys(keep).length) writeSuggested(dir, keep);
  });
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

  const { ownerAddress, bin } = require('../scripts/lib/fleet-task.js');
  const address = ownerAddress();
  if (!address) return;

  const now = Date.now();
  const floor = runFleet(bin(), [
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
  const token = claimStopGeneration(dir);
  if (!token) return;

  const consoleRun = runFleet(bin(), ['console', '--json'], 4000, CONSOLE_MAX_BUFFER);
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
  if (!line || !seat || !Array.isArray(seat.subagents) || !Array.isArray(line.open) || !line.tasks || typeof line.tasks.running !== 'number') {
    audit(sessionId, 'console missing line, seat, open or subagents');
    return;
  }

  const { keep, recent } = readSuggested(dir, now);
  const candidates = line.open.filter((row) => {
    if (!row || typeof row.task_id !== 'string' || !row.task_id) return false;
    if (row.state !== 'open' && row.state !== 'queued') return false;
    if (row.waiting_on || row.blocked_on) return false;
    return true;
  });
  const running = seat.subagents.filter((row) => row && row.state === 'running' && row.agent_id !== agentId);
  const deficit = candidates.length + line.tasks.running - running.length;
  const pick = candidates.find((row) => !recent.has(row.task_id));
  if (deficit > 0 && pick) {
    publishPendingIfCurrent(dir, token, {
      task_id: pick.task_id,
      title: typeof pick.title === 'string' ? pick.title : '',
      deficit,
      at_ms: now,
    }, keep);
  }
}

function textFor(pending) {
  const title = String(pending.title || '').slice(0, 80);
  return `子代理剛結束，本席可開工單缺額 ${pending.deficit}。請立刻開下一條子代理處理單 ${pending.task_id}（${title}）。新子代理的 brief 開頭帶 Fleet-Task: ${pending.task_id}。`;
}

function onSubagentStart(payload) {
  const sessionId = payload.session_id;
  const agentId = payload.agent_id;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;
  const dir = refillDir(sessionId);
  const file = path.join(dir, 'delivered.json');
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  const now = Date.now();
  if (!rec || typeof rec.at_ms !== 'number' || now - rec.at_ms >= DELIVERED_TTL_MS) return;
  if (typeof rec.task_id !== 'string' || !rec.task_id) return;
  const { ownerAddress, bin } = require('../scripts/lib/fleet-task.js');
  const address = ownerAddress();
  if (!address) return;
  const claim = `${file}.claim-${process.pid}`;
  try {
    fs.renameSync(file, claim);
  } catch {
    return;
  }
  try { fs.unlinkSync(claim); } catch { /* gone */ }
  const floor = runFleet(bin(), [
    'patrol', 'floor-event', 'child-start',
    '--seat', address,
    '--session', sessionId,
    '--child', agentId,
    '--task', rec.task_id,
    '--at-ms', String(now),
  ], 1500, 1024 * 1024);
  noteFloor(sessionId, floor);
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
  if (recent.has(pending.task_id) || !reserve(dir, pending.task_id, now)) return;
  keep[pending.task_id] = now;
  writeSuggested(dir, keep);
  const text = textFor(pending);
  if (event === 'Stop') {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: text }));
  } else {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text },
    }));
  }
  writeDelivered(dir, { task_id: pending.task_id, at_ms: now });
}

function main() {
  if (disabled()) return;
  const payload = readPayload();
  if (!payload) return;
  const event = payload.hook_event_name;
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
