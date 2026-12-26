#!/usr/bin/env node
// worktree-collapse.js — fold an idle linked worktree onto skip-worktree bits and
// unfold it again, WITHOUT sparse-checkout (Fleet-Task 01MAEFWF7YH3SYDDV7XKWK91DG).
//
// collapse: for every tracked file set the skip-worktree bit, delete the files whose
// content matches HEAD, prune the emptied directories. expand: clear the bits and
// restore the missing files from the index. The only record is
// <gitdir>/ap-collapse.json — no git config key, no extensions.worktreeConfig, no
// sparse-checkout file is ever written. Ignored and untracked files are never touched.
//
// Library: module.exports = { collapse, expand, inspect } — all synchronous, never
// throwing; any failure comes back as { ok: false, reason }. CLI:
//   node worktree-collapse.js collapse <wt> [--keep-file <path>] [--save-dirty]
//   node worktree-collapse.js expand <wt>
//   node worktree-collapse.js inspect <wt>
// One JSON line on stdout; exit 0 iff ok.
//
// --save-dirty folds a DIRTY tree: the uncommitted state is saved to
// <gitdir>/ap-collapse-dirty/ (tracked.patch = git diff --binary HEAD,
// staged.patch = git diff --binary --cached HEAD, untracked.json = per-untracked-file
// path (base64 raw bytes), size, sha256, symlink targets), read back and round-trip
// verified (apply each patch onto HEAD in a throwaway GIT_INDEX_FILE and compare trees;
// re-hash every untracked file), then only tracked files whose content equals HEAD are
// folded. Modified, staged, deleted, untracked and ignored paths keep their files on
// disk and never get a skip-worktree bit; git status must be byte-identical after the
// fold or the fold is undone (verify_failed). Any save/verify failure stops everything
// with reason dirty_save_failed and the tree is untouched. expand restores the folded
// files and keeps ap-collapse-dirty/ — deleted-in-worktree tracked paths are part of the
// saved state (marker dirty:true) and are not resurrected.
//
// Fold-safety round: the `collapsing` marker carries dirty:true from its first write, so
// an interrupted --save-dirty fold expands without resurrecting deliberately deleted
// paths. Paths git reports missing from the worktree (an intent-to-add entry whose file
// was deleted) never enter the fold list — expand would materialize a file the user
// deleted, empty for an ITA entry. Before any file is touched, the whole tree is refused
// (nothing deleted, no skip-worktree bit) when a checkout might rewrite bytes: platform
// not Linux; core.autocrlf other than unset/false/input; core.eol other than unset/lf
// (an empty value counts); any config file from `git config --show-origin --includes -z
// --list` whose path as written or after realpath lives inside this worktree (the git
// dir excluded); a config key named
// filter.unset.*, filter.unspecified.*, or filter.set.*; one `check-attr -z` over every
// candidate for filter, ident, working-tree-encoding, eol, and text where filter, ident,
// or encoding is not unspecified, eol is not unspecified or lf, text is outside
// set/unset/auto/unspecified, the row count does not match, or the query fails; or any
// candidate name is not valid UTF-8. Per file, the only remaining check is the bytes:
// open (O_RDONLY|O_NONBLOCK|O_NOFOLLOW), fstat, read to EOF, and hash `blob <len>\0` plus the bytes in the repo's object
// format (a symlink: the raw readlink target). The id must equal the index sha, the
// bytes read must equal the fstat size, and a second lstat just before the fold must
// still show the same device, inode, size, mtime, and ctime (nanoseconds), with the
// symlink target read again. A mismatch keeps that one file. Filenames are never handed
// to git. Folding more than 10000 paths reports the verification time as hash_ms.
'use strict';
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MARKER_NAME = 'ap-collapse.json';
const DIRTY_DIR_NAME = 'ap-collapse-dirty';
// The reaper's declaration file (scripts/reap-build-artifacts.js reads it from the worktree
// root) always survives collapse: bits are never set on it and the file is never deleted,
// or the reaper would go blind on the collapsed tree.
const KEEP_DECLARATION = '.autopilot/build-artifacts.json';
const LOCK_WAIT_DEFAULT_MS = 15000;
const LOCK_STALE_MS = 120000;
const GIT_TIMEOUT_MS = 60000;
const MAX_BUFFER = 256 * 1024 * 1024;
const STRIPPED_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];
// The fixed cleanliness verdict: empty output AND exit 0. The two marker files are
// untracked and excluded so they never count as dirt.
const CLEAN_ARGS = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none',
  '--', '.', ':(exclude).autopilot-worktree', ':(exclude).autopilot-worktree.lock'];

function baseEnv() {
  const env = { ...process.env };
  for (const k of STRIPPED_ENV) delete env[k];
  return env;
}

function git(wt, args, input) {
  try {
    return spawnSync('git', ['-C', wt, ...args], {
      env: baseEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      input: input || '',
    });
  } catch (e) {
    return null;
  }
}

function ok(r) { return !!r && r.status === 0; }

function readMarker(gitDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(gitDir, MARKER_NAME), 'utf8'));
  } catch (e) {
    return null;
  }
}

function writeMarker(gitDir, obj) {
  const tmp = path.join(gitDir, MARKER_NAME + '.tmp.' + process.pid);
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, path.join(gitDir, MARKER_NAME));
}

// Resolve <wt> into { gitDir, commonDir, wtReal }; ok:false => not a usable worktree.
function resolveWt(wt) {
  if (!wt) return { ok: false, reason: 'not_a_worktree' };
  const inside = git(wt, ['rev-parse', '--is-inside-work-tree']);
  if (!ok(inside) || inside.stdout.toString().trim() !== 'true') {
    return { ok: false, reason: 'not_a_worktree' };
  }
  const d = git(wt, ['rev-parse', '--path-format=absolute', '--absolute-git-dir']);
  if (!ok(d)) return { ok: false, reason: 'not_a_worktree' };
  const gitDir = d.stdout.toString().trim();
  const c = git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!ok(c)) return { ok: false, reason: 'not_a_worktree' };
  let commonDir = c.stdout.toString().trim();
  if (!path.isAbsolute(commonDir)) commonDir = path.resolve(wt, commonDir);
  let wtReal;
  try { wtReal = fs.realpathSync(wt); } catch (e) { return { ok: false, reason: 'not_a_worktree' }; }
  return { ok: true, gitDir, commonDir, wtReal };
}

