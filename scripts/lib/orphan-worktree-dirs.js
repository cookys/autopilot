'use strict';
// orphan-worktree-dirs — worktree directories whose parent repo is gone.
//
// A hetero worktree root (e.g. a `hetero-wt/` dir) can hold directories whose `.git` is a FILE
// ("gitdir: <parent>/.git/worktrees/<name>") pointing at a parent repo that was deleted. No repo
// lists them in `git worktree list`, so the git-based reapers never see them. Git cannot work
// there, so the decision is filesystem-only:
//   orphan  = <dir>/.git is a regular file, its `gitdir:` target does not exist.
//   reap    = newest mtime anywhere under <dir> is older than the threshold (default 3 days);
//             otherwise keep with why "recent_activity".
// Directories whose .git is a directory, or whose gitdir target exists, are never listed.

const fs = require('fs');
const path = require('path');
const removal = require('./worktree-removal-log');

const DEFAULT_MIN_AGE_DAYS = 3;

function parseGitdir(gitFile) {
  let txt;
  try { txt = fs.readFileSync(gitFile, 'utf8'); } catch { return null; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(txt);
  return m ? m[1] : null;
}

// Newest mtime (ms) in the tree, not following symlinks. Iterative; returns null if any entry is unreadable (fail closed).
function newestMtimeMs(dir) {
  let newest = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let st;
    try { st = fs.lstatSync(d); } catch { return null; }
    if (st.mtimeMs > newest) newest = st.mtimeMs;
    if (!st.isDirectory()) continue;
    let names;
    try { names = fs.readdirSync(d); } catch { return null; }
    for (const n of names) stack.push(path.join(d, n));
  }
  return newest > 0 ? newest : null;
}

// Evaluates one candidate directory; returns an item, or null when it is not an orphan (fail closed).
function evaluateOrphanDir(dir, minAgeDays, nowMs) {
  let dst; let gst;
  try { dst = fs.lstatSync(dir); gst = fs.lstatSync(path.join(dir, '.git')); } catch { return null; }
  if (!dst.isDirectory() || !gst.isFile()) return null;
  const target = parseGitdir(path.join(dir, '.git'));
  if (!target) return null;
  // Relative targets resolve against the real dir: a symlinked root/ancestor would otherwise make `..` collapse lexically.
  let realDir;
  try { realDir = fs.realpathSync(dir); } catch { return null; }
  const resolved = path.resolve(realDir, target);
  let gone = false;
  try { fs.statSync(resolved); } catch (e) { gone = e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
  if (!gone) return null; // exists, or unreadable (EACCES/EIO...): never treat as orphan
  const newest = newestMtimeMs(dir);
  if (newest === null) return { kind: 'orphan_worktree_dir', path: dir, gitdir: resolved, age_days: null, decision: 'keep', why: 'unreadable_tree' };
  const ageDays = (nowMs - newest) / 86400000;
  const reap = ageDays >= minAgeDays;
  return { kind: 'orphan_worktree_dir', path: dir, gitdir: resolved, age_days: Math.round(ageDays * 100) / 100, decision: reap ? 'reap' : 'keep', why: reap ? `gitdir_missing_and_idle_${minAgeDays}d` : 'recent_activity' };
}

// A directory with no .git entry at all. A real checkout (.git file or directory) is not this case.
function evaluateNoGitDir(dir, minAgeDays, nowMs) {
  let dst;
  try { dst = fs.lstatSync(dir); } catch { return null; }
  if (!dst.isDirectory()) return null;
  try {
    const gst = fs.lstatSync(path.join(dir, '.git'));
    if (gst.isFile() || gst.isDirectory()) return null;
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) return null;
  }
  const newest = newestMtimeMs(dir);
  if (newest === null) return { kind: 'orphan_worktree_dir', path: dir, gitdir: null, age_days: null, decision: 'keep', why: 'unreadable_tree' };
  const ageDays = (nowMs - newest) / 86400000;
  const reap = ageDays >= minAgeDays;
  return { kind: 'orphan_worktree_dir', path: dir, gitdir: null, age_days: Math.round(ageDays * 100) / 100, decision: reap ? 'reap' : 'keep', why: reap ? `no_git_and_idle_${minAgeDays}d` : 'recent_activity' };
}

function applyGuard(item, guard) {
  if (!item || item.decision !== 'reap' || typeof guard !== 'function') return item;
  const held = guard(item.path);
  if (!held) return item;
  item.decision = 'keep';
  item.why = held.why || 'in_use';
  if (held.member) item.member = held.member;
  if (held.proc_error) item.proc_error = held.proc_error;
  return item;
}

function scanOrphanWorktreeDirs(root, opts = {}) {
  const minAgeDays = opts.minAgeDays === undefined || opts.minAgeDays === null ? DEFAULT_MIN_AGE_DAYS : opts.minAgeDays;
  const nowMs = opts.nowMs || Date.now();
  const rootAbs = path.resolve(root);
  const items = [];
  let names;
  try { names = fs.readdirSync(rootAbs); } catch { return { root: rootAbs, min_age_days: minAgeDays, count: 0, reapable: 0, kept: 0, items }; }
  for (const name of names.sort()) {
    const full = path.join(rootAbs, name);
    const item = evaluateOrphanDir(full, minAgeDays, nowMs) || evaluateNoGitDir(full, minAgeDays, nowMs);
    if (item) items.push(applyGuard(item, opts.guard));
  }
  const reapable = items.filter((i) => i.decision === 'reap').length;
  return { root: rootAbs, min_age_days: minAgeDays, count: items.length, reapable, kept: items.length - reapable, items };
}

// Removes the reapable items. Re-checks orphan-ness and age right before each rm and writes one
// audit line (via opts.audit, default stderr) before deleting.
function reapOrphanWorktreeDirs(scan, opts = {}) {
  const audit = opts.audit || ((line) => process.stderr.write(`${line}\n`));
  const removed = []; const kept = [];
  for (const it of scan.items) {
    if (it.decision !== 'reap') { kept.push({ path: it.path, why: it.why }); continue; }
    const again = evaluateOrphanDir(it.path, scan.min_age_days, opts.nowMs || Date.now()) || evaluateNoGitDir(it.path, scan.min_age_days, opts.nowMs || Date.now());
    if (!again || again.decision !== 'reap') { kept.push({ path: it.path, why: again ? again.why : 'no_longer_orphan' }); continue; }
    const held = typeof opts.guard === 'function' ? opts.guard(it.path) : null;
    if (held) { kept.push({ path: it.path, why: held.why || 'in_use', member: held.member || null, proc_error: held.proc_error || null }); continue; }
    audit(`reap: orphan_worktree_dir ${it.path} gitdir=${it.gitdir} age_days=${it.age_days}`);
    try { fs.rmSync(it.path, { recursive: true, force: true }); removed.push({ path: it.path, age_days: it.age_days }); } catch (e) { kept.push({ path: it.path, why: `rm failed: ${e.message}` }); }
  }
  return { removed, kept };
}

module.exports = { scanOrphanWorktreeDirs, reapOrphanWorktreeDirs, DEFAULT_MIN_AGE_DAYS };
