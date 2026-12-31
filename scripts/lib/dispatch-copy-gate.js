'use strict';
// dispatch-copy-gate — fail-closed remote / structure / activity proofs for
// dispatch-produced clones (repo-residue-sweep dispatch-copies). Any read
// that cannot be verified keeps the clone: a reason is returned, never a
// guess. All git calls use the pinned flag set and a cleaned environment.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cleanGitEnv } = require('../../src/status/git-env');

function gitEnv() {
  const env = cleanGitEnv(process.env);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_NO_LAZY_FETCH = '1';
  return env;
}

function git(dir, args, opts = {}) {
  const r = spawnSync('git', [
    '--no-replace-objects',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'protocol.file.allow=always',
    '-C', dir,
    ...args,
  ], {
    encoding: 'utf8',
    env: gitEnv(),
    input: opts.input,
    timeout: opts.timeout || 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: r.status === 0, status: r.status == null ? 1 : r.status, out: r.stdout || '', err: r.stderr || '', error: r.error || null };
}

function isLocalUrl(url) {
  if (typeof url !== 'string' || !url) return true;
  if (url.startsWith('file:')) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return false;
  if (/^[^\/]+:/.test(url)) return false;
  return true;
}

function localPathFromUrl(url, baseDir) {
  let p = url;
  if (p.startsWith('file://')) {
    try { p = decodeURIComponent(new URL(p).pathname); } catch { p = p.slice('file://'.length); }
  } else if (p.startsWith('file:')) {
    p = p.slice('file:'.length);
  }
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

function readOriginUrl(dir) {
  const r = git(dir, ['config', '--get', 'remote.origin.url']);
  if (!r.ok) return null;
  const url = r.out.trim();
  return url || null;
}

function resolveRemoteUrl(dir) {
  let current = dir;
  let url = readOriginUrl(current);
  if (!url) return { reason: 'no_remote' };
  for (let depth = 0; depth <= 3; depth += 1) {
    if (!isLocalUrl(url)) return { url };
    if (depth === 3) return { reason: 'origin_local' };
    const candidate = localPathFromUrl(url, current);
    let st;
    try { st = fs.lstatSync(candidate); } catch { return { reason: 'origin_local' }; }
    if (!st.isDirectory()) return { reason: 'origin_local' };
    const next = readOriginUrl(candidate);
    if (!next) return { reason: 'origin_local' };
    current = candidate;
    url = next;
  }
  return { reason: 'origin_local' };
}

function liveRemoteOids(url, cache) {
  const map = cache instanceof Map ? cache : new Map();
  if (map.has(url)) return map.get(url);
  let result = null;
  const r = git(os.tmpdir(), ['ls-remote', '--', url], { timeout: 60000 });
  if (r.ok) {
    result = new Set();
    for (const line of r.out.split('\n')) {
      if (!line.trim()) continue;
      const oid = line.split('\t')[0].trim();
      if (/^[a-f0-9]{40,64}$/.test(oid)) result.add(oid);
    }
  }
  map.set(url, result);
  return result;
}

function unpushedReason(dir, { cache = new Map() } = {}) {
  const resolved = resolveRemoteUrl(dir);
  if (resolved.reason) return resolved.reason;
  const remoteOids = liveRemoteOids(resolved.url, cache);
  if (remoteOids === null) return 'remote_unverifiable';
  const refs = git(dir, ['for-each-ref', '--format=%(objectname) %(refname)']);
  if (!refs.ok) return 'git_unreadable';
  const tips = [];
  const seen = new Set();
  const addTip = (oid) => {
    if (/^[a-f0-9]{40,64}$/.test(oid) && !seen.has(oid)) { seen.add(oid); tips.push(oid); }
  };
  let hasStash = false;
  for (const line of refs.out.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(\S+)\s+(\S+)\s*$/);
    if (!m) return 'git_unreadable';
    if (m[2] === 'refs/stash') hasStash = true;
    if (m[2].startsWith('refs/remotes/origin/')) continue;
    addTip(m[1]);
  }
  const head = git(dir, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok || !/^[a-f0-9]{40,64}$/.test(head.out.trim())) return 'git_unreadable';
  addTip(head.out.trim());
  if (hasStash) {
    const stash = git(dir, ['log', '-g', '--format=%H', 'refs/stash']);
    if (!stash.ok) return 'git_unreadable';
    const entries = stash.out.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!entries.length) return 'git_unreadable';
    for (const oid of entries) {
      if (!/^[a-f0-9]{40,64}$/.test(oid)) return 'git_unreadable';
      addTip(oid);
    }
  }
  const remoteList = [...remoteOids];
  let available = remoteList;
  if (remoteList.length) {
    const checked = git(dir, ['cat-file', '--batch-check'], { input: `${remoteList.join('\n')}\n` });
    if (!checked.ok) return 'git_unreadable';
    available = [];
    for (const line of checked.out.split('\n')) {
      const m = line.match(/^(\S+)\s+(\S+)/);
      if (m && m[2] !== 'missing') available.push(m[1]);
    }
  }
  const input = [...tips, ...available.map((oid) => `^${oid}`)].join('\n') + '\n';
  const verdict = git(dir, ['rev-list', '-n', '1', '--stdin'], { input });
  if (!verdict.ok) return 'git_unreadable';
  return verdict.out.trim() ? 'unpushed_ref' : null;
}

