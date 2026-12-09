'use strict';

// scripts/lib/skill-usage.js — the Skill-call usage ledger writer (schema skill_usage/1).
//
// One JSON line per Claude Code Skill tool call, appended to <state_dir>/skill-usage-YYYY-MM.jsonl (state_dir is
// lib/state-dir.js, the same directory as dispatch-usage-YYYYMM.jsonl; YYYY-MM is UTC). Fields:
//   ts (ISO UTC), seat (fleet address ns/courier/member or null), host, skill (as called, e.g. autopilot:dev-flow),
//   session_id, task_id (fleet task ULID from AUTOPILOT_FLEET_TASK / AUTOPILOT_UPSTREAM_TASK_ID, else null).
// Hosted in hooks/audit-log.js (an existing PostToolUse `.*` member), so a tool call costs no extra node spawn and
// no fleet CLI call: the seat comes from env or the session identity cache that is already on disk (read only).
// Unknown is null, never guessed. Writing never throws; AUTOPILOT_SKILL_USAGE=off disables it.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateDir } = require('./state-dir');
const { fleetTask, memberFor } = require('./event-attribution');

const SCHEMA = 'skill_usage/1';

function monthFileName(ms) {
  const d = new Date(ms);
  return `skill-usage-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`;
}

// Seat address without any fleet call: env first, then the per-session identity cache (read only, never written here).
function seatOf(env, sessionId) {
  try {
    const fromEnv = memberFor({ env });
    if (fromEnv) return fromEnv;
    if (!sessionId) return null;
    const fleetTaskLib = require('./fleet-task');
    return memberFor({ env: {}, sessionId, whoami: (sid) => require('./fleet-identity-cache').get(env, sid, fleetTaskLib.bin(env)) });
  } catch (_) { return null; }
}

// payload: the PostToolUse JSON. Returns the row, or null when this is not a Skill call with a skill name.
function buildRow(payload, env, now, host) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (p.tool_name !== 'Skill') return null;
  const input = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
  const skill = typeof input.skill === 'string' ? input.skill.trim() : '';
  if (!skill) return null;
  const e = env || process.env;
  const sid = typeof p.session_id === 'string' && p.session_id ? p.session_id : null;
  return {
    schema: SCHEMA,
    ts: new Date(now).toISOString(),
    seat: seatOf(e, sid),
    host: host || os.hostname(),
    skill,
    session_id: sid,
    task_id: fleetTask(e.AUTOPILOT_FLEET_TASK) || fleetTask(e.AUTOPILOT_UPSTREAM_TASK_ID),
  };
}

// opts: { env, now (ms), host }. Never throws; { ok: true, file } or { ok: false, error }.
function onPostToolUse(payload, opts) {
  try {
    const o = opts || {};
    const env = o.env || process.env;
    if (env.AUTOPILOT_SKILL_USAGE === 'off') return { ok: false, error: 'off' };
    const now = typeof o.now === 'number' ? o.now : Date.now();
    const row = buildRow(payload, env, now, o.host);
    if (!row) return { ok: false, error: 'not_a_skill_call' };
    const base = stateDir(env);
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const file = path.join(base, monthFileName(now));
    const buf = Buffer.from(`${JSON.stringify(row)}\n`);
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
    try {
      // One write for the whole row: O_APPEND keeps it atomic against a concurrent appender.
      if (fs.writeSync(fd, buf, 0, buf.length) !== buf.length) return { ok: false, error: 'short_write' };
    } finally { fs.closeSync(fd); }
    return { ok: true, file };
  } catch (e) {
    return { ok: false, error: `write_failed (${String((e && e.code) || (e && e.message)).slice(0, 80)})` };
  }
}

module.exports = { SCHEMA, monthFileName, buildRow, onPostToolUse };
