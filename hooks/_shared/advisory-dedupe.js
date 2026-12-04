'use strict';
/**
 * PM-seat advisory dedupe. One additionalContext text per key per session,
 * again only when the normalised text changes. Non-PM seats return the text
 * unchanged and never touch disk. Fail-open: any error returns the text.
 * AUTOPILOT_ADVISORY_DEDUPE=off 關閉去重，允許重複 advisory。
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isPmConsole } = require('./pm-console.js');

const LOCK_WAIT_MS = 200;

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

function resolvedPath(dir) {
  const abs = path.resolve(dir);
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
    let cur = abs;
    const suffix = [];
    while (cur !== path.dirname(cur)) {
      try {
        return path.join(fs.realpathSync(cur), ...suffix);
      } catch (inner) {
        if (!inner || inner.code !== 'ENOENT') throw inner;
        suffix.unshift(path.basename(cur));
        cur = path.dirname(cur);
      }
    }
    return abs;
  }
}

function underClaude(dir) {
  const home = absPath(process.env.HOME) || os.homedir();
  const claude = path.resolve(home, '.claude');
  const probe = path.resolve(resolvedPath(dir));
  const lexical = path.resolve(dir);
  return [claude, path.resolve(resolvedPath(claude))].some((c) => (
    [probe, lexical].some((q) => q === c || q.startsWith(c + path.sep))
  ));
}

function ensurePrivateDir(dir) {
  const parent = path.dirname(dir);
  if (underClaude(parent) || underClaude(dir)) {
    throw new Error('refusing advisory-dedupe path under ~/.claude');
  }
  assertNotSymlinkDir(parent);
  assertNotSymlinkDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (underClaude(parent) || underClaude(dir)) {
    throw new Error('refusing advisory-dedupe path under ~/.claude');
  }
  if (!assertNotSymlinkDir(parent)) throw new Error('advisory-dedupe base missing');
  fs.chmodSync(parent, 0o700);
  if ((fs.statSync(parent).mode & 0o777) !== 0o700) {
    throw new Error('advisory-dedupe base is not mode 0700');
  }
  if (!assertNotSymlinkDir(dir)) throw new Error('advisory-dedupe dir missing');
  fs.chmodSync(dir, 0o700);
}

function sanitizeSessionId(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 32);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLock(dir) {
  const lock = path.join(dir, '.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      fs.chmodSync(lock, 0o600);
      return { fd, lock };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) throw new Error('advisory-dedupe lock timeout');
      sleepMs(10);
    }
  }
}

function releaseLock(held) {
  try { fs.closeSync(held.fd); } catch { /* already closed */ }
  try { fs.unlinkSync(held.lock); } catch { /* already gone */ }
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
    const dir = path.resolve(path.join(baseDir(process.env), 'advisory-dedupe'));
    ensurePrivateDir(dir);
    const file = path.join(dir, `${sanitizeSessionId(sid)}.json`);
    if (path.dirname(file) !== dir) throw new Error('advisory-dedupe path escapes directory');
    const held = acquireLock(dir);
    try {
      const map = readMap(file);
      const k = String(key);
      if (map[k] === hash) return '';
      map[k] = hash;
      writeMap(file, map);
      return raw;
    } finally {
      releaseLock(held);
    }
  } catch {
    return raw;
  }
}

module.exports = { dedupe, baseDir, sanitizeSessionId };
