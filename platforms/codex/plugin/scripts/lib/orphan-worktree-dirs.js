'use strict';
// orphan-worktree-dirs — worktree directories whose parent repo is gone.
//
// A hetero worktree root (e.g. a `hetero-wt/` dir) can hold directories whose `.git` is a FILE
// ("gitdir: <parent>/.git/worktrees/<name>") pointing at a parent repo that was deleted. No repo
// lists them in `git worktree list`, so the git-based reapers never see them. Git cannot work
// there, so the decision is filesystem-only and never deletes:
//   orphan  = <dir>/.git is a regular file, its `gitdir:` target does not exist.
//   decision is always keep. why is orphan_listed_gitdir_missing_idle_<N>d when the newest mtime
//             anywhere under <dir> is older than the threshold (default 3 days), otherwise
//             recent_activity. An unreadable tree is unreadable_tree.
//   reapable is always 0.
// Directories whose .git is a directory, whose gitdir target exists, or that have no .git entry, are never listed.
// Backing one up and removing it afterwards is `repo-residue-sweep.js preserve --root <dir>
// --out <dir>` (lib/orphan-backup.js writes the verified backup, lib/safe-delete.js `delete
// --list` consumes the manifest) — this module itself never deletes.

const fs = require('fs');
const path = require('path');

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
  const idle = ageDays >= minAgeDays;
  return { kind: 'orphan_worktree_dir', path: dir, gitdir: resolved, age_days: Math.round(ageDays * 100) / 100, decision: 'keep', why: idle ? `orphan_listed_gitdir_missing_idle_${minAgeDays}d` : 'recent_activity' };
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
    const item = evaluateOrphanDir(full, minAgeDays, nowMs);
    if (item) items.push(item);
  }
  return { root: rootAbs, min_age_days: minAgeDays, count: items.length, reapable: 0, kept: items.length, items };
}

module.exports = { scanOrphanWorktreeDirs, DEFAULT_MIN_AGE_DAYS };
