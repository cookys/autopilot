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
const crypto = require('node:crypto');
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

function gitEnv(opts = {}) {
  const env = cleanGitEnv(opts.env || process.env);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  env.GIT_GRAFT_FILE = '/dev/null';
  return env;
}

function gitCeiling(cwd) {
  let real;
  try { real = fs.realpathSync(cwd); } catch { real = path.resolve(cwd); }
  return path.dirname(real);
}

function git(cwd, args, opts = {}) {
  const env = gitEnv(opts);
  env.GIT_CEILING_DIRECTORIES = gitCeiling(cwd);
  const prefix = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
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
  return {
    procRoot: opts.procRoot || '/proc',
    procSnapshot: opts.procSnapshot || null,
    remoteCache: new Map(),
    defaultBranchCache: new Map(),
    junkCache: new Map(),
  };
}

function normalizeCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return createContext();
  if (!ctx.procRoot) ctx.procRoot = '/proc';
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

function isAbsentPath(p) {
  try {
    fs.lstatSync(p);
    return false;
  } catch (e) {
    const code = codeOf(e);
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function operationBranchNames(gitDir) {
  const names = [];
  let unknown = false;
  for (const rel of [['rebase-merge', 'head-name'], ['rebase-apply', 'head-name'], ['BISECT_START']]) {
    try {
      const raw = fs.readFileSync(path.join(gitDir, ...rel), 'utf8').trim();
      if (raw) names.push(normalizeBranch(raw));
    } catch (e) {
      const code = codeOf(e);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unknown = true;
    }
  }
  return { names, unknown };
}

function findWorktreeAdminDir(commonDir, worktreePath) {
  if (!path.isAbsolute(worktreePath)) return { state: 'unknown' };
  if (!commonDir) return { state: 'unknown' };
  const root = path.join(path.resolve(worktreePath), '.git');
  let names;
  try {
    names = fs.readdirSync(path.join(commonDir, 'worktrees'));
  } catch (e) {
    const code = codeOf(e);
    return { state: code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown' };
  }
  for (const name of names) {
    const dir = path.join(commonDir, 'worktrees', name);
    let pointer;
    try {
      pointer = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim();
    } catch (e) {
      const code = codeOf(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return { state: 'unknown' };
    }
    if (samePath(path.resolve(dir, pointer), root)) return { state: 'found', dir };
  }
  return { state: 'absent' };
}

function branchHeldByOperation(list, branch, commonDir) {
  let held = false;
  let unknown = false;
  for (const item of list) {
    if (!item || !item.path) continue;
    // git 2.48+ prints absolute paths here; a relative path is not resolved, the branch is kept.
    if (!path.isAbsolute(item.path)) { unknown = true; continue; }
    const prunableMissing = item.prunable === true && isAbsentPath(item.path);
    let gitDir = null;
    if (prunableMissing) {
      const admin = findWorktreeAdminDir(commonDir, item.path);
      if (admin.state === 'found') gitDir = admin.dir;
      else if (admin.state === 'unknown') unknown = true;
      if (!gitDir) continue;
    } else {
      const parsed = parseGitFile(item.path);
      if (parsed.kind === 'file' && parsed.gitdirExists) gitDir = parsed.gitdir;
      else if (parsed.kind === 'directory') {
        const r = git(item.path, ['rev-parse', '--absolute-git-dir']);
        if (r.status === 0 && r.stdout) gitDir = r.stdout;
      }
      if (!gitDir && item.bare) {
        try { if (fs.statSync(item.path).isDirectory()) gitDir = item.path; } catch { /* unknown below */ }
      }
      if (!gitDir) { unknown = true; continue; }
    }
    const op = operationBranchNames(gitDir);
    if (op.unknown) unknown = true;
    if (op.names.includes(branch)) held = true;
  }
  return { held, unknown };
}

function gitCommonDir(repo) {
  const r = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return r.status === 0 && r.stdout ? r.stdout : null;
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
  const top = git(repo, ['rev-parse', '--show-toplevel']);
  if (top.status === 0 && top.stdout && samePath(top.stdout, repo)) return true;
  const bare = git(repo, ['rev-parse', '--is-bare-repository']);
  if (bare.status === 0 && bare.stdout === 'true') {
    const gd = git(repo, ['rev-parse', '--path-format=absolute', '--git-dir']);
    if (gd.status === 0 && gd.stdout && samePath(gd.stdout, repo)) return true;
  }
  return false;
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
    const hasHead = /^[0-9a-f]{7,64}\s+HEAD$/m.test(remote.stdout);
    if (m && hasHead) name = m[1];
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

function declaredArtifactPatterns(worktree) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(worktree, '.autopilot', 'build-artifacts.json'), 'utf8'));
  } catch { return []; }
  if (!doc || !Array.isArray(doc.paths)) return [];
  const out = [];
  for (const raw of doc.paths) {
    if (typeof raw !== 'string' || !raw) continue;
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!normalized || path.posix.isAbsolute(normalized)) continue;
    const segments = normalized.split('/').filter((part) => part && part !== '.');
    if (!segments.length || segments.includes('..')) continue;
    out.push(`/${segments.join('/')}/`);
  }
  return out;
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
          if (!line || line.startsWith('#') || !line.endsWith('/')) continue;
          patterns.add(line);
        }
      }
    }
  } catch { /* keep the defaults */ }
  for (const pattern of declaredArtifactPatterns(worktree)) patterns.add(pattern);
  const list = [...patterns];
  ctx.junkCache.set(key, list);
  return list;
}

