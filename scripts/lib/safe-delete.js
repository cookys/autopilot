#!/usr/bin/env node
'use strict';

// safe-delete.js — the one deletion rule for automatic worktrees and branches.
// A worktree or branch may be deleted ONLY when all three hold:
//   1. merged: every tip (HEAD and its branch tip; the branch tip alone for a
//      branch) is an ancestor of remote origin's develop or main. Remote shas
//      come from `git ls-remote origin refs/heads/develop refs/heads/main`; a
//      missing object is fetched with `--no-tags --no-write-fetch-head --refmap=`.
//      Patch-equivalent, squash and cherry-pick are NOT merged. Unreachable
//      origin, no origin, neither branch, or a shallow clone is unknown.
//   2. clean: `git status --porcelain --ignored --untracked-files=all` has no
//      entry except the root .autopilot-worktree / .autopilot-worktree.lock and
//      the explicit build-junk directories. In-progress merge/rebase/cherry-pick/
//      bisect, assume-unchanged/skip-worktree entries still on disk, or a git
//      failure all count as not clean.
//   3. unused: .autopilot-worktree.lock is not held and no process cwd, exe,
//      open fd or mapped file is inside the directory. An unreadable process is
//      treated as possibly using it; a vanished one (ENOENT/ESRCH) is not.
//      Kernel threads (no exe, empty cmdline) are skipped.
// Idle days, ticket status and marker contents are never consulted.
//
// CLI (judge only, never deletes):
//   node scripts/lib/safe-delete.js judge --repo <dir>
//        [--worktree <path>]... [--branch <name>]... --json
// Output: one JSON object, schema "autopilot.safe-delete/1".

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cleanGitEnv } = require('../../src/status/git-env');

const SCHEMA = 'autopilot.safe-delete/1';
const ROOT_WHITELIST = new Set(['.autopilot-worktree', '.autopilot-worktree.lock']);
const DEFAULT_BUILD_JUNK = ['target/', '.target-local/', '.scratch/', 'node_modules/', '.local/state/'];
const UNMERGED_LIMIT = 20;
const GONE_CODES = new Set(['ENOENT', 'ESRCH']);
const PROTECTED_BRANCHES = new Set(['develop', 'main']);
const REASON_CODES = new Set([
  'not_merged',
  'merge_unknown',
  'dirty',
  'dirty_ignored',
  'status_unknown',
  'in_use',
  'use_unknown',
  'parent_repo_missing',
  'git_metadata_missing',
  'checked_out',
  'main_worktree',
]);

