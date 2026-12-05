'use strict';

// Seat-internal dispatch on top of the adaptive-capacity "a" fill formula.
// Parallel slots = min(S_dispatchable, pool slots, host load L, 8).
// S and P keep the capacity-metrics meanings: S is S_dispatchable, P is
// P_head.slots (S when both quota readings are under 85, otherwise 0).
// This module does not start a process and does not call fleet.
//
// AUTOPILOT_SEAT_DISPATCH=on enables the rules. Any other value, including
// unset, keeps today's behavior (the off switch).

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HARD_CAP = 8;
const FREEZE_TOKENS = 180000;
const HANDOFF_TOKENS = 250000;
const HEARTBEAT_MS = 5 * 60 * 1000;
const RECLAIM_MS = 15 * 60 * 1000;
const CLOCK_MS = 4 * 60 * 60 * 1000;
const CLOCK_TASKS = 40;

function enabled(env = process.env) {
  return String(env.AUTOPILOT_SEAT_DISPATCH || '').toLowerCase() === 'on';
}

function isCount(n) {
  return Number.isInteger(n) && n >= 0;
}

// Linux PSI "some" avg60. <=20 low, (20, 40] mid, >40 high.
// Windows has no PSI: CPU avg60 and available-memory percent. CPU>80 or
// available<15 is mid; CPU>95 or available<5 is high.
function bandFromReadings({ platform, cpuAvg60, memAvg60, memAvailPct }) {
  if (platform === 'win32') {
    if (typeof cpuAvg60 !== 'number' || typeof memAvailPct !== 'number') return null;
    if (cpuAvg60 > 95 || memAvailPct < 5) return 'high';
    if (cpuAvg60 > 80 || memAvailPct < 15) return 'mid';
    return 'low';
  }
  if (typeof cpuAvg60 !== 'number' || typeof memAvg60 !== 'number') return null;
  if (cpuAvg60 > 40 || memAvg60 > 40) return 'high';
  if (cpuAvg60 > 20 || memAvg60 > 20) return 'mid';
  return 'low';
}