function isRealDirectory(worktree, rel) {
  if (!worktree) return false;
  try {
    const st = fs.lstatSync(path.join(worktree, rel));
    return st.isDirectory() && !st.isSymbolicLink();
  } catch { return false; }
}

function matchesBuildJunk(rel, patterns, worktree) {
  const clean = rel.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean) return false;
  const segments = clean.split('/');
  for (const raw of patterns) {
    const anchored = raw.startsWith('/');
    const pattern = raw.replace(/^\/+/, '');
    if (!pattern || !pattern.endsWith('/')) continue;
    const core = pattern.replace(/\/+$/, '');
    if (!core) continue;
    if (anchored) {
      if ((clean === core || clean.startsWith(`${core}/`)) && isRealDirectory(worktree, core)) return true;
      continue;
    }
    if (!core.includes('/')) {
      for (let i = 0; i < segments.length; i += 1) {
        if (segments[i] !== core) continue;
        if (isRealDirectory(worktree, segments.slice(0, i + 1).join('/'))) return true;
      }
    } else if ((clean === core || clean.startsWith(`${core}/`)) && isRealDirectory(worktree, core)) {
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
    if (rel.includes('\uFFFD')) return { unknown: true };
    const assumeUnchanged = /^[a-z]$/.test(tag);
    const skipWorktree = tag === 'S' || tag === 's';
    if (!assumeUnchanged && !skipWorktree) continue;
    try {
      fs.lstatSync(path.join(worktree, rel));
      return { dirty: true };
    } catch (e) {
      const code = codeOf(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return { unknown: true };
    }
  }
  return { dirty: false };
}

function statusPathExempt(worktree, rel, xy, patterns) {
  const clean = String(rel || '').replace(/\/+$/, '');
  if (ROOT_WHITELIST.has(clean) && !clean.includes('/')) {
    try {
      const st = fs.lstatSync(path.join(worktree, clean));
      if (st.isFile() && !st.isSymbolicLink()) return true;
    } catch { /* fall through */ }
  }
  if (xy === '!!' || xy === '??') return matchesBuildJunk(clean, patterns, worktree);
  return false;
}

function checkClean(worktree, ctx) {
  const reasons = [];
  const top = git(worktree, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !samePath(top.stdout, worktree)) reasons.push('status_unknown');
  const absGitDir = git(worktree, ['rev-parse', '--absolute-git-dir']);
  if (absGitDir.status !== 0 || !absGitDir.stdout) {
    reasons.push('status_unknown');
  } else {
    const op = hasOperationInProgress(absGitDir.stdout);
    if (op.unknown) reasons.push('status_unknown');
    else if (op.active) reasons.push('dirty');
  }
  const flags = indexFlagsDirty(worktree);
  if (flags.unknown) reasons.push('status_unknown');
  if (flags.dirty) reasons.push('dirty');
  const status = git(worktree, ['status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=all', '-z'], { raw: true });
  if (status.status !== 0) {
    reasons.push('status_unknown');
  } else {
    const patterns = buildJunkPatterns(worktree, ctx);
    const entries = status.stdout ? status.stdout.split('\0') : [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || entry.length < 3) continue;
      const xy = entry.slice(0, 2);
      const rawPath = entry.slice(3);
      const isRenameOrCopy = /[RC]/.test(xy.slice(0, 2));
      let originPath = null;
      if (isRenameOrCopy) {
        if (i + 1 < entries.length) {
          originPath = entries[i + 1];
          i += 1;
        } else {
          reasons.push('dirty');
          continue;
        }
      }
      const rel = rawPath.replace(/\/+$/, '');
      const destExempt = statusPathExempt(worktree, rel, xy, patterns);
      if (isRenameOrCopy) {
        const originExempt = originPath === null
          ? false
          : statusPathExempt(worktree, String(originPath).replace(/\/+$/, ''), xy, patterns);
        if (destExempt && originExempt) continue;
        reasons.push('dirty');
        continue;
      }
      if (destExempt) continue;
      if (xy === '!!') reasons.push('dirty_ignored');
      else reasons.push('dirty');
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

function pathVariants(p) {
  const raw = String(p || '');
  const stripped = raw.replace(/ \(deleted\)$/, '');
  return stripped !== raw ? [raw, stripped] : [raw];
}

function isOwnLockFd(procRoot, pidName, pid, fd, targets, opts) {
  const own = opts && opts.ownLock;
  if (!own) return false;
  const selfPid = opts.selfPid === undefined ? process.pid : opts.selfPid;
  if (pid !== selfPid) return false;
  if (!targets.some((target) => samePath(target.replace(/ \(deleted\)$/, ''), own.path))) return false;
  try {
    const st = fs.statSync(path.join(procRoot, pidName, 'fd', fd));
    if (st.dev !== own.dev || st.ino !== own.ino) return false;
    if (opts.ownLockState && opts.ownLockState.excluded) return false;
    if (opts.ownLockState) opts.ownLockState.excluded = true;
    return true;
  } catch { return false; }
}

function scanProcesses(procRoot = '/proc', opts = {}) {
  const snapshot = { unknown: false, unknownCode: null, processes: [] };
  if (opts && opts.ownLock) opts = { ...opts, ownLockState: { excluded: false } };
  let names;
  try {
    names = fs.readdirSync(procRoot);
  } catch (e) {
    snapshot.unknown = true;
    snapshot.unknownCode = codeOf(e);
    return snapshot;
  }
  const numeric = names.filter((name) => /^\d+$/.test(name));
  if (numeric.length === 0) {
    snapshot.unknown = true;
    snapshot.unknownCode = 'EMPTY_PROC';
    return snapshot;
  }
  for (const name of numeric) {
    const pid = Number(name);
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
      for (const cwd of pathVariants(fs.readlinkSync(path.join(procRoot, name, 'cwd')))) {
        if (cwd.startsWith('/')) paths.push(cwd);
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    try {
      const fake = readFakeErr(procRoot, name, 'exe');
      if (fake) throw fake;
      for (const exe of pathVariants(fs.readlinkSync(path.join(procRoot, name, 'exe')))) {
        if (exe.startsWith('/')) { paths.push(exe); hasExe = true; }
      }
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
          const targets = pathVariants(fs.readlinkSync(path.join(procRoot, name, 'fd', fd)));
          if (isOwnLockFd(procRoot, name, pid, fd, targets, opts)) continue;
          for (const target of targets) {
            if (target.startsWith('/')) paths.push(target);
          }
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
        for (const target of pathVariants(m[1].trim())) {
          if (target.startsWith('/')) paths.push(target);
        }
      }
    } catch (e) {
      const code = codeOf(e);
      if (!isGone(code)) unreadable = unreadable || code;
    }

    if (unreadable) {
      snapshot.unknown = true;
      if (!snapshot.unknownCode) snapshot.unknownCode = unreadable;
    }
    if (!unreadable && !hasExe && cmdlineEmpty && paths.length === 0) continue; // kernel thread
    snapshot.processes.push({ pid, paths });
  }
  return snapshot;
}

function ensureProcSnapshot(ctx) {
  if (!ctx.procSnapshot) {
    ctx.procSnapshot = scanProcesses(ctx.procRoot, {
      ownLock: ctx.ownLock || null,
      selfPid: process.pid,
    });
  }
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

function checkLock(worktree, ctx) {
  const lockPath = path.join(worktree, '.autopilot-worktree.lock');
  if (ctx && ctx.ownLock && samePath(lockPath, ctx.ownLock.path)) {
    try {
      const own = fs.lstatSync(lockPath);
      if (own.isFile() && !own.isSymbolicLink()
          && own.ino === ctx.ownLock.ino && own.dev === ctx.ownLock.dev) {
        return { state: 'free' };
      }
    } catch { /* replaced or gone */ }
    return { state: 'unknown' };
  }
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
  const lock = checkLock(worktree, ctx);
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

function classifiedRefProbe(cwd, ref) {
  const run = git(cwd, ['rev-parse', '--verify', ref]);
  if (run.status === 0 && run.stdout) return { state: 'ok', sha: run.stdout };
  const message = `${run.stderr || ''}\n${run.stdout || ''}`;
  if (run.status === 1
      || /not a valid object name|Needed a single revision|unknown revision|ambiguous argument/i.test(message)) {
    return { state: 'missing' };
  }
  return { state: 'unknown' };
}

function inspectWorktreeStructure(wt, repoArg) {
  const parsed = parseGitFile(wt);
  let owner = repoArg ? path.resolve(repoArg) : null;
  let repoOk = false;
  const reasons = [];
  if (parsed.kind === 'missing' || parsed.kind === 'invalid') {
    reasons.push('git_metadata_missing');
  } else if (parsed.kind === 'file' && !parsed.gitdirExists) {
    reasons.push('parent_repo_missing');
  } else {
    if (!owner && parsed.owner) owner = parsed.owner;
    if (!owner || !fs.existsSync(owner)) {
      reasons.push('parent_repo_missing');
    } else if (!gitRepoAvailable(owner)) {
      reasons.push(parsed.kind === 'file' ? 'parent_repo_missing' : 'git_metadata_missing');
    } else {
      repoOk = true;
    }
  }
  if (repoOk) {
    if (parsed.kind === 'directory' || samePath(wt, owner)) {
      reasons.push('main_worktree');
    } else {
      const list = parseWorktreeList(owner);
      if (!list) {
        reasons.push('git_metadata_missing');
      } else {
        const entry = list.find((item) => samePath(item.path, wt));
        if (!entry) reasons.push('git_metadata_missing');
        else if (list[0] && samePath(list[0].path, wt)) reasons.push('main_worktree');
      }
    }
  }
  return { parsed, owner, repoOk, reasons };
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
    const missingUse = checkUse(wt, c);
    reasons.push(...missingUse.reasons);
    return finish(result, reasons);
  }
  const structure = inspectWorktreeStructure(wt, repoArg);
  const parsed = structure.parsed;
  const owner = structure.owner;
  const repoOk = structure.repoOk;
  reasons.push(...structure.reasons);

  const canProbe = parsed.kind === 'directory'
    || (parsed.kind === 'file' && parsed.gitdirExists);
  if (canProbe) {
    const headRun = git(wt, ['rev-parse', '--verify', 'HEAD']);
    if (headRun.status === 0 && headRun.stdout) {
      result.head = headRun.stdout;
    } else if (repoOk) {
      reasons.push('status_unknown');
    }
    const branchRun = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branchRun.status === 0 && branchRun.stdout) {
      result.branch = normalizeBranch(branchRun.stdout);
    } else if (branchRun.status === 1) {
      result.branch = null;
    } else if (repoOk) {
      reasons.push('status_unknown');
    }
  }

  const clean = checkClean(wt, c);
  reasons.push(...clean.reasons);

  if (repoOk) {
    const tips = [];
    if (result.head) tips.push(result.head);
    if (result.branch) {
      const tipProbe = classifiedRefProbe(owner, `refs/heads/${result.branch}`);
      if (tipProbe.state === 'ok') {
        tips.push(tipProbe.sha);
      } else if (tipProbe.state === 'missing') {
        reasons.push('git_metadata_missing');
      } else {
        reasons.push('status_unknown');
      }
    }
    if (tips.length === 0) {
      reasons.push('merge_unknown');
    } else {
      const merge = checkMerged(owner, tips, c);
      if (merge.status === 'not_merged') {
        reasons.push('not_merged');
        result.unmerged = merge.unmerged || emptyUnmerged();
      } else if (merge.status === 'unknown') {
        reasons.push('merge_unknown');
      }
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
  if (!fs.existsSync(repo)) {
    reasons.push('parent_repo_missing');
    return finish(result, reasons);
  }
  if (!gitRepoAvailable(repo)) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (!branch) {
    reasons.push('git_metadata_missing');
    return finish(result, reasons);
  }
  if (PROTECTED_BRANCHES.has(branch)) reasons.push('main_worktree');
  const defaultBranch = originDefaultBranch(repo, c);
  if (!defaultBranch) reasons.push('merge_unknown');
  else if (branch === defaultBranch) reasons.push('main_worktree');

  const list = parseWorktreeList(repo);
  if (!list) {
    reasons.push('git_metadata_missing');
  } else {
    const held = branchHeldByOperation(list, branch, gitCommonDir(repo));
    if (list.some((item) => item.branch === branch) || held.held) reasons.push('checked_out');
    if (held.unknown) reasons.push('status_unknown');
  }

  const symbolic = git(repo, ['symbolic-ref', '--quiet', `refs/heads/${branch}`]);
  const isSymbolic = symbolic.status === 0;
  if (symbolic.status !== 0 && symbolic.status !== 1) reasons.push('status_unknown');
  if (isSymbolic) {
    reasons.push('git_metadata_missing');
    reasons.push('merge_unknown');
  } else {
    const tipProbe = classifiedRefProbe(repo, `refs/heads/${branch}`);
    if (tipProbe.state === 'ok') {
      result.head = tipProbe.sha;
      const merge = checkMerged(repo, [result.head], c);
      if (merge.status === 'not_merged') {
        reasons.push('not_merged');
        result.unmerged = merge.unmerged || emptyUnmerged();
      } else if (merge.status === 'unknown') {
        reasons.push('merge_unknown');
      }
    } else if (tipProbe.state === 'missing') {
      reasons.push('git_metadata_missing');
      reasons.push('merge_unknown');
    } else {
      reasons.push('status_unknown');
      reasons.push('merge_unknown');
    }
  }
  return finish(result, reasons);
}

function escapeGitDirPattern(raw) {
  let pattern = String(raw);
  const dirOnly = pattern.endsWith('/');
  if (dirOnly) pattern = pattern.slice(0, -1);
  const anchored = pattern.startsWith('/');
  if (anchored) pattern = pattern.slice(1);
  let escaped = pattern.replace(/([\\*?\[\]])/g, '\\$1');
  if (escaped.startsWith('#') || escaped.startsWith('!')) escaped = `\\${escaped}`;
  escaped = escaped.replace(/[ \t]+$/, (ws) => ws.split('').map((c) => `\\${c}`).join(''));
  return `${anchored ? '/' : ''}${escaped}${dirOnly ? '/' : ''}`;
}

function writeRemoveExcludes(gitDir, worktree, ctx) {
  const file = path.join(gitDir, 'autopilot-remove-excludes');
  const patterns = [
    ...[...ROOT_WHITELIST].map((name) => `/${name}`),
    ...buildJunkPatterns(worktree, ctx),
  ].map(escapeGitDirPattern);
  try {
    fs.writeFileSync(file, `${patterns.join('\n')}\n`);
    return { file };
  } catch (e) {
    return { error: `exclude_write_failed:${codeOf(e)}` };
  }
}

function createLockIfAbsent(lockPath) {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile() || st.isSymbolicLink()) return { valid: false, error: 'invalid_lock' };
    return { valid: true, created: false };
  } catch (e) {
    if (!e || e.code !== 'ENOENT') return { valid: false, error: codeOf(e) };
  }
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    return { valid: true, created: true };
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isFile() && !st.isSymbolicLink()) return { valid: true, created: false };
      } catch { /* fall through */ }
    }
    return { valid: false, error: codeOf(e) };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function acquireLifetimeLock(lockPath) {
  let fd;
  try {
    const flags = (fs.constants.O_RDWR || 2) | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(lockPath, flags);
    const st = fs.fstatSync(fd);
    const lst = fs.lstatSync(lockPath);
    if (!st.isFile() || !lst.isFile() || lst.isSymbolicLink()
        || st.ino !== lst.ino || st.dev !== lst.dev) {
      fs.closeSync(fd);
      return { state: 'invalid' };
    }
    const r = spawnSync('flock', ['-n', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      encoding: 'utf8',
      timeout: 10000,
    });
    if (r.error) { fs.closeSync(fd); return { state: 'unknown', error: codeOf(r.error) }; }
    if (r.status === 75) { fs.closeSync(fd); return { state: 'held' }; }
    if (r.status !== 0) { fs.closeSync(fd); return { state: 'unknown', error: `flock_status_${r.status}` }; }
    return {
      state: 'locked',
      ino: st.ino,
      dev: st.dev,
      release() { try { fs.closeSync(fd); } catch { /* released */ } },
    };
  } catch (e) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* closed */ }
    }
    return { state: 'unknown', error: codeOf(e) };
  }
}

