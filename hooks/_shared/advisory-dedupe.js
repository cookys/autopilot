'use strict';
/**
 * PM-seat advisory dedupe. One additionalContext text per key per session,
 * again only when the normalised text changes. Non-PM seats return the text
 * unchanged and never touch disk. Fail-open: any error returns the text.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isPmConsole } = require('./pm-console.js');

const MAX_ID_LEN = 128;

function absPath(v) {
  return typeof v === 'string' && path.isAbsolute(v) ? v : '';
}

function stateDir(env) {
  const e = env || process.env;
  const over = absPath(e.AUTOPILOT_STATE_DIR);
  if (over) return over;
  const xdg = absPath(e.XDG_STATE_HOME);
  if (xdg) return path.join(xdg, 'autopilot');
  const home = absPath(e.HOME) || os.homedir();
  return path.join(home, '.local', 'state', 'autopilot');
}

function baseDir(env) {
  const e = env || process.env;
  const xdgRuntime = absPath(e.XDG_RUNTIME_DIR);
  if (xdgRuntime) return path.join(xdgRuntime, 'autopilot');
  return stateDir(e);
}

function assertNotSymlinkDir(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing symlinked advisory-dedupe path: ${dir}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`advisory-dedupe path is not a directory: ${dir}`);
  }
  return true;
}

function ensurePrivateDir(dir) {
  const parent = path.dirname(dir);
  if (path.basename(parent) === 'autopilot') {
    assertNotSymlinkDir(parent);
  }
  assertNotSymlinkDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (path.basename(parent) === 'autopilot') {
    assertNotSymlinkDir(parent);
    fs.chmodSync(parent, 0o700);
  }
  assertNotSymlinkDir(dir);
  fs.chmodSync(dir, 0o700);
}

function sanitizeSessionId(raw) {
  const reduced = String(raw).replace(/[^A-Za-z0-9_-]/g, '').slice(0, MAX_ID_LEN);
  if (reduced.length > 0) return reduced;
  return crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 32);
}

function sessionIdOf(payload) {
  if (!payload || typeof payload !== 'object') return '';
  return typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : '';
}

function readMap(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw err;
  }
  if (st.isSymbolicLink()) throw new Error('refusing symlinked advisory-dedupe file');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed;
}

function writeMap(file, map) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

/**
 * @param {object} payload hook stdin object
 * @param {string} key stable class id
 * @param {string} text advisory to emit
 * @param {(s: string) => string} [normalise] applied before hashing only
 * @returns {string} text, or '' when this PM session already emitted the same hash
 */
function dedupe(payload, key, text, normalise) {
  const raw = text == null ? '' : String(text);
  try {
    if (!isPmConsole(payload)) return raw;
    if (process.env.AUTOPILOT_ADVISORY_DEDUPE === 'off') return raw;
    const sid = sessionIdOf(payload);
    if (!sid) return raw;
    const basis = typeof normalise === 'function' ? String(normalise(raw)) : raw;
    const hash = crypto.createHash('sha256').update(basis).digest('hex');
    const dir = path.join(baseDir(process.env), 'advisory-dedupe');
    ensurePrivateDir(dir);
    const file = path.join(path.resolve(dir), `${sanitizeSessionId(sid)}.json`);
    if (path.dirname(file) !== path.resolve(dir)) throw new Error('advisory-dedupe path escapes directory');
    const map = readMap(file);
    const k = String(key);
    if (map[k] === hash) return '';
    map[k] = hash;
    writeMap(file, map);
    return raw;
  } catch {
    return raw;
  }
}

module.exports = { dedupe, baseDir, sanitizeSessionId };
