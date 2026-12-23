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
//      not one bucket: kernel threads (stat flags PF_KTHREAD) are skipped; a
//      process of another uid (neither 0 nor ours) is excluded only when a
//      real-path ancestor of the target is owned by us with group/other
//      permissions 0 and no extra ACL, and only after a mountinfo check:
//      that process's mountinfo is compared with this process's (no nsId
//      premise — another account's nsId is unreadable), so a mount on the
//      same device whose filesystem-internal root is the target, inside
//      it, or above it keeps the target even under a private ancestor; an
//      unreadable or unparsable mountinfo on either side, or an alias row
//      in this process's own mountinfo (same device, overlapping root,
//      different mount point), is unknown. A process of another account
//      that already has its working directory inside the target and is
//      unreadable cannot be seen by this tool (known limitation). A root
//      or own-uid process is excluded
//      only when a caller-supplied read-only root query confirms it does not
//      use the target (no query, failure, timeout, malformed output or
//      incomplete coverage all keep it unknown, with needsRootQuery so the
//      reason reports `needs_root_query`); when the only blocker is such an
//      unreadable process, reasons report `needs_root_query` and the output
//      carries `needs_root_query` with the target's full path. The root query
//      is one batch per judgment: the command named by the
//      `safe_delete.root_query_command` config key receives the target's
//      symlink-resolved absolute path NUL-separated on stdin (at most 200
//      per batch, 20 s) and answers one JSON line per directory; unset means
//      no query. deleteWorktree judges on a fresh process scan, then —
//      before removing — re-scans the process table and re-checks
//      cleanliness and use on the same context, reusing the cached
//      root-query verdict instead of asking again; a root or own-uid
//      process that only the re-scan sees is unknown, since the query
//      never saw it. A
//      process whose mountinfo read fails with ENOENT/ESRCH and whose
//      process directory is gone is treated as not using the target; other
//      read errors stay unknown. A readable process in a different mount
//      namespace keeps the target when a mount on the same device has a
//      filesystem-internal root equal to, under, or above the target's
//      (computed from this process's own mountinfo), or when its mount
//      point sits at or inside the target; rows copied from this
//      process's mountinfo are skipped. An unreadable or unparsable
//      mountinfo on either side, or a
//      target that cannot be converted, is unknown. blockers lists the keeping
//      processes (pid, uid, category).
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
const { configPath } = require('./config-path.js');