function parseSomeAvg60(text) {
  const m = /some\s+avg10=\S+\s+avg60=([0-9.]+)/.exec(String(text));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

// Reads an injected pressure directory. Linux files are `cpu` and `memory`
// (PSI text). Windows files are `win-cpu-avg60` and `win-mem-avail-pct`
// (one number each). Never opens a path other than `dir`.
function bandFromDir(dir, platform) {
  try {
    if (platform === 'win32') {
      const cpuAvg60 = Number(fs.readFileSync(path.join(dir, 'win-cpu-avg60'), 'utf8'));
      const memAvailPct = Number(fs.readFileSync(path.join(dir, 'win-mem-avail-pct'), 'utf8'));
      return bandFromReadings({ platform, cpuAvg60, memAvg60: null, memAvailPct });
    }
    const cpuAvg60 = parseSomeAvg60(fs.readFileSync(path.join(dir, 'cpu'), 'utf8'));
    const memAvg60 = parseSomeAvg60(fs.readFileSync(path.join(dir, 'memory'), 'utf8'));
    return bandFromReadings({ platform: platform || 'linux', cpuAvg60, memAvg60, memAvailPct: null });
  } catch {
    return null;
  }
}

// L from the band. Mid holds the current non-P0 count (no refill). High
// shrinks one slot per whole minute and names the latest-started non-P0.
function loadLimit({ band, runningNonP0, shrinkMinutes, running }) {
  const runningN = isCount(runningNonP0) ? runningNonP0 : 0;
  if (band === 'low') return { L: HARD_CAP, stopAgentId: null };
  if (band === 'mid') return { L: runningN, stopAgentId: null };
  if (band !== 'high') return { L: null, stopAgentId: null };
  const steps = isCount(shrinkMinutes) ? shrinkMinutes : 0;
  const L = Math.max(0, runningN - steps);
  let stopAgentId = null;
  if (steps > 0 && Array.isArray(running)) {
    const rows = running.filter((row) => row && row.priority !== 'P0' && Number.isInteger(row.startedMs));
    rows.sort((a, b) => b.startedMs - a.startedMs);
    if (rows[0]) stopAgentId = rows[0].id;
  }
  return { L, stopAgentId };
}

// P0 is whatever the caller already classified as priority "P0". This does
// not invent a second P0 test. P0 ignores the cap. Non-P0 stops at min(S, P, L, 8).
// Missing S, P, or L does not apply the formula (same degrade as capacity a).
function pressureDirOf(env = process.env) {
  const over = env.AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR;
  if (typeof over === 'string' && over) return over;
  if (process.platform === 'win32') return null;
  return '/proc/pressure';
}

function slotDecision({ enabled: on, S, P, L, runningNonP0, priority }) {
  if (!on) return { applied: false, allow: true, cap: null, reason: 'off' };
  if (!isCount(runningNonP0)) return { applied: false, allow: true, cap: null, reason: 'degraded' };
  const parts = [HARD_CAP];
  if (isCount(S)) parts.push(S);
  if (isCount(P)) parts.push(P);
  if (isCount(L)) parts.push(L);
  const cap = Math.min(...parts);
  if (priority === 'P0') return { applied: true, allow: true, cap, reason: 'p0_exempt' };
  const allow = runningNonP0 < cap;
  return { applied: true, allow, cap, reason: allow ? 'room' : 'cap' };
}

function checkpointReady(agent) {
  return Boolean(agent
    && typeof agent.task_id === 'string' && agent.task_id
    && typeof agent.worktree === 'string' && agent.worktree
    && typeof agent.progress === 'string' && agent.progress);
}

// 180k: new non-P0 work is frozen (finish only). 250k: one handoff line —
// no unwritten file changes, and every in-flight subagent has a checkpoint
// (task id, worktree, progress). After that, the new context resumes those
// task ids and does not interrupt a healthy agent. P0 is judged first and is
// taken at once, including when the handoff line is not ready. The handoff
// itself still waits for that line.
function contextGate({ enabled: on, tokens, priority, dirty, inflight }) {
  if (!on) return { action: 'current', admit: true, resumeTaskIds: [] };
  const p0 = priority === 'P0';
  const agents = Array.isArray(inflight) ? inflight : [];
  if (Number(tokens) >= HANDOFF_TOKENS) {
    if (p0) return { action: 'p0_take', admit: true, resumeTaskIds: [] };
    const line = dirty !== true && agents.every(checkpointReady);
    if (!line) return { action: 'wait_line', admit: false, resumeTaskIds: [] };
    return {
      action: 'resume',
      admit: false,
      resumeTaskIds: agents.map((agent) => agent.task_id),
      interruptHealthy: false,
    };
  }
  if (Number(tokens) >= FREEZE_TOKENS && !p0) return { action: 'finish_only', admit: false, resumeTaskIds: [] };
  return { action: 'admit', admit: true, resumeTaskIds: [] };
}

// Heartbeat every 5 minutes. Reclaim only after 15 minutes without one.
// 14 minutes does not reclaim. `enabled` false keeps the old lease timing.
function leaseTiming(ageMs, on) {
  if (!on) return { heartbeatDue: false, reclaim: false, dueMs: 20 * 60 * 1000 };
  return {
    heartbeatDue: ageMs >= HEARTBEAT_MS,
    reclaim: ageMs >= RECLAIM_MS,
    dueMs: RECLAIM_MS,
  };
}

// Four hours or 40 tasks only produce a reading. Rotation stays off.
function clockRotation({ enabled: on, ageMs, taskCount }) {
  const due = ageMs >= CLOCK_MS || taskCount >= CLOCK_TASKS;
  if (!on) return { rotate: false, reading: null };
  if (!due) return { rotate: false, reading: null };
  return {
    rotate: false,
    reading: { ageMs, taskCount, reason: ageMs >= CLOCK_MS ? 'age' : 'tasks' },
  };
}

// Windows production reading. One PowerShell call: CPU load percent and
// available memory percent. Timeout, a non-zero exit, or an unparseable
// reading fails open as low and returns one warning line. `command` is the
// test seam (a probe that prints "<cpu> <availPct>"); production leaves it
// empty and runs PowerShell. `spawnImpl` is the same seam for in-process tests.
function measureWin32({ spawnImpl, command, timeoutMs } = {}) {
  const spawn = spawnImpl || spawnSync;
  const timeout = Number.isInteger(timeoutMs) ? timeoutMs : 3000;
  const warning = 'seat-dispatch: windows pressure unavailable, fail-open low';
  try {
    const script = [
      '$p = (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average',
      '$o = Get-CimInstance Win32_OperatingSystem',
      '$a = 100 * $o.FreePhysicalMemory / $o.TotalVisibleMemorySize',
      'Write-Output "$p $a"',
    ].join('; ');
    const run = command
      ? spawn(command, { encoding: 'utf8', timeout, shell: true })
      : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout });
    if (!run || run.error || run.status) return { band: 'low', warning };
    const parts = String(run.stdout || '').trim().split(/\s+/).map(Number);
    if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
      return { band: 'low', warning };
    }
    const band = bandFromReadings({ platform: 'win32', cpuAvg60: parts[0], memAvailPct: parts[1] });
    if (!band) return { band: 'low', warning };
    return { band, warning: null };
  } catch {
    return { band: 'low', warning };
  }
}

