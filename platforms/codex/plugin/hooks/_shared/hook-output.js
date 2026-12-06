'use strict';
/**
 * hook-output — the one place that builds a hook's model-facing stdout (BL-0304).
 *
 * Per https://code.claude.com/docs/en/hooks, plain exit-0 stdout reaches the model only on UserPromptSubmit,
 * UserPromptExpansion, SessionStart and PostModelSwitch; on every other event it goes to the debug log. A message
 * meant for the model on PreToolUse / PostToolUse / PostToolUseFailure travels as ONE JSON object on stdout:
 *   {"hookSpecificOutput":{"hookEventName":"<Event>","additionalContext":"<text>"}}
 * Never use this for Stop / SubagentStop: additionalContext there keeps the conversation going
 * (references/multi-agent-portability.md section 5, Stop rows).
 *
 * PM-seat advisory dedupe lives here too. One additionalContext text per key per session,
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
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${require('worker_threads').threadId}.tmp`);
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

function additionalContextJson(eventName, text) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: String(text) } });
}

// Writes the object plus a newline through process.stdout.write (the chain swaps that function while a member runs).
// opts {payload, key} dedupes PM-seat advisory text. A suppressed repeat writes nothing. Deny paths do not use this.
function emitAdditionalContext(eventName, text, opts) {
  let shown = text;
  if (opts && opts.payload && opts.key) {
    shown = dedupe(opts.payload, opts.key, text);
    if (!shown) return;
  }
  process.stdout.write(`${additionalContextJson(eventName, shown)}\n`);
}

// Parses one stdout stream as a pure context object: returns { event, text } or null when it is anything else
// (empty, plain text, several objects, extra keys, a permissionDecision). Used to merge several observers' contexts.
function parsePureContext(buf) {
  let obj;
  try { obj = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Object.keys(obj).length !== 1) return null;
  const h = obj.hookSpecificOutput;
  if (!h || typeof h !== 'object' || Object.keys(h).sort().join() !== 'additionalContext,hookEventName') return null;
  if (typeof h.additionalContext !== 'string' || typeof h.hookEventName !== 'string') return null;
  return { event: h.hookEventName, text: h.additionalContext };
}

module.exports = {
  additionalContextJson,
  emitAdditionalContext,
  parsePureContext,
  dedupe,
  baseDir,
  sanitizeSessionId,
};
