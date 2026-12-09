#!/usr/bin/env node
'use strict';

// scripts/lib/nonclaude-home-deny.js — bwrap Claude-home deny plan, log scanner,
// and state-dir JSONL logger for non-Claude engine workers (codex, agy, grok, etc.).
//
// Denies read access inside non-Claude workers to:
//   - $HOME/.claude and resolved realpaths of symlinked entries (e.g. projects -> another disk)
//   - $HOME/.claude-pools, $HOME/.claude-profiles
//   - $CLAUDE_CONFIG_DIR (if set) and its resolved realpath
// Unsets CLAUDE_CONFIG_DIR in the worker environment.
//
// State-dir JSONL (<state_dir>/claude-home-deny.jsonl, ensured via runtime-paths.js
// ensurePrivateDir + state-dir.js stateDir) records metadata only (ts, event, run_id,
// runner, model, patterns, count) — NEVER file contents or log snippets.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateDir } = require('./state-dir');
const { ensurePrivateDir, tmpdirOf } = require('./runtime-paths');

const JSONL_FILENAME = 'claude-home-deny.jsonl';
const MAX_SCAN_BYTES = 4 * 1024 * 1024;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (_err) {
    return null;
  }
}

function isSameOrAncestor(ancestor, child) {
  if (!ancestor || !child) return false;
  if (ancestor === '/') return true;
  if (ancestor === child) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : ancestor + path.sep;
  return child.startsWith(prefix);
}

function isProtectedTarget(candidate, protectedPaths) {
  if (!candidate || candidate === '/') return true;
  for (const prot of protectedPaths) {
    if (isSameOrAncestor(candidate, prot)) return true;
  }
  return false;
}

/**
 * Compute bwrap deny arguments and target paths for a non-Claude worker.
 * Only inspects directory entries (lstat/readdir/realpath) — NEVER reads file contents.
 */
function resolveDenyPlan(opts = {}) {
  const env = opts.env || process.env;
  const homeRaw = isNonEmptyString(opts.home)
    ? opts.home
    : (isNonEmptyString(env.HOME) ? env.HOME : os.homedir());
  const homeAbs = path.resolve(homeRaw);
  const homeReal = safeRealpath(homeAbs) || homeAbs;

  const protectedPaths = new Set(['/', homeAbs, homeReal]);
  const extraProtect = Array.isArray(opts.protectPaths) ? opts.protectPaths : [];
  for (const p of extraProtect.concat([tmpdirOf(env), env.CODEX_HOME])) {
    if (!isNonEmptyString(p)) continue;
    const abs = path.resolve(p);
    protectedPaths.add(abs);
    const real = safeRealpath(abs);
    if (real) protectedPaths.add(real);
  }
  // Protect ~/.gemini so agy keeps working even if a weird symlink points at it.
  const geminiAbs = path.join(homeReal, '.gemini');
  protectedPaths.add(geminiAbs);
  const geminiReal = safeRealpath(geminiAbs);
  if (geminiReal) protectedPaths.add(geminiReal);

  const rawDirs = new Set();
  const rawFiles = new Set();
  const visitedDirs = new Set();

  function recordResolved(real, kind) {
    if (!real || isProtectedTarget(real, protectedPaths)) return;
    if (kind === 'dir') rawDirs.add(real);
    else if (kind === 'file') rawFiles.add(real);
  }

  function inspectTarget(targetPath, depth) {
    if (!isNonEmptyString(targetPath)) return;
    let lst;
    try {
      lst = fs.lstatSync(targetPath);
    } catch (_err) {
      return; // absent
    }
    const real = safeRealpath(targetPath);
    if (!real) return; // dangling symlink — nothing readable
    let st;
    try {
      st = fs.statSync(real);
    } catch (_err) {
      return;
    }
    if (st.isDirectory()) {
      recordResolved(real, 'dir');
      if (depth <= 0 || visitedDirs.has(real)) return;
      visitedDirs.add(real);
      let entries;
      try {
        entries = fs.readdirSync(real, { withFileTypes: true });
      } catch (_err) {
        return;
      }
      for (const entry of entries) {
        const childPath = path.join(real, entry.name);
        if (entry.isSymbolicLink()) {
          inspectTarget(childPath, depth - 1);
        } else if (entry.isDirectory() && entry.name === 'projects' && depth > 0) {
          // Also check 1st-level symlinks inside projects/ (e.g. per-project links to another disk).
          let projEntries;
          try {
            projEntries = fs.readdirSync(childPath, { withFileTypes: true });
          } catch (_err) {
            continue;
          }
          for (const pe of projEntries) {
            if (pe.isSymbolicLink()) {
              inspectTarget(path.join(childPath, pe.name), 0);
            }
          }
        }
      }
    } else if (st.isFile() || lst.isSymbolicLink()) {
      recordResolved(real, 'file');
    }
  }

  const roots = [
    path.join(homeAbs, '.claude'),
    path.join(homeAbs, '.claude-pools'),
    path.join(homeAbs, '.claude-profiles'),
  ];
  const cfgDir = opts.claudeConfigDir !== undefined
    ? opts.claudeConfigDir
    : (env.CLAUDE_CONFIG_DIR || '');
  if (isNonEmptyString(cfgDir)) {
    roots.push(path.resolve(cfgDir));
  }

  for (const r of roots) {
    inspectTarget(r, 2);
  }

  // Sort dirs shortest-first and drop any dir/file already hidden under a denied parent dir.
  const sortedDirs = Array.from(rawDirs).sort((a, b) => a.length - b.length || a.localeCompare(b));
  const deniedDirs = [];
  for (const d of sortedDirs) {
    if (deniedDirs.some((parent) => isSameOrAncestor(parent, d))) continue;
    deniedDirs.push(d);
  }
  const sortedFiles = Array.from(rawFiles).sort();
  const deniedFiles = sortedFiles.filter((f) => !deniedDirs.some((parent) => isSameOrAncestor(parent, f)));

  const bwrapArgs = ['--unsetenv', 'CLAUDE_CONFIG_DIR'];
  for (const d of deniedDirs) {
    bwrapArgs.push('--perms', '0000', '--tmpfs', d);
  }
  for (const f of deniedFiles) {
    bwrapArgs.push('--ro-bind', '/dev/null', f);
  }

  return {
    bwrapArgs,
    deniedDirs,
    deniedFiles,
    targets: deniedDirs.concat(deniedFiles),
  };
}