// Explicit pressure dir wins. Otherwise win32 uses measureWin32 and every
// other platform uses the PSI directory (pressureDirOf).
function hostBand({ env = process.env, platform = process.platform, spawnImpl } = {}) {
  const plat = String(env.AUTOPILOT_SEAT_DISPATCH_PLATFORM || platform || '');
  const explicit = typeof env.AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR === 'string' && env.AUTOPILOT_SEAT_DISPATCH_PRESSURE_DIR;
  if (plat === 'win32' && !explicit) {
    return measureWin32({
      spawnImpl,
      command: typeof env.AUTOPILOT_SEAT_DISPATCH_WIN_PROBE === 'string' ? env.AUTOPILOT_SEAT_DISPATCH_WIN_PROBE : '',
      timeoutMs: 3000,
    });
  }
  const dir = explicit || (plat === 'win32' ? null : pressureDirOf(env));
  if (!dir) return { band: null, warning: null };
  return { band: bandFromDir(dir, plat === 'win32' ? 'win32' : (plat || 'linux')), warning: null };
}

function heartbeatPath(stateDir, agentId) {
  return path.join(stateDir, 'lease-heartbeat', `claude-${agentId}`);
}

function progressPath(stateDir, agentId) {
  return path.join(stateDir, 'lease-progress', `claude-${agentId}`);
}

function writeHeartbeat(stateDir, agentId, now) {
  const file = heartbeatPath(stateDir, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${now}\n`);
}

function readHeartbeat(stateDir, agentId) {
  try {
    const n = Number(fs.readFileSync(heartbeatPath(stateDir, agentId), 'utf8'));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function writeProgress(stateDir, agentId, now) {
  const file = progressPath(stateDir, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${now}\n`);
}

function readProgress(stateDir, agentId) {
  try {
    const n = Number(fs.readFileSync(progressPath(stateDir, agentId), 'utf8'));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function listHeartbeatAgents(stateDir) {
  try {
    return fs.readdirSync(path.join(stateDir, 'lease-heartbeat'))
      .filter((name) => name.startsWith('claude-') && name.length > 'claude-'.length)
      .map((name) => name.slice('claude-'.length));
  } catch {
    return [];
  }
}

// Refresh one agent's heartbeat only from that agent's own fresh evidence:
// a progress stamp written at `now`, or a PreToolUse / PostToolUse whose
// agent_id is this agent. Any other hook call leaves every heartbeat file
// alone. A lease already past 15 minutes is left untouched so reclaim still
// sees it. `evidence` is { agentId, kind } with kind progress|PreToolUse|PostToolUse.
function catchUpHeartbeats(stateDir, now, evidence) {
  const wrote = [];
  const agentId = evidence && typeof evidence.agentId === 'string' ? evidence.agentId : '';
  const kind = evidence && evidence.kind;
  if (!agentId) return wrote;
  if (kind !== 'progress' && kind !== 'PreToolUse' && kind !== 'PostToolUse') return wrote;
  const hb = readHeartbeat(stateDir, agentId);
  if (hb === null) return wrote;
  const prog = readProgress(stateDir, agentId);
  if (kind === 'progress' && prog !== now) return wrote;
  const life = Math.max(hb, prog === null ? 0 : prog);
  if (now - life >= RECLAIM_MS) return wrote;
  if (now - hb >= HEARTBEAT_MS) {
    writeHeartbeat(stateDir, agentId, now);
    wrote.push(agentId);
  }
  return wrote;
}

// No heartbeat file: this rule does not apply. A progress stamp newer than
// the heartbeat is liveness (a healthy agent that still emitted output)
// and is not reclaimed.
function reclaimDue(heartbeatAt, progressAt, now) {
  if (heartbeatAt === null || heartbeatAt === undefined) return false;
  const life = Math.max(heartbeatAt, Number.isFinite(progressAt) ? progressAt : 0);
  return leaseTiming(now - life, true).reclaim;
}

module.exports = {
  HARD_CAP,
  FREEZE_TOKENS,
  HANDOFF_TOKENS,
  HEARTBEAT_MS,
  RECLAIM_MS,
  CLOCK_MS,
  CLOCK_TASKS,
  enabled,
  pressureDirOf,
  bandFromReadings,
  bandFromDir,
  parseSomeAvg60,
  loadLimit,
  slotDecision,
  contextGate,
  leaseTiming,
  clockRotation,
  heartbeatPath,
  writeHeartbeat,
  readHeartbeat,
  progressPath,
  writeProgress,
  readProgress,
  listHeartbeatAgents,
  catchUpHeartbeats,
  reclaimDue,
  measureWin32,
  hostBand,
};
