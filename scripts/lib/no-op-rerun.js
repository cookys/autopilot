'use strict';

/**
 * no-op-rerun — one decision for the hook and the fleet gate (01M90NZQ2Z).
 * Key = realpath(worktree) + HEAD + normalized test command (hooks/lib/bash-lexer.js lex()).
 * State files live only on tmpfs: $XDG_RUNTIME_DIR or /dev/shm, under autopilot-noop-rerun/.
 * Mode: no_op_rerun.mode / AUTOPILOT_NO_OP_RERUN_MODE, default warn; block is opt-in.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { lex, normalize } = require('../../hooks/lib/bash-lexer.js');

const REASON = '已綠，結果不會變';

function baseName(text) {
  return String(text || '').split('/').pop();
}

function isTestWords(words) {
  if (!words.length) return false;
  const head = baseName(words[0].text);
  const rest = words.slice(1).map((w) => w.text);
  const pos = rest.filter((t) => !t.startsWith('-'));
  if (head === 'npm' && (pos[0] === 'test' || pos[0] === 't' || (pos[0] === 'run' && /^test/.test(pos[1] || '')))) return true;
  if ((head === 'bun' || head === 'pnpm' || head === 'yarn') && /^test/.test(pos[0] || '')) return true;
  if (['pytest', 'jest', 'vitest', 'mocha'].includes(head)) return true;
  if (head === 'node' && rest.some((t) => t.startsWith('--test') || /\.test\.[cm]?js$/.test(t))) return true;
  if (/\.test\.(sh|js|mjs|cjs)$/.test(head)) return true;
  if (rest.some((t) => /quality-pipeline/.test(t))) return true;
  return false;
}

function normalizedCommand(command) {
  const { segs } = lex(String(command || ''));
  const parts = [];
  for (const seg of segs) {
    const words = normalize(seg.words || []);
    if (!isTestWords(words)) continue;
    parts.push(words.map((w) => w.text).join(' '));
  }
  return parts.join(' && ');
}

function isFullSuite(command) {
  const { segs } = lex(String(command || ''));
  for (const seg of segs) {
    const words = normalize(seg.words || []);
    if (!words.length) continue;
    const head = baseName(words[0].text);
    const rest = words.slice(1).map((w) => w.text);
    const pos = rest.filter((t) => !t.startsWith('-'));
    if ((head === 'npm' || head === 'bun') && (pos[0] === 'test' || pos[0] === 't') && pos.length === 1) return true;
    if (head === 'npm' && pos[0] === 'run' && pos[1] === 'test' && pos.length === 2) return true;
    if (rest.some((t) => /quality-pipeline/.test(t)) && !pos.some((t) => /[\\/]/.test(t) && !/quality-pipeline/.test(t))) return true;
  }
  return false;
}

function pathArgs(command) {
  const { segs } = lex(String(command || ''));
  const out = [];
  for (const seg of segs) {
    const words = normalize(seg.words || []);
    for (const w of words.slice(1)) {
      if (w.text.startsWith('-')) continue;
      if (w.text === 'test' || w.text === 't' || w.text === 'run') continue;
      if (/[\\/]/.test(w.text) || /\.test\./.test(w.text)) out.push(w.text);
    }
  }
  return out;
}

function resolveWorktree(input) {
  if (input.worktreeReal) return input.worktreeReal;
  if (!input.worktree) return '';
  try { return fs.realpathSync(input.worktree); } catch { return path.resolve(input.worktree); }
}

function digest(parts) {
  return crypto.createHash('sha256').update(parts.join('\0')).digest('hex');
}

function commandKey(worktreeReal, head, norm) {
  return digest([worktreeReal, head || '', norm]);
}

function rangeKey(worktreeReal, head) {
  return digest(['range', worktreeReal, head || '']);
}

function messageKey(turnId, taskId) {
  return digest(['msg', turnId || '', taskId || '']);
}

function stateDir(env = process.env) {
  const base = (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.trim()) || '/dev/shm';
  return path.join(base, 'autopilot-noop-rerun');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function memoryOrDisk(input) {
  if (input.store) return { kind: 'mem', store: input.store };
  if (input.stateDir) return { kind: 'disk', dir: input.stateDir };
  return { kind: 'disk', dir: stateDir(input.env || process.env) };
}

function getGreen(io, key) {
  if (io.kind === 'mem') return io.store.green && io.store.green[key];
  return readJson(path.join(io.dir, `${key}.json`));
}

function putGreen(io, key, row) {
  if (io.kind === 'mem') {
    io.store.green = io.store.green || {};
    io.store.green[key] = row;
    return;
  }
  writeJson(path.join(io.dir, `${key}.json`), row);
}

function getRange(io, key) {
  if (io.kind === 'mem') return io.store.range && io.store.range[key];
  return readJson(path.join(io.dir, `${key}.json`));
}

function putRange(io, key, row) {
  if (io.kind === 'mem') {
    io.store.range = io.store.range || {};
    io.store.range[key] = row;
    return;
  }
  writeJson(path.join(io.dir, `${key}.json`), row);
}

function getMsg(io, key) {
  if (io.kind === 'mem') return io.store.msg && io.store.msg[key];
  return readJson(path.join(io.dir, `${key}.json`));
}

function putMsg(io, key, row) {
  if (io.kind === 'mem') {
    io.store.msg = io.store.msg || {};
    io.store.msg[key] = row;
    return;
  }
  writeJson(path.join(io.dir, `${key}.json`), row);
}

function evidenceTokens(body) {
  const text = String(body || '');
  const shas = text.match(/\b[0-9a-f]{7,40}\b/g) || [];
  const rcs = text.match(/(?:^|\s)\d{1,3}\s+\S+/g) || [];
  return shas.concat(rcs.map((s) => s.trim()));
}

function hasNewEvidence(body, prior) {
  const old = new Set(evidenceTokens(prior));
  return evidenceTokens(body).some((t) => !old.has(t));
}

function resolveMode(env = process.env) {
  const fromEnv = env.AUTOPILOT_NO_OP_RERUN_MODE;
  if (fromEnv === 'warn' || fromEnv === 'block' || fromEnv === 'off') return fromEnv;
  try {
    const cfgPath = env.AUTOPILOT_CONFIG_FILE || path.join(os.homedir(), '.autopilot', 'config.json');
    const j = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const mode = j && j.no_op_rerun && j.no_op_rerun.mode;
    if (mode === 'warn' || mode === 'block' || mode === 'off') return mode;
  } catch { /* missing config → default */ }
  return 'warn';
}

