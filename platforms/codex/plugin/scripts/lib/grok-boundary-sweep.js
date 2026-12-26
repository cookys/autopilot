'use strict';
// grok-boundary-sweep.js — opportunistic collector of the grok boundary records a force-killed
// dispatch left behind in the same big-scratch root.
//
//   node scripts/lib/grok-boundary-sweep.js [--root DIR] [--proc-root DIR] [--max N] [--age-secs N]
//
// dispatch-hetero.sh calls this once at grok dispatch start (grok_boundary_sweep_stale). A grok
// round writes its strace record with mktemp under the lib/big-tmp.js root
// (dispatch-hetero-grok-boundary-XXXXXX plus .part / .pos / .pos.tmp sidecars); a normal end
// removes all four (grok_boundary_drop), a dispatch force-killed before that trap leaves them.
// The sweep deletes at most --max (default 50) per run, oldest first, and prints one line with
// the count to stderr — only when it removed something. stdout stays empty (the dispatch's
// stdout carries its result JSON); it touches nothing else, follows no symlinks, and never
// recurses past the root's direct children.
//
// A record is deleted only when ALL of these hold; any condition that cannot be determined
// keeps the file:
//   1. name is the record's own fixed shape: dispatch-hetero-grok-boundary-<6 alnum> (the mktemp
//      XXXXXX template) with an optional .part / .pos / .pos.tmp sidecar suffix. The registry
//      pattern dispatch-hetero-grok-boundary-* in tmp-residue-registry.json is the superset the
//      host's daily cleanup timer classifies against; this shape narrows it to what the
//      mechanism itself creates.
//   2. lstat says regular file, not symlink, owned by this uid (getuid unavailable → delete
//      nothing). Direct children only.
//   3. mtime is strictly older than --age-secs (default 86400 = 24 h); a future mtime is kept.
//      This also covers the live dispatcher that holds the path only in its shell variables
//      after its strace died: the worker hard timeout (default 4 h, AUTOPILOT_HETERO_HARD_TIMEOUT)
//      kills a running grok round long before a day, so a >24 h record cannot be a live one.
//   4. no process holds it open (every readable /proc/<pid>/fd/* readlink) and no live process
//      names its path (readable /proc/<pid>/cmdline absolute arguments, --opt=<path> form
//      included) — i.e. the dispatch family that wrote it is gone. An unreadable or empty
//      process table is UNKNOWN → keep every candidate (fail closed, the classifyProc
//      discipline of lib/worktree-removal-log.js); a per-pid read failure skips that pid (the
//      openUnder idiom of lib/build-artifacts.js, readProcUse of repo-residue-sweep.js).
//      Targets and candidates are compared in raw form, and — only for record-shaped paths
//      (basename dispatch-hetero-grok-boundary-*), so a symlinked path component cannot hide a
//      holder while an unrelated argument on an unresponsive network mount is never resolved
//      and cannot stall the dispatch start (kbound2).
//   5. the pre-delete re-lstat still finds the same regular file (same inode, device and
//      mtime): a path swapped for a symlink, replaced or touched between the scan and the
//      unlink is kept.
// The sweep itself never fails the dispatch: every runtime problem prints one stderr note and
// exits 0; usage errors exit 2. The count line goes to stderr because the dispatch start
// already speaks there (the run_id row, quota notes) and stdout is the result channel.
// Node built-ins only.
//
// Not testable as a non-root account: the own-uid leg cannot be exercised without files owned
// by another uid (chown needs root); it ships as code review only.
const fs = require('fs');
const path = require('path');
const { bigTmpRoot } = require('./big-tmp.js');

const RECORD_SHAPE = /^dispatch-hetero-grok-boundary-[A-Za-z0-9]{6}(\.part|\.pos|\.pos\.tmp)?$/;
const RECORD_BASENAME_PREFIX = 'dispatch-hetero-grok-boundary-';
const DEFAULT_MAX = 50;
const DEFAULT_AGE_SECS = 24 * 3600;

function usage(msg) { const e = new Error(msg); e.usage = true; return e; }

function parseArgs(argv) {
  const opts = { root: null, procRoot: '/proc', max: DEFAULT_MAX, ageSecs: DEFAULT_AGE_SECS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw usage(`${a} needs a value`); return argv[++i]; };
    const uint = (lo) => {
      const v = val();
      if (!/^[0-9]+$/.test(v)) throw usage(`${a} needs an integer >= ${lo}, got: ${v}`);
      if (Number(v) < lo) throw usage(`${a} needs an integer >= ${lo}, got: ${v}`);
      return Number(v);
    };
    if (a === '--root') opts.root = val();
    else if (a === '--proc-root') opts.procRoot = val();
    else if (a === '--max') opts.max = uint(1);
    else if (a === '--age-secs') opts.ageSecs = uint(0);
    else throw usage(`unknown argument: ${a}`);
  }
  return opts;
}

