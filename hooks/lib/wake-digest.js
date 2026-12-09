'use strict';

// wake-digest — merge decision-free nudges (Stop-block fill prompts, per-prompt fill notices) into one digest per
// window. Same signature inside the window is absorbed (the Stop is allowed / no notice is injected); a changed
// signature, a P0 row, or an expired window emits again, so the window is the bounded reconcile timer and nothing is
// lost for longer than that. P0 and anything urgent bypass. AUTOPILOT_WAKE_DIGEST=off|0|false restores the old
// behaviour. AUTOPILOT_WAKE_DIGEST_MIN: window in minutes, default 15, clamped to 1..60.
// Every emit / absorb writes one line to wake-log.jsonl (scripts/wake-turns-report.js reads it).

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_MIN = 15;

function enabled(env = process.env) {
  const v = String(env.AUTOPILOT_WAKE_DIGEST || '').toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false');
}

function windowMs(env = process.env) {
  const n = Number(env.AUTOPILOT_WAKE_DIGEST_MIN);
  const min = Number.isFinite(n) && n > 0 ? Math.min(60, Math.max(1, n)) : DEFAULT_MIN;
  return min * 60 * 1000;
}

function stateFile(dir) {
  return path.join(dir, 'wake-digest.json');
}

function readState(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

function signature(ids) {
  return [...new Set(ids)].sort().join(',');
}

// -> { emit: boolean, why: 'off'|'urgent'|'new'|'changed'|'window'|'absorbed' }
function decide({ dir, kind, ids, urgent, now = Date.now(), env = process.env }) {
  if (!enabled(env)) return { emit: true, why: 'off' };
  const sig = signature(ids);
  const st = readState(dir);
  const prev = st[kind];
  let why = 'new';
  if (urgent) why = 'urgent';
  else if (prev && prev.sig !== sig) why = 'changed';
  else if (prev && now - prev.at >= windowMs(env)) why = 'window';
  else if (prev) return { emit: false, why: 'absorbed' };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${stateFile(dir)}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...st, [kind]: { sig, at: now } })}\n`);
    fs.renameSync(tmp, stateFile(dir));
  } catch { /* fail open: emitting is the old behaviour */ }
  return { emit: true, why };
}

function logFile(env = process.env) {
  const o = env.AUTOPILOT_WAKE_LOG;
  if (o && o.toLowerCase() === 'off') return null;
  if (o) return o;
  const state = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
  return path.join(state, 'autopilot', 'wake-log.jsonl');
}

// kind: stop_block | notice | digested_stop | digested_notice
function logWake({ session, hook, kind, why, env = process.env }) {
  try {
    const file = logFile(env);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), session: session || null, hook, kind, ...(why ? { why } : {}) })}\n`, { mode: 0o600 });
  } catch { /* measurement only */ }
}

module.exports = { enabled, windowMs, decide, logWake, signature, DEFAULT_MIN };
