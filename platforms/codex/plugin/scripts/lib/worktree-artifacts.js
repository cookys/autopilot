#!/usr/bin/env node
'use strict';

// worktree-artifacts.js — remove the re-creatable build outputs of a dispatch worktree
// (target, .target-local, node_modules, .venv, __pycache__, .pytest_cache, .next) so a KEPT
// worktree does not carry 9–19 GB of dead build products. The list is closed and hard-coded:
// a directory outside it is never touched. dist / build / coverage are deliberately absent
// (they may be deliverables). Found at any depth, but the walk never enters .git, never
// follows a symlink, and stops descending once it reaches a listed directory.
//
//   cleanArtifacts(worktree, opts) -> { removed:[{path,bytes}], kept:[{path,reason}], freed_bytes, ms }
//   node scripts/lib/worktree-artifacts.js clean <worktree> [--dry-run]   (prints ONE line of JSON)
//
// A directory is removed only when EVERY leg holds; if any leg fails (or cannot be read) the
// directory is kept and the failing leg becomes its reason. Legs, in order:
//   - a real directory, not a symlink (a node_modules symlink to a shared dir is kept; the
//     link itself and its target are both left untouched);
//   - owned by this account;
//   - no mount point (this process's own mount table, re-read on every call — never cached)
//     sits at or inside the directory: a bind mount from another tree, or a mount inside the
//     directory, is invisible to a device-number comparison, and removing the directory would
//     take the mounted-over content with it; an unreadable or unparsable mount table keeps
//     the directory too (fs_unknown);
//   - git reports the whole directory ignored, and it holds no tracked file (pathspecs are
//     always passed with --literal-pathspecs: a name like pkg/foo[bar]/target must not be
//     globbed, or the tracked files of the literal directory are missed);
//   - for target / .target-local only: a build-tool marker is present (CACHEDIR.TAG or
//     .rustc_info.json);
//   - no process uses the directory — safe-delete's existing process check is reused, not
//     re-implemented. A definite user keeps it (in_use) — including a configured root query
//     answering "in use". An unjudgeable table keeps it too (use_unknown): a process whose
//     own status cannot be read, an unexcludable other-account process, a failed snapshot,
//     any throw. The one tolerated unknown is an unreadable root process — when every
//     unknown leg only needs a root query (allUnknownsNeedRootQuery, the common shape on a
//     real host, where root processes abound and a normal account cannot read their
//     cwd/fd), the directory is deleted anyway: the list is proven re-creatable, so a
//     wrong deletion costs one rebuild.
// Deletion is fs.rmSync on the resolved absolute path, re-verified right before removal to
// still sit under the worktree and still not be a symlink. Synchronous and exception-free:
// cleanArtifacts never throws; an unexpected error keeps what it has not yet removed.
//
// dry-run: every gate is evaluated and the would-be deletions are reported under `removed`
// (with their sizes and freed_bytes), but nothing is actually unlinked. The caller can read
// freed_bytes to size the win before committing to a real clean.
//
// Test seam: under AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 the CLI honours AUTOPILOT_TEST_PROC_ROOT
// and points the process-in-use scan there instead of /proc, so tests never depend on the host
// /proc being quiet (only an unreadable root process is a tolerated unknown; other unreadable
// legs fail closed to "keep"). Production always scans /proc — without the allow flag the
// override is ignored.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Reuse the established process-in-use judgment; never re-implement it.
const SAFE_DELETE = require('./safe-delete.js');

// The closed list of re-creatable build-output directory names. Order is irrelevant.
const ARTIFACT_DIRS = Object.freeze([
  'target',
  '.target-local',
  'node_modules',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.next',
]);
const ARTIFACT_SET = new Set(ARTIFACT_DIRS);
// Names that additionally need a build-tool marker before they count as a re-creatable cache
// (a plain directory named "target" with no rustc/CACHEDIR evidence is not proven to be one).
const MARKER_NEEDED = new Set(['target', '.target-local']);
const MARKERS = ['CACHEDIR.TAG', '.rustc_info.json'];

function myUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

// Recursive byte size of a tree, for the freed_bytes figure. Files are counted; a symlink
// contributes its own (tiny) length and is never followed. Any read error contributes 0 —
// this is a best-effort estimate and a failure must never block the deletion decision.
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { total += st.size; continue; }
      if (st.isDirectory()) stack.push(p);
      else if (st.isFile()) total += st.size;
    }
  }
  return total;
}

// Walk the worktree and collect the listed directories that exist at any depth. A listed
// directory is recorded and NOT descended into; .git is never entered; a symlink is never
// followed (a listed name that IS a symlink is still recorded so it can be reported kept).
// Returns [{ path, symlink }].
function findArtifactDirs(worktree) {
  const found = [];
  const stack = [worktree];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const name = e.name;
      if (name === '.git') continue;
      const p = path.join(cur, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) {
        if (ARTIFACT_SET.has(name)) found.push({ path: p, symlink: true });
        continue; // never follow a symlink
      }
      if (!st.isDirectory()) continue;
      if (ARTIFACT_SET.has(name)) found.push({ path: p, symlink: false });
      else stack.push(p);
    }
  }
  return found;
}