// Paths whose index entry carries the skip-worktree bit (git ls-files -v tags them `S `, or
// `s ` when the assume-unchanged bit is set on top — same tags safe-delete.js looks for).
function skipWorktreePaths(wt) {
  const r = git(wt, ['ls-files', '-v', '-z']);
  if (!ok(r)) return null;
  const out = [];
  for (const entry of r.stdout.toString().split('\0')) {
    if (entry.length > 2 && (entry.startsWith('S ') || entry.startsWith('s '))) out.push(entry.slice(2));
  }
  return out;
}

// Tracked paths carrying a HIDDEN index flag: assume-unchanged (any lowercase tag) or
// skip-worktree ('S'/'s') — the same classification as safe-delete.js indexFlagsDirty.
// git status cannot see changes to such paths, so the collapse cleanliness verdict is
// blind to them and folding would silently bury real content behind the bit.
function hiddenFlaggedPaths(wt) {
  const r = git(wt, ['ls-files', '-v', '-z']);
  if (!ok(r)) return null;
  const out = [];
  for (const entry of r.stdout.toString().split('\0')) {
    if (entry.length < 3 || entry[1] !== ' ') continue;
    const tag = entry[0];
    if (!/^[a-z]$/.test(tag) && tag !== 'S') continue;
    out.push(entry.slice(2));
  }
  return out;
}

function isClean(wt) {
  const r = git(wt, CLEAN_ARGS);
  return ok(r) && r.stdout.length === 0;
}

function gitEnv(wt, args, input, extraEnv) {
  try {
    return spawnSync('git', ['-C', wt, ...args], {
      env: { ...baseEnv(), ...extraEnv },
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      input: input || '',
    });
  } catch (e) {
    return null;
  }
}

// Split a NUL-separated git -z stdout buffer into raw byte entries: untracked path
// bytes must survive exactly (newline and non-UTF-8 names included), and Buffer
// paths address them on disk without a UTF-8 round trip.
function splitNul(buf) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      if (i > start) parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) parts.push(buf.subarray(start));
  return parts;
}

// One record per untracked file: path as base64 of the raw bytes, then size+sha256,
// or the link target for symlinks. Nothing here follows directories — git lists files.
function untrackedRecords(wtReal, zBuf) {
  const files = [];
  for (const nameBuf of splitNul(zBuf)) {
    const abs = Buffer.concat([Buffer.from(wtReal + path.sep), nameBuf]);
    let st;
    try { st = fs.lstatSync(abs); } catch (e) {
      return { ok: false, why: 'untracked_stat' };
    }
    if (st.isSymbolicLink()) {
      let link;
      try { link = fs.readlinkSync(abs); } catch (e) {
        return { ok: false, why: 'untracked_readlink' };
      }
      files.push({ p: nameBuf.toString('base64'), link });
    } else if (st.isFile()) {
      let hash;
      try {
        hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      } catch (e) {
        return { ok: false, why: 'untracked_hash' };
      }
      files.push({ p: nameBuf.toString('base64'), size: st.size, sha256: hash });
    } else {
      return { ok: false, why: 'untracked_kind' };
    }
  }
  return { ok: true, files };
}

// Re-enumerate and compare against the saved records: the round trip proves every
// untracked path, size, hash and link target survived the JSON write/read exactly.
function untrackedMatches(wtReal, zBuf, saved) {
  const now = untrackedRecords(wtReal, zBuf);
  if (!now.ok) return now;
  if (now.files.length !== saved.files.length) return { ok: false, why: 'untracked_set' };
  const byPath = new Map(saved.files.map((f) => [f.p, f]));
  for (const f of now.files) {
    const was = byPath.get(f.p);
    if (!was) return { ok: false, why: 'untracked_set' };
    if (f.link !== undefined || was.link !== undefined) {
      if (f.link !== was.link) return { ok: false, why: 'untracked_link' };
      continue;
    }
    if (f.size !== was.size || f.sha256 !== was.sha256) return { ok: false, why: 'untracked_hash' };
  }
  return { ok: true };
}

function writeAtomic(dir, name, data) {
  const tmp = path.join(dir, '.' + name + '.tmp.' + process.pid);
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, name));
}

