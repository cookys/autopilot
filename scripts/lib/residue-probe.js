'use strict';
// Read-only probes used by residue-scan.js: path mentions, idle check and the
// alternates (borrowed objects) scan. Moved from the removed fast-residue-clean.js. Deletes nothing.
const fs = require('fs');
const path = require('path');

function lstatOrNull(p) { try { return fs.lstatSync(p); } catch { return null; } }
function isFile(p) { const s = lstatOrNull(p); return Boolean(s && s.isFile()); }
function isDir(p) { const s = lstatOrNull(p); return Boolean(s && s.isDirectory()); }
function readTextOrNull(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }
// A bare repo is HEAD plus objects and refs. Each of the two may be a symlink
// (even a dangling one); missing that reads salvaged data as plain files.
function isBareRepo(dir) {
  const dirOrLink = (p) => { const s = lstatOrNull(p); return Boolean(s && (s.isDirectory() || s.isSymbolicLink())); };
  const head = lstatOrNull(path.join(dir, 'HEAD'));
  return Boolean(head && (head.isFile() || head.isSymbolicLink()))
    && dirOrLink(path.join(dir, 'objects')) && dirOrLink(path.join(dir, 'refs'));
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
function pathFollowedBy(s, idx) {
  if (idx >= s.length) return true;
  return ['/', ' ', '\t', '"', "'", ':', '\0', '\n', '\r'].includes(s[idx]);
}
function containsPathFollowed(text, p) {
  let at = text.indexOf(p);
  while (at !== -1) { if (pathFollowedBy(text, at + p.length)) return true; at = text.indexOf(p, at + 1); }
  return false;
}

// ---------- generic subtree walk (nested-repo detection / credential scan / idle) ----------
function walkTree(start, { skipNodeModules = false, onError = null } = {}) {
  const files = []; const dirs = []; const links = [];
  const rec = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (onError) onError(dir, e); return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) { links.push(p); continue; }
      if (ent.isDirectory()) {
        if (ent.name === '.git') continue;
        if (skipNodeModules && ent.name === 'node_modules') continue;
        dirs.push(p); rec(p);
      } else if (ent.isFile()) files.push(p);
    }
  };
  rec(start);
  return { files, dirs, links };
}

function checkIdle(cand, minIdleMin) {
  let maxMtime = 0; let bad = false;
  const touch = (p) => {
    try { const st = fs.statSync(p); if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs; }
    catch (e) { if (e.code !== 'ENOENT') bad = true; }
  };
  const { files, dirs } = walkTree(cand.path, { skipNodeModules: true, onError: () => { bad = true; } });
  for (const d of [cand.path, ...dirs]) touch(d);
  for (const f of files) touch(f);
  touch(path.join(cand.gitDir, 'HEAD'));
  touch(path.join(cand.gitDir, 'index'));
  touch(path.join(cand.gitDir, 'logs', 'HEAD'));
  touch(path.join(cand.gitDir, 'FETCH_HEAD'));
  touch(cand.gitDir);
  if (bad) return { ok: false, reason: 'unknown:idle' };
  if (Date.now() - maxMtime < minIdleMin * 60000) return { ok: false, reason: 'not-idle' };
  return { ok: true };
}

// The 01MB2KGM scope rule, shared with residue-scan.js: the candidate sits
// strictly under one of the dirs and nobody wrote it for minIdleMin.
function foreignSkipEligible(cand, under, minIdleMin) {
  return under.some((d) => d !== cand.path && inside(d, cand.path)) && checkIdle(cand, minIdleMin).ok;
}

