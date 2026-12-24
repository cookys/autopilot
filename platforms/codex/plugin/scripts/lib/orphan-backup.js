'use strict';

/**
 * orphan-backup.js — pack a directory into a verified, restorable tar.gz backup. Library only;
 * it never deletes anything.
 *
 * This is the backup-and-read-back half of the former one-shot archive CLI, moved here
 * unchanged so `repo-residue-sweep.js preserve --root` (and any other caller) can reuse it. The
 * flow for `backupDir(dir, archiveDir)` is, in order:
 *
 *   1. build exclusions (only rebuildable build output is left out) and walk the tree once,
 *      hashing every file (walkTree);
 *   2. pack from that explicit entry list (packTree — tar can neither add nor drop anything);
 *   3. read the archive back and compare it with the original walk, path by path: size, sha256,
 *      link targets as raw bytes, and the file/link/dir counts (verifyArchive);
 *   4. publish the verified archive under a fresh name that never overwrites an existing file
 *      (pickArchivePath + a link-based publish race retry);
 *   5. re-hash the published file and require the digest to equal the verified one;
 *   6. re-walk the original and require the listing (paths, sizes, mtimes, digests, hex link
 *      targets, per-item ino/mtime/ctime) to be unchanged, and the published file's identity
 *      (dev/ino/size/mtimes) to be unchanged since step 5.
 *
 * On any failure the directory is left exactly as it was, the reason is thrown as an Error with a
 * `why` property, and no usable record is produced: every staged or published artifact of the
 * failed attempt is removed first. On success it returns
 * `{ archive, sha256, files, bytes, restore }` — the archive path, its sha256, the file/link
 * count, the byte total, and a shell restore command.
 *
 * The walk is filesystem-only and never follows symlinks; a filename whose bytes do not
 * round-trip through UTF-8 fails the backup instead of collapsing onto a replacement-character
 * twin. Excluded build trees are never walked for content beyond their byte size, and an
 * unreadable excluded tree fails the backup rather than reporting zero bytes.
 *
 * Node >= 20.10, built-ins only (plus tar, which the repo already shells out to).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { loadDeclaration } = require('./build-artifacts.js');
const { SKIP_DIRS } = require('./worktree-activity.js');

// Build directories that are always rebuildable: the repo's own definition (worktree-activity
// SKIP_DIRS, minus `.git` because the pointer file is needed to restore) plus this repo's own
// local target output. `.scratch` holds work content and is never excluded either.
const BUILD_NAMES = new Set([...[...SKIP_DIRS].filter((n) => n !== '.git'), '.target-local']);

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

// --- publish helpers -----------------------------------------------------------------------------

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
    process.stderr.write(`orphan-backup: left ${p} in place: ${e.code || 'ERR'}\n`);
    return false;
  }
  if (!dirSt.isDirectory() || dirSt.dev !== ctx.archiveDir.dev || dirSt.ino !== ctx.archiveDir.ino
      || fileSt.dev !== id.dev || fileSt.ino !== id.ino) {
    process.stderr.write(`orphan-backup: left ${p} in place: archive directory or file identity changed\n`);
    return false;
  }
  try { fs.rmSync(p, { force: true }); } catch { /* nothing written */ }
  return true;
}

// --- backupDir -----------------------------------------------------------------------------------

