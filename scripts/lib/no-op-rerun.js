'use strict';

/**
 * no-op-rerun — one decision for the hook and the fleet gate (01M90NZQ2Z).
 * Key = realpath(effective cwd) + HEAD + normalized test command (hooks/lib/bash-lexer.js lex()).
 * State files live only on tmpfs: $XDG_RUNTIME_DIR or /dev/shm, under autopilot-noop-rerun/.
 * Mode: no_op_rerun.mode / AUTOPILOT_NO_OP_RERUN_MODE, default warn; block is opt-in.
 * Uncertain control flow, directory, HEAD, or state-dir checks skip the receipt (allow).
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { lex, normalize } = require('../../hooks/lib/bash-lexer.js');

const REASON = '已綠，結果不會變';
const AMBIGUOUS_SEP = new Set(['||', ';', '|', '&']);
const UNSUPPORTED_DIR = new Set(['pushd', 'popd', 'dirs']);
const BENIGN_FLAGS = new Set([
  '--silent', '--verbose', '-s', '--coverage', '--no-coverage', '--color', '--no-color',
  '--ci', '--if-present', '--ignore-scripts', '--no-warnings', '--watchAll=false',
]);
const RUNNERS = new Set(['npm', 'bun', 'pnpm', 'yarn']);

function baseName(text) {
  return String(text || '').split('/').pop();
}

function normRel(text) {
  return String(text || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isQualityInvoke(words) {
  if (!words.length) return false;
  const head = baseName(words[0].text);
  if (/^quality-pipeline(?:\.(?:js|sh|mjs|cjs))?$/.test(head)) return true;
  if (head === 'node' || head === 'bash' || head === 'sh' || head === 'bun') {
    const script = words[1] && words[1].text;
    if (script && /(?:^|\/)quality-pipeline(?:\.(?:js|sh|mjs|cjs))?$/.test(script)) return true;
  }
  return false;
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
  if (isQualityInvoke(words)) return true;
  return false;
}

function walkCommand(command, startCwd) {
  const { segs } = lex(String(command || ''));
  let cwd = startCwd || '';
  let ambiguous = false;
  let unresolved = false;
  const tests = [];
  for (const seg of segs) {
    if (AMBIGUOUS_SEP.has(seg.before)) ambiguous = true;
    const words = normalize(seg.words || []);
    if (!words.length) continue;
    const head = baseName(words[0].text);
    if (UNSUPPORTED_DIR.has(head)) {
      unresolved = true;
      continue;
    }
    if (head === 'cd') {
      const destWord = words[1];
      const dest = destWord && destWord.text;
      if (!dest || words.length > 2 || dest === '-' || dest.startsWith('~') || words[0].dyn || destWord.dyn) {
        unresolved = true;
      } else {
        cwd = path.resolve(cwd || '.', dest);
      }
      continue;
    }
    if (words.some((w) => w.dyn)) unresolved = true;
    if (isTestWords(words)) {
      tests.push({ cwd, text: JSON.stringify(words.map((w) => w.text)), words });
    }
  }
  return { ambiguous, unresolved, tests };
}

function normalizedCommand(command) {
  const walked = walkCommand(command, '');
  return walked.tests.map((t) => t.text).join(' && ');
}

function flagName(token) {
  const eq = token.indexOf('=');
  return eq === -1 ? token : token.slice(0, eq);
}

function positionalTokens(words) {
  const out = [];
  for (const w of words) {
    if (w.text === '--' || w.text.startsWith('-')) continue;
    out.push(w.text);
  }
  return out;
}

// Runner verbs count only in the slot the runner actually uses. Later positionals are selectors.
function consumedRunnerCount(head, pos) {
  if (head === 'npm') {
    if (pos[0] === 'test' || pos[0] === 't') return 1;
    if (pos[0] === 'run' && pos[1] && /^test/.test(pos[1]) && !/[\\/]/.test(pos[1])) return 2;
    return 0;
  }
  if (head === 'bun' || head === 'pnpm' || head === 'yarn') {
    if (pos[0] && /^test/.test(pos[0]) && !/[\\/]/.test(pos[0])) return 1;
    return 0;
  }
  return 0;
}

function selectorRest(words) {
  const head = baseName(words[0].text);
  let rest = words.slice(1);
  if (isQualityInvoke(words) && !/^quality-pipeline(?:\.|$)/.test(head)) rest = rest.slice(1);
  return rest;
}

function hasNonBenignFlag(words) {
  for (const w of selectorRest(words)) {
    const t = w.text;
    if (t === '--' || !t.startsWith('-')) continue;
    if (BENIGN_FLAGS.has(t) || BENIGN_FLAGS.has(flagName(t))) continue;
    return true;
  }
  return false;
}

function hasSelector(words) {
  const head = baseName(words[0].text);
  const rest = selectorRest(words);
  if (hasNonBenignFlag(words)) return true;
  const pos = positionalTokens(rest);
  return pos.length > consumedRunnerCount(head, pos);
}

function isBareSuite(words) {
  if (!words.length || hasSelector(words)) return false;
  if (isQualityInvoke(words)) return true;
  const head = baseName(words[0].text);
  if (head !== 'npm' && head !== 'bun') return false;
  const pos = positionalTokens(selectorRest(words));
  const n = consumedRunnerCount(head, pos);
  if (!(n > 0 && pos.length === n)) return false;
  // Only the exact whole-suite verbs; custom scripts such as test:e2e keep exact-command receipts only.
  if (head === 'npm') return pos[0] === 'test' || pos[0] === 't' || (pos[0] === 'run' && pos[1] === 'test');
  return pos[0] === 'test';
}

function isFullSuite(command) {
  const walked = walkCommand(command, '');
  if (walked.ambiguous || walked.unresolved || !walked.tests.length) return false;
  return walked.tests.every((t) => isBareSuite(t.words));
}

function pathArgsFromWords(words) {
  const head = baseName(words[0].text);
  const rest = selectorRest(words);
  const skip = consumedRunnerCount(head, positionalTokens(rest));
  const out = [];
  let seen = 0;
  for (const w of rest) {
    if (w.text.startsWith('-') || w.text === '--') continue;
    if (seen < skip) { seen += 1; continue; }
    if (isQualityInvoke(words) && w === words[1]) continue;
    if (/[\\/]/.test(w.text) || /\.test\./.test(w.text)) out.push(normRel(w.text));
  }
  return out;
}

// Filtered or uncertain invocations keep an exact-command receipt but do not credit file coverage.
function rangeCreditPaths(words) {
  if (hasNonBenignFlag(words)) return null;
  return pathArgsFromWords(words);
}

function resolveDir(dir, opts = {}) {
  if (!dir) return '';
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return '';
    return fs.realpathSync(dir);
  } catch {
    if (!path.isAbsolute(dir)) return '';
    const resolved = path.resolve(dir);
    if (opts.startCwd && resolved === path.resolve(opts.startCwd)) return resolved;
    if (typeof opts.headFor === 'function' && opts.headFor(resolved)) return resolved;
    return '';
  }
}

function gitRev(dir) {
  try {
    const r = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0) return '';
    return (r.stdout || '').trim();
  } catch {
    return '';
  }
}

function segmentHead(dir, src, startCwd, hookHead) {
  if (typeof src.headFor === 'function') {
    const h = src.headFor(dir);
    return typeof h === 'string' ? h.trim() : '';
  }
  if (startCwd && path.resolve(dir) === path.resolve(startCwd) && hookHead) return hookHead;
  return gitRev(dir);
}

function affectedRangeFromGit(worktree) {
  const bases = ['develop', 'origin/develop', 'main'];
  for (const base of bases) {
    let mb;
    try {
      mb = spawnSync('git', ['-C', worktree, 'merge-base', 'HEAD', base], { encoding: 'utf8', timeout: 5000 });
    } catch {
      return null;
    }
    if (!mb || mb.status !== 0) continue;
    const baseSha = (mb.stdout || '').trim();
    if (!baseSha) continue;
    let diff;
    try {
      diff = spawnSync('git', ['-C', worktree, 'diff', '--name-only', '--no-renames', baseSha, 'HEAD'], { encoding: 'utf8', timeout: 5000 });
    } catch {
      return null;
    }
    if (!diff || diff.status !== 0) return null;
    return (diff.stdout || '').split('\n').map((s) => normRel(s.trim())).filter(Boolean);
  }
  return null;
}

function requiredRange(dir, src, stored) {
  if (Array.isArray(src.affectedRange)) return src.affectedRange.map(normRel);
  if (src.resolveAffected === false) return stored || null;
  if (dir && fs.existsSync(dir)) {
    const gitRange = affectedRangeFromGit(dir);
    if (gitRange) return gitRange;
  }
  return stored || null;
}

function covers(covered, required) {
  if (!Array.isArray(required) || required.length === 0) return false;
  const set = new Set((covered || []).map(normRel));
  return required.every((p) => set.has(normRel(p)));
}

function resolveWorktree(input) {
  if (input.worktreeReal) return input.worktreeReal;
  if (!input.worktree) return '';
  const dir = resolveDir(input.worktree);
  return dir || path.resolve(input.worktree);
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

function pendingKey(id) {
  return digest(['pending', id]);
}

function stateDir(env = process.env) {
  const base = (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.trim()) || '/dev/shm';
  return path.join(base, 'autopilot-noop-rerun');
}

function ownerUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function isPrivateDir(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch { return false; }
  const uid = ownerUid();
  if (uid === null) return false;
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (st.uid !== uid) return false;
  if ((st.mode & 0o777) !== 0o700) return false;
  return true;
}

function ensurePrivateDir(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') return false;
    st = null;
  }
  if (st) {
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const uid = ownerUid();
    if (uid === null || st.uid !== uid) return false;
    if ((st.mode & 0o777) !== 0o700) {
      try { fs.chmodSync(dir, 0o700); } catch { return false; }
    }
    return isPrivateDir(dir);
  }
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return false; }
  try { fs.chmodSync(dir, 0o700); } catch { return false; }
  return isPrivateDir(dir);
}

function readJson(file) {
  try {
    const dir = path.dirname(file);
    if (!isPrivateDir(dir)) return null;
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, obj) {
  try {
    const dir = path.dirname(file);
    if (!ensurePrivateDir(dir)) return false;
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(tmp, flags, 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(obj)}\n`);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function memoryOrDisk(input) {
  if (input.store) return { kind: 'mem', store: input.store };
  if (input.stateDir) return { kind: 'disk', dir: input.stateDir };
  return { kind: 'disk', dir: stateDir(input.env || process.env) };
}

function getBucket(io, bucket, key) {
  if (io.kind === 'mem') return io.store[bucket] && io.store[bucket][key];
  return readJson(path.join(io.dir, `${key}.json`));
}

function putBucket(io, bucket, key, row) {
  if (io.kind === 'mem') {
    io.store[bucket] = io.store[bucket] || {};
    io.store[bucket][key] = row;
    return;
  }
  writeJson(path.join(io.dir, `${key}.json`), row);
}

function looksLikeCommand(cmd) {
  if (RUNNERS.has(cmd.split(/\s+/)[0])) return true;
  if (/^(?:node|pytest|jest|vitest|mocha|bash|sh)\b/.test(cmd)) return true;
  if (/\.test\.(?:js|mjs|cjs|sh)\b/.test(cmd)) return true;
  if (/(?:^|\/)quality-pipeline(?:\.(?:js|sh))?$/.test(cmd.split(/\s+/)[0])) return true;
  return false;
}

function evidenceTokens(body) {
  const text = String(body || '');
  const shas = text.match(/\b[0-9a-f]{7,40}\b/g) || [];
  const rcs = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d{1,3})\s+(\S.*)$/.exec(line.trim());
    if (!m) continue;
    const cmd = m[2].trim();
    if (!looksLikeCommand(cmd)) continue;
    rcs.push(`${m[1]} ${cmd}`);
  }
  return shas.concat(rcs);
}

function hasNewEvidence(body, prior) {
  const old = prior instanceof Set ? prior : new Set(evidenceTokens(prior));
  return evidenceTokens(body).some((t) => !old.has(t));
}

function normalizeMode(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'shadow' || v === 'warn' || v === 'block' || v === 'off') return v;
  if (v === 'enforce') return 'block';
  return null;
}

function resolveMode(env = process.env) {
  const fromEnv = normalizeMode(env.AUTOPILOT_NO_OP_RERUN_MODE)
    || normalizeMode(env.AUTOPILOT_HOOK_MODE_NO_OP_RERUN_GUARD);
  if (fromEnv) return fromEnv;
  try {
    const cfgPath = env.AUTOPILOT_CONFIG_FILE || path.join(os.homedir(), '.autopilot', 'config.json');
    const j = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const mode = normalizeMode(j && j.no_op_rerun && j.no_op_rerun.mode)
      || normalizeMode(j && j['no-op-rerun-guard'] && j['no-op-rerun-guard'].mode);
    if (mode) return mode;
  } catch { /* missing config → default */ }
  return 'shadow';
}

