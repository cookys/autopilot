'use strict';
// Shared source runners for handoff profiles: every source has its own timeout and degrades to
// { status: 'unavailable', reason } instead of failing the handoff. Arrays are quota'd and carry a total.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { bin } = require('../fleet-task.js');
const { ownAddr } = require('../seat-addr.js');

const ID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;

// 64 MiB: the PM seat's whole board runs past the old 4 MiB cap and spawnSync failed ENOBUFS, so the
// in-flight list was silently dropped (01MAAE7WCHB0). The --assignee/--mine filter below keeps a single
// seat's rows in play; this buffer only guards against a seat that still outgrows 4 MiB.
const FLEET_MAX_BUFFER = 64 * 1024 * 1024;

// The in-flight list must be scoped to this seat, never the whole fleet: an unfiltered `tasks --json` is the
// multi-megabyte call that overflowed the buffer. `--assignee <this seat>` narrows at the hub (the live CLI
// carries it, confirmed via `fleet tasks --help`); when this seat's own address is not resolvable from the
// environment we fall back to `--mine` (the seat this shell runs under) instead of an unfiltered read.
function taskFilterArgs(env = process.env) {
  const addr = ownAddr(env);
  return addr ? ['tasks', '--assignee', addr, '--json'] : ['tasks', '--mine', '--json'];
}

function run(cmd, args, { timeoutMs, cwd, env }) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, cwd, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: FLEET_MAX_BUFFER });
  if (r.error) return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? `timeout ${timeoutMs}ms` : String(r.error.code || r.error.message) };
  if (r.status !== 0) return { ok: false, reason: `exit ${r.status}`, stdout: r.stdout || '' };
  return { ok: true, stdout: r.stdout || '' };
}

const fleet = (args, o) => run(bin(o.env), args, o);
const git = (args, o) => run('git', args, o);

// Cut a string to at most `max` UTF-8 bytes without splitting a character.
function clipBytes(s, max) {
  const str = String(s);
  if (Buffer.byteLength(str) <= max) return str;
  let out = '';
  for (const ch of str) { if (Buffer.byteLength(out + ch) > max - 3) break; out += ch; }
  return out + '...';
}

function quota(rows, limit, rowBytes = 140) {
  return { total: rows.length, shown: Math.min(rows.length, limit), rows: rows.slice(0, limit).map((r) => clipBytes(r.replace(/\s+/g, ' ').trim(), rowBytes)) };
}

// Split `fleet pm resume` text into { NAME: {count, rows} } by upper-case header lines ("NAME" or "NAME (n)").
function cutSections(out) {
  const secs = {};
  let cur = null;
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^([A-Z][A-Z_]+)(?:\s*\((\d+)\))?(?=\s|$)/.exec(line);
    if (m && (m[2] !== undefined || line.trim() === m[1])) { cur = secs[m[1]] = { count: m[2] === undefined ? null : Number(m[2]), rows: [] }; continue; }
    if (m) { cur = secs[m[1]] = { count: null, rows: [line] }; continue; }
    if (cur && line.trim()) cur.rows.push(line);
  }
  return secs;
}

function gitSource(o) {
  const g = (a) => git(a, o);
  const br = g(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!br.ok) return { status: 'unavailable', reason: br.reason };
  const head = g(['rev-parse', 'HEAD']);
  const dirty = g(['status', '--porcelain']);
  const ahead = g(['rev-list', '--count', '@{u}..HEAD']);
  const top = g(['rev-parse', '--show-toplevel']);
  const lines = dirty.ok ? dirty.stdout.split('\n').filter(Boolean).length : null;
  const partial = !(head.ok && dirty.ok); // no upstream is a state, not a failure: unpushed_commits stays null
  return {
    status: partial ? 'partial' : 'ok',
    ...(partial ? { reason: [head, dirty].filter((x) => !x.ok).map((x) => x.reason).join('; ') } : {}),
    branch: br.stdout.trim(), head: head.ok ? head.stdout.trim().slice(0, 16) : null,
    dirty_files: lines, unpushed_commits: ahead.ok ? Number(ahead.stdout.trim()) : null,
    worktree: top.ok ? top.stdout.trim() : null,
  };
}