// residued2-1224: what the backup does NOT contain. For every excluded top-level
// entry, one summary row {path, files, bytes}: the entry is deleted together with
// the tree and leaves no trace in the archive, so the delete report names it.
function excludedSummary(dir, excludeRel) {
  const rows = [];
  for (const rel of [...excludeRel].sort()) {
    let files = 0;
    let bytes = 0;
    const walk = (p) => {
      let names;
      try { names = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
      for (const ent of names) {
        const st = fs.lstatSync(path.join(p, ent.name), { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isSymbolicLink() || st.isFile()) { files += 1; bytes += st.size; continue; }
        if (st.isDirectory()) walk(path.join(p, ent.name));
      }
    };
    walk(path.join(dir, rel));
    rows.push({ path: rel, files, bytes });
  }
  return rows;
}

/**
 * Back up `dir` into `archiveDir` without touching `dir`: pack, read back path by path, publish
 * under a fresh name, and confirm the published file's sha256 equals the digest recorded at
 * read-back, then re-walk the original and require it unchanged. Resolves to
 * `{ archive, sha256, files, bytes, restore }`; on any failure throws an Error whose `why` names
 * the reason, after discarding every artifact of the failed attempt — the directory is kept and
 * no usable record is produced. `opts` may carry the test seams `beforePack`, `beforePublish`,
 * `afterPublish` and `beforeRecheck` (either directly or under an `inj` object).
 */
function backupDir(dir, archiveDir, opts = {}) {
  const inj = opts.inj || opts;
  const fail = (why) => {
    const err = new Error(`orphan-backup: ${why}`);
    err.why = why;
    throw err;
  };
  const discard = (p) => { try { fs.rmSync(p, { force: true }); } catch { /* nothing written */ } };

  const archiveDirAbs = path.resolve(archiveDir);
  fs.mkdirSync(archiveDirAbs, { recursive: true });
  const archiveDirReal = fs.realpathSync(archiveDirAbs);
  const archiveDirStat = fs.lstatSync(archiveDirReal);
  if (!archiveDirStat.isDirectory()) fail('archive_dir_not_a_directory');
  const name = path.basename(path.resolve(dir));

  // One walk supplies exclusions, entry issues and digests. An unreadable or unsupported entry
  // fails the backup.
  const exclusions = buildExclusions(dir);
  const excludeRel = new Set(exclusions.keys());
  const packed = walkTree(dir, excludeRel);
  const issues = [...(exclusions.issues || []), ...(packed.issues || [])];
  if (issues.length) fail(chooseIssue(issues).reason);
  if (packed.dirChanged && packed.dirChanged.length) fail('changed_during_pack');
  const files = packed.filter((e) => e.kind === 'file' || e.kind === 'link').length;
  const bytes = packed.reduce((sum, e) => (e.kind === 'dir' ? sum : sum + e.size), 0);

  // Pack, read back path by path with sha256, publish under a fresh name, then confirm the
  // published file's sha256 equals the digest recorded at read-back. Every run makes a fresh
  // archive; an old backup record or archive is never reused.
  let archivePath = pickArchivePath(archiveDirReal, name);
  const staged = `${archivePath}.${process.pid}.${Date.now()}.tmp`;
  discard(staged);
  if (inj && typeof inj.beforePack === 'function') inj.beforePack(dir);
  const pack = packTree(dir, packed, staged);
  if (!pack.ok) { discard(staged); return fail(pack.why); }
  const verified = verifyArchive(staged, dir, packed);
  if (!verified.ok) { discard(staged); return fail(`verify_failed:${verified.why}`); }
  const verifiedSha = verified.sha256;

  let published = null;
  for (;;) {
    if (inj && typeof inj.beforePublish === 'function') inj.beforePublish(archivePath);
    try {
      fs.linkSync(staged, archivePath);
      published = archivePath;
      break;
    } catch (e) {
      if (e.code === 'EEXIST') {
        archivePath = pickArchivePath(archiveDirReal, name);
        continue;
      }
      discard(staged);
      return fail(`archive_move_failed:${e.code || 'ERR'}`);
    }
  }
  discard(staged);
  if (inj && typeof inj.afterPublish === 'function') inj.afterPublish(published);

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
    discardPublishedIfOwned(published, publishedStat, { archiveDir: { dev: archiveDirStat.dev, ino: archiveDirStat.ino } });
    return fail('archive_changed_during_hash');
  }
  if (publishedSha !== verifiedSha) {
    discard(published);
    return fail('published_sha256_mismatch');
  }

  // Final walk: the original must be unchanged across pack + publish (listing, sizes, mtimes,
  // sha256, hex link targets); any difference discards the new archive and fails.
  if (inj && typeof inj.beforeRecheck === 'function') inj.beforeRecheck(dir);
  const recheck = walkTree(dir, excludeRel);
  if (recheck.issues && recheck.issues.length) {
    const chosen = chooseIssue(recheck.issues);
    discard(published);
    return fail(chosen.reason);
  }
  const exclCheck = excludedTypeChange(dir, exclusions);
  if (exclCheck.issue) {
    discard(published);
    return fail(exclCheck.issue.reason);
  }
  if (exclCheck.changed || (recheck.dirChanged && recheck.dirChanged.length)
      || listingSignature(recheck) !== listingSignature(packed)) {
    discard(published);
    return fail('changed_during_pack');
  }

  let publishedNow;
  try { publishedNow = publishedIdentity(published); } catch (e) {
    discard(published);
    return fail(`archive_unreadable_before_record:${e.code || 'ERR'}`);
  }
  if (!samePublishedIdentity(publishedStat, publishedNow)) {
    discardPublishedIfOwned(published, publishedStat, { archiveDir: { dev: archiveDirStat.dev, ino: archiveDirStat.ino } });
    return fail('archive_changed_before_record');
  }

  return {
    archive: published,
    sha256: publishedSha,
    files,
    bytes,
    excluded: excludedSummary(dir, excludeRel),
    restore: restoreCommand(dir, published),
  };
}

module.exports = {
  backupDir,
  walkTree,
  buildExclusions,
  packTree,
  sha256File,
  restoreCommand,
  verifyArchive,
  pickArchivePath,
  listingSignature,
};