// Save the uncommitted state of a dirty tree into <gitdir>/ap-collapse-dirty/ and prove
// it read-back-able BEFORE anything is folded. Every file is written to a temp name and
// renamed (0600, dir 0700); the round-trip verification reads the SAVED bytes back:
//   tracked.patch  applied to HEAD in a throwaway index must rebuild the tree the
//                  worktree's tracked content hashes to;
//   staged.patch   applied to HEAD must rebuild the current index tree;
//   untracked.json re-parsed must match a fresh enumeration item for item.
// Any miss => { ok:false } and the caller refuses the whole fold (reason
// dirty_save_failed); the worktree is never touched by the save.
function saveDirtyState(wt, res, onStage) {
  const dir = path.join(res.gitDir, DIRTY_DIR_NAME);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) { /* exists */ }
  try { fs.chmodSync(dir, 0o700); } catch (e) { /* best effort */ }
  const tracked = git(wt, ['diff', '--binary', 'HEAD']);
  const staged = git(wt, ['diff', '--binary', '--cached', 'HEAD']);
  const trackedNames = git(wt, ['diff', '--name-only', '-z', 'HEAD']);
  const stagedNames = git(wt, ['diff', '--cached', '--name-only', '-z', 'HEAD']);
  const others = git(wt, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!ok(tracked) || !ok(staged) || !ok(trackedNames) || !ok(stagedNames) || !ok(others)) {
    return { ok: false, why: 'diff_failed' };
  }
  const recs = untrackedRecords(res.wtReal, others.stdout);
  if (!recs.ok) return { ok: false, why: recs.why };
  const nameSet = new Set([
    ...splitNul(trackedNames.stdout).map((b) => b.toString()),
    ...splitNul(stagedNames.stdout).map((b) => b.toString()),
  ]);
  try {
    writeAtomic(dir, 'tracked.patch', tracked.stdout);
    writeAtomic(dir, 'staged.patch', staged.stdout);
    writeAtomic(dir, 'untracked.json', Buffer.from(JSON.stringify({ schema: 1, files: recs.files })));
  } catch (e) {
    return { ok: false, why: 'write_failed' };
  }
  // Test seam: the saved-but-not-yet-verified state — where a test corrupts a patch file
  // to prove the read-back really gates the fold.
  if (typeof onStage === 'function') onStage('after_dirty_save');
  // --- read back and verify ---
  let savedTracked;
  let savedStaged;
  let savedUntracked;
  try {
    savedTracked = fs.readFileSync(path.join(dir, 'tracked.patch'));
    savedStaged = fs.readFileSync(path.join(dir, 'staged.patch'));
    savedUntracked = JSON.parse(fs.readFileSync(path.join(dir, 'untracked.json'), 'utf8'));
  } catch (e) {
    return { ok: false, why: 'readback_failed' };
  }
  if (!savedUntracked || savedUntracked.schema !== 1 || !Array.isArray(savedUntracked.files)) {
    return { ok: false, why: 'untracked_json' };
  }
  const idxTree = git(wt, ['write-tree']);
  if (!ok(idxTree)) return { ok: false, why: 'tree_failed' };
  const tmpA = path.join(res.gitDir, '.ap-collapse-verify-a.' + process.pid);
  const tmpB = path.join(res.gitDir, '.ap-collapse-verify-b.' + process.pid);
  const envA = { GIT_INDEX_FILE: tmpA };
  const envB = { GIT_INDEX_FILE: tmpB };
  try {
    if (!ok(gitEnv(wt, ['read-tree', 'HEAD'], '', envA))) return { ok: false, why: 'verify_failed' };
    if (!ok(gitEnv(wt, ['apply', '--cached', '--binary', '--allow-empty', '--whitespace=nowarn'], savedTracked, envA))) {
      return { ok: false, why: 'tracked_apply_failed' };
    }
    const treeA = gitEnv(wt, ['write-tree'], '', envA);
    if (!ok(treeA)) return { ok: false, why: 'tree_failed' };
    if (!ok(gitEnv(wt, ['read-tree', 'HEAD'], '', envB))) return { ok: false, why: 'verify_failed' };
    const feed = [...splitNul(trackedNames.stdout)].map((b) => b.toString() + '\0').join('');
    if (feed && !ok(gitEnv(wt, ['update-index', '--add', '--remove', '-z', '--stdin'], feed, envB))) {
      return { ok: false, why: 'worktree_hash_failed' };
    }
    const treeW = gitEnv(wt, ['write-tree'], '', envB);
    if (!ok(treeW)) return { ok: false, why: 'tree_failed' };
    if (treeA.stdout.toString() !== treeW.stdout.toString()) {
      return { ok: false, why: 'tracked_tree_mismatch' };
    }
    if (!ok(gitEnv(wt, ['read-tree', 'HEAD'], '', envA))) return { ok: false, why: 'verify_failed' };
    if (!ok(gitEnv(wt, ['apply', '--cached', '--binary', '--allow-empty', '--whitespace=nowarn'], savedStaged, envA))) {
      return { ok: false, why: 'staged_apply_failed' };
    }
    const treeS = gitEnv(wt, ['write-tree'], '', envA);
    if (!ok(treeS)) return { ok: false, why: 'tree_failed' };
    if (treeS.stdout.toString() !== idxTree.stdout.toString()) {
      return { ok: false, why: 'staged_tree_mismatch' };
    }
    const othersNow = git(wt, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (!ok(othersNow)) return { ok: false, why: 'untracked_failed' };
    const untrackedMatch = untrackedMatches(res.wtReal, othersNow.stdout, savedUntracked);
    if (!untrackedMatch.ok) return { ok: false, why: untrackedMatch.why };
  } finally {
    for (const t of [tmpA, tmpB]) {
      try { fs.unlinkSync(t); } catch (e) { /* not created yet */ }
    }
  }
  return { ok: true, dir, nameSet };
}

// HEAD:<keepFile> only — the worktree copy may be stale or planted; HEAD is the truth.
// Lines: trim; blank and # skipped; trailing / = directory prefix; else exact path.
function readKeepList(wt, keepFile) {
  if (!keepFile) return { ok: true, files: [], dirs: [] };
  if (!ok(git(wt, ['cat-file', '-e', 'HEAD:' + keepFile]))) return { ok: true, files: [], dirs: [] };
  const s = git(wt, ['show', 'HEAD:' + keepFile]);
  if (!ok(s)) return { ok: false, reason: 'keep_list_unreadable' };
  const files = [], dirs = [];
  for (const raw of s.stdout.toString().split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.endsWith('/')) dirs.push(line.slice(0, -1));
    else files.push(line);
  }
  return { ok: true, files, dirs };
}

function kept(p, keep) {
  if (keep.files.includes(p)) return true;
  for (const d of keep.dirs) {
    if (p === d || p.startsWith(d + '/')) return true;
  }
  return false;
}

// "blob <len>\0" + bytes, in the repo object format.
function hashBlobBytes(fmt, buf) {
  return crypto.createHash(fmt).update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function statId(st) {
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

function sameStat(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Open, fstat, then read through EOF. The hash counts only when the byte count equals
// the fstat size; a short or long read keeps the file (the caller sees keep:true).
function hashWorktreeFile(fmt, abs) {
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { keep: true };
    const hash = crypto.createHash(fmt);
    hash.update(`blob ${st.size}\0`);
    const buf = Buffer.alloc(1024 * 1024);
    const cap = st.size;
    let got = 0n;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const nB = BigInt(n);
      if (got < cap) {
        const room = cap - got;
        const take = nB > room ? Number(room) : n;
        hash.update(buf.subarray(0, take));
      }
      got += nB;
    }
    if (got !== cap) return { keep: true, ident: statId(st) };
    return { sha: hash.digest('hex'), ident: statId(st) };
  } catch (e) {
    return { keep: true, enoent: !!(e && e.code === 'ENOENT') };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) { /* already closed */ }
    }
  }
}

// NUL-split that keeps empty fields (an empty attribute value must not shift the triples).
// A trailing NUL does not add a final empty part.
function splitNulKeep(buf) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) parts.push(buf.subarray(start));
  return parts;
}

const ATTR_KEYS = ['filter', 'ident', 'working-tree-encoding', 'eol', 'text'];
const TEXT_OK = new Set(['set', 'unset', 'auto', 'unspecified']);

function configGet(wt, key) {
  const raw = git(wt, ['config', '--get', key]);
  if (!raw || (raw.status !== 0 && raw.status !== 1)) return { error: true };
  if (raw.status === 1) return { unset: true };
  const s = raw.stdout.toString('utf8');
  return { value: s.endsWith('\n') ? s.slice(0, -1) : s };
}

