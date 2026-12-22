#!/usr/bin/env node
'use strict';

/**
 * archive-orphan-worktrees.js — back up, verify, then delete worktree directories whose git
 * registration is gone.
 *
 *   node scripts/archive-orphan-worktrees.js --root <dir> --archive-dir <dir> [--apply]
 *                                            [--backup-only] [--only <name>]... [--limit N]
 *                                            [--min-age-hours N] [--json]
 *
 * A fleet scratch root accumulates worktree dirs. Most still have a `.git` file pointing at a
 * parent repo, so `git` can read them; on the 2026-12-22 incident 147 of 157 pointed at a gitdir
 * that no longer exists, so no git command can say whether anything there was never committed.
 * Git is useless in that state, so the decision here is filesystem-only — and no run ever trusts
 * an earlier run's claim that a directory is already backed up.
 *
 * Classification (first level under --root only; classification alone writes nothing):
 *   orphan      `.git` is a regular file whose `gitdir:` target does not exist. The only class
 *               --apply touches.
 *   registered  the admin directory is still there. Never touched, --apply or not.
 *   unknown     no `.git`, `.git` is a directory or a symlink, or the gitdir line cannot be read,
 *               is not valid UTF-8, or cannot be parsed. Never touched. The target is kept verbatim
 *               (only one trailing newline is removed) and existence is checked without lexical
 *               `..` normalization.
 *
 * --apply, per orphan, in this order. Every failure keeps the directory and moves to the next:
 *   a. no process cwd inside (lib/worktree-removal-log.js findLivePids). An unreadable process
 *      table answers null, which is treated as in use, never as free.
 *   b. a non-blocking flock on <dir>/.autopilot-worktree.lock is obtainable.
 *   c. the walk found only readable files, directories and symlinks; an unreadable entry, an
 *      unsupported entry (socket, fifo, device), or a filename whose bytes do not round-trip
 *      through UTF-8 keeps the directory. The same walk supplies the newest mtime for the age gate,
 *      so excluded build directories are not counted and there is no entry cap.
 *   d. nothing under <dir> was modified in the last --min-age-hours (default 6, floor 1).
 *   e. packed to <archive-dir>/<name>.tar.gz, or when that exists to a fresh timestamped
 *      <name>.<YYYYMMDDTHHMMSSZ>.tar.gz (with a sequence suffix on collision); an existing archive
 *      is never overwritten. Excluded are only rebuildable build outputs: the per-repo
 *      declaration `.autopilot/build-artifacts.json` (lib/build-artifacts.js) plus the build
 *      directory names from lib/worktree-activity.js SKIP_DIRS, which exclude only a real directory
 *      (a same-named file or symlink is archived and verified normally). Excluded names and their
 *      bytes are recorded; an unreadable excluded tree keeps the directory. `.git` and `.scratch`
 *      are not exclusions. Symlinks are stored as symlinks; nothing is followed.
 *   f. read-back: every file path, size and sha256 in the archive equals the original, link
 *      targets equal (raw bytes compared as hex), and the counts are equal. Any difference deletes
 *      the archive, keeps the directory, and records failure. The verified archive's sha256 is
 *      recorded.
 *   g. the verified archive is published under a fresh name (never overwriting an existing file),
 *      and the published file's sha256 must equal the sha256 recorded at read-back; a mismatch
 *      discards the published archive and keeps the directory.
 *   h. a JSON line result=archived_pending_delete (archive path, sha256 and restore command) is
 *      appended to <archive-dir>/manifest.jsonl. The manifest is opened without following
 *      symlinks and must be a single-link regular file; any open/stat/write/close failure rolls
 *      back the appended bytes under serialized writer lock, reports a failed result, keeps the
 *      directory, and discards the new archive.
 *   i. the original's listing (path, size, mtime, content digest, link target) is re-read and must
 *      equal the pre-pack listing; a difference discards the new archive, keeps the directory and
 *      records failure. Every walk records each item's (file, directory and symlink) size, inode,
 *      mtime and ctime before reading it and re-stats all of them after the walk; any difference
 *      or re-stat failure counts as changed_during_pack. The final walk also checks that each
 *      excluded item still has its original type. Live cwds and the lock are re-read here too.
 *      Before delete the directory must still classify as the same orphan with the same raw
 *      pointer, the published archive must still have the inode, size, mtime and ctime it had when
 *      verified, and --archive-dir must still be the recorded real path, dev and inode outside
 *      --root; any read error or difference keeps the directory and records failure.
 *   j. immediately after that comparison, with no other work in between, that one first-level
 *      directory is removed. Only that directory; no symlink is followed.
 *   k. a second JSON line with the final result is appended to manifest.jsonl; a write failure is
 *      reported as a failed result, never swallowed.
 *
 * --backup-only is the read-only twin of --apply and is mutually exclusive with it (both together
 * are exit 2). It runs the same pack, per-file sha256 read-back, publish, published-sha256 check
 * and final original re-walk for each orphan, but never deletes and never writes inside the
 * original directory: no lock file is created (an existing lock may be probed). Because it only
 * reads, live processes and fresh mtimes do not skip a directory; the pre/post walk listing
 * (including per-file sha256 and hex-encoded link targets), every item's size, inode, mtime and
 * ctime, and each excluded item's type must still be identical or the backup is discarded and
 * recorded as failed; the published archive's inode, size, mtime and ctime are also rechecked
 * before its backed_up record is written. Every run makes a fresh archive under a new name; an
 * old backup record is never reused. A manifest line for backed_up carries name, repo, branch, base_sha, path, mtime,
 * files, bytes, excluded, archive, archive_sha256, restore, result and in_use
 * (true/false/null from the process-cwd check).
 *
 * --only <name> may repeat. It restricts the first-level entries processed (listing, --backup-only
 * and --apply alike) to the named directories. A name with a slash, an empty name, `.` or `..` is a
 * usage error; a name absent under --root is a usage error listing the missing names; a name that
 * is not a real first-level directory (a file or a symlink) is also a usage error, and nothing is
 * done in any case. First-level --root entries are read as raw bytes and must round-trip through
 * UTF-8; an unrepresentable entry is reported as a failed row without ever being aliased to its
 * replacement-character twin, and a --only name equal to such an entry's decoded display name
 * rejects the whole run before any row is processed. `--archive-dir` is resolved to its real path
 * after creation and every later read/write uses that path.
 *
 * --archive-dir must not be on tmpfs or ramfs (or on a filesystem whose type cannot be read) and
 * must not be inside --root. Before anything is written, free space there must cover the pending
 * orphan bytes plus 20%, or the run is refused. --backup-only requires and checks all of these too.
 *
 * Re-running is safe by construction: every run makes a fresh archive, an existing archive is
 * never accepted as evidence and is never overwritten. The pack is written to a staging file and
 * verified, then published under a fresh name whose sha256 must match the verified copy; the
 * original is re-walked once more before --apply removes it, and it is removed only after the
 * pending-delete manifest line is written.
 *
 * Never wired into a hook or a schedule. Manual only.
 *
 * Exit: 0 every directory succeeded (an empty listing is also 0); 1 at least one kept or failed;
 *       2 usage or a pre-flight refusal.
 *
 * Test seams (env, read only when set): AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES replaces the free-space
 * figure for --archive-dir so a test can exercise the refusal without filling a disk. The process
 * table is read through lib/worktree-removal-log.js, which takes a proc root; tests inject a fake
 * one with `run(argv, { procRoot })` — the same seam hooks/tests/reap-scratch-checkouts.test.sh uses.
 *
 * Node >= 20.10, built-ins only (plus tar and flock, which the repo already shells out to).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { findLivePids, probeWorktreeLock } = require('./lib/worktree-removal-log.js');
const { loadDeclaration } = require('./lib/build-artifacts.js');
const { SKIP_DIRS } = require('./lib/worktree-activity.js');
const { acquireLock, releaseLock } = require('./lib/jsonl-store.js');

const USAGE = 'usage: archive-orphan-worktrees.js --root <dir> --archive-dir <dir> '
  + '[--apply | --backup-only] [--only <name>]... [--limit N] [--min-age-hours N] [--json]';

const DEFAULT_MIN_AGE_HOURS = 6;
const MIN_AGE_FLOOR_HOURS = 1;
const SPACE_HEADROOM = 1.2;
const VOLATILE_MAGIC = new Set([0x01021994 /* tmpfs */, 0x858458f6 /* ramfs */]);
const MARKER = '.autopilot-worktree';
const MANIFEST = 'manifest.jsonl';
// Build directories that are always rebuildable: the repo's own definition (worktree-activity
// SKIP_DIRS, minus `.git` because the pointer file is needed to restore) plus this repo's own
// local target output. `.scratch` holds work content and is never excluded either.
const BUILD_NAMES = new Set([...[...SKIP_DIRS].filter((n) => n !== '.git'), '.target-local']);