const SCHEMA = 'autopilot.safe-delete/1';
const ROOT_WHITELIST = new Set(['.autopilot-worktree', '.autopilot-worktree.lock']);
const DEFAULT_BUILD_JUNK = ['target/', '.target-local/', '.scratch/', 'node_modules/', '.local/state/'];
const UNMERGED_LIMIT = 20;
const GONE_CODES = new Set(['ENOENT', 'ESRCH']);
const PF_KTHREAD = 0x00200000;
const ROOT_QUERY_TIMEOUT_MS = 20000;
const ROOT_QUERY_BATCH = 200;
const ROOT_QUERY_CONFIG_KEY = 'safe_delete.root_query_command';
const BLOCKER_LIMIT = 5;
const PROTECTED_BRANCHES = new Set(['develop', 'main']);
const REASON_CODES = new Set([
  'not_merged',
  'merge_unknown',
  'dirty',
  'dirty_ignored',
  'status_unknown',
  'in_use',
  'use_unknown',
  'partial_removal',
  'needs_root_query',
  'parent_repo_missing',
  'git_metadata_missing',
  'checked_out',
  'main_worktree',
  'head_changed',
  'head_unknown',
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
  const extraConfigs = Array.isArray(opts.configs)
    ? opts.configs.flatMap((pair) => ['-c', pair])
    : [];
  const r = spawnSync('git', [...prefix, '-C', cwd, ...extraConfigs, ...args], {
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
    rootQueryCommand: opts.rootQueryCommand || null,
    rootQueryResults: opts.rootQueryResults || new Map(),
    rootQueryPids: opts.rootQueryPids || null,
    rootQueryBatchCache: new Map(),
    rootQueryCommandCache: new Map(),
    configFile: opts.configFile || null,
    // Test seam for removeWorktreeUnderLock: production default is 60000,
    // tests inject a short value so a hanging git shim times out fast.
    // Not a judgment bypass: it never changes what is deletable.
    removeTimeoutMs: opts.removeTimeoutMs || 60000,
    remoteCache: new Map(),
    defaultBranchCache: new Map(),
    junkCache: new Map(),
  };
}

function normalizeCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') return createContext();
  if (!ctx.procRoot) ctx.procRoot = '/proc';
  if (!Object.prototype.hasOwnProperty.call(ctx, 'rootQueryCommand')) ctx.rootQueryCommand = null;
  if (!Object.prototype.hasOwnProperty.call(ctx, 'rootQueryPids')) ctx.rootQueryPids = null;
  if (!(ctx.rootQueryResults instanceof Map)) ctx.rootQueryResults = new Map();
  if (!(ctx.rootQueryBatchCache instanceof Map)) ctx.rootQueryBatchCache = new Map();
  if (!(ctx.rootQueryCommandCache instanceof Map)) ctx.rootQueryCommandCache = new Map();
  if (!Object.prototype.hasOwnProperty.call(ctx, 'configFile')) ctx.configFile = null;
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
  const deduped = dedupeReasons(reasons);
  // `needs_root_query` is only the sole reason when it is the one thing
  // blocking the deletion. With any other reason present it falls back to
  // the generic `use_unknown` and carries no needs_root_query list.
  if (deduped.includes('needs_root_query') && deduped.length > 1) {
    result.reasons = dedupeReasons(deduped.map((r) => (r === 'needs_root_query' ? 'use_unknown' : r)));
    delete result.needs_root_query;
  } else {
    result.reasons = deduped;
  }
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
  const status = git(worktree, ['status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=all', '-z'], {
    raw: true,
    configs: ['advice.graftFileDeprecated=false'],
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (status.status !== 0) {
    reasons.push('status_unknown');
  } else if (/could not open (?:directory|file)|Permission denied/i.test(status.stderr || '')) {
    // git reports an unreadable entry on stderr and still exits 0 with an
    // empty stdout; treating that as clean would delete a tree whose
    // contents were never inspected. Any other warning stays non-blocking.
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

// Read a process's `stat` once and extract only the fields rule 1 and the uid
// split need. Returns null when unreadable or malformed (never a guess: a
// missing flags field cannot prove a kernel thread). For a fake proc root, a
// `<pid>/stat.err` injects a read failure the same way the other legs do.
function readProcStat(procRoot, name) {
  try {
    const fake = readFakeErr(procRoot, name, 'stat');
    if (fake) throw fake;
    const text = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    if (fields.length < 8) return null;
    const state = fields[0];
    const ppid = Number(fields[1]);
    const flags = Number(fields[6]);
    if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(flags) || flags < 0) return null;
    return { state, ppid, flags, kthread: (flags & PF_KTHREAD) !== 0 };
  } catch {
    return null;
  }
}

// Whether a pid from a re-scan is still present, still gone, or cannot be
// told apart. A missing process directory (or a stat read that fails with
// ENOENT/ESRCH) is 'gone'; a readable stat is 'present'; anything else
// (other read errors, a malformed stat) is 'unknown' and must be treated
// as still present by the caller.
function procPresence(procRoot, name) {
  if (!fs.existsSync(path.join(procRoot, name))) return 'gone';
  try {
    const fake = readFakeErr(procRoot, name, 'stat');
    if (fake) throw fake;
    const text = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return 'unknown';
    const fields = text.slice(close + 2).trim().split(/\s+/);
    if (fields.length < 20) return 'unknown';
    const startTime = Number(fields[19]);
    if (!Number.isSafeInteger(startTime) || startTime < 0) return 'unknown';
    return { state: 'present', startTime };
  } catch (e) {
    return isGone(codeOf(e)) ? 'gone' : 'unknown';
  }
}

// The process's start-time field (field 22 of the post-comm slice, index
// 19 after `)`), or null when unreadable or malformed. A fake proc root
// injects a read failure through `<pid>/stat.err` exactly like
// readProcStat, so a re-read sees the same injected failure.
function readProcStartTime(procRoot, name) {
  const presence = procPresence(procRoot, name);
  return presence && presence.state === 'present' ? presence.startTime : null;
}

// uid from `<pid>/status` (real, effective). null when unreadable or the
// Uid: line is missing or malformed — an unknown uid is never treated as
// "another account". `status.err` injects a failure in fake trees.
function readProcUids(procRoot, name) {
  try {
    const fake = readFakeErr(procRoot, name, 'status');
    if (fake) throw fake;
    const text = fs.readFileSync(path.join(procRoot, name, 'status'), 'utf8');
    const m = /^Uid:\s+(\d+)\s+(\d+)/m.exec(text);
    if (!m) return null;
    const real = Number(m[1]);
    const eff = Number(m[2]);
    if (!Number.isSafeInteger(real) || !Number.isSafeInteger(eff)) return null;
    return { real, eff };
  } catch {
    return null;
  }
}

// The process's own mount-namespace identity (device/inode of
// `<pid>/ns/mnt`), or null when unreadable. Comparing against ours tells
// whether rule 4 applies at all. A fake proc tree has no `ns/mnt` file;
// a `<pid>/ns` directory stands in for a namespace identity, keyed by
// that directory's dev:ino so two fake pids sharing one `ns` dir share a
// namespace and different dirs do not.
function readNsId(procRoot, name) {
  try {
    const fake = readFakeErr(procRoot, name, 'ns');
    if (fake) throw fake;
    const st = fs.statSync(path.join(procRoot, name, 'ns', 'mnt'));
    return `${st.dev}:${st.ino}`;
  } catch {
    if (procRoot !== '/proc') {
      try {
        const st = fs.statSync(path.join(procRoot, name, 'ns'));
        if (st.isDirectory()) return `fake:${st.dev}:${st.ino}`;
      } catch { /* no namespace identity */ }
    }
    return null;
  }
}

function readOwnNsId(procRoot) {
  try {
    const st = fs.statSync(path.join(procRoot, 'self', 'ns', 'mnt'));
    return `${st.dev}:${st.ino}`;
  } catch {
    if (procRoot !== '/proc') {
      try {
        const st = fs.statSync(path.join(procRoot, 'self', 'ns'));
        if (st.isDirectory()) return `fake:${st.dev}:${st.ino}`;
      } catch { /* no own namespace identity */ }
    }
    return null;
  }
}

// mountinfo lines for the process, parsed per proc(5) to
// { dev, root, mountPoint, options }. A line is: id, parent, major:minor
// device, root (path inside the filesystem), mount point, mount options,
// zero or more optional fields, '-', filesystem type, source, super
// options. The root and mount point are unescaped (octal escapes, e.g.
// \040 for a space). Namespace pseudo-file rows (root like
// `net:[4026531833]`, a namespace inode rather than a path inside a
// filesystem) are skipped: they describe no bind of a directory. Any
// other line that does not parse makes the whole file unusable: null is
// returned so the caller stays unknown instead of silently skipping a
// row. A read failure returns `{ error }` carrying the code so the caller
// can tell a vanished process (ENOENT/ESRCH, when its directory is gone)
// from any other unreadable leg; an unparsable file stays plain null.
function readMountinfo(procRoot, name) {
  let text;
  try {
    const fake = readFakeErr(procRoot, name, 'mountinfo');
    if (fake) throw fake;
    text = fs.readFileSync(path.join(procRoot, name, 'mountinfo'), 'utf8');
  } catch (e) {
    return { error: codeOf(e) };
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const sep = line.indexOf(' - ');
    if (sep < 0) return null;
    const head = line.slice(0, sep).trim().split(/\s+/);
    const tail = line.slice(sep + 3).trim().split(/\s+/);
    // head: id parent dev root mountpoint options [optional...]
    // tail: type source superoptions (at least two fields)
    if (head.length < 6 || tail.length < 2) return null;
    if (!/^\d+:\d+$/.test(head[2])) return null;
    // A namespace pseudo-file row: root is `name:[<inode>]`, not a
    // filesystem-internal path. Skip it; any other non-slash root
    // still makes the whole file unparsable.
    if (/^[a-z_]+:\[\d+\]$/.test(head[3])) continue;
    if (!head[3].startsWith('/') || !head[4].startsWith('/')) return null;
    out.push({
      dev: head[2],
      root: unescapeMountField(head[3]),
      mountPoint: unescapeMountField(head[4]),
      options: head[5].split(','),
    });
  }
  return out;
}

function unescapeMountField(value) {
  return String(value || '').replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(Number.parseInt(oct, 8)));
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
  // One stat read per pid, shared by the zombie check, the kernel-thread
  // rule and the uid split. A missing stat is not by itself unknown: the
  // path legs still decide (a fake tree may omit stat entirely).
  for (const name of numeric) {
    const pid = Number(name);
    const stat = readProcStat(procRoot, name);
    if (stat && (stat.state === 'Z' || stat.state === 'X' || stat.state === 'x')) continue;
    // Rule 1: a kernel thread never occupies a directory. Only a valid flags
    // field may prove it; unreadable or malformed stat falls through.
    if (stat && stat.kthread) continue;
    const uids = readProcUids(procRoot, name);
    const paths = [];
    let unreadable = null;
    let hasExe = false;
    let cmdlineEmpty = false;
    let nsId = readNsId(procRoot, name);
    if (nsId === null && procRoot !== '/proc') nsId = null; // fake trees may omit ns entirely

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

    // An unreadable or empty-stat entry is carried, not decided here: the
    // classification in processUsesDir splits it by uid, flags and mount
    // namespace. Only a process with nothing at all and no unreadable leg
    // (the legacy kernel-thread shape: no exe, empty cmdline, no paths) is
    // dropped outright.
    if (!unreadable && !hasExe && cmdlineEmpty && paths.length === 0 && !stat) continue;
    snapshot.processes.push({
      pid,
      paths,
      unreadable: unreadable || null,
      uids,
      stat,
      startTime: readProcStartTime(procRoot, name),
      nsId,
    });
  }
  snapshot.ownNsId = readOwnNsId(procRoot);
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

// A second, fresh process scan for the check-before-delete re-check (rule
// 6). The fresh snapshot replaces the cached one so every later leg of the
// same call judges the same table; a process that entered the target
// between the first judgment and this one blocks the deletion.
function refreshProcSnapshot(ctx) {
  ctx.procSnapshot = scanProcesses(ctx.procRoot, {
    ownLock: ctx.ownLock || null,
    selfPid: process.pid,
  });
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

function pathUnderOrEqual(p, prefix) {
  // Prefix `/` is the root: every absolute path is under it (`//` never
  // matches, so the plain `${prefix}/` check would always be false).
  if (prefix === '/') return typeof p === 'string' && p.startsWith('/');
  return p === prefix || p.startsWith(`${prefix}/`);
}

// Walk the REAL ancestor chain of the target (every layer resolved, so a
// symlink in the path is checked where it lands) and report whether some
// layer is owned by our uid with group and other permission bits all 0 and
// no extra ACL (a getfacl run is needed only when the permission bits are
// already 700-ish; a missing getfacl, a failure, or any named entry means
// "no"). The target itself counts as a layer.
function hasPrivateOwnedAncestor(dir) {
  let real;
  try {
    real = fs.realpathSync(path.resolve(dir));
  } catch {
    return false;
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid == null) return false;
  let cur = real;
  for (;;) {
    let st;
    try { st = fs.statSync(cur); } catch { return false; }
    if (st.uid === myUid && (st.mode & 0o077) === 0 && !hasExtraAcl(cur)) return true;
    if (cur === '/') return false;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function hasExtraAcl(p) {
  let r;
  try {
    r = spawnSync('getfacl', ['-p', '-c', p], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 1 << 20,
    });
  } catch {
    return true;
  }
  if (r.error || r.status !== 0 || !r.stdout) return true;
  for (const raw of r.stdout.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line === 'default:user::') continue;
    if (/^(user|group|other|mask)::/.test(line)) continue;
    if (/^default:(user|group|other|mask)::/.test(line)) continue;
    return true; // a named user/group entry, or anything unrecognised
  }
  return false;
}

// The root query command is read from the `safe_delete.root_query_command`
// config key (scripts/lib/config-path.js for the file, `configFile` for
// tests). A missing file, a bad parse, a non-object safe_delete block, or a
// non-string/empty value means no query — never a default command.
function readRootQueryCommand(ctx) {
  const cache = ctx && ctx.rootQueryCommandCache;
  if (cache && cache.has('command')) return cache.get('command');
  let command = null;
  try {
    let file = ctx && ctx.configFile ? ctx.configFile : null;
    if (!file) file = configPath();
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const block = cfg && typeof cfg === 'object' ? cfg.safe_delete : null;
    if (block && typeof block === 'object' && !Array.isArray(block)
        && typeof block.root_query_command === 'string' && block.root_query_command.trim() !== '') {
      command = block.root_query_command;
    }
  } catch { command = null; }
  if (cache) cache.set('command', command);
  return command;
}

// One batch: the command gets the given directories NUL-separated on stdin
// and answers one JSON line per directory, in order. Any spawn error,
// timeout, non-zero exit, line-count mismatch, invalid JSON line, or path
// that does not match the directory sent makes the whole batch unknown.
// A parsed `in_use` verdict with no well-formed users list is unknown too.
function runRootQueryBatch(command, dirs) {
  let r;
  try {
    r = spawnSync(command, [], {
      shell: true,
      encoding: 'utf8',
      input: dirs.map((d) => `${d}\0`).join(''),
      timeout: ROOT_QUERY_TIMEOUT_MS,
      maxBuffer: 64 << 20,
    });
  } catch {
    return dirs.map(() => ({ state: 'unknown' }));
  }
  if (r.error || r.status !== 0 || r.timedOut || typeof r.stdout !== 'string') {
    return dirs.map(() => ({ state: 'unknown' }));
  }
  const lines = r.stdout.split('\n').filter((line) => line !== '');
  if (lines.length !== dirs.length) return dirs.map(() => ({ state: 'unknown' }));
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return dirs.map(() => ({ state: 'unknown' }));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.v !== 1 || parsed.path !== dirs[i]
        || (parsed.state !== 'in_use' && parsed.state !== 'clear' && parsed.state !== 'unknown')) {
      return dirs.map(() => ({ state: 'unknown' }));
    }
    if (parsed.state === 'in_use') {
      const users = parsed.users;
      const ok = Array.isArray(users) && users.every((u) => u && typeof u === 'object'
        && Number.isSafeInteger(u.pid) && typeof u.comm === 'string');
      if (!ok) return dirs.map(() => ({ state: 'unknown' }));
      out.push({ state: 'in_use', users });
    } else {
      out.push({ state: parsed.state });
    }
  }
  return out;
}

// The verdict for one target directory. An explicit per-directory result
// (`ctx.rootQueryResults`, the test seam) wins without spawning anything.
// Otherwise the configured batch command answers for the directory and the
// verdict is cached on the context; the cache is created fresh for each
// judgment so a pre-delete re-check asks again.
function rootQueryVerdict(ctx, queriedDirs, proc) {
  if (!queriedDirs) return { state: 'unknown' };
  if (ctx && ctx.rootQueryResults && ctx.rootQueryResults.has(queriedDirs)) {
    const result = ctx.rootQueryResults.get(queriedDirs);
    if (result && typeof result === 'object') return result;
    return { state: 'unknown' };
  }
  // Test-only pid seam (injected via reap-scratch-checkouts run() inj):
  // a pid in the set is cleared for every directory. Production callers
  // never set it.
  if (ctx && ctx.rootQueryPids instanceof Set && proc && ctx.rootQueryPids.has(proc.pid)) {
    return { state: 'clear' };
  }
  const cache = ctx && ctx.rootQueryBatchCache;
  const key = queriedDirs;
  if (cache && cache.has(key)) return cache.get(key);
  const result = runRootQueryForDirs(ctx, [queriedDirs]).get(queriedDirs) || { state: 'unknown' };
  if (cache) cache.set(key, result);
  return result;
}

// The directory the root query actually asks about: the first prefix's
// symlink-resolved form. Falls back to the resolved literal when the
// target is gone. Returns null when there is no usable prefix.
function queriedDirFor(prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return null;
  const first = prefixes[0];
  try {
    return fs.realpathSync(first);
  } catch {
    return path.resolve(first);
  }
}

  // Ask the configured batch command for every directory in `dirs` (at most
  // ROOT_QUERY_BATCH per invocation, in input order) and return a Map from
  // directory to verdict.
function runRootQueryForDirs(ctx, dirs) {
  const command = ctx && ctx.rootQueryCommand
    ? ctx.rootQueryCommand
    : ctx ? readRootQueryCommand(ctx) : null;
  const out = new Map();
  if (typeof command !== 'string' || command.trim() === '' || !dirs.length) {
    for (const d of dirs) out.set(d, { state: 'unknown' });
    return out;
  }
  for (let start = 0; start < dirs.length; start += ROOT_QUERY_BATCH) {
    const batch = dirs.slice(start, start + ROOT_QUERY_BATCH);
    const verdicts = runRootQueryBatch(command, batch);
    for (let i = 0; i < batch.length; i += 1) out.set(batch[i], verdicts[i]);
  }
  return out;
}

// The target's (device, filesystem-internal path) derived from THIS
// process's mountinfo by the longest mount-point match (the last row wins
// on a tie); the target is first resolved through symlinks, since a bind
// is recorded against the real path. Returns null when the own mountinfo
// cannot be read or parsed, when it has no usable row, or when the target
// cannot be converted — all unknown, never clear.
function targetFilesystemRoot(procRoot, dir) {
  const ownMounts = readMountinfo(procRoot, 'self');
  if (ownMounts === null || (ownMounts && ownMounts.error) || ownMounts.length === 0) return null;
  const target = path.resolve(dir);
  let realTarget;
  try { realTarget = fs.realpathSync(target); } catch { return null; }
  const resolvedTarget = realTarget;
  let best = null;
  for (const m of ownMounts) {
    const mp = m.mountPoint.replace(/\/+$/, '') || '/';
    if (mp === '/' || resolvedTarget === mp || resolvedTarget.startsWith(`${mp}/`)) {
      if (!best || mp.length >= best.mountPoint.length) best = m;
    }
  }
  if (!best) return null;
  const suffix = best.mountPoint === '/' ? resolvedTarget : resolvedTarget.slice(best.mountPoint.length);
  return {
    dev: best.dev,
    root: path.posix.join(best.root, suffix === '' ? '' : suffix.replace(/^\//, '')),
    ownMounts,
    best,
    resolvedTarget,
  };
}

// One foreign mount row blocks when its mount point sits at or inside
// the target (in that process's own namespace), or when it is on the
// target's device and its filesystem-internal root is the target, inside
// it, or above it. A row copied verbatim from this process's own
// mountinfo is not a real bind and never blocks: another namespace whose
// mount view is identical to ours sees exactly what we see, and a
// read-only mount of the whole root is still a mount of everything the
// target lives on — the cwd/fd legs do not make it safe to skip.
function mountRowBlocks(m, target, ownMounts) {
  if (ownMounts.some((o) => o.dev === m.dev && o.root === m.root && o.mountPoint === m.mountPoint)) {
    return false;
  }
  // A mount point at or inside the target is a live mount there no matter
  // which device it comes from — an external directory bind-mounted at
  // <target>/node_modules, for example. Removing the target would take
  // the mounted-over content with it.
  if (m.mountPoint === target.resolvedTarget
    || m.mountPoint.startsWith(`${target.resolvedTarget}/`)) {
    return true;
  }
  if (m.dev !== target.dev) return false;
  return pathUnderOrEqual(m.root, target.root) || pathUnderOrEqual(target.root, m.root);
}

// Rule 4: a readable process in a DIFFERENT mount namespace keeps the
// target when one of its mounts is on the same device as the target and
// its filesystem-internal root is the target, inside it, or above it
// (including root `/`) — or when one of its mount points sits at or
// inside the target. A row in the other namespace whose (device, root,
// mount point) all match one of ours is a copy of our own mount and is
// skipped.
// Returns true when the namespace blocks, false when it does not, and null
// when either mountinfo cannot be read or parsed, or the target cannot be
// converted — all unknown, never clear. An ns/mnt that cannot be read
// alone is also null: without a namespace identity the foreign-mount leg
// cannot be ruled out.
function namespaceBlocks(procRoot, proc, dir) {
  if (!proc.nsId || !procRoot) return null;
  const own = readOwnNsId(procRoot);
  if (own && proc.nsId === own) return false;
  const target = targetFilesystemRoot(procRoot, dir);
  if (!target) return null;
  const mounts = readMountinfo(procRoot, String(proc.pid));
  if (mounts === null) return null;
  if (mounts && mounts.error) {
    // The process vanished after the scan: a gone read is only "not using"
    // when the process directory is actually absent; any other error, or a
    // directory still present, stays unknown.
    if (isGone(mounts.error) && !fs.existsSync(path.join(procRoot, String(proc.pid)))) return false;
    return null;
  }
  return mounts.some((m) => mountRowBlocks(m, target, target.ownMounts));
}

// Mount-namespace check for an UNREADABLE process — another account, but
// also a root or own-uid process before a root query's "not in use" is
// accepted. Unlike rule 4 there is no nsId premise: an unreadable
// process's nsId is not usable, so the check runs unconditionally. A
// container can mount the target directly into its own namespace without
// ever passing through a private ancestor, so the private-ancestor
// exclusion must not hide a bind. Returns true when a mount blocks, false
// when the foreign mountinfo is readable, parseable, and has no blocking
// row, and null when either mountinfo cannot be read or parsed or the
// target cannot be converted — all unknown, never clear. `checkAlias`
// adds the other-account conservatism: a mount in THIS process's own
// mountinfo that overlaps the target on the same device but at a
// different mount point (an alias) is unknown, because the alias, not the
// private ancestor, decides whether the foreign mount was visible.
function unreadableMountBlocks(procRoot, proc, dir, checkAlias) {
  const target = targetFilesystemRoot(procRoot, dir);
  if (!target) return null;
  // An own row that overlaps the target on the same device but was NOT
  // the row the target was converted through is an alias: the target is
  // visible at a second mount point, so a foreign mount cannot be ruled
  // out by the canonical mount alone. The canonical row itself is what
  // conversion used, so it never counts as its own alias.
  if (checkAlias) {
    const alias = target.ownMounts.some((o) => o !== target.best && o.dev === target.dev
      && (pathUnderOrEqual(o.root, target.root) || pathUnderOrEqual(target.root, o.root)));
    if (alias) return null;
  }
  const mounts = readMountinfo(procRoot, String(proc.pid));
  if (mounts === null) return null;
  if (mounts && mounts.error) {
    if (isGone(mounts.error) && !fs.existsSync(path.join(procRoot, String(proc.pid)))) return false;
    return null;
  }
  return mounts.some((m) => mountRowBlocks(m, target, target.ownMounts));
}

function privateAncestorExcludes(prefixes) {
  return prefixes.length > 0 && hasPrivateOwnedAncestor(prefixes[0]);
}

// The root-query verdict for a root or own-uid process that cannot be
// decided from its own legs. clear excludes it, in_use blocks with the
// query's users, and unknown / no query / failure stays unknown with
// `needsRootQuery` set so the caller reports `needs_root_query`. A clear
// verdict is path-based and the query cannot see mounts: before it is
// accepted, the SAME mountinfo check the other-account leg uses runs on
// the process's mountinfo — a process holding the target via a bind (a
// container's cwd looks like a different path) blocks as in_use, and an
// unreadable or unparsable mountinfo stays unknown instead of clear.
// The batch cache on the context means one directory is asked at most
// once per judgment even when several processes need the same verdict.
function rootQueryDecision(ctx, proc, prefixes, category, procRoot, dir) {
  const queried = queriedDirFor(prefixes);
  const verdict = ctx ? rootQueryVerdict(ctx, queried, proc) : { state: 'unknown' };
  if (verdict.state === 'clear') {
    if (procRoot && dir) {
      const mount = unreadableMountBlocks(procRoot, proc, dir);
      if (mount === true) return { state: 'blocks', category: 'namespace' };
      if (mount === null) return { state: 'unknown', category };
    }
    return { state: 'clear', category: 'root_cleared' };
  }
  if (verdict.state === 'in_use') {
    return {
      state: 'blocks',
      category,
      users: verdict.users || [],
      needsRootQuery: queried,
    };
  }
  return { state: 'unknown', category, needsRootQuery: queried };
}

// The uid split for an UNREADABLE process (rules 2, 3 and 5). Returns
// { state: 'clear'|'unknown'|'blocks', category, needsRootQuery? }. Never
// a bare unknown when a root query can decide: a root or own-uid process
// is decided by the query (clear excludes, in_use blocks, unknown stays
// unknown with needsRootQuery). Another account is excluded only under a
// private owned ancestor AND after a mountinfo check: a mount on the
// same device whose filesystem-internal root is the target, inside it,
// or above it blocks (the private ancestor cannot stop a direct bind),
// and an unreadable or unparsable mountinfo on either side, or an alias
// row in this process's own mountinfo, stays unknown. The mountinfo
// check needs a procRoot; without one (a direct call with no process
// table) the private-ancestor rule alone decides, as before. The query
// result never applies to another account.
function classifyUnreadable(proc, ctx, prefixes, procRoot, dir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const uids = proc.uids;
  if (uids && myUid != null && (uids.real === myUid || uids.eff === myUid)) {
    return rootQueryDecision(ctx, proc, prefixes, 'own_uid', procRoot, dir);
  }
  if (uids && (uids.real === 0 || uids.eff === 0)) {
    return rootQueryDecision(ctx, proc, prefixes, 'root', procRoot, dir);
  }
  if (uids && myUid != null && uids.real !== 0 && uids.eff !== 0
      && uids.real !== myUid && uids.eff !== myUid) {
    // Another account. Before the private-ancestor exclusion can apply,
    // check the process's mountinfo against this process's: a container
    // can mount the target directly, without passing through the
    // private ancestor. A blocking mount keeps the target; an
    // unreadable or unparsable mountinfo (or an alias in our own) is
    // unknown, not clear.
    if (procRoot && dir) {
      const mount = unreadableMountBlocks(procRoot, proc, dir, true);
      if (mount === true) return { state: 'blocks', category: 'namespace' };
      if (mount === null) return { state: 'unknown', category: 'other_uid' };
    }
    // Excludable only under a private owned ancestor, checked on the
    // real path so symlinks are followed.
    let ok = false;
    if (ctx && ctx.privateAncestorCache) {
      if (ctx.privateAncestorCache.has(prefixes[0])) ok = ctx.privateAncestorCache.get(prefixes[0]);
      else {
        ok = privateAncestorExcludes(prefixes);
        ctx.privateAncestorCache.set(prefixes[0], ok);
      }
    } else {
      ok = privateAncestorExcludes(prefixes);
    }
    return ok
      ? { state: 'clear', category: 'other_uid_private' }
      : { state: 'unknown', category: 'other_uid' };
  }
  return { state: 'unknown', category: 'unreadable' };
}

// Judge one process against the target. Returns
// { state: 'clear'|'blocks'|'unknown', category, alsoUnknown } where
// category is the rule-2/3/4/5 label used in blocker output. A readable
// process with a path inside the target blocks; when such a process is
// ALSO unreadable, the unreadable leg is judged independently and may add
// an unknown (the two reasons are retained, not merged). A readable
// process with no such path is clear, except rule 4 (a namespace mount
// can hide a use the paths cannot see).
function classifyProcess(proc, ctx, prefixes, procRoot, dir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!proc || typeof proc.pid !== 'number') return { state: 'unknown', category: 'unreadable' };
  // The scan already collected both `path` and `path (deleted)` variants;
  // match them verbatim so a directory literally named "... (deleted)" is
  // still found by its raw path.
  const inUse = (proc.paths || []).some((raw) => {
    const p = String(raw).replace(/\/+$/, '');
    return p && p !== '/' && prefixes.some((prefix) => pathUnderOrEqual(p, prefix));
  });
  if (inUse) {
    const verdict = { state: 'blocks', category: 'readable', alsoUnknown: false };
    if (proc.unreadable) {
      const unreadable = classifyUnreadable(proc, ctx, prefixes, procRoot, dir);
      if (unreadable.state === 'unknown') {
        verdict.alsoUnknown = true;
        verdict.unknownCategory = unreadable.category;
        verdict.unknownNeedsRootQuery = Boolean(unreadable.needsRootQuery);
      } else if (unreadable.state === 'blocks') {
        // processUsesDir reads verdict.users to attach the query's users
        // to the blocker entry; a differently named field is dropped.
        verdict.users = unreadable.users;
      }
    }
    return verdict;
  }
  if (proc.unreadable) {
    const unreadable = classifyUnreadable(proc, ctx, prefixes, procRoot, dir);
    if (unreadable.state === 'blocks') {
      return { state: 'blocks', category: unreadable.category, users: unreadable.users, alsoUnknown: false };
    }
    return { ...unreadable, alsoUnknown: false };
  }
  // Readable and no path inside: rule 4 can still keep the target.
  if (procRoot) {
    const ns = namespaceBlocks(procRoot, proc, dir);
    if (ns === true) return { state: 'blocks', category: 'namespace', alsoUnknown: false };
    if (ns === null) {
      // Mount namespace unknown (own or foreign mountinfo unreadable,
      // unparsable, or the target cannot be converted). For a different
      // namespace this is unknown regardless of uid: the foreign mount
      // cannot be ruled out, and the uid rules only exclude an unreadable
      // process's own legs, not a mount in another namespace. A process
      // with no namespace identity at all is decided by the uid rules.
      const ownNs = readOwnNsId(procRoot);
      if (proc.nsId && (!ownNs || proc.nsId !== ownNs)) {
        return { state: 'unknown', category: 'namespace_unknown', alsoUnknown: false };
      }
      // Same namespace or no identity: fall back to the uid rules. An
      // own-uid or root process whose mountinfo cannot be read is decided
      // by the root query, not assumed clear; another account stays
      // unknown without a mountinfo read (and without a query).
      const uids = proc.uids;
      if (uids && myUid != null && (uids.real === myUid || uids.eff === myUid)) {
        return { ...rootQueryDecision(ctx, proc, prefixes, 'own_uid', procRoot, dir), alsoUnknown: false };
      }
      if (uids && (uids.real === 0 || uids.eff === 0)) {
        return { ...rootQueryDecision(ctx, proc, prefixes, 'root', procRoot, dir), alsoUnknown: false };
      }
      if (uids && myUid != null && uids.real !== myUid && uids.eff !== myUid) {
        return { state: 'unknown', category: 'other_uid', alsoUnknown: false };
      }
      return { state: 'clear', category: 'readable', alsoUnknown: false };
    }
  }
  return { state: 'clear', category: 'readable', alsoUnknown: false };
}

function processUsesDir(dir, snapshot, ctx) {
  if (!snapshot) return { unknown: true, pids: [], blockers: [], total: 0 };
  const prefixes = targetPrefixes(dir);
  const procRoot = ctx && ctx.procRoot ? ctx.procRoot : '/proc';
  const localCtx = { ...(ctx || {}), procRoot, privateAncestorCache: (ctx && ctx.privateAncestorCache) || new Map() };
  const pids = [];
  const blockers = [];
  let unknown = snapshot.unknown === true;
  let needsRootQuery = false;
  let allUnknownsNeedRootQuery = !unknown;
  for (const proc of snapshot.processes || []) {
    const verdict = classifyProcess(proc, localCtx, prefixes, procRoot, dir);
    if (verdict.state === 'blocks') {
      pids.push(proc.pid);
      const entry = { pid: proc.pid, uid: proc.uids ? proc.uids.real : null, category: verdict.category };
      if (Array.isArray(verdict.users)) {
        entry.users = verdict.users.map((u) => ({ pid: u.pid, comm: u.comm }));
      }
      blockers.push(entry);
      if (verdict.alsoUnknown) {
        unknown = true;
        if (!verdict.unknownNeedsRootQuery) allUnknownsNeedRootQuery = false;
        blockers.push({ pid: proc.pid, uid: proc.uids ? proc.uids.real : null, category: verdict.unknownCategory });
      }
    } else if (verdict.state === 'unknown') {
      unknown = true;
      if (verdict.needsRootQuery) needsRootQuery = true;
      else allUnknownsNeedRootQuery = false;
      blockers.push({ pid: proc.pid, uid: proc.uids ? proc.uids.real : null, category: verdict.category });
    }
  }
  pids.sort((a, b) => a - b);
  blockers.sort((a, b) => a.pid - b.pid);
  return {
    unknown,
    pids,
    blockers: blockers.slice(0, BLOCKER_LIMIT),
    total: blockers.length,
    needsRootQuery,
    allUnknownsNeedRootQuery,
  };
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

// Mount check for the TARGET itself against THIS process's mountinfo:
// any mount point equal to the target or inside it keeps the target, no
// matter whose mount it is — deleting the target would take the
// mounted-over content with it (an external directory bind-mounted under
// node_modules, for example). The comparison uses the target's resolved
// real path and the unescaped mount points from mountinfo. Returns true
// when such a mount exists, false when the own mountinfo is readable and
// parseable and has none (or the target does not resolve: nothing to
// protect), and null when the own mountinfo cannot be read or parsed —
// unknown, never clear.
function ownMountInsideTarget(procRoot, dir) {
  const ownMounts = readMountinfo(procRoot || '/proc', 'self');
  if (ownMounts === null || (ownMounts && ownMounts.error)) return null;
  let resolvedTarget;
  try {
    resolvedTarget = fs.realpathSync(path.resolve(dir));
  } catch {
    return false;
  }
  const target = resolvedTarget.replace(/\/+$/, '') || '/';
  return ownMounts.some((m) => {
    const mp = m.mountPoint.replace(/\/+$/, '') || '/';
    return mp === target || mp.startsWith(`${target}/`);
  });
}

// Fast final cwd-only re-scan for the window between the full process
// scans and the removal itself: a process that walks into the target in
// those ~0.5s is invisible to every earlier snapshot. Lists the process
// table once more but reads ONLY each pid's cwd link — no exe/cmdline/fd
// or maps legs here (the open-file scan stays in the full scan). A cwd
// link that cannot be read is skipped: another account's process, or one
// that exited mid-read — the full scan already classified those. Only an
// unreadable or empty process table itself is unknown, never clear.
// Path comparison reuses targetPrefixes/pathUnderOrEqual. Returns true
// when some cwd is the target or inside it, false when the table is
// readable and none is, null when the table cannot be read.
function ownCwdInsideTarget(procRoot, dir) {
  const root = procRoot || '/proc';
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return null;
  }
  const numeric = names.filter((name) => /^\d+$/.test(name));
  if (numeric.length === 0) return null;
  const prefixes = targetPrefixes(dir);
  for (const name of numeric) {
    let cwds;
    try {
      cwds = pathVariants(fs.readlinkSync(path.join(root, name, 'cwd')));
    } catch {
      continue; // gone mid-read, or unreadable by design (another account)
    }
    if (cwds.some((cwd) => cwd.startsWith('/')
        && prefixes.some((prefix) => pathUnderOrEqual(cwd, prefix)))) {
      return true;
    }
  }
  return false;
}

function checkUse(worktree, ctx) {
  const reasons = [];
  const lock = checkLock(worktree, ctx);
  if (lock.state === 'held') reasons.push('in_use');
  else if (lock.state === 'unknown') reasons.push('use_unknown');
  const mountInside = ownMountInsideTarget(ctx && ctx.procRoot, worktree);
  if (mountInside === true) reasons.push('in_use');
  else if (mountInside === null) reasons.push('use_unknown');
  const snapshot = ensureProcSnapshot(ctx);
  const usage = processUsesDir(worktree, snapshot, ctx);
  if (usage.pids.length > 0) reasons.push('in_use');
  const onlyRootQuery = usage.unknown === true && usage.needsRootQuery === true
    && usage.allUnknownsNeedRootQuery === true
    && usage.pids.length === 0 && lock.state === 'free';
  if (usage.unknown) {
    reasons.push(onlyRootQuery ? 'needs_root_query' : 'use_unknown');
  }
  const out = { reasons: [...new Set(reasons)], blockers: usage.blockers || [], blockerTotal: usage.total || 0 };
  if (onlyRootQuery) {
    out.needs_root_query = [queriedDirFor(targetPrefixes(worktree)) || path.resolve(worktree)];
  }
  return out;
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
  if (!c.privateAncestorCache) c.privateAncestorCache = new Map();
  const result = {
    deletable: false,
    reasons: [],
    branch: null,
    head: null,
    unmerged: emptyUnmerged(),
    blockers: [],
    blocker_total: 0,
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
    result.blockers = missingUse.blockers;
    result.blocker_total = missingUse.blockerTotal;
    if (missingUse.needs_root_query) result.needs_root_query = missingUse.needs_root_query;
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

  const use = checkUse(wt, c);
  reasons.push(...use.reasons);
  result.blockers = use.blockers;
  result.blocker_total = use.blockerTotal;
  if (use.needs_root_query) result.needs_root_query = use.needs_root_query;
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

function removeWorktreeUnderLock(owner, wt, excludesFile, ctx) {
  const r = spawnSync('git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', `core.excludesFile=${excludesFile}`,
    '-C', owner, 'worktree', 'remove', wt,
  ], {
    encoding: 'utf8',
    env: gitEnv(),
    timeout: (ctx && ctx.removeTimeoutMs) || 60000,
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

// Pre-delete re-check, run on the same freshCtx as the judgment so the
// cached root-query verdict is reused, never re-asked. Re-scans the
// process table, then re-checks cleanliness and use. Any reason, or a
// lock that is no longer free, keeps the target. A root or own-uid
// process that appears in the re-scan but was absent from the first
// snapshot is treated as unknown even when the cached verdict is
// 'clear': the query never saw that process, so it cannot clear it.
// Returns { ok: true } when every leg still passes, or { ok: false,
// result } carrying the judgment with the new reasons.
function preDeleteRecheck(wt, freshCtx, judgment) {
  const firstSnapshot = freshCtx.procSnapshot;
  const firstPids = new Set((firstSnapshot && firstSnapshot.processes || []).map((p) => p.pid));
  refreshProcSnapshot(freshCtx);
  const clean = checkClean(wt, freshCtx);
  if (clean.reasons.length > 0) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, ...clean.reasons]),
      },
    };
  }
  const lock = checkLock(wt, freshCtx);
  if (lock.state !== 'free') {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, lock.state === 'held' ? 'in_use' : 'use_unknown']),
      },
    };
  }
  const usage = processUsesDir(wt, freshCtx.procSnapshot, freshCtx);
  if (usage.pids.length > 0 || usage.unknown) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([
          ...judgment.reasons,
          ...(usage.pids.length > 0 ? ['in_use'] : []),
          ...(usage.unknown ? ['use_unknown'] : []),
        ]),
        blockers: usage.blockers || [],
        blocker_total: usage.total || 0,
      },
    };
  }
  // A process that only the re-scan sees, and that is unreadable as
  // root or own-uid, was not covered by the cached root-query verdict.
  // processUsesDir already classified it clear only because the cache
  // answered; that answer predates the process, so keep the target.
  // A transient process that has already exited by the time it is
  // re-read is not a blocker: re-read the pid's presence and skip it
  // when it is gone. A pid still present (or unreadable) keeps the
  // target as before.
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const proc of freshCtx.procSnapshot.processes || []) {
    if (firstPids.has(proc.pid) || !proc.unreadable || !proc.uids) continue;
    const isRoot = proc.uids.real === 0 || proc.uids.eff === 0;
    const isOwn = myUid != null && (proc.uids.real === myUid || proc.uids.eff === myUid);
    if (!isRoot && !isOwn) continue;
    // Re-read the pid: a process that has already exited by now (its
    // directory is gone, or its stat read fails ENOENT/ESRCH) is not a
    // blocker. A process still present with the same start time, or one
    // whose presence cannot be told apart, keeps the target; a live pid
    // whose start time differs is a different process and also keeps it.
    const presence = procPresence(freshCtx.procRoot, String(proc.pid));
    if (presence === 'gone') continue;
    if (presence && presence.state === 'present'
        && proc.startTime != null && proc.startTime !== presence.startTime) {
      // different incarnation, still live — fall through and keep
    } else if (presence && presence.state === 'present' && proc.startTime == null) {
      // start time unknown in the scan but the pid is live — keep
    }
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'use_unknown']),
        blockers: [{ pid: proc.pid, uid: proc.uids.real, category: isRoot ? 'root' : 'own_uid' }],
        blocker_total: 1,
      },
    };
  }
  // Last check before any removal step: re-read HEAD and the current
  // branch name, and the branch tip, and require all three to still
  // match the judgment. A commit made during the root query (up to
  // ROOT_QUERY_TIMEOUT_MS) would otherwise be silently lost when a
  // detached HEAD is removed; a read failure is unknown, not a match.
  // This runs after every other check so it sits closest to removal.
  const headNow = git(wt, ['rev-parse', '--verify', 'HEAD']);
  if (headNow.status !== 0 || !headNow.stdout || headNow.stdout !== judgment.head) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([
          ...judgment.reasons,
          headNow.status === 0 && headNow.stdout ? 'head_changed' : 'head_unknown',
        ]),
      },
    };
  }
  const branchNow = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branchNow.status !== 0 && branchNow.status !== 1) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'head_unknown']),
      },
    };
  }
  const branchNameNow = branchNow.status === 1 ? null : normalizeBranch(branchNow.stdout);
  if (branchNameNow !== judgment.branch) {
    return {
      ok: false,
      result: {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'head_changed']),
      },
    };
  }
  if (judgment.branch) {
    const tipNow = git(wt, ['rev-parse', '--verify', `refs/heads/${judgment.branch}`]);
    if (tipNow.status !== 0 || !tipNow.stdout || tipNow.stdout !== headNow.stdout) {
      return {
        ok: false,
        result: {
          ...judgment,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment.reasons,
            tipNow.status === 0 && tipNow.stdout ? 'head_changed' : 'head_unknown',
          ]),
        },
      };
    }
  }
  return { ok: true };
}

