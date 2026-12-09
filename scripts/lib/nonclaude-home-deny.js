#!/usr/bin/env node
'use strict';

// scripts/lib/nonclaude-home-deny.js — bwrap Claude-home deny plan, log scanner,
// and state-dir JSONL logger for non-Claude engine workers (codex, agy, grok, etc.).
//
// Denies read access inside non-Claude workers to:
//   - $HOME/.claude and resolved realpaths of symlinked entries (e.g. projects -> another disk)
//   - $HOME/.claude-pools, $HOME/.claude-profiles, $HOME/.claude.json (--ro-bind /dev/null)
//   - Matching paths under passwd homedir (os.userInfo().homedir) when different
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
const DEFAULT_MAX_PROJECTS_DEPTH = 6;
const CLAUDE_JSON_RE = /^\.claude\.json(\..*)?$/;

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

function getPasswdHomedir() {
  try {
    const info = os.userInfo();
    return isNonEmptyString(info && info.homedir) ? info.homedir : '';
  } catch (_err) {
    return '';
  }
}

function isSameOrAncestor(ancestor, child) {
  if (!ancestor || !child) return false;
  if (ancestor === '/') return true;
  if (ancestor === child) return true;
  const prefix = ancestor.endsWith(path.sep) ? ancestor : ancestor + path.sep;
  return child.startsWith(prefix);
}

function findProtectedMatch(candidate, protectedPaths) {
  if (!candidate || candidate === '/') return '/';
  for (const prot of protectedPaths) {
    if (isSameOrAncestor(candidate, prot)) return prot;
  }
  return null;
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

  const passwdHomeRaw = opts.passwdHome !== undefined
    ? opts.passwdHome
    : getPasswdHomedir();
  const passwdHomeAbs = isNonEmptyString(passwdHomeRaw) ? path.resolve(passwdHomeRaw) : '';
  const passwdHomeReal = passwdHomeAbs ? (safeRealpath(passwdHomeAbs) || passwdHomeAbs) : '';

  const warnings = [];
  const warningSet = new Set();
  function addWarning(msg) {
    if (!isNonEmptyString(msg) || warningSet.has(msg)) return;
    warningSet.add(msg);
    warnings.push(msg);
  }

  if (passwdHomeAbs && homeReal !== passwdHomeReal) {
    addWarning(
      `autopilot: WARNING — nonclaude-home-deny: HOME (${homeAbs}) differs from passwd homedir (${passwdHomeAbs}); denying Claude paths under both`
    );
  }

  const protectedPaths = new Set(['/', homeAbs, homeReal]);
  if (passwdHomeAbs) {
    protectedPaths.add(passwdHomeAbs);
    protectedPaths.add(passwdHomeReal);
  }
  const extraProtect = Array.isArray(opts.protectPaths) ? opts.protectPaths : [];
  for (const p of extraProtect.concat([tmpdirOf(env), env.CODEX_HOME])) {
    if (!isNonEmptyString(p)) continue;
    const abs = path.resolve(p);
    protectedPaths.add(abs);
    const real = safeRealpath(abs);
    if (real) protectedPaths.add(real);
  }
  // Protect ~/.gemini under both HOME and passwd homedir so agy keeps working even if a weird symlink points at it.
  for (const base of new Set([homeReal, passwdHomeReal].filter(Boolean))) {
    const geminiAbs = path.join(base, '.gemini');
    protectedPaths.add(geminiAbs);
    const geminiReal = safeRealpath(geminiAbs);
    if (geminiReal) protectedPaths.add(geminiReal);
  }

  const rawDirs = new Set();
  const rawFiles = new Set();
  const visitedDirs = new Set();
  const visitedProjects = new Set();
  const maxProjectsDepth = Number.isInteger(opts.maxProjectsDepth) && opts.maxProjectsDepth >= 0
    ? opts.maxProjectsDepth
    : DEFAULT_MAX_PROJECTS_DEPTH;

  function recordResolved(real, kind, sourcePath) {
    if (!real) return;
    const prot = findProtectedMatch(real, protectedPaths);
    if (prot) {
      addWarning(
        `autopilot: WARNING — nonclaude-home-deny: skipping ${sourcePath || real} -> ${real} because target is same or ancestor of protected path ${prot}`
      );
      return;
    }
    if (kind === 'dir') rawDirs.add(real);
    else if (kind === 'file') rawFiles.add(real);
  }

  function walkProjectsDir(dirPath, remainingDepth) {
    if (remainingDepth <= 0 || !isNonEmptyString(dirPath)) return;
    const real = safeRealpath(dirPath);
    if (!real || visitedProjects.has(real)) return;
    visitedProjects.add(real);
    let entries;
    try {
      entries = fs.readdirSync(real, { withFileTypes: true });
    } catch (_err) {
      return;
    }
    for (const entry of entries) {
      const childPath = path.join(real, entry.name);
      if (entry.isSymbolicLink()) {
        const targetReal = safeRealpath(childPath);
        inspectTarget(childPath, 0);
        if (targetReal && remainingDepth > 1 && !findProtectedMatch(targetReal, protectedPaths)) {
          let st;
          try {
            st = fs.statSync(targetReal);
          } catch (_err) {
            st = null;
          }
          if (st && st.isDirectory()) {
            walkProjectsDir(targetReal, remainingDepth - 1);
          }
        }
      } else if (entry.isDirectory()) {
        walkProjectsDir(childPath, remainingDepth - 1);
      }
    }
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
      recordResolved(real, 'dir', targetPath);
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
        if (entry.name === 'projects' && depth > 0) {
          if (entry.isSymbolicLink()) {
            inspectTarget(childPath, depth - 1);
            const projReal = safeRealpath(childPath);
            if (projReal && !findProtectedMatch(projReal, protectedPaths)) {
              let projSt;
              try {
                projSt = fs.statSync(projReal);
              } catch (_err) {
                projSt = null;
              }
              if (projSt && projSt.isDirectory()) {
                walkProjectsDir(projReal, maxProjectsDepth);
              }
            }
          } else if (entry.isDirectory()) {
            walkProjectsDir(childPath, maxProjectsDepth);
          }
        } else if (entry.isSymbolicLink()) {
          inspectTarget(childPath, depth - 1);
        }
      }
    } else if (st.isFile() || lst.isSymbolicLink()) {
      recordResolved(real, 'file', targetPath);
    }
  }

  const homeRoots = new Set([homeAbs]);
  if (passwdHomeAbs) homeRoots.add(passwdHomeAbs);

  const roots = [];
  for (const h of homeRoots) {
    roots.push(
      path.join(h, '.claude'),
      path.join(h, '.claude-pools'),
      path.join(h, '.claude-profiles'),
      path.join(h, '.claude.json'),
    );
    // Mask .claude.json backup/sibling files (e.g. .claude.json.bak.1) by filename only.
    let homeEntries;
    try {
      homeEntries = fs.readdirSync(h, { withFileTypes: true });
    } catch (_err) {
      homeEntries = [];
    }
    for (const entry of homeEntries) {
      if (entry.name !== '.claude.json' && CLAUDE_JSON_RE.test(entry.name)) {
        roots.push(path.join(h, entry.name));
      }
    }
  }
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
    warnings,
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