// ---------- borrow / referenced scan (global, one pass over roots) ----------
const BORROW_RESCAN_MS = 10 * 60 * 1000;
function collectBorrowAndRefs(roots, candidates) {
  const startedAt = Date.now();
  const scanErrors = [];
  const alternates = []; // {borrower, targetReal}
  const refs = []; // {source, target}
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
      // A root we cannot list hides everything under it, even if it vanished mid-run.
      const isRoot = roots.includes(dir);
      if (isRoot || e.code !== 'ENOENT') scanErrors.push({ path: dir, error: e.code || String(e.message || e), ...(isRoot ? { global: true } : {}) });
      return;
    }
    // alternates for this dir (bare: objects/, clone: .git/objects/).
    // Probing is gated on the entries we already read: a dir that has no
    // `objects` and no `.git` entry (as a dir or symlink) cannot hold an
    // alternates file, so the lstat+read happen only where one is possible.
    // Everything else about the probe is unchanged: symlinks are read through,
    // a present-but-unreadable file fails the run closed, and missing is the
    // only silent skip.
    let hasObjects = false; let hasGit = false;
    for (const ent of entries) {
      if (ent.name === 'objects' && (ent.isDirectory() || ent.isSymbolicLink())) hasObjects = true;
      else if (ent.name === '.git' && (ent.isDirectory() || ent.isSymbolicLink())) hasGit = true;
      if (hasObjects && hasGit) break;
    }
    const altLocations = [];
    if (hasObjects) altLocations.push({ file: path.join(dir, 'objects', 'info', 'alternates'), base: path.join(dir, 'objects') });
    if (hasGit) altLocations.push({ file: path.join(dir, '.git', 'objects', 'info', 'alternates'), base: path.join(dir, '.git', 'objects') });
    for (const { file: altFile, base: objectsDir } of altLocations) {
      // An alternates file may be a symlink, which lstat().isFile() reports
      // false for — never gate on the entry type. Gate only on existence
      // (lstat null = truly missing, the only skip); otherwise read through
      // the link. Any read failure (missing target, EACCES, EISDIR, ...)
      // fails the run closed.
      if (lstatOrNull(altFile) === null) continue;
      const txt = readTextOrNull(altFile);
      if (txt === null) { scanErrors.push({ path: altFile, error: 'unreadable', global: true }); continue; }
      for (const line of txt.split('\n')) {
        const t = line.trim(); if (!t) continue;
        const resolved = path.resolve(objectsDir, t);
        let real = resolved;
        try { real = fs.realpathSync(resolved); }
        catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') { scanErrors.push({ path: altFile, error: 'alternate-unresolvable', global: true }); continue; } }
        alternates.push({ borrower: dir, targetReal: real });
      }
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        let target;
        try { target = fs.readlinkSync(p); }
        catch (e) { if (e.code !== 'ENOENT') scanErrors.push({ path: p, error: e.code }); continue; }
        refs.push({ source: p, target: path.isAbsolute(target) ? target : path.resolve(dir, target) });
        continue;
      }
      if (!ent.isDirectory()) {
        if (ent.name === '.git') {
          const txt = readTextOrNull(p);
          const m = txt ? txt.trim().match(/^gitdir:\s*(\S+)\s*$/) : null;
          if (m) refs.push({ source: p, target: path.resolve(dir, m[1]) });
        }
        continue;
      }
      // Borrower scan must see every directory, including ones discovery
      // skips (node_modules, .codex, ...): a repo hiding there can still
      // borrow objects from a candidate. Symlinks are recorded, never followed.
      if (ent.name === '.git') continue;
      visit(p);
    }
  };
  for (const r of roots) {
    if (!isDir(r)) { scanErrors.push({ path: r, error: 'ENOENT', global: true }); continue; }
    visit(r);
  }
  // commondir references from discovered candidates' gitDirs
  for (const cand of candidates) {
    if (!cand.gitDir) continue;
    const cd = readTextOrNull(path.join(cand.gitDir, 'commondir'));
    if (cd && cd.trim()) refs.push({ source: path.join(cand.gitDir, 'commondir'), target: path.resolve(cand.gitDir, cd.trim()) });
  }
  return { alternates, refs, scanErrors, durationMs: Date.now() - startedAt };
}

module.exports = { containsPathFollowed, foreignSkipEligible, collectBorrowAndRefs, checkIdle };