function removeWorktreeUnderLock(owner, wt, excludesFile) {
  const r = spawnSync('git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', `core.excludesFile=${excludesFile}`,
    '-C', owner, 'worktree', 'remove', wt,
  ], {
    encoding: 'utf8',
    env: gitEnv(),
    timeout: 60000,
    maxBuffer: 64 << 20,
  });
  if (r.error) return { state: 'unknown', error: r.error.code || r.error.message };
  if (r.status === 0) return { state: 'removed' };
  return {
    state: 'failed',
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
  };
}

function expectedIdentityMismatch(expect, judgment, worktree) {
  if (!expect || typeof expect !== 'object') return false;
  if (expect.head != null && expect.head !== judgment.head) return true;
  if (expect.branch != null && normalizeBranch(expect.branch) !== judgment.branch) return true;
  if (expect.markerSha256 != null) {
    let sha = null;
    try {
      sha = crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(worktree, '.autopilot-worktree')))
        .digest('hex');
    } catch { /* unreadable marker is an identity mismatch */ }
    if (sha !== String(expect.markerSha256).toLowerCase()) return true;
  }
  return false;
}

function deleteWorktree({ path: worktreePath, repo: repoArg, ctx, expect } = {}) {
  const c = normalizeCtx(ctx);
  const freshCtx = createContext({ procRoot: c.procRoot });
  if (!worktreePath || typeof worktreePath !== 'string') {
    return { ...judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx }), removed: false };
  }
  const wt = path.resolve(worktreePath);
  let isDir = false;
  try { isDir = fs.lstatSync(wt).isDirectory(); } catch { isDir = false; }
  if (!isDir) {
    return { ...judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx }), removed: false };
  }
  const structure = inspectWorktreeStructure(wt, repoArg);
  if (structure.reasons.length > 0 || !structure.owner) {
    return { ...judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx }), removed: false };
  }
  getRemoteTrunk(structure.owner, freshCtx);
  const lockPath = path.join(wt, '.autopilot-worktree.lock');
  const lockInfo = createLockIfAbsent(lockPath);
  if (!lockInfo.valid) {
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx });
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
      removed: false,
      error: `lock_unavailable:${lockInfo.error || 'invalid'}`,
    };
  }
  const held = acquireLifetimeLock(lockPath);
  if (held.state === 'held') {
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx });
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'in_use']),
      removed: false,
      error: 'lock_held',
    };
  }
  if (held.state !== 'locked') {
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx });
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
      removed: false,
      error: `lock_unavailable:${held.error || held.state}`,
    };
  }
  try {
    freshCtx.ownLock = { path: lockPath, ino: held.ino, dev: held.dev };
    const owner = structure.owner;
    ensureProcSnapshot(freshCtx);
    const judgment = judgeWorktree({ path: worktreePath, repo: repoArg, ctx: freshCtx });
    if (!judgment.deletable) return { ...judgment, removed: false };
    if (expectedIdentityMismatch(expect, judgment, wt)) {
      return {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'status_unknown']),
        removed: false,
        error: 'identity_changed',
      };
    }
    const gitDirRun = git(wt, ['rev-parse', '--absolute-git-dir']);
    if (gitDirRun.status !== 0 || !gitDirRun.stdout) {
      return { ...judgment, removed: false, error: 'exclude_unavailable' };
    }
    const exclude = writeRemoveExcludes(gitDirRun.stdout, wt, freshCtx);
    if (exclude.error) return { ...judgment, removed: false, error: exclude.error };
    let outcome;
    try {
      outcome = removeWorktreeUnderLock(owner, wt, exclude.file);
    } finally {
      try { fs.unlinkSync(exclude.file); } catch { /* removed with admin dir or already gone */ }
    }
    if (outcome.state === 'removed') return { ...judgment, removed: true };
    if (outcome.state === 'unknown') {
      return {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
        removed: false,
        error: `lock_unavailable:${outcome.error}`,
      };
    }
    return { ...judgment, removed: false, error: outcome.stderr || outcome.stdout || 'worktree_remove_failed' };
  } finally {
    held.release();
  }
}