function readJsonFile(file) {
  if (!file) return { ok: false };
  try { return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch { return { ok: false }; }
}

function idsOf(parsed, sessionId) {
  const value = parsed.value;
  if (Array.isArray(value)) return value.map((x) => (x && typeof x === 'object' ? String(x.id || x.command_id || '') : String(x))).filter(Boolean);
  if (value && typeof value === 'object') {
    if (sessionId && Array.isArray(value[sessionId])) return value[sessionId].map(String);
    if (Array.isArray(value.ids)) return value.ids.map(String);
  }
  return null;
}

// Mechanical「在途」: running dispatch-status rows, this session's background command ids,
// schedules, and typed waiting_on. A source that cannot be read is the string "unknown".
function inFlightSource(o) {
  const env = o.env || process.env;
  const data = {
    status: 'ok',
    dispatch_running: 'unknown',
    background_commands: 'unknown',
    schedules: 'unknown',
    waiting_on: 'unknown',
  };
  const reasons = [];
  const dir = env.AUTOPILOT_DISPATCH_RUNS_DIR;
  if (dir) {
    const script = path.join(__dirname, '../../dispatch-status.js');
    const r = run(process.execPath, [script, '--list', '--dir', dir], o);
    if (!r.ok) { data.dispatch_running = 'unknown'; reasons.push(`dispatch-status ${r.reason}`); }
    else {
      try {
        const rows = JSON.parse(r.stdout);
        const list = Array.isArray(rows) ? rows : [];
        data.dispatch_running = list.filter((row) => row && !row.ended_at).map((row) => row.run_id).filter(Boolean);
      } catch { data.dispatch_running = 'unknown'; reasons.push('dispatch-status bad json'); }
    }
  }
  const bg = readJsonFile(env.HANDOFF_BG_COMMANDS_FILE);
  if (bg.ok) {
    const ids = idsOf(bg, o.sessionId);
    data.background_commands = ids || 'unknown';
    if (!ids) reasons.push('background commands shape');
  } else if (env.HANDOFF_BG_COMMANDS_FILE) reasons.push('background commands read_failed'); // configured but unreadable: callers must not treat as idle
  const sched = readJsonFile(env.HANDOFF_SCHEDULES_FILE);
  if (sched.ok) {
    const ids = idsOf(sched, o.sessionId);
    data.schedules = ids || 'unknown';
    if (!ids) reasons.push('schedules shape');
  } else if (env.HANDOFF_SCHEDULES_FILE) reasons.push('schedules read_failed');
  const tasks = fleet(taskFilterArgs(env), o);
  if (!tasks.ok && !tasks.stdout) { reasons.push(`在途清單讀取失敗：${tasks.reason}`); }
  else {
    try {
      const j = JSON.parse(tasks.stdout);
      const list = Array.isArray(j) ? j : (j.tasks || []);
      data.waiting_on = list
        .filter((t) => t && t.waiting_on && typeof t.waiting_on === 'object')
        .map((t) => ({ task_id: t.task_id || null, waiting_on: t.waiting_on }));
    } catch { reasons.push('tasks bad json'); }
  }
  const unknowns = ['dispatch_running', 'background_commands', 'schedules', 'waiting_on'].filter((k) => data[k] === 'unknown');
  if (unknowns.length === 4) data.status = 'unavailable';
  else if (unknowns.length || reasons.length) data.status = 'partial';
  if (reasons.length) data.reason = reasons.join('; ');
  return data;
}

function inFlightBusy(section) {
  if (!section || typeof section !== 'object') return false;
  for (const key of ['dispatch_running', 'background_commands', 'schedules', 'waiting_on']) {
    if (Array.isArray(section[key]) && section[key].length > 0) return true;
  }
  return false;
}

module.exports = { run, fleet, git, clipBytes, quota, cutSections, gitSource, inFlightSource, inFlightBusy, taskFilterArgs, FLEET_MAX_BUFFER, ID_RE };