function existsNonEnoent(p) {
  // Returns true / false, or 'error' for a non-ENOENT read failure.
  try { fs.lstatSync(p); return true; } catch (e) { return e && e.code === 'ENOENT' ? false : 'error'; }
}

function dirNonEmpty(p) {
  try { return fs.readdirSync(p).length > 0; } catch (e) { return e && e.code === 'ENOENT' ? false : 'error'; }
}

function structureReason(dir) {
  let real;
  try { real = fs.realpathSync(dir); } catch { return 'git_unreadable'; }
  for (const segment of real.split(path.sep)) {
    if (/^\.claude($|-)/.test(segment)) return 'config_dir';
  }
  const gitDir = path.join(dir, '.git');
  for (const name of ['autopilot-clone-pool-ready', 'autopilot-clone-pool-job']) {
    const v = existsNonEnoent(path.join(gitDir, name));
    if (v === 'error') return 'git_unreadable';
    if (v) return 'shared_pool_slot';
  }
  for (const [name, reason] of [['worktrees', 'has_linked_worktrees'], ['modules', 'has_submodules']]) {
    const v = dirNonEmpty(path.join(gitDir, name));
    if (v === 'error') return 'git_unreadable';
    if (v) return reason;
  }
  const locked = hasGitLock(gitDir);
  if (locked === 'error') return 'git_unreadable';
  if (locked) return 'git_locked';
  return null;
}

// Any *.lock anywhere under .git (refs, packed-refs, objects/info, ...) or a
// gc.pid counts as locked. Loose-object directories are skipped. A symlink to a
// directory is not followed; it counts as locked, since what it holds is not
// scanned. Returns true / false, or 'error' when an entry is unreadable.
function hasGitLock(gitDir) {
  const stack = [gitDir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); }
    catch (e) {
      if (e && e.code === 'ENOENT' && current !== gitDir) continue;
      return 'error';
    }
    for (const entry of entries) {
      if (entry.name.endsWith('.lock') || entry.name === 'gc.pid') return true;
      if (entry.isSymbolicLink()) {
        try { if (fs.statSync(path.join(current, entry.name)).isDirectory()) return true; }
        catch (e) { if (!e || e.code !== 'ENOENT') return 'error'; }
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (path.basename(current) === 'objects' && /^[0-9a-f]{2}$/.test(entry.name)) continue;
      stack.push(path.join(current, entry.name));
    }
  }
  return false;
}

function activityMs(dir) {
  const candidates = [
    dir,
    path.join(dir, '.git'),
    path.join(dir, '.git', 'HEAD'),
    path.join(dir, '.git', 'index'),
    path.join(dir, '.git', 'logs', 'HEAD'),
    path.join(dir, '.git', 'config'),
    path.join(dir, '.git', 'FETCH_HEAD'),
    path.join(dir, '.git', 'packed-refs'),
    path.join(dir, '.git', 'refs'),
    path.join(dir, '.git', 'objects'),
  ];
  const required = new Set([dir, path.join(dir, '.git', 'HEAD')]);
  let max = null;
  for (const p of candidates) {
    let st;
    try { st = fs.statSync(p); } catch (e) {
      if (required.has(p)) return null;
      if (e && e.code === 'ENOENT') continue;
      return null;
    }
    if (typeof st.mtimeMs !== 'number' || !Number.isFinite(st.mtimeMs)) return null;
    if (max === null || st.mtimeMs > max) max = st.mtimeMs;
  }
  return max;
}

function borrowedDirs(dirs) {
  const byRealObjects = new Map();
  for (const dir of dirs || []) {
    try {
      const real = fs.realpathSync(path.join(dir, '.git', 'objects'));
      if (!byRealObjects.has(real)) byRealObjects.set(real, dir);
    } catch { /* unreadable: cannot be identified as a lender */ }
  }
  const borrowed = new Set();
  for (const dir of dirs || []) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, '.git', 'objects', 'info', 'alternates'), 'utf8'); } catch { continue; }
    const objectsDir = path.join(dir, '.git', 'objects');
    for (const line of raw.split('\n')) {
      const target = line.trim();
      if (!target) continue;
      const resolved = path.isAbsolute(target) ? target : path.resolve(objectsDir, target);
      let real;
      try { real = fs.realpathSync(resolved); } catch { continue; }
      const lender = byRealObjects.get(real);
      if (lender && lender !== dir) borrowed.add(lender);
    }
  }
  return borrowed;
}

module.exports = { resolveRemoteUrl, liveRemoteOids, unpushedReason, structureReason, activityMs, borrowedDirs };