function deleteBranch({ repo: repoArg, branch: branchArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const freshCtx = createContext({ procRoot: c.procRoot });
  const judgment = judgeBranch({ repo: repoArg, branch: branchArg, ctx: freshCtx });
  if (!judgment.deletable) return { ...judgment, removed: false };
  const repo = path.resolve(repoArg);
  const branch = normalizeBranch(branchArg);
  const list = parseWorktreeList(repo);
  if (!list) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'git_metadata_missing']),
      removed: false,
    };
  }
  const held = branchHeldByOperation(list, branch, gitCommonDir(repo));
  if (list.some((item) => item.branch === branch) || held.held) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'checked_out']),
      removed: false,
    };
  }
  if (held.unknown) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'status_unknown']),
      removed: false,
    };
  }
  const symbolic = git(repo, ['symbolic-ref', '--quiet', `refs/heads/${branch}`]);
  if (symbolic.status === 0) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'git_metadata_missing']),
      removed: false,
    };
  }
  if (symbolic.status !== 1) {
    return {
      ...judgment,
      deletable: false,
      reasons: dedupeReasons([...judgment.reasons, 'status_unknown']),
      removed: false,
    };
  }
  const r = git(repo, ['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, judgment.head]);
  if (r.status !== 0) {
    return { ...judgment, removed: false, error: r.stderr || 'branch_delete_failed' };
  }
  return { ...judgment, removed: true };
}

function blockedOnlyByUnreadable(items) {
  return items.filter((item) => Array.isArray(item.reasons)
    && item.reasons.length > 0
    && item.reasons.every((r) => r === 'use_unknown')).length;
}

function usage() {
  process.stderr.write(
    'usage: safe-delete.js judge|delete --repo <dir> [--worktree <path>]... [--branch <name>]... '
    + '[--test-proc-root <dir>] --json\n',
  );
}

function main(argv) {
  const command = argv[0];
  if (!argv.length || (command !== 'judge' && command !== 'delete')) {
    usage();
    return 2;
  }
  let repo = null;
  let testProcRoot = null;
  let expectHead = null;
  let expectBranch = null;
  let expectMarkerSha256 = null;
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
    } else if (a === '--test-proc-root') {
      if (i + 1 >= argv.length) { usage(); return 2; }
      testProcRoot = argv[++i];
    } else if (a === '--expect-head' || a === '--expect-branch' || a === '--expect-marker-sha256') {
      if (command !== 'delete' || i + 1 >= argv.length) { usage(); return 2; }
      const value = argv[++i];
      if (a === '--expect-head') expectHead = value;
      else if (a === '--expect-branch') expectBranch = value;
      else expectMarkerSha256 = value;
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
  if (command === 'delete' && branches.length > 0
      && (expectHead !== null || expectBranch !== null || expectMarkerSha256 !== null)) {
    usage();
    return 2;
  }
  void json;
  const ctx = createContext(testProcRoot ? { procRoot: testProcRoot } : {});
  const expect = command === 'delete'
    && (expectHead !== null || expectBranch !== null || expectMarkerSha256 !== null)
    ? { head: expectHead, branch: expectBranch, markerSha256: expectMarkerSha256 }
    : null;
  const wResults = worktrees.map((wt) => ({
    path: path.resolve(wt),
    ...(command === 'delete'
      ? deleteWorktree({ path: wt, repo, ctx, expect })
      : judgeWorktree({ path: wt, repo, ctx })),
  }));
  const bResults = branches.map((branch) => (
    command === 'delete'
      ? deleteBranch({ repo, branch, ctx })
      : judgeBranch({ repo, branch, ctx })
  ));
  const out = {
    schema: SCHEMA,
    repo: path.resolve(repo),
    worktrees: wResults,
    branches: bResults,
    blocked_only_by_unreadable: blockedOnlyByUnreadable([...wResults, ...bResults]),
  };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return 0;
}

module.exports = {
  SCHEMA,
  REASON_CODES,
  createContext,
  checkClean,
  judgeWorktree,
  judgeBranch,
  deleteWorktree,
  deleteBranch,
  scanProcesses,
  ensureProcSnapshot,
  processUsesDir,
  buildJunkPatterns,
  matchesBuildJunk,
  listUnmerged,
  main,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
