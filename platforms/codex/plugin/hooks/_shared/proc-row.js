'use strict';
/**
 * proc-row.js — one {"kind":"proc"} row per hook node process, written at process 'exit'
 * (單 01M9V94HT5PSXH5PH9X1P428SF). The row carries the whole process's CPU once (cpu_s =
 * process.cpuUsage user+sys), the reaped-children CPU on Linux (/proc/self/stat cutime+cstime,
 * null when unreadable), wall ms, peak RSS and the exit code — so the same process is counted
 * exactly once, whatever the hook's own guard rows do. Guard rows (守門列) keep being written
 * unchanged; they are no longer the CPU source.
 *
 * Armed once per process from hooks/_shared/proc-preload.js (hooks.json --require), from
 * hooks/_shared/gate-preload.js, or from the chain entries (post-tool-chain.js,
 * stop-aggregator.js); later arm() calls in the same process are no-ops. At load time only
 * builtins are touched; hooks/_shared/hook-log.js (same statsPath/rotation/seat rules as
 * recordStat) is required lazily inside the exit handler.
 *
 * A process killed by SIGKILL — or by any signal that skips the 'exit' event — leaves no row
 * (see hooks/README.md). A write failure is swallowed: it never changes the hook's output or
 * exit code. Rows carry no command, content or path.
 */
const fs = require('fs');
const path = require('path');

const KEY = Symbol.for('autopilot.hookProcRow');

// Passive stdin tap: the first readFileSync of fd 0 (or /dev/stdin) is parsed for the event and
// tool name only. It never consumes or blocks anything; a hook that never reads stdin leaves
// both fields null.
function tapStdin(state) {
  const orig = fs.readFileSync;
  function tap(file, ...rest) {
    const res = orig.call(fs, file, ...rest);
    if (file === 0 || file === '/dev/stdin') {
      capture(state, res);
      if (fs.readFileSync === tap) fs.readFileSync = orig;
    }
    return res;
  }
  function capture(state2, raw) {
    try {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : typeof raw === 'string' ? raw : '';
      if (!text.trim()) return;
      const p = JSON.parse(text);
      if (!p || typeof p !== 'object' || Array.isArray(p)) return;
      if (typeof p.tool_name === 'string' && p.tool_name) state2.tool = p.tool_name.slice(0, 200);
      if (typeof p.hook_event_name === 'string' && p.hook_event_name) state2.event = p.hook_event_name.slice(0, 40);
    } catch { /* non-JSON stdin: ignore */ }
  }
  fs.readFileSync = tap;
  process.once('exit', () => {
    if (fs.readFileSync === tap) fs.readFileSync = orig;
  });
}

// Reaped-children CPU in seconds from /proc/self/stat. After pid and comm are stripped,
// cutime and cstime are indices 13 and 14 (proc(5) fields 16 and 17). Indices 11 and 12 are
// this process's own utime and stime. USER_HZ is hardcoded to 100. null when unreadable.
function childCpuS() {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync('/proc/self/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const cutime = Number(fields[13]);
    const cstime = Number(fields[14]);
    if (!Number.isFinite(cutime) || !Number.isFinite(cstime) || cutime < 0 || cstime < 0) return null;
    return Math.round(((cutime + cstime) / 100) * 100) / 100;
  } catch { return null; }
}

function maxRssKb() {
  try { return process.resourceUsage().maxRSS; } catch { return null; }
}

// Arm the process row. `hook` is the entry stem (basename of the entry script) or the chain name.
// Returns the process's one state ({hook, members, exit, ...}); a later call gets the same one and adds no second listener.
// `exit` set by the entry replaces the process's own exit code in the row (the chain's internal code).
function arm(hook) {
  if (globalThis[KEY]) return globalThis[KEY];
  const state = { hook: typeof hook === 'string' ? hook : '', event: null, tool: null, exit: null, members: new Set() };
  globalThis[KEY] = state;
  tapStdin(state);
  process.on('exit', (code) => {
    try {
      const hookLog = require('./hook-log.js'); // deferred: the preload stays builtin-only at load
      const file = hookLog.statsPath();
      if (!file || !state.hook) return;
      const cpu = process.cpuUsage();
      const row = {
        kind: 'proc',
        hook: state.hook,
        event: state.event || null,
        tool: state.tool || null,
        pid: process.pid,
        at: new Date().toISOString(),
        ms: Math.round(process.uptime() * 1000),
        cpu_s: Math.round(((cpu.user + cpu.system) / 1e6) * 1000) / 1000,
        child_cpu_s: childCpuS(),
        max_rss_kb: maxRssKb(),
        exit: Number.isFinite(state.exit) ? state.exit : typeof code === 'number' && Number.isFinite(code) ? code : null,
        // Members that ran in this process (chain members via member()); a process that ran
        // nothing else counts itself, so the row always names what the CPU belongs to.
        members: state.members.size ? [...state.members] : [state.hook],
      };
      const seat = hookLog.seatFromEnv();
      if (seat) row.seat = seat;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); // as recordStat does
      hookLog.rotateStatsIfNeeded(file, hookLog.statsMaxBytes());
      hookLog.appendMeasurement(file, row);
    } catch { /* measurement only: a failed row never changes the hook's output or exit code */ }
  });
  return state;
}

// Note that a member ran in this process (chain executors call this per member that actually ran).
function member(stem) {
  const state = globalThis[KEY];
  if (state && typeof stem === 'string' && stem) state.members.add(stem);
}

// For tests: whether this process writes a row, and under which hook name.
function armedHook() {
  const state = globalThis[KEY];
  return state && state.hook;
}

module.exports = { arm, member, armedHook, childCpuS };