function buildScanRules({ home, passwdHome, claudeConfigDir, extraDenied }) {
  const rules = [];
  const homePrefixes = new Set();
  for (const raw of [home, passwdHome]) {
    if (!isNonEmptyString(raw)) continue;
    const abs = path.resolve(raw);
    homePrefixes.add(abs);
    const real = safeRealpath(abs);
    if (real) homePrefixes.add(real);
  }

  const claudeBaseSet = new Set();
  for (const h of homePrefixes) {
    claudeBaseSet.add(path.join(h, '.claude'));
    claudeBaseSet.add(path.join(h, '.claude-pools'));
    claudeBaseSet.add(path.join(h, '.claude-profiles'));
    claudeBaseSet.add(path.join(h, '.claude.json'));
  }

  const LEAD = '(?:^|[^A-Za-z0-9_./-])';
  const TRAIL = '(?=/|[\\s\'"\\])}:,]|$)';

  function addHomeRule(label, suffix, suffixPattern) {
    const pat = suffixPattern || escapeRe(suffix);
    const alts = [
      `~/${pat}`,
      `\\$HOME/${pat}`,
      `\\$\\{HOME\\}/${pat}`,
    ];
    for (const h of homePrefixes) {
      alts.push(`${escapeRe(h + path.sep)}${pat}`);
    }
    rules.push({
      label,
      re: new RegExp(`${LEAD}(?:${alts.join('|')})${TRAIL}`, 'g'),
    });
  }

  addHomeRule('~/.claude/projects', '.claude/projects');
  addHomeRule('~/.claude', '.claude');
  addHomeRule('~/.claude-pools', '.claude-pools');
  addHomeRule('~/.claude-profiles', '.claude-profiles');
  addHomeRule('~/.claude.json', '.claude.json', '\\.claude\\.json(?:\\.[^/\\s\'"\\])}:,]+)?');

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
      re: new RegExp(`${LEAD}(?:${cfgAlts.join('|')})${TRAIL}`, 'g'),
    });
  }

  // Resolved symlink target paths outside $HOME/.claude* and CLAUDE_CONFIG_DIR
  function isHomeClaudeJsonSibling(abs) {
    const dir = path.dirname(abs);
    return homePrefixes.has(dir) && CLAUDE_JSON_RE.test(path.basename(abs));
  }
  const extraAlts = [];
  for (const p of Array.isArray(extraDenied) ? extraDenied : []) {
    if (!isNonEmptyString(p)) continue;
    const abs = path.resolve(p);
    if (claudeBaseSet.has(abs) || cfgPaths.has(abs) || isHomeClaudeJsonSibling(abs)) continue;
    extraAlts.push(escapeRe(abs));
  }
  if (extraAlts.length > 0) {
    rules.push({
      label: 'claude-symlink-target',
      re: new RegExp(`${LEAD}(?:${extraAlts.join('|')})${TRAIL}`, 'g'),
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
  const passwdHome = opts.passwdHome !== undefined
    ? opts.passwdHome
    : getPasswdHomedir();
  const rules = buildScanRules({
    home,
    passwdHome,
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
    // DISPATCH_QUIET=1: callers that parse stdout+stderr together as JSON mute non-fatal warnings
    // (same convention as scripts/lib/dispatch-usage.js).
    if (!process.env.DISPATCH_QUIET) {
      for (const w of plan.warnings || []) {
        process.stderr.write(`${w}\n`);
      }
    }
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
