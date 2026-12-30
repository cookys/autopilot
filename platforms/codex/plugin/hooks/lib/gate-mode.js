'use strict';

// Gate mode table. hooks/gate-modes.json maps a gate id to block | log | off.
// An id that is missing stays block, except the retired log-only ids below: those
// stay off so deleting their keys cannot turn a pure log into a block.
// AUTOPILOT_GATE_ASSUME_BLOCK=1 forces block (existing suites).
// AUTOPILOT_GATE_MODE_<ID> (hyphens become underscores, upper case)
// overrides one id with block, log, or off.

const fs = require('fs');
const os = require('os');
const path = require('path');

const TABLE = path.join(__dirname, '..', 'gate-modes.json');
const MODES = new Set(['block', 'log', 'off']);
// Former gate-modes.json "log" keys. Absent from the table they are off, never block.
const RETIRED_LOG_IDS = new Set([
  'fleet-dispatch-role',
  'commit-needs-object-id',
  'size-m-plan',
  'fleet-task-precondition',
  'foreground-wait-60s',
  'bash-footgun-guard',
  'pm-terminal-call-guard',
  'hub-state-unknown',
]);
const DESTRUCTIVE_TMUX = new Set(['kill-server', 'kill-session', 'kill-window', 'kill-pane']);

let cached = null;
let cachedKey = '';

function envKey(id) {
  return `AUTOPILOT_GATE_MODE_${String(id).replace(/-/g, '_').toUpperCase()}`;
}

function loadTable() {
  const file = (process.env.AUTOPILOT_GATE_MODES_FILE || '').trim() || TABLE;
  if (cached && cachedKey === file) return cached;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    cached = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    cached = {};
  }
  cachedKey = file;
  return cached;
}

function gateMode(id) {
  if (process.env.AUTOPILOT_GATE_ASSUME_BLOCK === '1') return 'block';
  const over = process.env[envKey(id)];
  if (typeof over === 'string' && MODES.has(over.trim())) return over.trim();
  const v = loadTable()[id];
  if (MODES.has(v)) return v;
  if (RETIRED_LOG_IDS.has(id)) return 'off';
  return 'block';
}

function resetGateModeCache() {
  cached = null;
  cachedKey = '';
}

function logPath() {
  const explicit = (process.env.AUTOPILOT_GATE_MODE_LOG || '').trim();
  if (explicit) return explicit;
  const xdg = (process.env.XDG_STATE_HOME || '').trim();
  const root = xdg || path.join(process.env.HOME || os.homedir(), '.local', 'state');
  return path.join(root, 'autopilot', 'gate-mode.jsonl');
}

function recordGate(id, detail) {
  if (gateMode(id) === 'off') return null;
  try {
    const file = logPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const row = { at: new Date().toISOString(), gate: id, mode: gateMode(id), detail: String(detail || '').slice(0, 500) };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

// One row per deny, for "how many times did this gate block in N days". Never stores the
// matched text (it may hold a path): only a 16-hex sha256 prefix. Same dir and off rule as recordGate.
function denyLogPath() {
  const explicit = (process.env.AUTOPILOT_GATE_DENY_LOG || '').trim();
  return explicit || path.join(path.dirname(logPath()), 'gate-deny.jsonl');
}

function seatFromEnvSafe() {
  try { return require('../_shared/hook-log.js').seatFromEnv() || ''; } catch { return ''; }
}

function recordDeny(id, { rule, hit, operatorDir } = {}) {
  if (gateMode(id) === 'off') return null;
  try {
    const file = denyLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const row = {
      ts: new Date().toISOString(),
      seat: seatFromEnvSafe(),
      gate: id,
      rule: String(rule || 'unknown'),
      hit_sha: require('crypto').createHash('sha256').update(String(hit || '')).digest('hex').slice(0, 16),
      operator_dir: operatorDir === true,
    };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

// Local-only deny command record: gate-deny-commands/<UTC date>.jsonl beside gate-deny.jsonl.
// Redacted, truncated, 14-day filename prune. Never sent anywhere. Errors never affect the verdict.
function recordDenyCommand(id, { rule, tool, command, cwd } = {}) {
  if (gateMode(id) === 'off') return null;
  let redacted;
  try {
    redacted = require('../_shared/secret-patterns.js').redactOutput(String(command || ''));
  } catch {
    return null; // redaction failure: drop the whole row, never store unredacted text
  }
  try {
    const now = new Date();
    const dir = path.join(path.dirname(denyLogPath()), 'gate-deny-commands');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Prune dated files older than 14 days; names not YYYY-MM-DD.jsonl are untouched.
    const cutoff = new Date(now.getTime() - 14 * 86400000).toISOString().slice(0, 10);
    for (const name of fs.readdirSync(dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (m && m[1] < cutoff) { try { fs.unlinkSync(path.join(dir, name)); } catch { /* best-effort */ } }
    }
    const row = {
      schema: 'gate_deny_command/1',
      ts: now.toISOString(),
      seat: seatFromEnvSafe(),
      gate: id,
      rule: String(rule || 'unknown'),
      tool: String(tool || ''),
      cwd: String(cwd || ''),
      command: redacted.slice(0, 8192),
    };
    if (redacted.length > 8192) row.truncated = true;
    const file = path.join(dir, `${now.toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function withPassLine(reason, passLine) {
  const text = String(reason || '');
  if (process.env.AUTOPILOT_GATE_ASSUME_BLOCK === '1') return text;
  if (text.includes('會過的那一行指令：')) return text;
  return `${text}\n會過的那一行指令：${passLine}`;
}

// Only a tmux invocation. Prose, echo, or a path that mentions tmux is not a hit.
function judgeTmux(command) {
  const raw = String(command || '');
  const words = raw.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { block: false };
  let i = 0;
  const head = words[0].split('/').pop();
  if (head === 'command' || head === 'exec') i = 1;
  const bin = (words[i] || '').split('/').pop();
  if (bin !== 'tmux') return { block: false };
  const rest = words.slice(i + 1);
  let hasTarget = false;
  let sub = null;
  for (let n = 0; n < rest.length; n += 1) {
    const w = rest[n];
    if (w === '-L' || w === '-S' || w.startsWith('--socket-name') || w.startsWith('--socket-path')) {
      hasTarget = true;
      if (w === '-L' || w === '-S') n += 1;
      continue;
    }
    if (w === '-c' || w === '-f' || w === '-T') { n += 1; continue; }
    if (w.startsWith('-')) continue;
    sub = w;
    break;
  }
  if (!sub || !DESTRUCTIVE_TMUX.has(sub)) return { block: false };
  if (hasTarget) return { block: false };
  const pass = sub === 'kill-server'
    ? 'tmux -L <socket> kill-server'
    : `tmux -L <socket> ${sub}`;
  return {
    block: true,
    rule: sub === 'kill-server' ? 'default-server-kill' : 'destructive-without-target',
    passLine: pass,
  };
}

module.exports = {
  gateMode, recordGate, recordDeny, recordDenyCommand, denyLogPath, withPassLine, judgeTmux, logPath, resetGateModeCache, envKey,
};