// --- classification ------------------------------------------------------------------------------

// The same gitdir read as lib/orphan-worktree-dirs.js, but reporting WHY it failed, so an
// unreadable or unparseable pointer stays `unknown` instead of quietly becoming `registered`.
function readGitdir(dir) {
  let buf;
  try { buf = fs.readFileSync(path.join(dir, '.git')); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { target: null, why: 'gitdir_absent', readError: false };
    return { target: null, why: 'gitdir_unreadable', readError: true };
  }
  const txt = buf.toString('utf8');
  if (!Buffer.from(txt, 'utf8').equals(buf)) {
    return { target: null, why: 'gitdir_unrepresentable', readError: false };
  }
  const body = txt.endsWith('\n') ? txt.slice(0, -1) : txt;
  if (body.includes('\r')) {
    return { target: null, why: 'gitdir_crlf', readError: true };
  }
  const prefix = /^gitdir:[ \t]?/.exec(body);
  const target = prefix ? body.slice(prefix[0].length) : '';
  return prefix && target && !target.includes('\n')
    ? { target, raw: txt, why: null, readError: false }
    : { target: null, why: 'gitdir_unparseable', readError: false };
}

// Resolve the target against the REAL dir: a symlinked root or ancestor would otherwise let `..`
// collapse lexically and call a live admin directory missing. The target string is kept verbatim
// (no lexical normalization) so the kernel resolves embedded `..` through any symlink it crosses.
function resolveTarget(dir, target) {
  let real;
  try { real = fs.realpathSync(dir); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { resolved: null, absent: true, code: e.code };
    return { resolved: null, absent: false, code: e.code || 'ERR' };
  }
  const base = real.endsWith('/') ? real.slice(0, -1) : real;
  return { resolved: path.isAbsolute(target) ? target : `${base}/${target}`, absent: false, code: null };
}

// True only when the path is genuinely absent (or its parent is not a directory) — the only thing
// that makes an admin directory "gone". EACCES/EIO are NOT gone: an unreadable target is unknown.
function targetState(p) {
  try { fs.statSync(p); return { gone: false, error: null }; } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { gone: true, error: null };
    return { gone: false, error: e };
  }
}

function classify(dir) {
  let dst; let gst;
  try { dst = fs.lstatSync(dir); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { cls: 'unknown', why: 'dir_absent', readError: false };
    return { cls: 'unknown', why: `unreadable_dir:${e.code || 'ERR'}`, readError: true };
  }
  if (dst.isSymbolicLink() || !dst.isDirectory()) return { cls: 'unknown', why: 'not_a_real_dir', readError: false };
  try { gst = fs.lstatSync(path.join(dir, '.git')); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { cls: 'unknown', why: 'no_git_entry', readError: false };
    return { cls: 'unknown', why: `git_entry_unreadable:${e.code || 'ERR'}`, readError: true };
  }
  if (gst.isSymbolicLink()) return { cls: 'unknown', why: 'git_is_symlink', readError: false };
  if (gst.isDirectory()) return { cls: 'registered', why: 'git_is_a_directory', readError: false };
  if (!gst.isFile()) return { cls: 'unknown', why: 'git_is_not_a_file', readError: false };
  const g = readGitdir(dir);
  if (!g.target) return { cls: 'unknown', why: g.why, readError: g.readError };
  const resolved = resolveTarget(dir, g.target);
  if (!resolved.resolved) {
    return { cls: 'unknown', why: resolved.absent ? 'dir_unresolvable' : `dir_unresolvable:${resolved.code}`, readError: !resolved.absent };
  }
  const st = targetState(resolved.resolved);
  if (st.error) return { cls: 'unknown', why: `gitdir_unreadable:${st.error.code || 'ERR'}`, readError: true };
  if (!st.gone) return { cls: 'registered', why: 'gitdir_present', readError: false };
  return { cls: 'orphan', why: 'gitdir_missing', gitdir: resolved.resolved, gitRaw: g.raw, readError: false };
}

// `<parent>/.git/worktrees/<name>` -> `<parent>`. Anything else is not a recognisable repo path.
function repoFromGitdir(target) {
  if (typeof target !== 'string') return null;
  const m = /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(target.replace(/\/+$/, ''));
  return m && m[1] ? m[1] : null;
}

// `.autopilot-worktree` is key=value per line. Only branch and base_sha are read, only for
// reporting, so a partial or odd marker yields null fields rather than a failure.
function readMarker(dir) {
  const kv = {};
  const issues = [];
  let text;
  try { text = fs.readFileSync(path.join(dir, MARKER), 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
      issues.push({ rel: MARKER, path: MARKER, reason: 'unreadable_entry', detail: `read:${e.code || 'ERR'}` });
    }
    return { kv, issues };
  }
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    if (key && !(key in kv)) kv[key] = line.slice(i + 1);
  }
  return { kv, issues };
}

// --- filesystem walk -----------------------------------------------------------------------------

function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/**
 * Every entry at or under `root` as {rel, kind, size, mtimeMs, sha256}. Symlinks are never
 * followed. `rel` is relative to root with `/` separators; the root itself is not an entry.
 * Excluded relative paths are pruned before descending, so node_modules is never walked.
 */
function entryDetail(st) {
  if (st.isFIFO()) return 'fifo';
  if (st.isSocket()) return 'socket';
  if (st.isCharacterDevice()) return 'char_device';
  if (st.isBlockDevice()) return 'block_device';
  return 'other';
}

function statKind(st) {
  if (st.isSymbolicLink()) return 'link';
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  return entryDetail(st);
}

// A filename is safe to manipulate only when its raw bytes round-trip through JS UTF-8. Invalid
// bytes would otherwise collapse onto U+FFFD and make two distinct entries indistinguishable.
function decodeEntryName(buf) {
  const name = buf.toString('utf8');
  return Buffer.from(name, 'utf8').equals(buf) ? name : null;
}

function collectDirMetadataChanges(root, dirMetas, addIssue) {
  const changed = [];
  for (const meta of dirMetas) {
    const abs = meta.rel ? path.join(root, meta.rel) : root;
    let st;
    try { st = fs.lstatSync(abs); } catch (e) {
      addIssue(meta.rel, 'unreadable_entry', `lstat:${e.code || 'ERR'}`);
      continue;
    }
    if (statKind(st) !== meta.kind || st.size !== meta.size || st.ino !== meta.ino
        || st.mtimeMs !== meta.mtimeMs || st.ctimeMs !== meta.ctimeMs) {
      changed.push(meta.rel || '.');
    }
  }
  return changed;
}