function git(cwd, args, opts = {}) {
  const env = cleanGitEnv(opts.env || process.env);
  const count = Number(env.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    for (let i = 0; i < count; i += 1) {
      delete env[`GIT_CONFIG_KEY_${i}`];
      delete env[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG;
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_ALLOW_PROTOCOL;
  env.GIT_TERMINAL_PROMPT = '0';
  const prefix = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'protocol.file.allow=always',
  ];
  const r = spawnSync('git', [...prefix, '-C', cwd, ...args], {
    encoding: 'utf8',
    env,
    timeout: opts.timeout || 30000,
    maxBuffer: 64 << 20,
    input: opts.input,
  });
  return {
    status: r.status == null ? 1 : r.status,
    stdout: opts.raw ? (r.stdout || '') : (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
    error: r.error || null,
  };
}

function normalizeBranch(name) {
  return String(name || '').trim().replace(/^refs\/heads\//, '');
}

function createContext(opts = {}) {
  const envProc = process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT;
  return {
    procRoot: opts.procRoot || (typeof envProc === 'string' && envProc ? envProc : '/proc'),
    procSnapshot: opts.procSnapshot || null,
    remoteCache: new Map(),
    defaultBranchCache: new Map(),
    junkCache: new Map(),
  };
}

function normalizeCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return createContext();
  if (!ctx.procRoot) ctx.procRoot = createContext().procRoot;
  if (!(ctx.remoteCache instanceof Map)) ctx.remoteCache = new Map();
  if (!(ctx.defaultBranchCache instanceof Map)) ctx.defaultBranchCache = new Map();
  if (!(ctx.junkCache instanceof Map)) ctx.junkCache = new Map();
  if (!Object.prototype.hasOwnProperty.call(ctx, 'procSnapshot')) ctx.procSnapshot = null;
  return ctx;
}

function dedupeReasons(reasons) {
  const out = [];
  for (const reason of reasons) {
    if (reason && REASON_CODES.has(reason) && !out.includes(reason)) out.push(reason);
  }
  return out;
}

function finish(result, reasons) {
  result.reasons = dedupeReasons(reasons);
  result.deletable = result.reasons.length === 0;
  return result;
}

function emptyUnmerged() {
  return { total: 0, commits: [] };
}

function parseWorktreeList(repo) {
  const r = git(repo, ['worktree', 'list', '--porcelain', '-z'], { raw: true });
  if (r.status !== 0) return null;
  const tokens = r.stdout ? r.stdout.split('\0') : [];
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.path) out.push(cur);
    cur = null;
  };
  for (const token of tokens) {
    if (token === '') {
      flush();
      continue;
    }
    if (token.startsWith('worktree ')) {
      flush();
      cur = {
        path: token.slice(9),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
    } else if (cur) {
      if (token.startsWith('HEAD ')) cur.head = token.slice(5);
      else if (token.startsWith('branch ')) cur.branch = normalizeBranch(token.slice(7));
      else if (token === 'detached') cur.detached = true;
      else if (token === 'bare') cur.bare = true;
      else if (token === 'locked' || token.startsWith('locked ')) cur.locked = true;
      else if (token === 'prunable' || token.startsWith('prunable ')) cur.prunable = true;
    }
  }
  flush();
  return out;
}

function samePath(a, b) {
  const canon = (p) => {
    const abs = path.resolve(p);
    try { return fs.realpathSync(abs); } catch {
      try { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { return abs; }
    }
  };
  return canon(a) === canon(b);
}

function gitRepoAvailable(repo) {
  if (!repo || !fs.existsSync(repo)) return false;
  try {
    if (!fs.statSync(repo).isDirectory()) return false;
  } catch { return false; }
  return git(repo, ['rev-parse', '--git-dir']).status === 0;
}

function parseGitFile(worktree) {
  const file = path.join(worktree, '.git');
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    return { kind: 'missing', error: e };
  }
  if (st.isDirectory()) return { kind: 'directory' };
  if (!st.isFile()) return { kind: 'invalid' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { kind: 'invalid', error: e }; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return { kind: 'invalid' };
  let realWorktree;
  try { realWorktree = fs.realpathSync(worktree); } catch { realWorktree = path.resolve(worktree); }
  const gitdir = path.resolve(realWorktree, m[1]);
  let gitdirExists = false;
  try { gitdirExists = fs.statSync(gitdir).isDirectory(); } catch { gitdirExists = false; }
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  const idx = gitdir.indexOf(marker);
  const owner = idx === -1 ? null : gitdir.slice(0, idx);
  return { kind: 'file', gitdir, gitdirExists, owner };
}

function originDefaultBranch(repo, ctx) {
  const key = path.resolve(repo);
  if (ctx.defaultBranchCache.has(key)) return ctx.defaultBranchCache.get(key);
  let name = null;
  const remote = git(repo, ['ls-remote', '--symref', 'origin', 'HEAD'], { timeout: 30000 });
  if (remote.status === 0) {
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(remote.stdout);
    if (m) name = m[1];
  }
  if (!name) {
    const local = git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    if (local.status === 0 && local.stdout) name = local.stdout.replace(/^origin\//, '');
  }
  ctx.defaultBranchCache.set(key, name);
  return name;
}

function getRemoteTrunk(repo, ctx) {
  const key = path.resolve(repo);
  if (ctx.remoteCache.has(key)) return ctx.remoteCache.get(key);
  const result = { ok: false, targets: [], partialUnknown: false, reason: null };
  const shallow = git(repo, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0) { result.reason = 'shallow_unknown'; ctx.remoteCache.set(key, result); return result; }
  if (shallow.stdout === 'true') { result.reason = 'shallow'; ctx.remoteCache.set(key, result); return result; }
  const origin = git(repo, ['remote', 'get-url', 'origin']);
  if (origin.status !== 0 || !origin.stdout) { result.reason = 'no_origin'; ctx.remoteCache.set(key, result); return result; }
  const ls = git(repo, ['ls-remote', 'origin', 'refs/heads/develop', 'refs/heads/main'], { timeout: 60000 });
  if (ls.status !== 0) { result.reason = 'ls_remote_failed'; ctx.remoteCache.set(key, result); return result; }
  const refs = [];
  for (const line of ls.stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    if (parts[1] === 'refs/heads/develop' || parts[1] === 'refs/heads/main') {
      if (/^[0-9a-f]{7,64}$/i.test(parts[0])) refs.push({ ref: parts[1], sha: parts[0] });
    }
  }
  if (refs.length === 0) { result.reason = 'no_trunk_refs'; ctx.remoteCache.set(key, result); return result; }
  for (const entry of refs) {
    let present = git(repo, ['cat-file', '-e', `${entry.sha}^{commit}`]).status === 0;
    if (!present) {
      const fetched = git(repo, [
        'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=',
        'origin', entry.ref,
      ], { timeout: 120000 });
      if (fetched.status !== 0) {
        result.partialUnknown = true;
        continue;
      }
      present = git(repo, ['cat-file', '-e', `${entry.sha}^{commit}`]).status === 0;
    }
    if (!present) {
      result.partialUnknown = true;
      continue;
    }
    result.targets.push(entry.sha);
  }
  result.targets = [...new Set(result.targets)];
  if (result.targets.length === 0) {
    result.ok = false;
    result.reason = 'trunk_objects_unavailable';
    ctx.remoteCache.set(key, result);
    return result;
  }
  result.ok = true;
  ctx.remoteCache.set(key, result);
  return result;
}

function listUnmerged(repo, tips, targets) {
  if (!tips.length || !targets.length) return emptyUnmerged();
  const count = git(repo, ['rev-list', '--count', ...tips, '--not', ...targets], { timeout: 60000 });
  let total = count.status === 0 ? Number.parseInt(count.stdout, 10) : 0;
  if (!Number.isSafeInteger(total) || total < 0) total = 0;
  const log = git(repo, [
    'log', `--max-count=${UNMERGED_LIMIT}`, '--format=%H%x09%s',
    ...tips, '--not', ...targets,
  ], { timeout: 60000 });
  const commits = [];
  if (log.status === 0 && log.stdout) {
    for (const line of log.stdout.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab < 0) commits.push({ sha: line, subject: '' });
      else commits.push({ sha: line.slice(0, tab), subject: line.slice(tab + 1) });
    }
  }
  if (total < commits.length) total = commits.length;
  return { total, commits };
}

function checkMerged(repo, tips, ctx) {
  const cleanTips = [...new Set(tips.filter(Boolean))];
  if (cleanTips.length === 0) return { status: 'unknown' };
  const trunk = getRemoteTrunk(repo, ctx);
  if (!trunk.ok || trunk.targets.length === 0) return { status: 'unknown' };
  let allMerged = true;
  let anyUnknown = trunk.partialUnknown === true;
  for (const tip of cleanTips) {
    let mergedForTip = false;
    let unknownForTip = false;
    for (const target of trunk.targets) {
      const r = git(repo, ['merge-base', '--is-ancestor', tip, target]);
      if (r.status === 0) { mergedForTip = true; break; }
      if (r.status !== 1) unknownForTip = true;
    }
    if (mergedForTip) continue;
    allMerged = false;
    if (unknownForTip) anyUnknown = true;
  }
  if (allMerged) return { status: 'merged', targets: trunk.targets };
  if (anyUnknown || trunk.partialUnknown) return { status: 'unknown', targets: trunk.targets };
  return {
    status: 'not_merged',
    targets: trunk.targets,
    unmerged: listUnmerged(repo, cleanTips, trunk.targets),
  };
}

function buildJunkPatterns(worktree, ctx) {
  const key = path.resolve(worktree);
  if (ctx.junkCache.has(key)) return ctx.junkCache.get(key);
  const patterns = new Set(DEFAULT_BUILD_JUNK);
  try {
    const parsed = parseGitFile(worktree);
    if (parsed.kind === 'file' && parsed.gitdirExists) {
      const file = path.join(parsed.gitdir, 'autopilot-build-junk-exclude');
      if (fs.existsSync(file)) {
        for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
          const line = raw.trim();
          if (!line || line.startsWith('#')) continue;
          patterns.add(line);
        }
      }
    }
  } catch { /* keep the defaults */ }
  const list = [...patterns];
  ctx.junkCache.set(key, list);
  return list;
}

function matchesBuildJunk(rel, patterns) {
  const clean = rel.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean) return false;
  const segments = clean.split('/');
  for (const raw of patterns) {
    const pattern = raw.replace(/^\/+/, '');
    if (!pattern) continue;
    const isDir = pattern.endsWith('/');
    const core = isDir ? pattern.replace(/\/+$/, '') : pattern;
    if (!core) continue;
    if (!core.includes('/')) {
      if (segments.includes(core)) return true;
    } else if (clean === core || clean.startsWith(`${core}/`)) {
      return true;
    }
  }
  return false;
}

function hasOperationInProgress(gitDir) {
  if (!gitDir) return { unknown: true };
  const markers = [
    'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'BISECT_LOG', 'BISECT_START', 'rebase-merge', 'rebase-apply', 'sequencer',
  ];
  for (const name of markers) {
    try {
      fs.lstatSync(path.join(gitDir, name));
      return { active: true };
    } catch (e) {
      if (e && e.code && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { unknown: true };
    }
  }
  return { active: false };
}

function indexFlagsDirty(worktree) {
  const r = git(worktree, ['ls-files', '-v', '-z'], { raw: true });
  if (r.status !== 0) return { unknown: true };
  for (const entry of (r.stdout ? r.stdout.split('\0') : [])) {
    if (!entry) continue;
    const tag = entry[0];
    if (entry.length < 3 || entry[1] !== ' ') continue;
    const rel = entry.slice(2);
    const assumeUnchanged = /^[a-z]$/.test(tag);
    const skipWorktree = tag === 'S' || tag === 's';
    if (!assumeUnchanged && !skipWorktree) continue;
    try {
      fs.lstatSync(path.join(worktree, rel));
      return { dirty: true };
    } catch { /* the file is gone: the flag hides no on-disk work */ }
  }
  return { dirty: false };
}

function checkClean(worktree, ctx) {
  const reasons = [];
  const top = git(worktree, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return { reasons: ['status_unknown'] };
  if (!samePath(top.stdout, worktree)) return { reasons: ['status_unknown'] };
  const absGitDir = git(worktree, ['rev-parse', '--absolute-git-dir']);
  if (absGitDir.status !== 0 || !absGitDir.stdout) return { reasons: ['status_unknown'] };
  const op = hasOperationInProgress(absGitDir.stdout);
  if (op.unknown) return { reasons: ['status_unknown'] };
  if (op.active) reasons.push('dirty');
  const flags = indexFlagsDirty(worktree);
  if (flags.unknown) return { reasons: [...new Set([...reasons, 'status_unknown'])] };
  if (flags.dirty) reasons.push('dirty');
  const status = git(worktree, ['status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=all', '-z'], { raw: true });
  if (status.status !== 0) return { reasons: [...new Set([...reasons, 'status_unknown'])] };
  const patterns = buildJunkPatterns(worktree, ctx);
  const entries = status.stdout ? status.stdout.split('\0') : [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 3) continue;
    const xy = entry.slice(0, 2);
    const rawPath = entry.slice(3);
    if (xy === 'R ' || xy === 'RM' || xy === 'C ' || xy === ' T' || xy.includes('R') || xy.includes('C')) {
      if (i + 1 < entries.length) i += 1;
    }
    const rel = rawPath.replace(/\/+$/, '');
    if (ROOT_WHITELIST.has(rel) && !rel.includes('/')) {
      try {
        const st = fs.lstatSync(path.join(worktree, rel));
        if (st.isFile() && !st.isSymbolicLink()) continue;
      } catch { /* fall through: missing/odd whitelisted name is not exempt */ }
    }
    if (xy === '!!') {
      if (matchesBuildJunk(rel, patterns)) continue;
      reasons.push('dirty_ignored');
    } else {
      reasons.push('dirty');
    }
  }
  return { reasons: [...new Set(reasons)] };
}

function readFakeErr(procRoot, pidName, kind) {
  if (procRoot === '/proc') return null;
  const file = path.join(procRoot, pidName, `${kind}.err`);
  if (!fs.existsSync(file)) return null;
  const code = (fs.readFileSync(file, 'utf8').trim() || 'UNKNOWN');
  const err = new Error(`${kind}.err`);
  err.code = code;
  return err;
}

function codeOf(err) {
  return (err && err.code) || 'UNKNOWN';
}

function isGone(code) {
  return GONE_CODES.has(code);
}

function stripDeleted(p) {
  return String(p || '').replace(/ \(deleted\)$/, '');
}

function scanProcesses(procRoot = '/proc') {
  const snapshot = { unknown: false, unknownCode: null, processes: [] };
  let names;
  try {
    names = fs.readdirSync(procRoot);
  } catch (e) {
    snapshot.unknown = true;
    snapshot.unknownCode = codeOf(e);
    return snapshot;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const stat = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
      const close = stat.lastIndexOf(')');
      if (close >= 0) {
        const state = stat.slice(close + 2).trim().split(/\s+/)[0];
        if (state === 'Z' || state === 'X' || state === 'x') continue;
      }
    } catch { /* fake trees may omit stat; continue with the other legs */ }
    const paths = [];
    let unreadable = null;
    let hasExe = false;
    let cmdlineEmpty = false;

    try {
      const fake = readFakeErr(procRoot, name, 'cwd');
      if (fake) throw fake;
      const cwd = stripDeleted(fs.readlinkSync(path.join(procRoot, name, 'cwd')));
      if (cwd.startsWith('/')) paths.push(cwd);
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'exe');
      if (fake) throw fake;
      const exe = stripDeleted(fs.readlinkSync(path.join(procRoot, name, 'exe')));
      if (exe.startsWith('/')) { paths.push(exe); hasExe = true; }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'cmdline');
      if (fake) throw fake;
      const raw = fs.readFileSync(path.join(procRoot, name, 'cmdline'), 'utf8');
      cmdlineEmpty = raw.replace(/\0/g, '').trim() === '';
    } catch (e) {
      const code = codeOf(e);
      if (isGone(code)) cmdlineEmpty = true;
      else unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'fd');
      if (fake) throw fake;
      for (const fd of fs.readdirSync(path.join(procRoot, name, 'fd'))) {
        try {
          const target = stripDeleted(fs.readlinkSync(path.join(procRoot, name, 'fd', fd)));
          if (target.startsWith('/')) paths.push(target);
        } catch (e) {
          const code = codeOf(e);
          if (!isGone(code)) unreadable = unreadable || code;
        }
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'maps');
      if (fake) throw fake;
      const text = fs.readFileSync(path.join(procRoot, name, 'maps'), 'utf8');
      for (const line of text.split('\n')) {
        const m = /^\S+\s+\S+\s+\S+\s+\S+\s+\d+\s+(.+)$/.exec(line);
        if (!m) continue;
        const target = stripDeleted(m[1].trim());
        if (target.startsWith('/')) paths.push(target);
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    if (unreadable) {
      snapshot.unknown = true;
      if (!snapshot.unknownCode) snapshot.unknownCode = unreadable;
      continue;
    }
    if (!hasExe && cmdlineEmpty && paths.length === 0) continue; // kernel thread
    snapshot.processes.push({ pid, paths: paths.map(stripDeleted) });
  }
  return snapshot;
}