// `git config --show-origin --includes -z --list` records are origin\0key\nvalue\0.
function parseConfigZ(buf) {
  const recs = [];
  let i = 0;
  while (i < buf.length) {
    const n0 = buf.indexOf(0, i);
    if (n0 < 0) return null;
    const origin = buf.subarray(i, n0).toString('utf8');
    const n1 = buf.indexOf(0, n0 + 1);
    if (n1 < 0) return null;
    const kv = buf.subarray(n0 + 1, n1).toString('utf8');
    const nl = kv.indexOf('\n');
    if (nl < 0) return null;
    recs.push({ origin, key: kv.slice(0, nl), value: kv.slice(nl + 1) });
    i = n1 + 1;
  }
  return recs;
}

function isInsideDir(dir, target) {
  const rel = path.relative(dir, target);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function reservedFilterKey(key) {
  return key.startsWith('filter.unset.')
    || key.startsWith('filter.unspecified.')
    || key.startsWith('filter.set.');
}

// Whole-tree refusal. Null when every gate passed. Any query failure refuses too.
// Does not look at per-file bytes — that stays in foldKeepSet.
function wholeTreeGate(wt, wtReal, gitDir, candidates) {
  if (process.platform !== 'linux') {
    return { reason: 'not_linux', why: 'platform is not linux' };
  }
  const ac = configGet(wt, 'core.autocrlf');
  if (ac.error) return { reason: 'core_autocrlf', why: 'core.autocrlf unreadable' };
  if (!ac.unset && ac.value.toLowerCase() !== 'false' && ac.value.toLowerCase() !== 'input') {
    return { reason: 'core_autocrlf', why: `core.autocrlf effective value ${JSON.stringify(ac.value)} is not unset, false, or input` };
  }
  const eol = configGet(wt, 'core.eol');
  if (eol.error) return { reason: 'core_eol', why: 'core.eol unreadable' };
  if (!eol.unset && eol.value.toLowerCase() !== 'lf') {
    return { reason: 'core_eol', why: eol.value === '' ? 'core.eol is empty' : `core.eol=${JSON.stringify(eol.value)} is not unset or lf` };
  }
  const listed = git(wt, ['config', '--show-origin', '--includes', '-z', '--list']);
  if (!ok(listed)) return { reason: 'config_origin_failed', why: 'git config --show-origin failed' };
  const recs = parseConfigZ(listed.stdout);
  if (!recs) return { reason: 'config_origin_failed', why: 'config list could not be parsed' };
  let gitDirReal = gitDir;
  try { gitDirReal = fs.realpathSync(gitDir); } catch (e) { /* keep the rev-parse path */ }
  for (const rec of recs) {
    if (reservedFilterKey(rec.key)) {
      return { reason: 'filter_reserved_name', why: `config ${rec.key} is filter.unset, filter.unspecified, or filter.set` };
    }
    if (!rec.origin.startsWith('file:')) continue;
    let p = rec.origin.slice('file:'.length);
    if (!path.isAbsolute(p)) p = path.resolve(wtReal, p);
    let rp = p;
    try { rp = fs.realpathSync(p); } catch (e) { /* missing file: judge the path as written */ }
    // Either the path as written or the path after symlink resolution. The git dir
    // stays exempt on each path on its own.
    if (isInsideDir(wtReal, p) && !isInsideDir(gitDirReal, p)) {
      return { reason: 'config_in_worktree', why: `config file inside the worktree: ${p}` };
    }
    if (isInsideDir(gitDirReal, rp)) continue;
    if (isInsideDir(wtReal, rp)) {
      return { reason: 'config_in_worktree', why: `config file inside the worktree: ${rp}` };
    }
  }
  if (candidates.length === 0) return null;
  const attrs = git(wt, ['check-attr', '-z', '--stdin', ...ATTR_KEYS],
    Buffer.concat(candidates.map((c) => Buffer.concat([c.nameBuf, Buffer.from('\0')]))));
  if (!ok(attrs)) return { reason: 'attr_failed', why: 'git check-attr failed' };
  const parts = splitNulKeep(attrs.stdout);
  if (parts.length !== candidates.length * ATTR_KEYS.length * 3) {
    return { reason: 'attr_failed', why: `check-attr row count ${parts.length} != ${candidates.length * ATTR_KEYS.length * 3}` };
  }
  for (let i = 0; i < candidates.length; i++) {
    const rec = {};
    for (let k = 0; k < ATTR_KEYS.length; k++) {
      const base = (i * ATTR_KEYS.length + k) * 3;
      if (!parts[base].equals(candidates[i].nameBuf) || parts[base + 1].toString('utf8') !== ATTR_KEYS[k]) {
        return { reason: 'attr_failed', why: 'check-attr rows do not match the candidate list' };
      }
      rec[ATTR_KEYS[k]] = parts[base + 2].toString('utf8');
    }
    if (rec.filter !== 'unspecified') {
      return { reason: 'attr_unsafe', why: `filter=${rec.filter} on ${candidates[i].p}` };
    }
    if (rec.ident !== 'unspecified') {
      return { reason: 'attr_unsafe', why: `ident=${rec.ident} on ${candidates[i].p}` };
    }
    if (rec['working-tree-encoding'] !== 'unspecified') {
      return { reason: 'attr_unsafe', why: `working-tree-encoding=${rec['working-tree-encoding']} on ${candidates[i].p}` };
    }
    if (rec.eol !== 'unspecified' && rec.eol !== 'lf') {
      return { reason: 'attr_unsafe', why: `eol=${rec.eol} on ${candidates[i].p}` };
    }
    if (!TEXT_OK.has(rec.text)) {
      return { reason: 'attr_unsafe', why: `text=${rec.text} on ${candidates[i].p}` };
    }
  }
  return null;
}

function dirtyNameSet(wt) {
  const trackedNames = git(wt, ['diff', '--name-only', '-z', 'HEAD']);
  const stagedNames = git(wt, ['diff', '--cached', '--name-only', '-z', 'HEAD']);
  if (!ok(trackedNames) || !ok(stagedNames)) return null;
  return new Set([
    ...splitNul(trackedNames.stdout).map((b) => b.toString('hex')),
    ...splitNul(stagedNames.stdout).map((b) => b.toString('hex')),
  ]);
}

// Per-file byte check only. Candidates are { p, sha, nameBuf, kind }.
// Returns { keep, ms, count } — keep is the set of paths that must stay on disk.
// The git subprocess here is one object-format query; it does not grow with the file count.
function foldKeepSet(wt, wtReal, candidates, onStage) {
  const t0 = Date.now();
  const keep = new Set();
  let race = false;
  const fmtR = git(wt, ['rev-parse', '--show-object-format']);
  const fmt = ok(fmtR) && fmtR.stdout.toString().trim() === 'sha256' ? 'sha256' : 'sha1';
  const rootBuf = Buffer.from(wtReal);
  const sepBuf = Buffer.from(path.sep);
  const opened = [];
  for (const c of candidates) {
    const abs = Buffer.concat([rootBuf, sepBuf, c.nameBuf]);
    if (c.kind === 'file') {
      const row = hashWorktreeFile(fmt, abs);
      if (row.enoent) race = true;
      if (row.keep || row.sha !== c.sha) keep.add(c.p);
      else opened.push({ c, abs, ident: row.ident, target: null });
    } else if (c.kind === 'link') {
      let target;
      let st;
      try {
        st = fs.lstatSync(abs, { bigint: true });
        const raw = fs.readlinkSync(abs, { encoding: 'buffer' });
        target = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      } catch (e) {
        keep.add(c.p);
        if (e && e.code === 'ENOENT') race = true;
        continue;
      }
      if (!st.isSymbolicLink() || hashBlobBytes(fmt, target) !== c.sha) keep.add(c.p);
      else opened.push({ c, abs, ident: statId(st), target });
    } else {
      keep.add(c.p);
    }
  }
  if (typeof onStage === 'function') onStage('before_recheck');
  for (const row of opened) {
    let now;
    try { now = fs.lstatSync(row.abs, { bigint: true }); } catch (e) {
      keep.add(row.c.p);
      race = true;
      continue;
    }
    let nowTarget = null;
    if (row.target) {
      try {
        const rawNow = fs.readlinkSync(row.abs, { encoding: 'buffer' });
        nowTarget = Buffer.isBuffer(rawNow) ? rawNow : Buffer.from(rawNow);
      } catch (e) {
        keep.add(row.c.p);
        race = true;
        continue;
      }
    }
    const drifted = (!sameStat(row.ident, statId(now)))
      || (row.target && !row.target.equals(nowTarget));
    if (drifted) {
      keep.add(row.c.p);
      race = true;
    }
  }
  return { keep, ms: Date.now() - t0, count: candidates.length, race };
}


function collapse(wt, opts = {}) {
  const t0 = Date.now();
  try {
    return collapseInner(wt, opts, t0);
  } catch (e) {
    return { ok: false, reason: 'error', deleted: 0, ms: Date.now() - t0 };
  }
}

function collapseInner(wt, opts, t0) {
  const onStage = typeof opts.onStage === 'function' ? opts.onStage : () => {};
  const res = resolveWt(wt);
  if (!res.ok) return { ok: false, reason: res.reason, deleted: 0, ms: Date.now() - t0 };
  const wtReal = res.wtReal;
  if (res.gitDir === res.commonDir) {
    return { ok: false, reason: 'main_checkout', deleted: 0, ms: Date.now() - t0 };
  }
  let isSparse = false;
  let sparseAbsent = null;
  const sc = git(wt, ['config', '--get', 'core.sparseCheckout']);
  if (sc && sc.status === 0 && sc.stdout.toString().trim().toLowerCase() === 'true') {
    const idx = git(wt, ['config', '--get', 'index.sparse']);
    if (!idx || (idx.status !== 0 && idx.status !== 1)) {
      return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
    }
    if (idx && idx.status === 0 && idx.stdout.toString().trim().toLowerCase() === 'true') {
      return { ok: false, reason: 'already_sparse', deleted: 0, ms: Date.now() - t0 };
    }
    isSparse = true;
  }
  const marker = readMarker(res.gitDir);
  if (marker && marker.state === 'collapsed') {
    return { ok: true, reason: 'already_collapsed', deleted: 0, ms: Date.now() - t0 };
  }
  if (marker && marker.state === 'collapsing') {
    const rec = expand(wt, {});
    if (!rec.ok) return { ok: false, reason: 'recover_' + rec.reason, deleted: 0, ms: Date.now() - t0 };
  }
  if (isSparse) {
    const sw = skipWorktreePaths(wt);
    if (sw === null) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
    sparseAbsent = new Set();
    for (const p of sw) {
      try { fs.lstatSync(path.join(res.wtReal, p)); } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
        sparseAbsent.add(p);
      }
    }
  }
  // Hidden index flags hide real content from git status (the dirty check below cannot
  // see it): refuse the fold and name the reason, tree untouched. Checked on EVERY fold,
  // also when resuming an interrupted one — a flag may have been set mid-collapse.
  // A sparse tree's originally-absent paths are exempt: their bits are the sparse
  // checkout, not hidden content. A flagged path still on disk is not exempt.
  const flaggedAll = hiddenFlaggedPaths(wt);
  if (flaggedAll === null) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  const flagged = sparseAbsent ? flaggedAll.filter((p) => !sparseAbsent.has(p)) : flaggedAll;
  if (flagged.length > 0) {
    return { ok: false, reason: 'hidden_index_flags', paths: flagged, deleted: 0, ms: Date.now() - t0 };
  }
  if (fs.existsSync(path.join(res.gitDir, 'index.lock'))) {
    return { ok: false, reason: 'index_locked', deleted: 0, ms: Date.now() - t0 };
  }
  const keep = readKeepList(wt, opts.keepFile);
  if (!keep.ok) return { ok: false, reason: keep.reason, deleted: 0, ms: Date.now() - t0 };
  const tCheck = Date.now();
  git(wt, ['update-index', '-q', '--refresh']);
  const cleanNow = isClean(wt);
  if (!cleanNow) {
    // Dirty trees are refused unless --save-dirty asked for the save-then-fold path.
    // The save itself waits until the whole-tree gate has passed, so a refusal
    // leaves the worktree and the git dir untouched.
    if (!opts.saveDirty) return { ok: false, reason: 'dirty', deleted: 0, ms: Date.now() - t0 };
  }
  const dirtyNames = cleanNow ? null : dirtyNameSet(wt);
  if (!cleanNow && !dirtyNames) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  const ls = git(wt, ['ls-files', '-s', '-z']);
  if (!ok(ls)) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  // Paths git already reports missing from the worktree never enter the fold list: expand
  // would materialize a file the user deleted — empty for an intent-to-add entry. Raw
  // byte keys, so a non-UTF-8 name cannot alias a listed path.
  const gone = git(wt, ['ls-files', '-d', '-z']);
  if (!ok(gone)) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  const goneSet = new Set(splitNul(gone.stdout).map((b) => b.toString('hex')));
  const candidates = [];
  for (const entry of splitNul(ls.stdout)) {
    const tab = entry.indexOf(0x09);
    if (tab < 0) continue;
    const head = entry.subarray(0, tab).toString('latin1').split(' ');
    const mode = head[0];
    const nameBuf = entry.subarray(tab + 1);
    if (mode === '160000') {
      return { ok: false, reason: 'has_submodule', deleted: 0, ms: Date.now() - t0 };
    }
    // A candidate name that is not valid UTF-8 refuses the whole tree. Collapse and
    // expand still address paths as strings; this gate returns before either runs.
    if (!kept(nameBuf.toString('utf8'), keep) && !(dirtyNames && dirtyNames.has(nameBuf.toString('hex')))
        && !goneSet.has(nameBuf.toString('hex'))
        && !Buffer.from(nameBuf.toString('utf8'), 'utf8').equals(nameBuf)) {
      let present = false;
      try { fs.lstatSync(Buffer.concat([Buffer.from(wtReal + path.sep), nameBuf])); present = true; } catch (e) { /* not on disk */ }
      if (present) {
        return { ok: false, reason: 'non_utf8_name', why: 'a candidate path is not valid UTF-8', deleted: 0, ms: Date.now() - t0 };
      }
    }
    if (!Buffer.from(nameBuf.toString('utf8'), 'utf8').equals(nameBuf)) continue;
    const p = nameBuf.toString('utf8');
    // Dirty paths (modified, staged, deleted on either side of the index) keep their
    // file and their status: the fold is only ever allowed to swallow content that is
    // byte-identical to HEAD, which expand can rebuild from the index alone.
    if (kept(p, keep) || p === KEEP_DECLARATION) continue;
    if (dirtyNames && dirtyNames.has(nameBuf.toString('hex'))) continue;
    if (goneSet.has(nameBuf.toString('hex'))) continue;
    let kind = 'other';
    try {
      const st = fs.lstatSync(path.join(wtReal, p));
      kind = st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : 'other';
    } catch (e) {
      continue; // not on disk: nothing to fold, no bit
    }
    candidates.push({ p, sha: head[1], nameBuf, kind });
  }
  const gate = wholeTreeGate(wt, wtReal, res.gitDir, candidates);
  if (gate) return { ok: false, reason: gate.reason, why: gate.why, deleted: 0, ms: Date.now() - t0 };
  let dirtyInfo = null;
  if (!cleanNow) {
    // The save (and its round-trip verification) runs BEFORE anything is touched and
    // any failure keeps the whole tree as it is.
    dirtyInfo = saveDirtyState(wt, res, onStage);
    if (!dirtyInfo.ok) {
      return { ok: false, reason: 'dirty_save_failed', why: dirtyInfo.why, deleted: 0, ms: Date.now() - t0 };
    }
  }
  // Deleting a file is only safe when its on-disk bytes hash to the index id and still
  // match the stat taken while hashing. Anything else stays; the rest of the tree folds.
  const keepDisk = foldKeepSet(wt, wtReal, candidates, onStage);
  const list = [];
  for (const c of candidates) {
    if (!keepDisk.keep.has(c.p)) list.push(c.p);
  }
  const headR = git(wt, ['rev-parse', 'HEAD']);
  if (!ok(headR)) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  const head = headR.stdout.toString().trim();
  let statusBefore = null;
  if (dirtyInfo) {
    const sb = git(wt, CLEAN_ARGS);
    if (!ok(sb)) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
    statusBefore = sb.stdout;
  }
  // The dirty flag rides the FIRST marker write: an interruption from this point on (a
  // kill, or any verify failure below) must expand without resurrecting the deliberately
  // deleted paths the saved dirty state stands for.
  if (isSparse) {
    try {
      writeAtomic(res.gitDir, MARKER_NAME + '.sparse', Buffer.from([...sparseAbsent].join('\0')));
    } catch (e) {
      return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
    }
  }
  writeMarker(res.gitDir, { state: 'collapsing', head, at: new Date().toISOString(), ...(isSparse ? { sparse: true } : {}), ...((dirtyInfo || keepDisk.race) ? { dirty: true } : {}) });
  onStage('after_marker');
  const feed = list.length ? list.join('\0') + '\0' : '';
  if (!ok(git(wt, ['update-index', '-z', '--skip-worktree', '--stdin'], feed))) {
    expand(wt, {});
    return { ok: false, reason: 'set_bits_failed', deleted: 0, ms: Date.now() - t0 };
  }
  onStage('after_bits');
  onStage('before_delete');
  const touched = [];
  const parents = new Set();
  let deleted = 0;
  const half = Math.floor(list.length / 2);
  for (let i = 0; i < list.length; i++) {
    if (i === half) onStage('mid_delete');
    const abs = path.join(wtReal, list[i]);
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { continue; } // already gone: nothing to do
    if (st.isDirectory() || st.mtimeMs > tCheck || st.ctimeMs > tCheck) {
      touched.push(list[i]);
      continue;
    }
    let parentReal = '';
    try { parentReal = fs.realpathSync(path.dirname(abs)); } catch (e) { /* unreachable parent */ }
    if (!parentReal || !(parentReal === wtReal || parentReal.startsWith(wtReal + path.sep))) {
      touched.push(list[i]);
      continue;
    }
    try {
      fs.unlinkSync(abs);
      deleted++;
      parents.add(path.dirname(abs));
    } catch (e) {
      touched.push(list[i]);
    }
  }
  if (touched.length > 0) {
    // The return value matters: a failed clear (an index.lock raced in) leaves touched
    // files skip-worktree while still on disk — real content hidden behind the bit.
    // Restore instead of folding half-state.
    if (!ok(git(wt, ['update-index', '-z', '--no-skip-worktree', '--stdin'], touched.join('\0') + '\0'))) {
      const rec = expand(wt, {});
      // Files are back, but the bits could not be cleared: the tree LOOKS expanded while
      // every restored file is still hidden behind skip-worktree — editing now writes a
      // file the index cannot see.
      return { ok: false, reason: rec.ok ? 'clear_bits_failed' : 'restore_failed', deleted, ms: Date.now() - t0 };
    }
  }
  const dirs = [...parents].sort((a, b) => b.length - a.length); // deepest first
  for (const d of dirs) {
    if (d === wtReal) continue; // never touch the worktree root
    try { fs.rmdirSync(d); } catch (e) { /* non-empty (ignored/untracked) stays */ }
  }
  onStage('before_verify');
  const head2 = git(wt, ['rev-parse', 'HEAD']);
  // Final strays check: a skip-worktree path whose file is back on disk was written (or
  // kept) mid-collapse with its bit-clear lost — invisible to git status, so only this
  // check catches it. Folding would freeze hidden content into the collapsed state.
  const strays = [];
  for (const p of skipWorktreePaths(wt) || []) {
    try { fs.lstatSync(path.join(wtReal, p)); strays.push(p); } catch (e) { /* absent: good */ }
  }
  if (!ok(head2) || head2.stdout.toString().trim() !== head || strays.length > 0) {
    const rec = expand(wt, {});
    return { ok: false, reason: rec.ok ? 'verify_failed' : 'restore_failed', deleted, ms: Date.now() - t0 };
  }
  // Fold verdict: a clean tree must READ clean afterwards; a dirty tree must show the
  // exact same status lines as before the fold — any drift means the fold ate or hid
  // content, and the whole fold is undone.
  if (dirtyInfo) {
    const sa = git(wt, CLEAN_ARGS);
    if (!ok(sa) || !sa.stdout.equals(statusBefore)) {
      const rec = expand(wt, {});
      return { ok: false, reason: rec.ok ? 'verify_failed' : 'restore_failed', deleted, ms: Date.now() - t0 };
    }
  } else if (!isClean(wt)) {
    const rec = expand(wt, {});
    return { ok: false, reason: rec.ok ? 'verify_failed' : 'restore_failed', deleted, ms: Date.now() - t0 };
  }
  writeMarker(res.gitDir, { state: 'collapsed', head, at: new Date().toISOString(), ...(isSparse ? { sparse: true } : {}), ...(dirtyInfo ? { dirty: true } : {}) });
  const out = { ok: true, reason: 'collapsed', deleted, ms: Date.now() - t0 };
  if (dirtyInfo) out.dirty_saved = dirtyInfo.dir;
  // Large trees pay real time in the unfiltered fold verification: report it.
  if (keepDisk.count > 10000) out.hash_ms = keepDisk.ms;
  return out;
}