function deleteWorktree({ path: worktreePath, repo: repoArg, ctx, expect } = {}) {
  const c = normalizeCtx(ctx);
  const freshCtx = createContext({
    procRoot: c.procRoot,
    rootQueryCommand: c.rootQueryCommand || null,
    rootQueryResults: c.rootQueryResults || null,
    rootQueryPids: c.rootQueryPids || null,
    configFile: c.configFile || null,
    removeTimeoutMs: c.removeTimeoutMs,
  });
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
    // The first judgment uses a snapshot taken before the lock; a process
    // could enter the target between that snapshot and the removal. Rule 6
    // re-scans immediately before deciding, then the judgment is taken on
    // the fresh table (the re-scan replaces the cached snapshot).
    refreshProcSnapshot(freshCtx);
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
    // Pre-delete re-check: the judgment above may have spent up to
    // ROOT_QUERY_TIMEOUT_MS in the root query, during which an ignored
    // file could appear or a process could enter the target. Re-scan
    // the process table, re-check cleanliness, and re-judge use, all
    // on the SAME freshCtx so the cached root-query verdict is reused
    // instead of re-asked. A root or own-uid process that was NOT in
    // the first snapshot cannot be cleared by that cached verdict, so
    // it stays unknown and keeps the target.
    const preDelete = preDeleteRecheck(wt, freshCtx, judgment);
    if (!preDelete.ok) return { ...preDelete.result, removed: false };
    const gitDirRun = git(wt, ['rev-parse', '--absolute-git-dir']);
    if (gitDirRun.status !== 0 || !gitDirRun.stdout) {
      return { ...judgment, removed: false, error: 'exclude_unavailable' };
    }
    const exclude = writeRemoveExcludes(gitDirRun.stdout, wt, freshCtx);
    if (exclude.error) return { ...judgment, removed: false, error: exclude.error };
    let outcome;
    try {
      // Final fast cwd re-scan, ahead of the mount check: between the full
      // scans and here a process can still walk into the target. A cwd at
      // or inside the target keeps it; an unreadable process table stays
      // unknown. Both final checks run inside this try so a block still
      // removes the excludes file below — nothing is left behind in the
      // git-managed directory.
      const cwdInside = ownCwdInsideTarget(freshCtx.procRoot, wt);
      if (cwdInside !== false) {
        return {
          ...judgment,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment.reasons,
            ...(cwdInside === true ? ['in_use'] : []),
            ...(cwdInside === null ? ['use_unknown'] : []),
          ]),
          removed: false,
        };
      }
      // Last check before the removal itself: any mount point at or inside
      // the target keeps it, an unreadable own mountinfo stays unknown. It
      // runs after the process, cleanliness, lock and commit checks, with
      // nothing between it and the removal.
      const mountInside = ownMountInsideTarget(freshCtx.procRoot, wt);
      if (mountInside === true || mountInside === null) {
        return {
          ...judgment,
          deletable: false,
          reasons: dedupeReasons([
            ...judgment.reasons,
            ...(mountInside === true ? ['in_use'] : []),
            ...(mountInside === null ? ['use_unknown'] : []),
          ]),
          removed: false,
        };
      }
      outcome = removeWorktreeUnderLock(owner, wt, exclude.file, freshCtx);
    } finally {
      try { fs.unlinkSync(exclude.file); } catch { /* removed with admin dir or already gone */ }
    }
    if (outcome.state === 'removed') return { ...judgment, removed: true };
    // From here on the removal has STARTED: git may already have deleted
    // tracked files or dropped its own registration even when it exits
    // nonzero or is killed on the timeout. A remaining directory must
    // never look untouched — report partial_removal with the path.
    const dirRemains = (() => {
      try { return fs.statSync(wt).isDirectory(); } catch { return false; }
    })();
    if (outcome.state === 'unknown') {
      return {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([
          ...judgment.reasons,
          'use_unknown',
          ...(dirRemains ? ['partial_removal'] : []),
        ]),
        removed: false,
        ...(dirRemains ? { partialPath: wt } : {}),
        error: `lock_unavailable:${outcome.error}`,
      };
    }
    if (dirRemains) {
      return {
        ...judgment,
        deletable: false,
        reasons: dedupeReasons([...judgment.reasons, 'partial_removal']),
        removed: false,
        partialPath: wt,
        error: outcome.stderr || outcome.stdout || 'worktree_remove_failed',
      };
    }
    return { ...judgment, removed: false, error: outcome.stderr || outcome.stdout || 'worktree_remove_failed' };
  } finally {
    held.release();
  }
}

function deleteBranch({ repo: repoArg, branch: branchArg, ctx } = {}) {
  const c = normalizeCtx(ctx);
  const freshCtx = createContext({
    procRoot: c.procRoot,
    rootQueryCommand: c.rootQueryCommand || null,
    rootQueryResults: c.rootQueryResults || null,
    rootQueryPids: c.rootQueryPids || null,
    configFile: c.configFile || null,
  });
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
  refreshProcSnapshot,
  processUsesDir,
  classifyProcess,
  hasPrivateOwnedAncestor,
  buildJunkPatterns,
  matchesBuildJunk,
  listUnmerged,
  main,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