function walkTree(root, excludeRel = new Set()) {
  const entries = [];
  const issues = [];
  const dirMetas = [];
  let rootMeta = null;
  const addIssue = (rel, reason, detail) => issues.push({
    rel: rel || '.', path: rel || '.', reason, detail,
  });
  const stack = [root];
  while (stack.length) {
    const abs = stack.pop();
    const rel = path.relative(root, abs);
    if (rel && excludeRel.has(rel)) continue;
    let st;
    try { st = fs.lstatSync(abs); } catch (e) {
      addIssue(rel, 'unreadable_entry', `lstat:${e.code || 'ERR'}`);
      continue;
    }
    const meta = {
      rel,
      kind: statKind(st),
      size: st.size,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    };
    dirMetas.push(meta);
    if (!rel) rootMeta = meta;
    let kind = 'file'; let sha = null; let linkTarget = null;
    if (st.isSymbolicLink()) {
      kind = 'link';
      try { linkTarget = fs.readlinkSync(abs, { encoding: 'buffer' }).toString('hex'); } catch (e) {
        addIssue(rel, 'unreadable_entry', `readlink:${e.code || 'ERR'}`);
      }
    } else if (st.isDirectory()) kind = 'dir';
    else if (!st.isFile()) {
      kind = 'other';
      addIssue(rel, 'unsupported_entry', entryDetail(st));
    }
    if (kind === 'file') {
      try { sha = sha256File(abs); } catch (e) {
        sha = null;
        addIssue(rel, 'unreadable_entry', `read:${e.code || 'ERR'}`);
      }
    }
    if (rel) entries.push({ rel, kind, size: st.size, mtimeMs: st.mtimeMs, sha256: sha, linkTarget });
    if (kind !== 'dir') continue;
    let rawNames;
    try { rawNames = fs.readdirSync(abs, { encoding: 'buffer' }); } catch (e) {
      addIssue(rel, 'unreadable_entry', `readdir:${e.code || 'ERR'}`);
      continue;
    }
    const names = [];
    for (const buf of rawNames) {
      const name = decodeEntryName(buf);
      if (name === null) {
        const display = buf.toString('utf8');
        const childRel = rel ? `${rel}/${display}` : display;
        addIssue(childRel, 'filename_unrepresentable', `name:${buf.toString('hex')}`);
        continue;
      }
      names.push(name);
    }
    names.sort();
    for (const n of names) stack.push(path.join(abs, n));
  }
  const dirChanged = collectDirMetadataChanges(root, dirMetas, addIssue);
  // Deterministic order, so a listing diff never depends on readdir order.
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  issues.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  Object.defineProperty(entries, 'issues', { value: issues, enumerable: false });
  Object.defineProperty(entries, 'dirChanged', { value: dirChanged, enumerable: false });
  Object.defineProperty(entries, 'rootMeta', { value: rootMeta, enumerable: false });
  return entries;
}

// --- build-artifact exclusion --------------------------------------------------------------------

/**
 * Relative names to leave out of the archive, as Map<rel, bytes>. Two sources, both existing repo
 * definitions: the repo's own `.autopilot/build-artifacts.json` declaration (lib/build-artifacts.js)
 * and the standard build directory names (lib/worktree-activity.js SKIP_DIRS).
 */
function buildExclusions(dir) {
  const rels = new Map();
  const kinds = new Map();
  const declared = new Set();
  const issues = [];
  const addIssue = (rel, reason, detail) => issues.push({
    rel, path: rel, reason, detail,
  });
  const addDeclared = (rel) => {
    if (!rel) return;
    declared.add(rel);
    if (!rels.has(rel)) rels.set(rel, 0);
  };
  const decl = loadDeclaration(dir);
  for (const p of Array.isArray(decl.paths) ? decl.paths : []) {
    const clean = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean || clean.startsWith('/')) continue;
    if (clean.split('/').includes('..')) continue;
    addDeclared(clean);
  }
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true, encoding: 'buffer' }); } catch (e) {
    addIssue('.', 'unreadable_entry', `readdir:${e.code || 'ERR'}`);
    return attachIssues(rels, issues, kinds);
  }
  for (const d of names) {
    const raw = Buffer.isBuffer(d.name) ? d.name : Buffer.from(String(d.name), 'utf8');
    const name = decodeEntryName(raw);
    if (name === null) {
      addIssue(raw.toString('utf8'), 'filename_unrepresentable', `name:${raw.toString('hex')}`);
      continue;
    }
    // Default build names exclude only a real directory, never a file or symlink of the same name.
    if (BUILD_NAMES.has(name) && d.isDirectory() && !rels.has(name)) rels.set(name, 0);
  }
  for (const rel of [...rels.keys()]) {
    let st;
    try { st = fs.lstatSync(path.join(dir, rel)); } catch (e) {
      rels.delete(rel);
      kinds.delete(rel);
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue;
      addIssue(rel, 'unreadable_entry', `lstat:${e.code || 'ERR'}`);
      continue;
    }
    if (!declared.has(rel) && !st.isDirectory()) {
      rels.delete(rel);
      kinds.delete(rel);
      continue;
    }
    kinds.set(rel, statKind(st));
    if (st.isSymbolicLink()) { rels.set(rel, st.size); continue; } // a link is not the build output it points at
    if (!st.isFile() && !st.isDirectory()) addIssue(rel, 'unsupported_entry', entryDetail(st));
    rels.set(rel, st.isDirectory() ? treeBytes(path.join(dir, rel), rel, issues) : st.size);
  }
  return attachIssues(rels, issues, kinds);
}

function attachIssues(map, issues, kinds) {
  issues.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  Object.defineProperty(map, 'issues', { value: issues, enumerable: false });
  if (kinds) Object.defineProperty(map, 'kinds', { value: kinds, enumerable: false });
  return map;
}

function treeBytes(p, rel, issues) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) {
    issues.push({ rel, path: rel, reason: 'unreadable_entry', detail: `lstat:${e.code || 'ERR'}` });
    return 0;
  }
  if (!st.isDirectory()) {
    if (!st.isFile() && !st.isSymbolicLink()) {
      issues.push({ rel, path: rel, reason: 'unsupported_entry', detail: entryDetail(st) });
    }
    return st.size;
  }
  let total = 0; let rawNames;
  try { rawNames = fs.readdirSync(p, { encoding: 'buffer' }); } catch (e) {
    issues.push({ rel, path: rel, reason: 'unreadable_entry', detail: `readdir:${e.code || 'ERR'}` });
    return 0;
  }
  const names = [];
  for (const buf of rawNames) {
    const name = decodeEntryName(buf);
    if (name === null) {
      const display = buf.toString('utf8');
      issues.push({ rel: `${rel}/${display}`, path: `${rel}/${display}`, reason: 'filename_unrepresentable', detail: `name:${buf.toString('hex')}` });
      continue;
    }
    names.push(name);
  }
  names.sort();
  for (const n of names) total += treeBytes(path.join(p, n), `${rel}/${n}`, issues);
  return total;
}

function excludedTypeChange(dir, exclusions) {
  const kinds = (exclusions && exclusions.kinds) || new Map();
  for (const [rel, kind] of kinds) {
    let st;
    try { st = fs.lstatSync(path.join(dir, rel)); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { changed: true, rel };
      return { issue: { rel, path: rel, reason: 'unreadable_entry', detail: `lstat:${e.code || 'ERR'}` } };
    }
    if (statKind(st) !== kind) return { changed: true, rel };
  }
  return { changed: false };
}

// --- archive -------------------------------------------------------------------------------------

/**
 * Pack `dir` into `archivePath` from an explicit entry list: the list IS the archive's content, so
 * tar can neither add nor drop anything, and no exclusion pattern is re-interpreted. Symlinks are
 * stored as symlinks (tar's default; `-h` would dereference them, so it is absent).
 *
 * Two GNU-tar position traps this respects, both verified against tar 1.35:
 *   - `--no-recursion` only affects arguments AFTER it, so it must be the FIRST option. Placed
 *     later it is a no-op, and listing a directory alongside its own children then duplicates
 *     those children in the archive.
 *   - `-C` likewise only affects what follows, so it must precede `-T`.
 * With both in place an explicitly listed directory is stored once as a directory, its children
 * come from the list, empty directories survive, and a symlink is stored as a link.
 */