function applyMode(result, mode) {
  if (mode === 'off') return { ...result, action: 'allow', decision: 'allow', rule: null };
  if (result.decision === 'block' && mode !== 'block') {
    return { ...result, action: 'warn', decision: 'warn' };
  }
  return result;
}

function allow(head) {
  return { action: 'allow', decision: 'allow', rule: null, reason: null, key: null, head: head || null };
}

/**
 * @param {object} input
 * phase: 'record' | 'check' | 'message'
 * mode: 'warn' | 'block' | 'off' (default warn). block keeps (a)(b) as block; warn downgrades them.
 * (c) is always warn, never block.
 */
function decideNoOpRerun(input) {
  const src = input || {};
  const mode = src.mode || 'warn';
  const head = src.head || '';
  const worktreeReal = resolveWorktree(src);
  const io = memoryOrDisk(src);

  if (src.phase === 'record') {
    const norm = normalizedCommand(src.command);
    if (src.exitCode !== 0 || !norm) return allow(head);
    const key = commandKey(worktreeReal, head, norm);
    putGreen(io, key, { worktree: worktreeReal, head, norm, at: new Date().toISOString() });
    const paths = Array.isArray(src.affectedPaths) ? src.affectedPaths : pathArgs(src.command);
    if (paths.length) {
      const rk = rangeKey(worktreeReal, head);
      const prev = getRange(io, rk) || { paths: [] };
      const merged = Array.from(new Set(prev.paths.concat(paths)));
      putRange(io, rk, { worktree: worktreeReal, head, paths: merged });
    }
    return { action: 'record', decision: 'allow', rule: null, reason: null, key, head };
  }

  if (src.phase === 'message') {
    const turnId = src.turnId || '';
    const taskId = src.taskId || '';
    const body = String(src.body || '');
    if (!turnId || !taskId) return allow(head);
    const mk = messageKey(turnId, taskId);
    const prev = getMsg(io, mk);
    putMsg(io, mk, { turnId, taskId, body, head, at: new Date().toISOString() });
    if (!prev) return { ...allow(head), key: mk };
    if (prev.head && prev.head !== head) return { ...allow(head), key: mk };
    const same = prev.body === body;
    const stale = !hasNewEvidence(body, prev.body);
    if (same || stale) {
      return applyMode({
        action: 'warn', decision: 'warn', rule: 'c', reason: REASON, key: mk, head,
      }, mode);
    }
    return { ...allow(head), key: mk };
  }

  const norm = normalizedCommand(src.command);
  if (!norm) return allow(head);
  const key = commandKey(worktreeReal, head, norm);
  const green = getGreen(io, key);
  if (green && green.head === head) {
    return applyMode({
      action: 'block', decision: 'block', rule: 'a', reason: REASON, key, head,
    }, mode);
  }
  if (isFullSuite(src.command)) {
    const range = getRange(io, rangeKey(worktreeReal, head));
    if (range && Array.isArray(range.paths) && range.paths.length && range.head === head) {
      return applyMode({
        action: 'block', decision: 'block', rule: 'b', reason: REASON, key, head,
      }, mode);
    }
  }
  return { ...allow(head), key };
}

module.exports = {
  REASON,
  decideNoOpRerun,
  normalizedCommand,
  isFullSuite,
  resolveMode,
  stateDir,
  commandKey,
  evidenceTokens,
  hasNewEvidence,
};