function resolveJsonlFile(env = process.env) {
  const dir = stateDir(env);
  const ensured = ensurePrivateDir(dir, { home: isNonEmptyString(env.HOME) ? env.HOME : os.homedir() });
  if (!ensured.ok) {
    return { ok: false, dir, file: path.join(dir, JSONL_FILENAME), reason: ensured.reason };
  }
  return { ok: true, dir: ensured.path, file: path.join(ensured.path, JSONL_FILENAME), reason: null };
}

function appendRow(row, env = process.env) {
  try {
    const loc = resolveJsonlFile(env);
    if (!loc.ok) return { ok: false, error: loc.reason };
    const fd = fs.openSync(loc.file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
    try {
      const buf = Buffer.from(`${JSON.stringify(row)}\n`, 'utf8');
      const written = fs.writeSync(fd, buf, 0, buf.length);
      if (written !== buf.length) return { ok: false, error: 'short_write' };
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true, file: loc.file };
  } catch (err) {
    return { ok: false, error: String((err && (err.code || err.message)) || err).slice(0, 120) };
  }
}

function logDisabled(opts = {}) {
  const env = opts.env || process.env;
  const row = {
    ts: new Date().toISOString(),
    event: 'disabled',
    run_id: isNonEmptyString(opts.runId) ? opts.runId : null,
    runner: isNonEmptyString(opts.runner) ? opts.runner : 'unknown',
    model: isNonEmptyString(opts.model) ? opts.model : 'unknown',
    patterns: [],
    count: 0,
  };
  return appendRow(row, env);
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildScanRules({ home, claudeConfigDir, extraDenied }) {
  const rules = [];
  const homeAbs = isNonEmptyString(home) ? path.resolve(home) : '';
  const homeReal = homeAbs ? (safeRealpath(homeAbs) || homeAbs) : '';

  const claudeBaseSet = new Set();
  if (homeAbs) {
    claudeBaseSet.add(path.join(homeAbs, '.claude'));
    claudeBaseSet.add(path.join(homeAbs, '.claude-pools'));
    claudeBaseSet.add(path.join(homeAbs, '.claude-profiles'));
  }
  if (homeReal) {
    claudeBaseSet.add(path.join(homeReal, '.claude'));
    claudeBaseSet.add(path.join(homeReal, '.claude-pools'));
    claudeBaseSet.add(path.join(homeReal, '.claude-profiles'));
  }

  // ~/.claude/projects
  const projAlts = ['~/\\.claude/projects', '\\$HOME/\\.claude/projects', '/\\.claude/projects'];
  if (homeAbs) projAlts.push(escapeRe(path.join(homeAbs, '.claude', 'projects')));
  if (homeReal && homeReal !== homeAbs) projAlts.push(escapeRe(path.join(homeReal, '.claude', 'projects')));
  rules.push({
    label: '~/.claude/projects',
    re: new RegExp(`(?:${projAlts.join('|')})(?=/|[\\s'"\\])}:,]|$)`, 'g'),
  });

  // ~/.claude (excluding .claude-pools / .claude-profiles / .claude.json)
  const dotAlts = ['~/\\.claude', '\\$HOME/\\.claude', '/\\.claude'];
  if (homeAbs) dotAlts.push(escapeRe(path.join(homeAbs, '.claude')));
  if (homeReal && homeReal !== homeAbs) dotAlts.push(escapeRe(path.join(homeReal, '.claude')));
  rules.push({
    label: '~/.claude',
    re: new RegExp(`(?:${dotAlts.join('|')})(?=/|[\\s'"\\])}:,]|$)`, 'g'),
  });

  // ~/.claude-pools
  const poolsAlts = ['~/\\.claude-pools', '\\$HOME/\\.claude-pools', '/\\.claude-pools'];
  if (homeAbs) poolsAlts.push(escapeRe(path.join(homeAbs, '.claude-pools')));
  if (homeReal && homeReal !== homeAbs) poolsAlts.push(escapeRe(path.join(homeReal, '.claude-pools')));
  rules.push({
    label: '~/.claude-pools',
    re: new RegExp(`(?:${poolsAlts.join('|')})(?=/|[\\s'"\\])}:,]|$)`, 'g'),
  });

  // ~/.claude-profiles
  const profAlts = ['~/\\.claude-profiles', '\\$HOME/\\.claude-profiles', '/\\.claude-profiles'];
  if (homeAbs) profAlts.push(escapeRe(path.join(homeAbs, '.claude-profiles')));
  if (homeReal && homeReal !== homeAbs) profAlts.push(escapeRe(path.join(homeReal, '.claude-profiles')));
  rules.push({
    label: '~/.claude-profiles',
    re: new RegExp(`(?:${profAlts.join('|')})(?=/|[\\s'"\\])}:,]|$)`, 'g'),
  });

  // CLAUDE_CONFIG_DIR (original value and realpath)
  const cfgPaths = new Set();
  if (isNonEmptyString(claudeConfigDir)) {
    const cfgAbs = path.resolve(claudeConfigDir);
    cfgPaths.add(cfgAbs);
    const cfgReal = safeRealpath(cfgAbs);
    if (cfgReal) cfgPaths.add(cfgReal);
    const cfgAlts = Array.from(cfgPaths).map(escapeRe);
    rules.push({
      label: 'CLAUDE_CONFIG_DIR',
      re: new RegExp(`(?:${cfgAlts.join('|')})(?=/|[\\s'"\\])}:,]|$)`, 'g'),
    });
  }

  // Resolved symlink target paths outside $HOME/.claude* and CLAUDE_CONFIG_DIR
  const extraAlts = [];
  for (const p of Array.isArray(extraDenied) ? extraDenied : []) {
    if (!isNonEmptyString(p)) continue;
    const abs = path.resolve(p);
    if (claudeBaseSet.has(abs) || cfgPaths.has(abs)) continue;
    extraAlts.push(escapeRe(abs));
  }
  if (extraAlts.length > 0) {
    rules.push({
      label: 'claude-symlink-target',
      re: new RegExp(`(?:${extraAlts.join('|')})(?=/|[\\s'"\\])}:,]|$)`, 'g'),
    });
  }

  return rules;
}

function readBoundedText(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return '';
    const toRead = Math.min(st.size, MAX_SCAN_BYTES);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(filePath, 'r');
    try {
      const n = fs.readSync(fd, buf, 0, toRead, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (_err) {
    return '';
  }
}

/**
 * Scan worker log file(s) for references to denied Claude home paths.
 * Counts occurrences by pattern label without storing or emitting any content.
 * Appends one JSONL row to <state_dir>/claude-home-deny.jsonl when count > 0.
 */
function scanLogs(opts = {}) {
  const env = opts.env || process.env;
  const home = isNonEmptyString(opts.home)
    ? opts.home
    : (isNonEmptyString(env.HOME) ? env.HOME : os.homedir());
  const rules = buildScanRules({
    home,
    claudeConfigDir: opts.claudeConfigDir || '',
    extraDenied: opts.extraDenied || [],
  });
  const matchedPatterns = new Set();
  let totalCount = 0;

  const seenFiles = new Set();
  for (const logFile of Array.isArray(opts.logFiles) ? opts.logFiles : []) {
    if (!isNonEmptyString(logFile)) continue;
    const resolved = safeRealpath(logFile) || path.resolve(logFile);
    if (seenFiles.has(resolved)) continue;
    seenFiles.add(resolved);

    const text = readBoundedText(logFile);
    if (!text) continue;
    const lines = text.split('\n');
    for (const line of lines) {
      if (!line) continue;
      let lineMatched = false;
      for (const rule of rules) {
        rule.re.lastIndex = 0;
        if (rule.re.test(line)) {
          matchedPatterns.add(rule.label);
          lineMatched = true;
        }
      }
      if (lineMatched) totalCount += 1;
    }
  }

  const patterns = Array.from(matchedPatterns).sort();
  if (totalCount > 0) {
    appendRow({
      ts: new Date().toISOString(),
      event: 'hit',
      run_id: isNonEmptyString(opts.runId) ? opts.runId : null,
      runner: isNonEmptyString(opts.runner) ? opts.runner : 'unknown',
      model: isNonEmptyString(opts.model) ? opts.model : 'unknown',
      patterns,
      count: totalCount,
    }, env);
  }
  return { count: totalCount, patterns };
}

function parseCli(argv) {
  const cmd = argv[0] || '';
  const opts = {
    home: '',
    claudeConfigDir: undefined,
    protectPaths: [],
    logFiles: [],
    extraDenied: [],
    runId: '',
    runner: '',
    model: '',
    format: 'json',
  };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--home' && i + 1 < argv.length) opts.home = argv[++i];
    else if (a === '--claude-config-dir' && i + 1 < argv.length) opts.claudeConfigDir = argv[++i];
    else if (a === '--protect' && i + 1 < argv.length) opts.protectPaths.push(argv[++i]);
    else if (a === '--log' && i + 1 < argv.length) opts.logFiles.push(argv[++i]);
    else if (a === '--extra-denied' && i + 1 < argv.length) opts.extraDenied.push(argv[++i]);
    else if (a === '--run-id' && i + 1 < argv.length) opts.runId = argv[++i];
    else if (a === '--runner' && i + 1 < argv.length) opts.runner = argv[++i];
    else if (a === '--model' && i + 1 < argv.length) opts.model = argv[++i];
    else if (a === '--format' && i + 1 < argv.length) opts.format = argv[++i];
  }
  return { cmd, opts };
}

module.exports = {
  JSONL_FILENAME,
  resolveDenyPlan,
  resolveJsonlFile,
  logDisabled,
  scanLogs,
};

if (require.main === module) {
  const { cmd, opts } = parseCli(process.argv.slice(2));
  if (cmd === 'resolve-args') {
    const plan = resolveDenyPlan({
      home: opts.home || undefined,
      claudeConfigDir: opts.claudeConfigDir,
      protectPaths: opts.protectPaths,
    });
    if (opts.format === 'nul-bwrap') {
      for (const arg of plan.bwrapArgs) process.stdout.write(`${arg}\0`);
    } else if (opts.format === 'nul-targets') {
      for (const t of plan.targets) process.stdout.write(`${t}\0`);
    } else if (opts.format === 'nul-both') {
      // Emit bwrapArgs NUL-separated, then empty sentinel, then targets NUL-separated.
      for (const arg of plan.bwrapArgs) process.stdout.write(`B:${arg}\0`);
      for (const t of plan.targets) process.stdout.write(`T:${t}\0`);
    } else {
      process.stdout.write(`${JSON.stringify(plan)}\n`);
    }
    process.exit(0);
  }
  if (cmd === 'log-disabled') {
    logDisabled(opts);
    process.exit(0);
  }
  if (cmd === 'scan-log') {
    const res = scanLogs(opts);
    process.stdout.write(`${res.count}\n`);
    process.exit(0);
  }
  process.stderr.write('usage: nonclaude-home-deny.js resolve-args|log-disabled|scan-log [options]\n');
  process.exit(2);
}