function packTree(dir, entries, archivePath) {
  if (!entries.length) return { ok: false, why: 'nothing_to_archive' };
  const rels = entries.map((e) => e.rel);
  const args = ['--no-recursion', '-C', dir, '--null', '-T', '-', '-czf', archivePath];
  const r = spawnSync('tar', args, {
    input: `${rels.join('\0')}\0`, encoding: 'utf8', maxBuffer: 64 << 20,
  });
  if (r.error) return { ok: false, why: `tar_failed:${r.error.code || 'ERR'}` };
  if (r.status !== 0) return { ok: false, why: `tar_status_${r.status}` };
  return { ok: true };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function restoreCommand(dir, archivePath) {
  return `mkdir -p ${shellQuote(dir)} && tar -xzf ${shellQuote(archivePath)} -C ${shellQuote(dir)}`;
}

function rollbackManifestAppend(manifestPath, baseSize) {
  const flags = fs.constants.O_WRONLY
    | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(manifestPath, flags);
  let failure = null;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      const err = new Error('manifest_must_be_sole_regular_file');
      err.code = !st.isFile() ? 'ENOTREG' : 'EMULTILINK';
      throw err;
    }
    if (st.size > baseSize) fs.ftruncateSync(fd, baseSize);
  } catch (e) {
    failure = e;
  }
  try {
    fs.closeSync(fd);
  } catch (e) {
    if (!failure) failure = e;
  }
  if (failure) throw failure;
}

function appendManifestLine(archiveDir, entry) {
  const manifestPath = path.join(archiveDir, MANIFEST);
  const lockFile = path.join(archiveDir, `.${MANIFEST}.lock`);
  acquireLock({ storeDir: archiveDir, lockFile, name: 'archive manifest' });
  try {
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
      | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const fd = fs.openSync(manifestPath, flags, 0o644);
    let failure = null;
    let baseSize = null;
    let wrote = false;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) {
        const err = new Error('manifest_must_be_sole_regular_file');
        err.code = !st.isFile() ? 'ENOTREG' : 'EMULTILINK';
        throw err;
      }
      baseSize = st.size;
      const buf = Buffer.from(`${JSON.stringify(entry)}\n`);
      let off = 0;
      while (off < buf.length) {
        const n = fs.writeSync(fd, buf, off, buf.length - off);
        if (!(n > 0)) {
          const err = new Error('manifest_write_stalled');
          err.code = 'EIO';
          throw err;
        }
        wrote = true;
        off += n;
      }
    } catch (e) {
      failure = e;
    }
    try {
      fs.closeSync(fd);
    } catch (e) {
      if (!failure) failure = e;
    }
    if (failure && wrote && baseSize != null) {
      try { rollbackManifestAppend(manifestPath, baseSize); } catch (rollbackError) {
        if (!failure.rollbackError) failure.rollbackError = rollbackError;
      }
    }
    if (failure) throw failure;
  } finally {
    releaseLock(lockFile);
  }
}

let verifyStageParent = null;

/**
 * Extract `archivePath` and compare it with the original walk. Files must match on path, size and
 * sha256; links must match on the recorded target; the file/link counts must be equal; the
 * directory path set must be equal (directory mtimes are expected to differ after extraction).
 */
function verifyArchive(archivePath, originalDir, expected) {
  const stageBase = verifyStageParent || path.dirname(archivePath);
  const stage = fs.mkdtempSync(path.join(stageBase, '.aow-verify-'));
  try {
    let archiveSha;
    try { archiveSha = sha256File(archivePath); } catch { return { ok: false, why: 'archive_unreadable' }; }
    const unt = spawnSync('tar', ['-xzf', archivePath, '-C', stage], { encoding: 'utf8' });
    if (unt.error || unt.status !== 0) return { ok: false, why: 'extract_failed' };
    const extracted = walkTree(stage);
    if (extracted.issues && extracted.issues.length) {
      return { ok: false, why: `extract_unreadable:${extracted.issues[0].reason}` };
    }
    if (extracted.dirChanged && extracted.dirChanged.length) {
      return { ok: false, why: 'extract_changed_during_walk' };
    }
    const want = expected.filter((e) => e.kind === 'file' || e.kind === 'link');
    const got = extracted.filter((e) => e.kind === 'file' || e.kind === 'link');
    if (got.length !== want.length) return { ok: false, why: `count_mismatch:${got.length}!=${want.length}` };
    const wantDirs = new Set(expected.filter((e) => e.kind === 'dir').map((e) => e.rel));
    const gotDirs = new Set(extracted.filter((e) => e.kind === 'dir').map((e) => e.rel));
    if (wantDirs.size !== gotDirs.size || [...wantDirs].some((d) => !gotDirs.has(d))) {
      return { ok: false, why: 'directory_set_mismatch' };
    }
    const gotBy = new Map(got.map((e) => [e.rel, e]));
    for (const w of want) {
      const g = gotBy.get(w.rel);
      if (!g) return { ok: false, why: `missing_in_archive:${w.rel}` };
      if (g.kind !== w.kind) return { ok: false, why: `kind_mismatch:${w.rel}` };
      if (w.kind === 'link') {
        let a;
        try {
          a = fs.readlinkSync(path.join(stage, w.rel), { encoding: 'buffer' }).toString('hex');
        } catch { return { ok: false, why: `link_unreadable:${w.rel}` }; }
        if (w.linkTarget == null) return { ok: false, why: `original_unreadable:${w.rel}` };
        if (a !== w.linkTarget) return { ok: false, why: `link_target_mismatch:${w.rel}` };
        continue;
      }
      if (g.size !== w.size) return { ok: false, why: `size_mismatch:${w.rel}` };
      if (w.sha256 === null) return { ok: false, why: `original_unreadable:${w.rel}` };
      if (g.sha256 !== w.sha256) return { ok: false, why: `sha256_mismatch:${w.rel}` };
    }
    return { ok: true, sha256: archiveSha };
  } finally {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* stage already gone */ }
  }
}

function listingSignature(entries) {
  return JSON.stringify(entries.map((e) => [
    e.rel,
    e.kind,
    e.size,
    Math.round(e.mtimeMs),
    e.sha256 || '',
    e.kind === 'link' ? (e.linkTarget || '') : '',
  ]));
}

// --- pre-flight ----------------------------------------------------------------------------------

function freeBytes(dir) {
  const seam = process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES;
  if (seam != null && seam !== '') {
    const n = Number(seam);
    if (Number.isFinite(n)) return n;
  }
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
}

function isVolatile(dir) {
  let st;
  try { st = fs.statfsSync(fs.realpathSync(dir)); } catch { return true; }
  return VOLATILE_MAGIC.has(st.type >>> 0);
}