// One pass over the process table. null = UNKNOWN (table unreadable or holds no pid at all) →
// the caller keeps every candidate. Otherwise { open, refs }: Sets of absolute paths — the
// raw readlink/argument form AND its best-effort realpath — that live processes hold or name.
// A per-pid failure skips that pid only (it is gone, or not readable by us).
function scanProc(procRoot) {
  let pids;
  try { pids = fs.readdirSync(procRoot); } catch { return null; }
  const numeric = pids.filter((n) => /^[0-9]+$/.test(n));
  if (numeric.length === 0) return null; // an empty table is not evidence of no holders
  const open = new Set();
  const refs = new Set();
  // Only record-shaped paths are worth resolving (kbound2): an unrelated argument on an
  // unresponsive network mount would otherwise hang realpath and stall the dispatch start.
  // Everything else stays raw — a holder whose raw form equals a candidate still matches.
  const real = (p) => {
    if (!path.basename(p).startsWith(RECORD_BASENAME_PREFIX)) return p;
    try { return fs.realpathSync(p); } catch { return p; }
  };
  for (const pid of numeric) {
    if (Number(pid) === process.pid) continue; // the sweep itself never holds a candidate
    try {
      for (const fd of fs.readdirSync(path.join(procRoot, pid, 'fd'))) {
        let t;
        try { t = fs.readlinkSync(path.join(procRoot, pid, 'fd', fd)).replace(/ \(deleted\)$/, ''); } catch { continue; }
        if (t.startsWith('/')) { open.add(t); open.add(real(t)); }
      }
    } catch { /* gone, or fd dir not readable by us */ }
    try {
      for (let arg of fs.readFileSync(path.join(procRoot, pid, 'cmdline'), 'utf8').split('\0')) {
        if (!arg) continue;
        if (arg.startsWith('-')) { const eq = arg.indexOf('='); if (eq !== -1) arg = arg.slice(eq + 1); }
        if (arg.startsWith('/')) { refs.add(arg); refs.add(real(arg)); }
      }
    } catch { /* gone, or cmdline not readable by us */ }
  }
  return { open, refs };
}

function sweep(opts) {
  const notes = [];
  const root = opts.root ? path.resolve(opts.root) : bigTmpRoot();
  // Missing root (a fresh host has not armed a round yet): nothing to sweep, silently.
  let rst;
  try { rst = fs.lstatSync(root); } catch { return { root, removed: [], notes }; }
  if (!rst.isDirectory()) { // lstat: a symlinked root is not swept
    notes.push(`root is not a real directory, keeping everything: ${root}`);
    return { root, removed: [], notes };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid === null) { // ownership cannot be determined → delete nothing
    notes.push('getuid unavailable, deleting nothing');
    return { root, removed: [], notes };
  }
  let names;
  try { names = fs.readdirSync(root); } catch (e) {
    notes.push(`root not readable, keeping everything: ${e.code || e.message}`);
    return { root, removed: [], notes };
  }
  const cutoff = Date.now() - opts.ageSecs * 1000;
  const candidates = [];
  for (const name of names) {
    if (!RECORD_SHAPE.test(name)) continue; // not the record's fixed shape
    const full = path.join(root, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; } // vanished mid-sweep
    if (st.isSymbolicLink()) continue; // never follow, never delete
    if (!st.isFile()) continue; // regular files only
    if (st.uid !== myUid) continue; // own-account files only
    if (!(st.mtimeMs < cutoff)) continue; // not strictly older than --age-secs (future kept)
    candidates.push({ name, full, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev });
  }
  if (candidates.length === 0) return { root, removed: [], notes };
  const proc = scanProc(opts.procRoot);
  if (proc === null) {
    notes.push(`process table unreadable (${opts.procRoot}), keeping all ${candidates.length} stale candidate(s)`);
    return { root, removed: [], notes };
  }
  const doomed = [];
  for (const c of candidates) {
    let r = c.full;
    try { r = fs.realpathSync(c.full); } catch { /* vanished: the raw path is the best we have */ }
    if (proc.open.has(c.full) || proc.open.has(r) || proc.refs.has(c.full) || proc.refs.has(r)) continue;
    doomed.push(c);
  }
  doomed.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const removed = [];
  for (const c of doomed.slice(0, opts.max)) {
    // Re-verify identity right before the unlink (kbound2): a path that is no longer the same
    // regular file — swapped for a symlink, replaced, or touched in between — is kept.
    let st2;
    try { st2 = fs.lstatSync(c.full); } catch { continue; } // vanished: nothing to delete
    if (!st2.isFile() || st2.ino !== c.ino || st2.dev !== c.dev || st2.mtimeMs !== c.mtimeMs) continue;
    try { fs.unlinkSync(c.full); removed.push(c.full); }
    catch (e) { if (e.code !== 'ENOENT') notes.push(`unlink failed, keeping ${c.name}: ${e.code || e.message}`); }
  }
  return { root, removed, notes };
}

function main(argv) {
  const res = sweep(parseArgs(argv));
  for (const n of res.notes) fs.writeSync(2, `grok-boundary-sweep: ${n}\n`);
  if (res.removed.length > 0) {
    fs.writeSync(2, `grok-boundary-sweep: removed ${res.removed.length} stale grok boundary record(s) under ${res.root}\n`);
  }
  return 0;
}

module.exports = { sweep, scanProc, parseArgs, RECORD_SHAPE, DEFAULT_MAX, DEFAULT_AGE_SECS };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) {
    fs.writeSync(2, `grok-boundary-sweep: ${e.message}\n`);
    process.exitCode = e.usage ? 2 : 0; // a runtime problem never fails the dispatch
  }
}