function expand(wt, opts = {}) {
  const t0 = Date.now();
  try {
    const out = expandInner(wt, opts, t0);
    // A failed expand is always safe to retry as-is — the next pass repairs half-written
    // files and restores the rest. Say so, but only where it applies: success carries no hint.
    if (!out.ok && out.reason === 'restore_failed') out.hint = 'run expand again before editing files';
    return out;
  } catch (e) {
    return { ok: false, reason: 'error', restored: 0, ms: Date.now() - t0 };
  }
}

function expandInner(wt, opts, t0) {
  const onStage = typeof opts.onStage === 'function' ? opts.onStage : () => {};
  const res = resolveWt(wt);
  if (!res.ok) return { ok: false, reason: res.reason, restored: 0, ms: Date.now() - t0 };
  // The caller must address the WORKTREE ROOT, not a path inside it: expand rewrites the
  // whole tree against the shared git dir. On mismatch: fail, leave the marker untouched.
  const top = git(wt, ['rev-parse', '--show-toplevel']);
  if (!ok(top)) return { ok: false, reason: 'not_a_worktree', restored: 0, ms: Date.now() - t0 };
  let topReal;
  try { topReal = fs.realpathSync(top.stdout.toString().trim()); } catch (e) {
    return { ok: false, reason: 'not_a_worktree', restored: 0, ms: Date.now() - t0 };
  }
  if (topReal !== res.wtReal) {
    return { ok: false, reason: 'not_worktree_root', restored: 0, ms: Date.now() - t0 };
  }
  const marker = readMarker(res.gitDir);
  if (!marker) return { ok: true, reason: 'not_collapsed', restored: 0, ms: Date.now() - t0 };
  let sparseSet = null;
  if (marker.sparse === true) {
    try {
      const raw = fs.readFileSync(path.join(res.gitDir, MARKER_NAME + '.sparse'));
      sparseSet = new Set(raw.toString('utf8').split('\0').filter((s) => s.length > 0));
    } catch (e) {
      return { ok: false, reason: 'restore_failed', restored: 0, ms: Date.now() - t0 };
    }
  }
  const resumed = marker.restoring === true;
  // A killed expand leaves its git child holding index.lock for a moment: bounded wait,
  // then treat a fresh lock (>120 s would be stale) as busy. Never delete a fresh lock.
  const lockPath = path.join(res.gitDir, 'index.lock');
  if (fs.existsSync(lockPath)) {
    const want = opts.lockWaitMs == null ? LOCK_WAIT_DEFAULT_MS : Number(opts.lockWaitMs);
    const waitMs = Number.isFinite(want) && want > 0 ? want : 0;
    const deadline = Date.now() + waitMs;
    while (fs.existsSync(lockPath) && Date.now() < deadline) {
      // synchronous 200 ms sleep — expand is a synchronous API
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
    if (fs.existsSync(lockPath)) {
      let age = 0;
      try { age = Date.now() - fs.statSync(lockPath).mtimeMs; } catch (e) { /* gone mid-race */ }
      if (age < LOCK_STALE_MS) {
        return { ok: false, reason: 'index_locked', restored: 0, ms: Date.now() - t0 };
      }
      try { fs.unlinkSync(lockPath); } catch (e) { /* a concurrent claimant won */ }
    }
  }
  const withBitsAll = skipWorktreePaths(wt);
  if (withBitsAll === null) return { ok: false, reason: 'restore_failed', restored: 0, ms: Date.now() - t0 };
  // Sparse paths still absent on disk keep their sparse bit: restoring them would
  // check out what the sparse checkout left out.
  const withBits = sparseSet
    ? withBitsAll.filter((p) => {
        if (!sparseSet.has(p)) return true;
        try { fs.lstatSync(path.join(res.wtReal, p)); return true; } catch (e) { return false; }
      })
    : withBitsAll;
  // Restore FIRST, while the bits are still set: a failed checkout then leaves the tree in
  // the same clean-looking collapsed shape (bits set, files absent) instead of a bitless
  // fileless tree that reads as deletions. Bits are cleared only after every file is back.
  // While the bits are set `ls-files -d` reports nothing (skip-worktree hides the deletion),
  // so the restore list is the bit paths absent on disk, found with lstat. No -f: a file
  // someone rewrote while collapsed (inspect().stray) must survive — only truly missing
  // paths are fed, so checkout-index never refuses on an existing file either.
  const missing = [];
  for (const p of withBits) {
    try { fs.lstatSync(path.join(res.wtReal, p)); } catch (e) { missing.push(p); }
  }
  if (resumed) {
    // An earlier expand stopped part way: a write that failed leaves a strict prefix of the
    // file. Drop those now, while the bits still hide the gap, and restore them with the rest.
    const gone = new Set(missing);
    const here = withBits.filter((p) => !gone.has(p));
    const sizes = here.length ? git(wt, ['cat-file', '--batch-check=%(objectsize)', '-z'], here.map((p) => ':' + p).join('\0') + '\0') : null;
    if (here.length && !ok(sizes)) return { ok: false, reason: 'restore_failed', restored: 0, ms: Date.now() - t0 };
    const want = here.length ? sizes.stdout.toString().split('\n') : [];
    for (let i = 0; i < here.length; i++) {
      const abs = path.join(res.wtReal, here[i]);
      const st = fs.lstatSync(abs);
      if (!st.isFile() || String(st.size) === want[i]) continue;
      const blob = git(wt, ['cat-file', '--filters', ':' + here[i]]); // as checkout would write it
      if (!ok(blob)) continue;
      const cur = fs.readFileSync(abs);
      if (cur.length < blob.stdout.length && blob.stdout.subarray(0, cur.length).equals(cur)) { fs.unlinkSync(abs); missing.push(here[i]); }
    }
  }
  // From here on the tree is rewritten against the index: record the resume point BEFORE
  // the first write, so a failed or killed restore (disk full, SIGKILL) is repaired by the
  // next expand instead of leaving half-written files behind (see resumed above).
  writeMarker(res.gitDir, { ...marker, state: 'collapsing', restoring: true });
  let restored = 0;
  if (missing.length > 0) {
    if (!ok(git(wt, ['checkout-index', '--ignore-skip-worktree-bits', '-u', '-z', '--stdin'], missing.join('\0') + '\0'))) {
      return { ok: false, reason: 'restore_failed', restored: 0, ms: Date.now() - t0 };
    }
    restored = missing.length;
  }
  onStage('after_restore');
  if (withBits.length > 0
    && !ok(git(wt, ['update-index', '-z', '--no-skip-worktree', '--stdin'], withBits.join('\0') + '\0'))) {
    return { ok: false, reason: 'restore_failed', restored, ms: Date.now() - t0 };
  }
  onStage('after_clear_bits');
  git(wt, ['update-index', '-q', '--refresh']);
  // Final full check: nothing missing AND no skip-worktree bit left — an expand that
  // reports ok must never leave a path folded (hidden) behind it. A tracked file deleted
  // while collapsed outside the bit set (a keep-listed path) is restored here too.
  // Exception — a tree folded with --save-dirty: tracked paths deleted in the worktree
  // are part of the saved dirty state (tracked.patch, marker dirty:true); resurrecting
  // them would undo an unstaged deletion, so only the bit paths are restored.
  const del2 = git(wt, ['ls-files', '-d', '-z']);
  if (!ok(del2)) return { ok: false, reason: 'restore_failed', restored, ms: Date.now() - t0 };
  const late = del2.stdout.toString().split('\0').filter((s) => s.length > 0);
  if (late.length > 0 && marker.dirty !== true) {
    if (!ok(git(wt, ['checkout-index', '-u', '-z', '--stdin'], late.join('\0') + '\0'))) {
      return { ok: false, reason: 'restore_failed', restored, ms: Date.now() - t0 };
    }
    restored += late.length;
    git(wt, ['update-index', '-q', '--refresh']);
    const del3 = git(wt, ['ls-files', '-d', '-z']);
    if (!ok(del3) || del3.stdout.toString().split('\0').some((s) => s.length > 0)) {
      return { ok: false, reason: 'restore_incomplete', restored, ms: Date.now() - t0 };
    }
  }
  const bitsLeftAll = skipWorktreePaths(wt);
  const bitsLeft = (bitsLeftAll === null ? null : sparseSet ? bitsLeftAll.filter((p) => !sparseSet.has(p)) : bitsLeftAll);
  if (bitsLeft === null || bitsLeft.length > 0) {
    return { ok: false, reason: 'restore_incomplete', restored, ms: Date.now() - t0 };
  }
  try { fs.unlinkSync(path.join(res.gitDir, MARKER_NAME)); } catch (e) { /* keep going */ }
  if (sparseSet) {
    try { fs.unlinkSync(path.join(res.gitDir, MARKER_NAME + '.sparse')); } catch (e) { /* keep going */ }
  }
  return { ok: true, reason: 'expanded', restored, ms: Date.now() - t0 };
}

// Read-only: the marker's state plus which skip-worktree paths exist on disk anyway
// (a stray is a tracked file someone rewrote while collapsed — invisible to git status).
function inspect(wt) {
  try {
    const res = resolveWt(wt);
    if (!res.ok) return { state: 'none', stray: [] };
    const marker = readMarker(res.gitDir);
    if (!marker) return { state: 'none', stray: [] };
    const stray = [];
    const bits = skipWorktreePaths(wt) || [];
    let sparseSet = null;
    if (marker.sparse === true) {
      try {
        sparseSet = new Set(fs.readFileSync(path.join(res.gitDir, MARKER_NAME + '.sparse'), 'utf8').split('\0').filter((s) => s.length > 0));
      } catch (e) { /* unreadable: fall back to the plain stray report */ }
    }
    for (const p of bits) {
      if (sparseSet && sparseSet.has(p)) continue;
      try { fs.lstatSync(path.join(res.wtReal, p)); stray.push(p); } catch (e) { /* absent: fine */ }
    }
    return { state: marker.state === 'collapsed' ? 'collapsed' : 'collapsing', stray };
  } catch (e) {
    return { state: 'none', stray: [] };
  }
}

module.exports = { collapse, expand, inspect };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const wt = argv[1];
  let out;
  if (cmd === 'collapse') {
    let keepFile;
    let saveDirty = false;
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--keep-file') keepFile = argv[++i];
      else if (argv[i] === '--save-dirty') saveDirty = true;
    }
    out = collapse(wt, { keepFile, saveDirty });
  } else if (cmd === 'expand') {
    const opts = {};
    // Test-only seam (gated like the other HETERO_TEST_* seams): bounds the index.lock
    // wait so a suite can exercise the locked path in milliseconds. Not a config key.
    if (process.env.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS === '1'
      && /^[0-9]+$/.test(process.env.HETERO_TEST_WT_COLLAPSE_LOCK_WAIT_MS || '')) {
      opts.lockWaitMs = Number(process.env.HETERO_TEST_WT_COLLAPSE_LOCK_WAIT_MS);
    }
    out = expand(wt, opts);
  } else if (cmd === 'inspect') {
    const r = inspect(wt);
    out = { ok: true, ...r };
  } else {
    out = { ok: false, reason: 'usage' };
  }
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exitCode = out.ok ? 0 : 1;
}