function insideOf(child, parent) {
  const rel = path.relative(parent, child);
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`);
  return !outside && !path.isAbsolute(rel);
}

function nearestExisting(p) {
  let cur = path.resolve(p);
  let lastError = null;
  for (;;) {
    try { fs.statSync(cur); return cur; } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      lastError = e;
    }
    const up = path.dirname(cur);
    if (up === cur) throw lastError;
    cur = up;
  }
}

function realpathForContainment(p) {
  const abs = path.resolve(p);
  const existing = nearestExisting(abs);
  const real = fs.realpathSync(existing);
  const tail = path.relative(existing, abs);
  return tail ? path.join(real, tail) : real;
}

// --- usage ---------------------------------------------------------------------------------------

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    root: null, archiveDir: null, apply: false, backupOnly: false, only: [], limit: null,
    minAgeHours: DEFAULT_MIN_AGE_HOURS, json: false,
  };
  const valued = new Map([['--root', 'root'], ['--archive-dir', 'archiveDir'], ['--limit', 'limit'], ['--min-age-hours', 'minAgeHours']]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') { opts.apply = true; continue; }
    if (a === '--backup-only') { opts.backupOnly = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--help' || a === '-h') throw new UsageError(USAGE);
    if (a === '--only') {
      const v = argv[++i];
      if (v == null || v.startsWith('--')) throw new UsageError(`--only needs a value. ${USAGE}`);
      if (v === '' || v === '.' || v === '..' || v.includes('/')) {
        throw new UsageError(`--only must be a first-level directory name: ${JSON.stringify(v)}. ${USAGE}`);
      }
      opts.only.push(v);
      continue;
    }
    const key = valued.get(a);
    if (key) {
      const v = argv[++i];
      if (v == null || v.startsWith('--')) throw new UsageError(`${a} needs a value. ${USAGE}`);
      opts[key] = v;
      continue;
    }
    throw new UsageError(`unknown argument: ${a}. ${USAGE}`);
  }
  if (!opts.root) throw new UsageError(`--root is required. ${USAGE}`);
  if (!opts.archiveDir) throw new UsageError(`--archive-dir is required. ${USAGE}`);
  if (opts.apply && opts.backupOnly) {
    throw new UsageError(`--backup-only and --apply are mutually exclusive. ${USAGE}`);
  }
  if (opts.limit != null) {
    const n = Number(opts.limit);
    if (!Number.isInteger(n) || n < 0) throw new UsageError(`--limit must be a non-negative integer. ${USAGE}`);
    opts.limit = n;
  }
  if (argv.includes('--min-age-hours')) {
    const n = Number(opts.minAgeHours);
    if (!Number.isFinite(n) || n < MIN_AGE_FLOOR_HOURS) {
      throw new UsageError(`--min-age-hours must be a number >= ${MIN_AGE_FLOOR_HOURS}. ${USAGE}`);
    }
    opts.minAgeHours = n;
  }
  opts.root = path.resolve(opts.root);
  opts.archiveDir = path.resolve(opts.archiveDir);
  return opts;
}

// --- per-directory apply -------------------------------------------------------------------------

function utcStamp(now = new Date()) {
  return `${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

function pickArchivePath(archiveDir, name) {
  const exists = (p) => {
    try { fs.lstatSync(p); return true; } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
      throw e;
    }
  };
  const base = path.join(archiveDir, `${name}.tar.gz`);
  if (!exists(base)) return base;
  const stamp = utcStamp();
  let candidate = path.join(archiveDir, `${name}.${stamp}.tar.gz`);
  let seq = 1;
  while (exists(candidate)) {
    candidate = path.join(archiveDir, `${name}.${stamp}-${seq}.tar.gz`);
    seq += 1;
  }
  return candidate;
}

function chooseIssue(issues) {
  return issues.find((i) => i.reason === 'filename_unrepresentable')
    || issues.find((i) => i.reason === 'unreadable_entry') || issues[0];
}

function publishedIdentity(p) {
  const st = fs.lstatSync(p);
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}

function samePublishedIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function discardPublishedIfOwned(p, id, ctx) {
  let dirSt;
  let fileSt;
  try {
    dirSt = fs.lstatSync(path.dirname(p));
    fileSt = fs.lstatSync(p);
  } catch (e) {
    process.stderr.write(`archive-orphan-worktrees: left ${p} in place: ${e.code || 'ERR'}\n`);
    return false;
  }
  if (!dirSt.isDirectory() || dirSt.dev !== ctx.archiveDir.dev || dirSt.ino !== ctx.archiveDir.ino
      || fileSt.dev !== id.dev || fileSt.ino !== id.ino) {
    process.stderr.write(`archive-orphan-worktrees: left ${p} in place: archive directory or file identity changed\n`);
    return false;
  }
  try { fs.rmSync(p, { force: true }); } catch { /* nothing written */ }
  return true;
}

function archiveDirFailure(ctx) {
  try {
    const real = fs.realpathSync(ctx.archiveDir.real);
    if (real !== ctx.archiveDir.real) return 'archive_dir_changed';
    const st = fs.lstatSync(real);
    if (!st.isDirectory() || st.dev !== ctx.archiveDir.dev || st.ino !== ctx.archiveDir.ino) {
      return 'archive_dir_changed';
    }
    if (insideOf(real, ctx.rootReal)) return 'archive_dir_inside_root';
    return null;
  } catch (e) {
    return `archive_dir_unreadable:${e.code || 'ERR'}`;
  }
}

function applyOne(dir, row, opts, ctx) {
  const out = { ...row, archive: null, archive_sha256: null, excluded: [], result: 'kept', why: null, restore: null, issues: Array.isArray(row.issues) ? row.issues : [] };
  const keep = (why) => { out.result = 'kept'; out.why = why; return out; };
  const discard = (p) => { try { fs.rmSync(p, { force: true }); } catch { /* nothing written */ } };

  // a. no process cwd inside. null means the table could not be read: in use.
  const live = findLivePids(dir, { procRoot: ctx.procRoot });
  if (live === null) return keep('process_table_unknown');
  if (live.length > 0) return keep(`live_process_cwd:${live.join(',')}`);

  // b. non-blocking lock obtainable.
  const lock = probeWorktreeLock(dir);
  if (lock !== 'free') return keep(`lock_${lock}`);

  // c. an initial enumeration issue must not be forgotten just because the fresh walk succeeds.
  if (out.issues.length) {
    const chosen = chooseIssue(out.issues);
    if (chosen.reason === 'filename_unrepresentable') {
      out.result = 'failed';
      out.why = chosen.reason;
      return out;
    }
    return keep(chosen.reason);
  }

  // c2. one walk supplies exclusions, entry issues and freshness. An unreadable or unsupported
  // entry always keeps the directory.
  const exclusions = buildExclusions(dir);
  const excludeRel = new Set(exclusions.keys());
  const packed = walkTree(dir, excludeRel);
  const issues = [...(exclusions.issues || []), ...(packed.issues || [])];
  if (issues.length) {
    out.issues = issues;
    const chosen = chooseIssue(issues);
    if (chosen.reason === 'filename_unrepresentable') {
      out.result = 'failed';
      out.why = chosen.reason;
      return out;
    }
    return keep(chosen.reason);
  }
  if (packed.dirChanged && packed.dirChanged.length) return keep('changed_during_pack');

  // d. old enough, using the last mtime the walk already saw (excluded build dirs absent, no cap),
  // plus the directory's own mtime so a just-touched directory is not archived.
  if (!packed.rootMeta) return keep('unreadable_entry');
  let freshMtime = packed.rootMeta.mtimeMs;
  for (const e of packed) {
    if (e.mtimeMs > freshMtime) freshMtime = e.mtimeMs;
  }
  if (ctx.nowMs - freshMtime < ctx.minAgeMs) {
    return keep(`too_new:${Math.max(1, Math.round((ctx.nowMs - freshMtime) / 60000))}min`);
  }

  // e. pack, excluding rebuildable build output; never overwrite an existing archive.
  let archivePath = pickArchivePath(opts.archiveDir, row.name);
  const staged = `${archivePath}.${process.pid}.${Date.now()}.tmp`;
  discard(staged);
  if (ctx.inj && typeof ctx.inj.beforePack === 'function') ctx.inj.beforePack(dir);
  const pack = packTree(dir, packed, staged);
  if (!pack.ok) { discard(staged); return keep(pack.why); }

  // f. read back and compare, path by path. The verified archive's sha256 is recorded.
  const verified = verifyArchive(staged, dir, packed);
  if (!verified.ok) { discard(staged); return keep(`verify_failed:${verified.why}`); }
  const verifiedSha = verified.sha256;

  // g. publish the verified archive under a fresh path; an existing file is never replaced.
  let published = null;
  for (;;) {
    if (ctx.inj && typeof ctx.inj.beforePublish === 'function') ctx.inj.beforePublish(archivePath);
    try {
      fs.linkSync(staged, archivePath);
      published = archivePath;
      break;
    } catch (e) {
      if (e.code === 'EEXIST') {
        archivePath = pickArchivePath(opts.archiveDir, row.name);
        continue;
      }
      discard(staged);
      return keep(`archive_move_failed:${e.code || 'ERR'}`);
    }
  }
  discard(staged);
  if (ctx.inj && typeof ctx.inj.afterPublish === 'function') ctx.inj.afterPublish(published);

  // The published file's sha256 must equal the digest of the copy that passed read-back.
  let publishedStat;
  try { publishedStat = publishedIdentity(published); } catch (e) {
    discard(published);
    return keep(`archive_meta_unreadable:${e.code || 'ERR'}`);
  }
  let publishedSha;
  try { publishedSha = sha256File(published); } catch (e) {
    discard(published);
    return keep(`archive_unreadable:${e.code || 'ERR'}`);
  }
  let publishedAfterHash;
  try { publishedAfterHash = publishedIdentity(published); } catch (e) {
    discard(published);
    return keep(`archive_meta_unreadable:${e.code || 'ERR'}`);
  }
  if (!samePublishedIdentity(publishedStat, publishedAfterHash)) {
    discardPublishedIfOwned(published, publishedStat, ctx);
    return keep('archive_changed_during_hash');
  }
  if (publishedSha !== verifiedSha) {
    discard(published);
    return keep('published_sha256_mismatch');
  }
  archivePath = published;
  out.archive = archivePath;
  out.archive_sha256 = publishedSha;
  out.files = packed.filter((e) => e.kind === 'file' || e.kind === 'link').length;
  // Bytes from the walk that was already done, not a second pass over the tree.
  out.bytes = packed.reduce((sum, e) => (e.kind === 'dir' ? sum : sum + e.size), 0);
  out.excluded = [...exclusions.entries()].map(([rel, bytes]) => ({ path: rel, bytes }));
  out.restore = restoreCommand(dir, archivePath);

  // h. the pending-delete line must be durable before the delete; a failure unifies on the failed
  // result, keeps the directory and discards the new archive.
  const pending = manifestRow({ ...out, result: 'archived_pending_delete', why: 'pending_delete' });
  try { appendManifestLine(opts.archiveDir, pending); } catch {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    out.result = 'failed';
    out.why = 'manifest_write_failed';
    return out;
  }

  // i. final pass: no process may have entered, the lock must still be free, and the original's
  // listing must still equal the pre-pack listing; any difference discards the new archive and
  // keeps the directory.
  if (ctx.inj && typeof ctx.inj.beforeRecheck === 'function') ctx.inj.beforeRecheck(dir);
  const liveAgain = findLivePids(dir, { procRoot: ctx.procRoot });
  if (liveAgain === null || liveAgain.length > 0) {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return keep('live_process_cwd_before_delete');
  }
  const lockAgain = probeWorktreeLock(dir);
  if (lockAgain !== 'free') {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return keep(`lock_${lockAgain}_before_delete`);
  }
  const recheck = walkTree(dir, excludeRel);
  if (recheck.issues && recheck.issues.length) {
    out.issues = recheck.issues;
    const chosen = chooseIssue(recheck.issues);
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    if (chosen.reason === 'filename_unrepresentable') {
      out.result = 'failed';
      out.why = chosen.reason;
      return out;
    }
    return keep(chosen.reason);
  }
  const exclCheck = excludedTypeChange(dir, exclusions);
  if (exclCheck.issue) {
    out.issues = [...(recheck.issues || []), exclCheck.issue];
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return keep(exclCheck.issue.reason);
  }
  if (exclCheck.changed || (recheck.dirChanged && recheck.dirChanged.length)
      || listingSignature(recheck) !== listingSignature(packed)) {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return keep('changed_during_pack');
  }

  const clearArchive = () => {
    discardPublishedIfOwned(published, publishedStat, ctx);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
  };
  const failBeforeDelete = (why) => {
    clearArchive();
    out.result = 'failed';
    out.why = why;
    return out;
  };

  // Final deletion rechecks: the directory must still be the same orphan, the published archive
  // must still be the verified file, and the archive directory must still be the recorded real
  // directory outside the scan root. Any read error or difference keeps the directory.
  let orphanNow;
  try { orphanNow = classify(dir); } catch (e) {
    orphanNow = { cls: 'unknown', why: `orphan_recheck_error:${e.code || 'ERR'}`, gitdir: null, gitRaw: null };
  }
  if (orphanNow.cls !== 'orphan' || orphanNow.gitdir !== row.gitdir
      || orphanNow.gitRaw !== row.gitRaw) {
    const why = orphanNow.cls !== 'orphan'
      ? `orphan_recheck_failed:${orphanNow.why || orphanNow.cls}`
      : 'orphan_pointer_changed';
    return failBeforeDelete(why);
  }
  let publishedNow;
  try { publishedNow = publishedIdentity(published); } catch (e) {
    return failBeforeDelete(`archive_unreadable_before_delete:${e.code || 'ERR'}`);
  }
  if (!samePublishedIdentity(publishedStat, publishedNow)) {
    return failBeforeDelete('archive_changed_before_delete');
  }
  const archiveDirWhy = archiveDirFailure(ctx);
  if (archiveDirWhy) {
    out.result = 'failed';
    out.why = archiveDirWhy;
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return out;
  }

  // j. immediately after that comparison, with no other work in between, remove exactly this
  // first-level directory. rmSync does not follow a symlink it meets on the way down, so a link
  // out of the tree is untouched.
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    out.result = 'failed';
    out.why = `delete_failed:${e.code || 'ERR'}`;
  }
  if (out.result !== 'failed') {
    out.result = 'archived';
    out.why = 'backed_up_and_removed';
  }

  // k. final result line; a failed write is never swallowed or reported as success.
  try {
    appendManifestLine(opts.archiveDir, manifestRow(out));
  } catch {
    out.result = 'failed';
    out.why = 'manifest_write_failed';
  }
  return out;
}