function applyMode(result, mode) {
  const m = normalizeMode(mode) || 'shadow';
  if (m === 'off') return { ...result, action: 'allow', decision: 'allow', rule: null };
  if (result.decision === 'block') {
    if (m === 'shadow') return { ...result, action: 'would_block', decision: 'would_block' };
    if (m !== 'block') return { ...result, action: 'warn', decision: 'warn' };
  }
  return result;
}

function allow(head) {
  return { action: 'allow', decision: 'allow', rule: null, reason: null, key: null, head: head || null };
}

function contextsOf(src, worktreeReal, hookHead) {
  const walked = walkCommand(src.command, worktreeReal);
  if (walked.ambiguous || walked.unresolved || !walked.tests.length) {
    return { ok: false, tests: [] };
  }
  const tests = [];
  for (const t of walked.tests) {
    const dir = resolveDir(t.cwd, { startCwd: worktreeReal, headFor: src.headFor });
    if (!dir) return { ok: false, tests: [] };
    const head = segmentHead(dir, src, worktreeReal, hookHead);
    if (!head) return { ok: false, tests: [] };
    tests.push({ ...t, dir, head });
  }
  return { ok: true, tests };
}

function invocationId(src) {
  return src.toolUseId || src.invocationId || '';
}

function headsMatch(pinnedHeads, tests) {
  if (!pinnedHeads || typeof pinnedHeads !== 'object') return false;
  for (const t of tests) {
    if (pinnedHeads[t.dir] !== t.head) return false;
  }
  return true;
}

