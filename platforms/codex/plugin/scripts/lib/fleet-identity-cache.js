'use strict';
// Per-session cache of `fleet whoami --session <sid>` answers (positive results only).
// A seat's identity does not change inside a session, but the lookup costs a courier round trip on every
// hook. Key = (session id, fleet bin, uid); an entry is also bound to the FLEET_ADDRESS the process had when
// it was written, so a changed FLEET_ADDRESS or session never reuses it. TTL 10 min is the backstop for a
// session resumed on another seat; invalidate(sid) is called at SessionStart. Different sessions of one uid
// never share an entry (the sid is part of the key and re-checked on read).
// AUTOPILOT_IDENTITY_CACHE=0 disables it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stateBase } = require('./fleet-hub-breaker.js');

const TTL_MS = 10 * 60 * 1000;

// Keyed by session + uid only: the identity belongs to the session, not to the fleet binary path, so SessionStart's
// invalidate(sid) clears it whichever bin path a hook used (review 01M95135PP).
function entryFile(env, sid, bin) { // eslint-disable-line no-unused-vars
  const dir = path.join(stateBase(env), 'fleet-identity-cache');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = crypto.createHash('sha256').update([sid, process.getuid ? process.getuid() : ''].join('\u0001')).digest('hex').slice(0, 32);
  return path.join(dir, `${key}.json`);
}

const envAddr = (env) => String(env.FLEET_ADDRESS || '');

function get(env, sid, bin) {
  if (env.AUTOPILOT_IDENTITY_CACHE === '0') return null;
  try {
    const e = JSON.parse(fs.readFileSync(entryFile(env, sid, bin), 'utf8'));
    const age = Date.now() - e.at;
    if (e.sid === sid && e.fleet_address === envAddr(env) && typeof e.address === 'string' && age >= 0 && age <= TTL_MS) return e.address;
  } catch { /* absent or torn */ }
  return null;
}

function put(env, sid, bin, address) {
  if (env.AUTOPILOT_IDENTITY_CACHE === '0') return;
  try {
    const file = entryFile(env, sid, bin);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), sid, fleet_address: envAddr(env), address }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* best effort */ }
}

// Short-lived negative entry: the Stop aggregator runs each member as its own process, so a failed whoami would
// otherwise be repeated once per member. Cross-process, 60 s; a positive answer later simply replaces the need for it.
const FAIL_TTL_MS = 60 * 1000;
const failFile = (env, sid, bin) => `${entryFile(env, sid, bin)}.fail`;

function getFail(env, sid, bin) {
  if (env.AUTOPILOT_IDENTITY_CACHE === '0') return null;
  try {
    const e = JSON.parse(fs.readFileSync(failFile(env, sid, bin), 'utf8'));
    const age = Date.now() - e.at;
    if (e.sid === sid && e.fleet_address === envAddr(env) && age >= 0 && age <= FAIL_TTL_MS) return { reason: String(e.reason || 'unresolved'), status: e.status };
  } catch { /* absent or torn */ }
  return null;
}

function putFail(env, sid, bin, reason, status) {
  if (env.AUTOPILOT_IDENTITY_CACHE === '0') return;
  try {
    const file = failFile(env, sid, bin);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), sid, fleet_address: envAddr(env), reason, status }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* best effort */ }
}

function invalidate(env, sid, bin) {
  try { fs.unlinkSync(entryFile(env, sid, bin)); } catch { /* ignore */ }
  try { fs.unlinkSync(failFile(env, sid, bin)); } catch { /* ignore */ }
}

module.exports = { get, put, getFail, putFail, invalidate, TTL_MS, FAIL_TTL_MS };