function backupManifestRow(r) {
  return {
    name: r.name,
    class: r.class,
    repo: r.repo,
    branch: r.branch,
    base_sha: r.base_sha,
    path: r.path,
    mtime: r.mtime,
    files: r.files,
    bytes: r.bytes,
    excluded: r.excluded,
    archive: r.archive,
    archive_sha256: r.archive_sha256,
    restore: r.restore,
    result: r.result,
    why: r.why,
    in_use: r.in_use,
    at: new Date().toISOString(),
    issues: Array.isArray(r.issues) ? r.issues : [],
  };
}

function backupOne(dir, row, opts, ctx) {
  const out = {
    ...row,
    path: dir,
    archive: null,
    archive_sha256: null,
    excluded: [],
    result: 'failed',
    why: null,
    restore: null,
    in_use: null,
    issues: Array.isArray(row.issues) ? row.issues : [],
  };
  const fail = (why) => { out.result = 'failed'; out.why = why; return out; };
  const discard = (p) => { try { fs.rmSync(p, { force: true }); } catch { /* nothing written */ } };

  // Read-only in-use check: recorded, never a skip gate for a backup.
  const live = findLivePids(dir, { procRoot: ctx.procRoot });
  out.in_use = live === null ? null : live.length > 0;

  // An initial enumeration issue must not be forgotten just because the fresh walk succeeds.
  if (out.issues.length) return fail(chooseIssue(out.issues).reason);

  // One walk supplies exclusions, entry issues and digests. An unreadable or unsupported entry
  // still fails the backup, exactly as it keeps the directory under --apply.
  const exclusions = buildExclusions(dir);
  const excludeRel = new Set(exclusions.keys());
  const packed = walkTree(dir, excludeRel);
  const issues = [...(exclusions.issues || []), ...(packed.issues || [])];
  if (issues.length) {
    out.issues = issues;
    return fail(chooseIssue(issues).reason);
  }
  if (packed.dirChanged && packed.dirChanged.length) return fail('changed_during_pack');
  out.files = packed.filter((e) => e.kind === 'file' || e.kind === 'link').length;
  out.bytes = packed.reduce((sum, e) => (e.kind === 'dir' ? sum : sum + e.size), 0);
  out.excluded = [...exclusions.entries()].map(([rel, bytes]) => ({ path: rel, bytes }));

  // Pack, read back path by path with sha256, publish under a fresh name, then confirm the
  // published file's sha256 equals the digest recorded at read-back. Every run makes a fresh
  // archive; an old backup record or archive is never reused.
  let archivePath = pickArchivePath(opts.archiveDir, row.name);
  const staged = `${archivePath}.${process.pid}.${Date.now()}.tmp`;
  discard(staged);
  if (ctx.inj && typeof ctx.inj.beforePack === 'function') ctx.inj.beforePack(dir);
  const pack = packTree(dir, packed, staged);
  if (!pack.ok) { discard(staged); return fail(pack.why); }
  const verified = verifyArchive(staged, dir, packed);
  if (!verified.ok) { discard(staged); return fail(`verify_failed:${verified.why}`); }
  const verifiedSha = verified.sha256;

  let published = null;
  for (;;) {
    if (ctx.inj && typeof ctx.inj.beforePublish === 'function') ctx.inj.beforePublish(archivePath);
    try {
      fs.linkSync(staged, archivePath);
      published = archivePath;
      break;
    } catch (e) {
      if (e.code === 'EEXIST') {
        archivePath = pickArchivePath(opts.archiveDir, row.name);
        continue;
      }
      discard(staged);
      return fail(`archive_move_failed:${e.code || 'ERR'}`);
    }
  }
  discard(staged);
  if (ctx.inj && typeof ctx.inj.afterPublish === 'function') ctx.inj.afterPublish(published);

  let publishedStat;
  try { publishedStat = publishedIdentity(published); } catch (e) {
    discard(published);
    return fail(`archive_meta_unreadable:${e.code || 'ERR'}`);
  }
  let publishedSha;
  try { publishedSha = sha256File(published); } catch (e) {
    discard(published);
    return fail(`archive_unreadable:${e.code || 'ERR'}`);
  }
  let publishedAfterHash;
  try { publishedAfterHash = publishedIdentity(published); } catch (e) {
    discard(published);
    return fail(`archive_meta_unreadable:${e.code || 'ERR'}`);
  }
  if (!samePublishedIdentity(publishedStat, publishedAfterHash)) {
    discardPublishedIfOwned(published, publishedStat, ctx);
    return fail('archive_changed_during_hash');
  }
  if (publishedSha !== verifiedSha) {
    discard(published);
    return fail('published_sha256_mismatch');
  }
  out.archive = published;
  out.archive_sha256 = publishedSha;
  out.restore = restoreCommand(dir, published);

  // Final walk: the original must be unchanged across pack + publish (listing, sizes, mtimes,
  // sha256, hex link targets); any difference discards the new archive and fails.
  if (ctx.inj && typeof ctx.inj.beforeRecheck === 'function') ctx.inj.beforeRecheck(dir);
  const recheck = walkTree(dir, excludeRel);
  if (recheck.issues && recheck.issues.length) {
    out.issues = recheck.issues;
    const chosen = chooseIssue(recheck.issues);
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return fail(chosen.reason);
  }
  const exclCheck = excludedTypeChange(dir, exclusions);
  if (exclCheck.issue) {
    out.issues = [...(recheck.issues || []), exclCheck.issue];
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return fail(exclCheck.issue.reason);
  }
  if (exclCheck.changed || (recheck.dirChanged && recheck.dirChanged.length)
      || listingSignature(recheck) !== listingSignature(packed)) {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return fail('changed_during_pack');
  }

  let publishedNow;
  try { publishedNow = publishedIdentity(published); } catch (e) {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return fail(`archive_unreadable_before_record:${e.code || 'ERR'}`);
  }
  if (!samePublishedIdentity(publishedStat, publishedNow)) {
    discardPublishedIfOwned(published, publishedStat, ctx);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return fail('archive_changed_before_record');
  }

  out.result = 'backed_up';
  out.why = 'backed_up';
  try {
    appendManifestLine(opts.archiveDir, backupManifestRow(out));
  } catch {
    discard(published);
    out.archive = null;
    out.archive_sha256 = null;
    out.restore = null;
    return fail('manifest_write_failed');
  }
  return out;
}