function ensureProcSnapshot(ctx) {
  if (!ctx.procSnapshot) ctx.procSnapshot = scanProcesses(ctx.procRoot);
  return ctx.procSnapshot;
}

function targetPrefixes(dir) {
  const out = new Set();
  const abs = path.resolve(dir).replace(/\/+$/, '');
  if (abs && abs !== '/') out.add(abs);
  try {
    const real = fs.realpathSync(abs).replace(/\/+$/, '');
    if (real && real !== '/') out.add(real);
  } catch { /* target may be gone; literal abs still works */ }
  return [...out];
}

function processUsesDir(dir, snapshot) {
  if (!snapshot) return { unknown: true, pids: [] };
  const prefixes = targetPrefixes(dir);
  const pids = [];
  for (const proc of snapshot.processes) {
    for (const raw of proc.paths) {
      const p = raw.replace(/\/+$/, '');
      if (!p || p === '/') continue;
      if (prefixes.some((prefix) => p === prefix || p.startsWith(`${prefix}/`))) {
        pids.push(proc.pid);
        break;
      }
    }
  }
  pids.sort((a, b) => a - b);
  return { unknown: snapshot.unknown === true, pids };
}

function checkLock(worktree) {
  const lockPath = path.join(worktree, '.autopilot-worktree.lock');
  let st;
  try { st = fs.lstatSync(lockPath); } catch (e) {
    if (e && e.code === 'ENOENT') return { state: 'free' };
    return { state: 'unknown' };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { state: 'unknown' };
  const r = spawnSync('flock', ['-n', '-E', '75', lockPath, 'true'], { encoding: 'utf8', timeout: 10000 });
  if (r.error) return { state: 'unknown' };
  if (r.status === 0) return { state: 'free' };
  if (r.status === 75) return { state: 'held' };
  return { state: 'unknown' };
}

function checkUse(worktree, ctx) {
  const reasons = [];
  const lock = checkLock(worktree);
  if (lock.state === 'held') reasons.push('in_use');
  else if (lock.state === 'unknown') reasons.push('use_unknown');
  const snapshot = ensureProcSnapshot(ctx);
  const usage = processUsesDir(worktree, snapshot);
  if (usage.pids.length > 0) reasons.push('in_use');
  if (usage.unknown) reasons.push('use_unknown');
  return { reasons: [...new Set(reasons)] };
}

function resolveOwnerRepo(worktree, repoArg) {
  const parsed = parseGitFile(worktree);
  let owner = repoArg ? path.resolve(repoArg) : null;
  if (!owner && parsed.kind === 'file' && parsed.owner) owner = parsed.owner;
  return { parsed, owner };
}

function judgeWorktree({ path: worktreePath, repo: repoArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const result = {
    deletable: false,
    reasons: [],
    branch: null,
    head: null,
    unmerged: emptyUnmerged(),
  };
  const reasons = [];
  if (!worktreePath || typeof worktreePath !== 'string') {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  const wt = path.resolve(worktreePath);
  let stat;
  try { stat = fs.lstatSync(wt); } catch { stat = null; }
  if (!stat || !stat.isDirectory()) {
    const parsedMissing = parseGitFile(wt);
    if (parsedMissing.kind === 'file' && !parsedMissing.gitdirExists) reasons.push('parent_repo_missing');
    else reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  const parsed = parseGitFile(wt);
  if (parsed.kind === 'missing') {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (parsed.kind === 'invalid') {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (parsed.kind === 'file' && !parsed.gitdirExists) {
    reasons.push('parent_repo_missing');
    return finish(result, reasons);
  }
  const owner = repoArg ? path.resolve(repoArg) : (parsed.owner || null);
  if (!owner || !fs.existsSync(owner)) {
    reasons.push('parent_repo_missing');
    return finish(result, reasons);
  }
  if (!gitRepoAvailable(owner)) {
    reasons.push(parsed.kind === 'file' ? 'parent_repo_missing' : 'git_metadata_missing');
    return finish(result, reasons);
  }
  if (parsed.kind === 'directory' || samePath(wt, owner)) {
    const list = parseWorktreeList(owner);
    const entry = list ? list[0] : null;
    const headRun = git(wt, ['rev-parse', '--verify', 'HEAD']);
    const branchRun = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    result.head = headRun.status === 0 ? headRun.stdout : (entry ? entry.head : null);
    result.branch = branchRun.status === 0 && branchRun.stdout ? normalizeBranch(branchRun.stdout)
      : (entry && entry.branch ? entry.branch : null);
    reasons.push('main_worktree');
    return finish(result, reasons);
  }
  const list = parseWorktreeList(owner);
  if (!list) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  const entry = list.find((item) => samePath(item.path, wt));
  if (!entry) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (list[0] && samePath(list[0].path, wt)) {
    reasons.push('main_worktree');
    return finish(result, reasons);
  }
  const headRun = git(wt, ['rev-parse', '--verify', 'HEAD']);
  const branchRun = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  result.head = headRun.status === 0 && headRun.stdout ? headRun.stdout : (entry.head || null);
  result.branch = branchRun.status === 0 && branchRun.stdout
    ? normalizeBranch(branchRun.stdout)
    : (entry.branch ? entry.branch : null);

  const clean = checkClean(wt, c);
  reasons.push(...clean.reasons);

  const tips = [];
  if (result.head) tips.push(result.head);
  if (result.branch) {
    const tipRun = git(owner, ['rev-parse', '--verify', `refs/heads/${result.branch}`]);
    if (tipRun.status === 0 && tipRun.stdout) {
      tips.push(tipRun.stdout);
    } else {
      reasons.push('merge_unknown');
    }
  }
  if (tips.length === 0) {
    reasons.push('merge_unknown');
  } else {
    const merge = checkMerged(owner, tips, c);
    if (merge.status === 'merged') {
      // merged
    } else if (merge.status === 'not_merged') {
      reasons.push('not_merged');
      result.unmerged = merge.unmerged || emptyUnmerged();
    } else {
      reasons.push('merge_unknown');
    }
  }

  reasons.push(...checkUse(wt, c).reasons);
  return finish(result, reasons);
}

function judgeBranch({ repo: repoArg, branch: branchArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const result = {
    deletable: false,
    reasons: [],
    branch: normalizeBranch(branchArg) || null,
    head: null,
    unmerged: emptyUnmerged(),
  };
  const reasons = [];
  const branch = result.branch;
  if (!repoArg || typeof repoArg !== 'string') {
    reasons.push('parent_repo_missing');
    return finish(result, reasons);
  }
  const repo = path.resolve(repoArg);
  if (!fs.existsSync(repo) || !gitRepoAvailable(repo)) {
    reasons.push(fs.existsSync(repo) ? 'git_metadata_missing' : 'parent_repo_missing');
    return finish(result, reasons);
  }
  if (!branch) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (PROTECTED_BRANCHES.has(branch)) reasons.push('main_worktree');
  const defaultBranch = originDefaultBranch(repo, c);
  if (defaultBranch && branch === defaultBranch) reasons.push('main_worktree');
  const list = parseWorktreeList(repo);
  if (!list) {
    reasons.push('git_metadata_missing');
  } else {
    if (list.some((item) => item.branch === branch)) reasons.push('checked_out');
  }
  const tipRun = git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  if (tipRun.status !== 0 || !tipRun.stdout) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  result.head = tipRun.stdout;
  const merge = checkMerged(repo, [result.head], c);
  if (merge.status === 'merged') {
    // merged
  } else if (merge.status === 'not_merged') {
    reasons.push('not_merged');
    result.unmerged = merge.unmerged || emptyUnmerged();
  } else {
    reasons.push('merge_unknown');
  }
  return finish(result, reasons);
}

function deleteWorktree({ path: worktreePath, repo: repoArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: c });
  if (!judgment.deletable) return { ...judgment, removed: false };
  const wt = path.resolve(worktreePath);
  const { owner } = resolveOwnerRepo(wt, repoArg);
  if (!owner) return { ...judgment, removed: false, error: 'parent_repo_missing' };
  const saved = [];
  for (const name of ROOT_WHITELIST) {
    const file = path.join(wt, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const data = fs.readFileSync(file);
      fs.unlinkSync(file);
      saved.push({ file, data, mode: st.mode & 0o777 });
    } catch (e) {
      if (!e || e.code !== 'ENOENT') {
        for (const item of saved.reverse()) {
          try { fs.writeFileSync(item.file, item.data, { mode: item.mode }); } catch { /* best effort */ }
        }
        return { ...judgment, removed: false, error: `whitelist_remove_failed:${(e && e.code) || 'UNKNOWN'}` };
      }
    }
  }
  const r = git(owner, ['worktree', 'remove', wt], { timeout: 60000 });
  if (r.status !== 0) {
    for (const item of saved.reverse()) {
      try { fs.writeFileSync(item.file, item.data, { mode: item.mode }); } catch { /* best effort */ }
    }
    return { ...judgment, removed: false, error: r.stderr || 'worktree_remove_failed' };
  }
  return { ...judgment, removed: true };
}

function deleteBranch({ repo: repoArg, branch: branchArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const judgment = judgeBranch({ repo: repoArg, branch: branchArg, ctx: c });
  if (!judgment.deletable) return { ...judgment, removed: false };
  const repo = path.resolve(repoArg);
  const branch = normalizeBranch(branchArg);
  const r = git(repo, ['update-ref', '-d', `refs/heads/${branch}`, judgment.head]);
  if (r.status !== 0) {
    return { ...judgment, removed: false, error: r.stderr || 'branch_delete_failed' };
  }
  return { ...judgment, removed: true };
}

function usage() {
  process.stderr.write('usage: safe-delete.js judge --repo <dir> [--worktree <path>]... [--branch <name>]... --json\n');
}

function main(argv) {
  if (!argv.length || argv[0] !== 'judge') {
    usage();
    return 2;
  }
  let repo = null;
  const worktrees = [];
  const branches = [];
  let json = false;
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      repo = argv[++i];
    } else if (a === '--worktree') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      worktrees.push(argv[++i]);
    } else if (a === '--branch') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      branches.push(argv[++i]);
    } else if (a === '--json') {
      json = true;
    } else if (a === '--help' || a === '-h') {
      usage();
      return 0;
    } else {
      usage();
      return 2;
    }
  }
  if (!repo) { usage(); return 2; }
  void json;
  const ctx = createContext();
  const wResults = worktrees.map((wt) => ({
    path: path.resolve(wt),
    ...judgeWorktree({ path: wt, repo, ctx }),
  }));
  const bResults = branches.map((branch) => judgeBranch({ repo, branch, ctx }));
  const out = {
    schema: SCHEMA,
    repo: path.resolve(repo),
    worktrees: wResults,
    branches: bResults,
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

module.exports = {
  SCHEMA,
  REASON_CODES,
  createContext,
  judgeWorktree,
  judgeBranch,
  deleteWorktree,
  deleteBranch,
  scanProcesses,
  buildJunkPatterns,
  matchesBuildJunk,
  listUnmerged,
  main,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
