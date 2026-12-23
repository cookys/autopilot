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
//   node worktree-collapse.js collapse <wt> [--keep-file <path>]
//   node worktree-collapse.js expand <wt>
//   node worktree-collapse.js inspect <wt>
// One JSON line on stdout; exit 0 iff ok.
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MARKER_NAME = 'ap-collapse.json';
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
  const sc = git(wt, ['config', '--get', 'core.sparseCheckout']);
  if (sc && sc.status === 0 && sc.stdout.toString().trim().toLowerCase() === 'true') {
    return { ok: false, reason: 'already_sparse', deleted: 0, ms: Date.now() - t0 };
  }
  const marker = readMarker(res.gitDir);
  if (marker && marker.state === 'collapsed') {
    return { ok: true, reason: 'already_collapsed', deleted: 0, ms: Date.now() - t0 };
  }
  if (marker && marker.state === 'collapsing') {
    const rec = expand(wt, {});
    if (!rec.ok) return { ok: false, reason: 'recover_' + rec.reason, deleted: 0, ms: Date.now() - t0 };
  }
  // Hidden index flags hide real content from git status (the dirty check below cannot
  // see it): refuse the fold and name the reason, tree untouched. Checked on EVERY fold,
  // also when resuming an interrupted one — a flag may have been set mid-collapse.
  const flagged = hiddenFlaggedPaths(wt);
  if (flagged === null) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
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
  if (!isClean(wt)) return { ok: false, reason: 'dirty', deleted: 0, ms: Date.now() - t0 };
  const ls = git(wt, ['ls-files', '-s', '-z']);
  if (!ok(ls)) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  const list = [];
  for (const entry of ls.stdout.toString().split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const mode = entry.slice(0, tab).split(' ')[0];
    const p = entry.slice(tab + 1);
    if (mode === '160000') {
      return { ok: false, reason: 'has_submodule', deleted: 0, ms: Date.now() - t0 };
    }
    if (!kept(p, keep) && p !== KEEP_DECLARATION) list.push(p);
  }
  const headR = git(wt, ['rev-parse', 'HEAD']);
  if (!ok(headR)) return { ok: false, reason: 'git_failed', deleted: 0, ms: Date.now() - t0 };
  const head = headR.stdout.toString().trim();
  writeMarker(res.gitDir, { state: 'collapsing', head, at: new Date().toISOString() });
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
  if (!ok(head2) || head2.stdout.toString().trim() !== head || strays.length > 0 || !isClean(wt)) {
    const rec = expand(wt, {});
    return { ok: false, reason: rec.ok ? 'verify_failed' : 'restore_failed', deleted, ms: Date.now() - t0 };
  }
  writeMarker(res.gitDir, { state: 'collapsed', head, at: new Date().toISOString() });
  return { ok: true, reason: 'collapsed', deleted, ms: Date.now() - t0 };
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
  const withBits = skipWorktreePaths(wt);
  if (withBits === null) return { ok: false, reason: 'restore_failed', restored: 0, ms: Date.now() - t0 };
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
  const del2 = git(wt, ['ls-files', '-d', '-z']);
  if (!ok(del2)) return { ok: false, reason: 'restore_failed', restored, ms: Date.now() - t0 };
  const late = del2.stdout.toString().split('\0').filter((s) => s.length > 0);
  if (late.length > 0) {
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
  const bitsLeft = skipWorktreePaths(wt);
  if (bitsLeft === null || bitsLeft.length > 0) {
    return { ok: false, reason: 'restore_incomplete', restored, ms: Date.now() - t0 };
  }
  try { fs.unlinkSync(path.join(res.gitDir, MARKER_NAME)); } catch (e) { /* keep going */ }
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
    for (const p of bits) {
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
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--keep-file') keepFile = argv[++i];
    }
    out = collapse(wt, { keepFile });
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