// --- run -----------------------------------------------------------------------------------------

function run(argv, inj = {}) {
  const opts = parseArgs(argv);
  const nowMs = inj.nowMs || Date.now();
  const actionMode = opts.apply || opts.backupOnly;

  let rootSt;
  try { rootSt = fs.lstatSync(opts.root); } catch (e) {
    throw new UsageError(`--root is not readable: ${opts.root} (${e.code || 'ERR'}). ${USAGE}`);
  }
  if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) {
    throw new UsageError(`--root must be a real directory: ${opts.root}. ${USAGE}`);
  }

  let rawRootNames;
  try { rawRootNames = fs.readdirSync(opts.root, { encoding: 'buffer' }); }
  catch (e) { throw new UsageError(`--root is not readable: ${opts.root} (${e.code || 'ERR'}). ${USAGE}`); }
  const allNames = [];
  const unrepresentable = [];
  for (const buf of rawRootNames) {
    const name = decodeEntryName(buf);
    if (name === null) unrepresentable.push(buf);
    else allNames.push(name);
  }
  allNames.sort();
  if (opts.only.length) {
    const aliasedOnly = [...new Set(
      unrepresentable.map((buf) => buf.toString('utf8')).filter((n) => opts.only.includes(n)),
    )];
    if (aliasedOnly.length) {
      throw new UsageError(`--only: name matches an unrepresentable first-level entry under --root: ${JSON.stringify(aliasedOnly)}. ${USAGE}`);
    }
    const missing = [...new Set(opts.only.filter((n) => !allNames.includes(n)))];
    if (missing.length) {
      throw new UsageError(`--only: no such first-level directory under --root: ${missing.join(', ')}. ${USAGE}`);
    }
    const notDirs = [...new Set(opts.only.filter((n) => {
      try {
        const st = fs.lstatSync(path.join(opts.root, n));
        return st.isSymbolicLink() || !st.isDirectory();
      } catch (e) {
        return true;
      }
    }))];
    if (notDirs.length) {
      throw new UsageError(`--only: not a first-level directory under --root: ${notDirs.join(', ')}. ${USAGE}`);
    }
  }
  const selectedNames = opts.only.length
    ? allNames.filter((n) => opts.only.includes(n))
    : allNames;

  let rootReal;
  try { rootReal = fs.realpathSync(opts.root); } catch (e) {
    throw new UsageError(`refused: --root could not be resolved (${e.code || 'ERR'}): ${opts.root}. ${USAGE}`);
  }
  let archiveExisting;
  let archiveReal;
  try {
    archiveExisting = nearestExisting(opts.archiveDir);
    archiveReal = realpathForContainment(opts.archiveDir);
  } catch (e) {
    throw new UsageError(`refused: --archive-dir could not be resolved (${e.code || 'ERR'}): ${opts.archiveDir}. ${USAGE}`);
  }
  if (insideOf(archiveReal, rootReal)) {
    throw new UsageError(`--archive-dir must not be inside --root (${opts.archiveDir}). ${USAGE}`);
  }
  if (insideOf(rootReal, archiveReal)) {
    throw new UsageError(`--root must not be inside --archive-dir (${opts.root}). ${USAGE}`);
  }
  if (isVolatile(archiveExisting)) {
    throw new UsageError(`--archive-dir is on tmpfs or ramfs (${opts.archiveDir}); an archive there is not a backup. ${USAGE}`);
  }

  const rows = [];
  for (const name of selectedNames) {
    const dir = path.join(opts.root, name);
    try {
      const c = classify(dir);
      const marker = readMarker(dir);
      const excl = buildExclusions(dir);
      const excludeRel = new Set(excl.keys());
      // One walk, hashed once: pendingBytes would otherwise re-walk and re-hash the whole tree.
      const entries = walkTree(dir, excludeRel);
      const issues = [...(marker.issues || []), ...(excl.issues || []), ...(entries.issues || [])];
      let bytes = 0;
      for (const e of entries) if (e.kind !== 'dir') bytes += e.size;
      const issueReason = issues.length ? chooseIssue(issues).reason : null;
      const mtimeMs = entries.rootMeta ? entries.rootMeta.mtimeMs : null;
      const row = {
        name,
        class: c.cls,
        repo: repoFromGitdir(c.gitdir),
        branch: marker.kv.branch || null,
        base_sha: marker.kv.base_sha || null,
        files: entries.filter((e) => e.kind === 'file' || e.kind === 'link').length,
        bytes,
        mtime: mtimeMs == null ? null : new Date(mtimeMs).toISOString(),
        result: actionMode && c.readError ? 'failed' : (c.cls === 'orphan' ? 'listed' : 'untouched'),
        why: issueReason || c.why,
        gitdir: c.gitdir || null,
        issues,
      };
      Object.defineProperty(row, 'gitRaw', { value: c.gitRaw, enumerable: false });
      rows.push(row);
    } catch (e) {
      rows.push({
        name,
        class: 'unknown',
        repo: null,
        branch: null,
        base_sha: null,
        files: 0,
        bytes: 0,
        mtime: null,
        result: 'failed',
        why: `error:${e && e.code ? e.code : 'ERR'}`,
        gitdir: null,
        issues: [],
      });
    }
  }
  for (const buf of unrepresentable) {
    const display = buf.toString('utf8');
    const issue = { rel: display, path: display, reason: 'filename_unrepresentable', detail: `name:${buf.toString('hex')}` };
    rows.push({
      name: display,
      class: 'unknown',
      repo: null,
      branch: null,
      base_sha: null,
      files: 0,
      bytes: 0,
      mtime: null,
      result: 'failed',
      why: 'filename_unrepresentable',
      gitdir: null,
      issues: [issue],
    });
  }

  if (!opts.apply && !opts.backupOnly) return { rows, manifest: null };

  const pending = rows.filter((r) => r.class === 'orphan');
  const selected = opts.limit == null ? pending : pending.slice(0, opts.limit);
  const deferred = opts.limit == null ? [] : pending.slice(opts.limit);
  for (const r of deferred) { r.result = 'kept'; r.why = 'over_limit'; }

  // Free space must cover every pending orphan's bytes plus headroom, before anything is written.
  const needBytes = selected.reduce((sum, r) => sum + (r.bytes || 0), 0);
  const need = Math.ceil(needBytes * SPACE_HEADROOM);
  try { fs.mkdirSync(opts.archiveDir, { recursive: true }); } catch { /* refused below if unwritable */ }
  let archiveDirReal;
  let archiveDirStat;
  try {
    archiveDirReal = fs.realpathSync(opts.archiveDir);
    archiveDirStat = fs.lstatSync(archiveDirReal);
  } catch (e) {
    throw new UsageError(`refused: --archive-dir could not be resolved after creation (${e.code || 'ERR'}): ${opts.archiveDir}. ${USAGE}`);
  }
  if (!archiveDirStat.isDirectory()) {
    throw new UsageError(`refused: --archive-dir is not a directory: ${opts.archiveDir}. ${USAGE}`);
  }
  opts.archiveDir = archiveDirReal;
  let free = 0;
  try { free = freeBytes(opts.archiveDir); } catch { free = 0; }
  if (selected.length && free < need) {
    throw new UsageError(`refused: --archive-dir has ${free} bytes free, the pending backup needs ${need} `
      + `(${needBytes} bytes plus 20%). ${USAGE}`);
  }

  const ctx = {
    nowMs,
    minAgeMs: opts.minAgeHours * 3600000,
    procRoot: inj.procRoot,
    inj,
    rootReal,
    archiveDir: { real: archiveDirReal, dev: archiveDirStat.dev, ino: archiveDirStat.ino },
  };
  const processed = [];
  const prevStageParent = verifyStageParent;
  verifyStageParent = opts.archiveDir;
  try {
    for (const row of selected) {
      // One directory's failure must not stop the next one.
      try {
        const done = opts.backupOnly
          ? backupOne(path.join(opts.root, row.name), row, opts, ctx)
          : applyOne(path.join(opts.root, row.name), row, opts, ctx);
        rows.splice(rows.indexOf(row), 1, done);
        processed.push(done);
      } catch (e) {
        const failed = { ...row, archive: null, archive_sha256: null, excluded: [], result: 'failed', why: `error:${e && e.code ? e.code : 'ERR'}`, restore: null };
        rows.splice(rows.indexOf(row), 1, failed);
        processed.push(failed);
      }
    }
  } finally {
    verifyStageParent = prevStageParent;
  }

  return { rows, manifest: processed.length ? path.join(opts.archiveDir, MANIFEST) : null };
}