// Run a git command inside the worktree. Pathspecs are always taken literally: a
// candidate's relative path may carry glob metacharacters (`*`, `?`, `[` — e.g.
// pkg/foo[bar]/target), and globbed, the pathspec would match other paths and miss the
// tracked files of the literal directory. `--literal-pathspecs` is a top-level git option
// (it is not defined by the subcommands), so it goes BEFORE the subcommand. `check-ignore`
// is the one subcommand that rejects pathspec magic outright ("pathspec magic not supported
// by this command: 'literal'"), so it cannot carry the flag; its argument is the same
// existing directory path that git resolves literally, and the tracked-file gate above it
// — the direction that could delete tracked content — is fully literal. Never throws;
// `ok` is false on any spawn error.
function runGit(worktree, args) {
  const [subcmd, ...rest] = args;
  const prefix = subcmd === 'check-ignore' ? [] : ['--literal-pathspecs'];
  const r = spawnSync('git', ['-C', worktree, ...prefix, subcmd, ...rest], {
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 16 << 20,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.error) return { ok: false, status: -1, stdout: '', stderr: String(r.error.message) };
  return { ok: true, status: r.status == null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// The process-in-use leg, delegating to safe-delete's established check. `snapshot` and
// `ctx` are shared across all candidate dirs so /proc is scanned once. Returns a verdict,
// not a boolean: { inUse: true, reason } keeps the directory with that reason, { inUse: false }
// lets the removal proceed.
function processInUse(dir, ctx, snapshot) {
  let usage;
  try {
    usage = SAFE_DELETE.processUsesDir(dir, snapshot, ctx);
  } catch {
    return { inUse: true, reason: 'use_unknown' };
  }
  const pids = usage && Array.isArray(usage.pids) ? usage.pids : [];
  // A definite user keeps the directory — including a configured root query that answered
  // "in use": that verdict arrives through the same pids/blockers path and always outranks
  // the unknown legs below.
  if (pids.length > 0) return { inUse: true, reason: 'in_use' };
  if (usage && usage.unknown) {
    // allUnknownsNeedRootQuery: every unknown leg is a root or own-uid process this account
    // cannot read past (on a real host that is the common shape — root processes abound and
    // a normal account cannot read their cwd/fd). That alone does not keep a directory,
    // because this list is closed and proven re-creatable — git-ignored, no tracked file,
    // owned by this account, build-marker carry — so a wrong deletion costs one rebuild.
    if (usage.allUnknownsNeedRootQuery === true) return { inUse: false };
    // Any other unknown — a process whose own status cannot be read, an unexcludable
    // other-account process, a failed snapshot — keeps the directory.
    return { inUse: true, reason: 'use_unknown' };
  }
  return { inUse: false };
}

// Judge one candidate directory. Returns { delete: true, bytes } or { delete: false, reason }.
// `worktree` is the resolved worktree root; `d` the absolute candidate path.
function judgeDir(worktree, d, ctx, snapshot) {
  const myUidVal = myUid();
  let st;
  try { st = fs.lstatSync(d); } catch { return { delete: false, reason: 'absent' }; }
  if (st.isSymbolicLink()) return { delete: false, reason: 'symlink' };
  if (!st.isDirectory()) return { delete: false, reason: 'not_a_dir' };
  if (myUidVal != null && st.uid !== myUidVal) return { delete: false, reason: 'foreign_owner' };

  // Own mount table: a mount point equal to the directory or inside it keeps it — a bind
  // mount from another tree, or a mount inside the directory, is invisible to a device-
  // number comparison, and removing the directory would take the mounted-over content
  // with it. safe-delete's own check is reused, not copied, and re-read on every call
  // (never cached): an unreadable or unparsable mount table keeps the directory
  // (fs_unknown) instead of deleting blind.
  const mount = SAFE_DELETE.ownMountInsideTarget(ctx && ctx.procRoot, d);
  if (mount === true) return { delete: false, reason: 'mountpoint' };
  if (mount === null) return { delete: false, reason: 'fs_unknown' };

  // git: the whole directory must be ignored and hold no tracked file. A failure to judge
  // (git missing / not a repo / unexpected error) keeps the directory.
  const rel = path.relative(worktree, d) || '.';
  // Tracked-file gate first: a tracked file makes `git check-ignore` report its containing
  // directory as "not ignored", so the ignore check must come second.
  const lf = runGit(worktree, ['ls-files', '--', rel]);
  if (!lf.ok || lf.status !== 0) return { delete: false, reason: 'git_unknown' };
  if (lf.stdout.trim() !== '') return { delete: false, reason: 'has_tracked_files' };
  const ci = runGit(worktree, ['check-ignore', '-q', '--', rel]);
  if (!ci.ok || ci.status === -1) return { delete: false, reason: 'git_unknown' };
  if (ci.status !== 0) return { delete: false, reason: 'not_ignored' }; // 1 = not ignored

  // Build-tool marker for target / .target-local, checked after the git gates so a
  // non-ignored or tracked directory reports that reason, not the marker's.
  const base = path.basename(d);
  if (MARKER_NEEDED.has(base)) {
    if (!MARKERS.some((m) => exists(path.join(d, m)))) return { delete: false, reason: 'no_marker' };
  }

  const proc = processInUse(d, ctx, snapshot);
  if (proc.inUse) return { delete: false, reason: proc.reason };

  return { delete: true, bytes: dirSize(d) };
}

// Right before rmSync: the path must still resolve strictly under the worktree, and it is
// re-verified on the live tree — still a real directory, still owned by this account, still
// not mount-covered (the mount table is re-read now, never cached: a mount point that
// appeared at or inside the directory in the judgment window keeps it), still holding no
// tracked file. Anything that changed between the judgment and the removal keeps the
// directory.
function preRemoveCheck(worktree, d, procRoot) {
  const rel = path.relative(worktree, d);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'path_escaped' };
  let st;
  try { st = fs.lstatSync(d); } catch { return { ok: false, reason: 'absent' }; }
  if (st.isSymbolicLink()) return { ok: false, reason: 'became_symlink' };
  if (!st.isDirectory()) return { ok: false, reason: 'not_a_dir' };
  const myUidVal = myUid();
  if (myUidVal != null && st.uid !== myUidVal) return { ok: false, reason: 'foreign_owner' };
  const mount = SAFE_DELETE.ownMountInsideTarget(procRoot, d);
  if (mount === true) return { ok: false, reason: 'mountpoint' };
  if (mount === null) return { ok: false, reason: 'fs_unknown' };
  const lf = runGit(worktree, ['ls-files', '--', rel]);
  if (!lf.ok || lf.status !== 0) return { ok: false, reason: 'git_unknown' };
  if (lf.stdout.trim() !== '') return { ok: false, reason: 'has_tracked_files' };
  return { ok: true };
}

function cleanArtifacts(worktree, opts = {}) {
  const t0 = Date.now();
  const dryRun = !!(opts && opts.dryRun);
  const result = { removed: [], kept: [], freed_bytes: 0, ms: 0 };
  const done = () => { result.ms = Date.now() - t0; return result; };

  let wt;
  try { wt = path.resolve(worktree); } catch { return done(); }
  let wtSt;
  try { wtSt = fs.lstatSync(wt); } catch { return done(); }
  if (!wtSt.isDirectory()) return done();

  // One process scan shared by every candidate (safe-delete's check, reused verbatim).
  let ctx = null;
  let snapshot = null;
  try {
    ctx = SAFE_DELETE.createContext({ procRoot: (opts && opts.procRoot) || '/proc' });
    snapshot = SAFE_DELETE.ensureProcSnapshot(ctx);
  } catch { /* process leg becomes "unknown" -> every dir kept */ }

  const candidates = findArtifactDirs(wt);
  for (const cand of candidates) {
    let verdict;
    try {
      verdict = judgeDir(wt, cand.path, ctx, snapshot);
    } catch {
      verdict = { delete: false, reason: 'unknown' };
    }
    if (!verdict.delete) {
      result.kept.push({ path: cand.path, reason: verdict.reason });
      continue;
    }
    if (dryRun) {
      // Nothing is unlinked; the would-be deletion is reported with its size.
      const bytes = dirSize(cand.path);
      result.removed.push({ path: cand.path, bytes });
      result.freed_bytes += bytes;
      continue;
    }
    const guard = preRemoveCheck(wt, cand.path, ctx && ctx.procRoot);
    if (!guard.ok) {
      result.kept.push({ path: cand.path, reason: guard.reason });
      continue;
    }
    try {
      fs.rmSync(cand.path, { recursive: true, force: true });
    } catch {
      result.kept.push({ path: cand.path, reason: 'remove_failed' });
      continue;
    }
    result.removed.push({ path: cand.path, bytes: verdict.bytes });
    result.freed_bytes += verdict.bytes;
  }
  return done();
}

function usage() {
  process.stderr.write('Usage: node scripts/lib/worktree-artifacts.js clean <worktree> [--dry-run]\n');
}

function main(argv) {
  if (argv.length < 1 || argv[0] !== 'clean') { usage(); return 2; }
  const rest = argv.slice(1);
  let dryRun = false;
  const paths = [];
  for (const a of rest) {
    if (a === '--dry-run') dryRun = true;
    else if (a === '--help' || a === '-h') { usage(); return 0; }
    else paths.push(a);
  }
  if (paths.length !== 1) { usage(); return 2; }
  const opts = { dryRun };
  // Test-only seam (same convention as the other hetero test seams in dispatch-hetero.sh):
  // redirect the process-in-use scan off the live host /proc so a transient unreadable
  // process cannot flip a test's expectation. Inert unless the allow flag is set;
  // production always scans /proc.
  if (process.env.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS === '1' && process.env.AUTOPILOT_TEST_PROC_ROOT) {
    opts.procRoot = process.env.AUTOPILOT_TEST_PROC_ROOT;
  }
  const r = cleanArtifacts(paths[0], opts);
  process.stdout.write(`${JSON.stringify(r)}\n`);
  return 0;
}

module.exports = { cleanArtifacts, preRemoveCheck, ARTIFACT_DIRS, MARKERS };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