function segmentGreen(io, t) {
  const green = getBucket(io, 'green', commandKey(t.dir, t.head, t.text));
  return !!(green && green.head === t.head);
}

function segmentRangeCovered(io, t, src) {
  if (!isBareSuite(t.words)) return false;
  const range = getBucket(io, 'range', rangeKey(t.dir, t.head));
  const required = requiredRange(t.dir, src, range && range.required);
  const covered = (range && (range.covered || range.paths)) || [];
  return !!(range && range.head === t.head && covers(covered, required));
}

/**
 * @param {object} input
 * phase: 'record' | 'check' | 'message'
 * mode: 'shadow' | 'warn' | 'block' | 'enforce' | 'off' (default shadow).
 * block/enforce keeps (a)(b) as block; shadow downgrades them to would_block; warn downgrades them to warn.
 * (c) is always warn, never block.
 */
function decideNoOpRerun(input) {
  const src = input || {};
  const mode = src.mode || 'shadow';
  const hookHead = src.head || '';
  const worktreeReal = resolveWorktree(src);
  const io = memoryOrDisk(src);
  const pinId = invocationId(src);

  if (src.phase === 'record') {
    if (src.exitCode !== 0) return allow(hookHead);
    const ctx = contextsOf(src, worktreeReal, hookHead);
    if (!ctx.ok) return allow(hookHead);
    if (pinId || src.startHead != null || src.startHeads != null) {
      if (src.startHeads != null) {
        if (!headsMatch(src.startHeads, ctx.tests)) return allow(hookHead);
      } else if (src.startHead != null) {
        if (!hookHead || !src.startHead || src.startHead !== hookHead) return allow(hookHead);
        for (const t of ctx.tests) {
          if (path.resolve(t.dir) !== path.resolve(worktreeReal) || t.head !== src.startHead) return allow(hookHead);
        }
      } else {
        const pin = getBucket(io, 'pending', pendingKey(pinId));
        if (!pin || !headsMatch(pin.heads, ctx.tests)) return allow(hookHead);
      }
    }
    let key = null;
    for (const t of ctx.tests) {
      key = commandKey(t.dir, t.head, t.text);
      putBucket(io, 'green', key, { worktree: t.dir, head: t.head, norm: t.text, at: new Date().toISOString() });
      const tested = rangeCreditPaths(t.words);
      if (tested == null) continue;
      if (!tested.length && !Array.isArray(src.affectedRange)) continue;
      const rk = rangeKey(t.dir, t.head);
      const prev = getBucket(io, 'range', rk) || { covered: [] };
      const covered = Array.from(new Set((prev.covered || prev.paths || []).concat(tested)));
      const required = Array.isArray(src.affectedRange) ? src.affectedRange.map(normRel) : (prev.required || null);
      putBucket(io, 'range', rk, { worktree: t.dir, head: t.head, covered, required });
    }
    return { action: 'record', decision: 'allow', rule: null, reason: null, key, head: hookHead };
  }

  if (src.phase === 'message') {
    const turnId = src.turnId || '';
    const taskId = src.taskId || '';
    const body = String(src.body || '');
    if (!turnId || !taskId) return allow(hookHead);
    const mk = messageKey(turnId, taskId);
    const prev = getBucket(io, 'msg', mk);
    const hash = digest([body]);
    const tokens = evidenceTokens(body);
    if (!prev || (prev.head && prev.head !== hookHead)) {
      putBucket(io, 'msg', mk, {
        turnId, taskId, head: hookHead, bodies: [hash], evidence: tokens, at: new Date().toISOString(),
      });
      return { ...allow(hookHead), key: mk };
    }
    const bodies = Array.isArray(prev.bodies) ? prev.bodies.slice() : (prev.body ? [digest([prev.body])] : []);
    const seen = new Set(bodies);
    const evidence = new Set(Array.isArray(prev.evidence) ? prev.evidence : evidenceTokens(prev.body));
    const same = seen.has(hash);
    const stale = !hasNewEvidence(body, evidence);
    bodies.push(hash);
    for (const t of tokens) evidence.add(t);
    putBucket(io, 'msg', mk, {
      turnId, taskId, head: hookHead, bodies, evidence: Array.from(evidence), at: new Date().toISOString(),
    });
    if (same || stale) {
      return applyMode({
        action: 'warn', decision: 'warn', rule: 'c', reason: REASON, key: mk, head: hookHead,
      }, mode);
    }
    return { ...allow(hookHead), key: mk };
  }

  const ctx = contextsOf(src, worktreeReal, hookHead);
  if (pinId && ctx.ok) {
    const heads = {};
    for (const t of ctx.tests) heads[t.dir] = t.head;
    putBucket(io, 'pending', pendingKey(pinId), { head: hookHead, heads });
  }
  if (!ctx.ok) return allow(hookHead);
  if (ctx.tests.every((t) => segmentGreen(io, t))) {
    const t = ctx.tests[0];
    return applyMode({
      action: 'block', decision: 'block', rule: 'a', reason: REASON,
      key: commandKey(t.dir, t.head, t.text), head: t.head,
    }, mode);
  }
  if (ctx.tests.every((t) => segmentRangeCovered(io, t, src))) {
    const t = ctx.tests[0];
    return applyMode({
      action: 'block', decision: 'block', rule: 'b', reason: REASON,
      key: commandKey(t.dir, t.head, t.text), head: t.head,
    }, mode);
  }
  const first = ctx.tests[0];
  return { ...allow(first.head), key: commandKey(first.dir, first.head, first.text) };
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