function mtimeOf(dir) {
  return fs.lstatSync(dir).mtimeMs;
}

function manifestRow(r) {
  return {
    name: r.name,
    class: r.class,
    repo: r.repo,
    branch: r.branch,
    base_sha: r.base_sha,
    archive: r.archive,
    archive_sha256: r.archive_sha256,
    files: r.files,
    excluded: r.excluded,
    result: r.result,
    why: r.why,
    at: new Date().toISOString(),
    restore: r.restore,
    issues: Array.isArray(r.issues) ? r.issues : [],
  };
}

// --- output --------------------------------------------------------------------------------------

function human(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
  const u = ['B', 'K', 'M', 'G', 'T'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i ? 1 : 0)}${u[i]}`;
}

function table(rows) {
  return rows.map((r) => [
    r.name,
    r.class,
    r.repo || '-',
    r.branch || '-',
    r.base_sha || '-',
    String(r.files),
    human(r.bytes),
    r.mtime,
    r.why || '',
  ].join('\t')).join('\n');
}

function main() {
  let res;
  try {
    res = run(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`${e.message}\n`); process.exit(2); }
    throw e;
  }
  const kept = res.rows.filter((r) => r.result === 'kept').length;
  const failed = res.rows.filter((r) => r.result === 'failed').length;
  const archived = res.rows.filter((r) => r.result === 'archived').length;
  const backedUp = res.rows.filter((r) => r.result === 'backed_up').length;
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(res.rows, null, 2)}\n`);
  else {
    if (res.rows.length) process.stdout.write(`${table(res.rows)}\n`);
    if (process.argv.includes('--backup-only')) {
      process.stderr.write(`archive-orphan-worktrees: ${res.rows.length} listed, ${backedUp} backed up, `
        + `${failed} failed${res.manifest ? `; manifest ${res.manifest}` : ''}\n`);
    } else {
      process.stderr.write(`archive-orphan-worktrees: ${res.rows.length} listed, ${archived} archived, `
        + `${kept} kept, ${failed} failed${res.manifest ? `; manifest ${res.manifest}` : ''}\n`);
    }
  }
  process.exitCode = kept || failed ? 1 : 0;
}

module.exports = { run, parseArgs, classify, USAGE, buildExclusions, walkTree };
if (require.main === module) main();