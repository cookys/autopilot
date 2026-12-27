'use strict';
// grok-boundary-stale-list.js — list-only collector of the grok boundary records a force-killed
// dispatch left behind in the same big-scratch root. It lists; it deletes nothing (PM ruling:
// automatic deletion by code is limited to merged worktrees and branches).
//
//   node scripts/lib/grok-boundary-stale-list.js [--root DIR] [--age-secs N] [--out FILE]
//
// dispatch-hetero.sh calls this once at grok dispatch start (grok_boundary_list_stale). A grok
// round writes its strace record with mktemp under the lib/big-tmp.js root
// (dispatch-hetero-grok-boundary-XXXXXX plus .part / .pos / .pos.tmp sidecars); a normal end
// removes all four (grok_boundary_drop), a dispatch force-killed before that trap leaves them.
// Clearing the leftovers is a separate, deliberate pass, not this script's job: hand the list to
// the PM for registration, remove the records batch by batch, each by its full path, and check
// again before each removal that no process still holds it open — a stale record on the list is
// only evidence of age, never evidence that nobody uses it.
//
// A record is listed only when ALL of these hold; anything that cannot be determined is skipped:
//   1. name is the record's own fixed shape: dispatch-hetero-grok-boundary-<6 alnum> (the mktemp
//      XXXXXX template) with an optional .part / .pos / .pos.tmp sidecar suffix.
//   2. lstat says regular file, not symlink, owned by this uid (getuid unavailable → list
//      nothing). Direct children of the root only; no recursion.
//   3. mtime is strictly older than --age-secs (default 86400 = 24 h); a future mtime is skipped.
//      The worker hard timeout (default 4 h, AUTOPILOT_HETERO_HARD_TIMEOUT) kills a running grok
//      round long before a day, so a >24 h record cannot be a live one.
// The root itself: missing → silently list nothing; not a real directory (lstat) or unreadable →
// one stderr note and nothing listed. In all three cases the list file is left untouched.
//
// The list file (--out, default stateDir()/grok-boundary-stale.list) holds one full path per
// line, oldest first, no header. Whenever the root is readable it is rewritten from scratch — an
// empty file when nothing is stale, so a past list never survives as if current. It is written
// as `${out}.${process.pid}.tmp` and then renameSync'd over the target; missing parent
// directories are created. This script deletes nothing at all, the .tmp included.
//
// Output discipline: stdout is always empty (the dispatch's stdout carries its result JSON).
// stderr gets at most one summary line, and only when something was listed: the count, the
// total bytes, the oldest record's mtime (ISO), the root, the list path, and the statement that
// nothing was deleted. Any runtime problem prints one stderr note and exits 0; usage errors
// exit 2. The listing never fails the dispatch. Node built-ins only.
//
// Not testable as a non-root account: the own-uid leg cannot be exercised without files owned
// by another uid (chown needs root); it ships as code review only.
const fs = require('fs');
const path = require('path');
const { bigTmpRoot } = require('./big-tmp.js');
const { stateDir } = require('./state-dir.js');

const RECORD_SHAPE = /^dispatch-hetero-grok-boundary-[A-Za-z0-9]{6}(\.part|\.pos|\.pos\.tmp)?$/;
const DEFAULT_AGE_SECS = 24 * 3600;
const LIST_BASENAME = 'grok-boundary-stale.list';

function usage(msg) { const e = new Error(msg); e.usage = true; return e; }

function parseArgs(argv) {
  const opts = { root: null, ageSecs: DEFAULT_AGE_SECS, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw usage(`${a} needs a value`); return argv[++i]; };
    if (a === '--root') opts.root = val();
    else if (a === '--age-secs') {
      const v = val();
      if (!/^[0-9]+$/.test(v) || Number(v) < 0) throw usage(`--age-secs needs an integer >= 0, got: ${v}`);
      opts.ageSecs = Number(v);
    } else if (a === '--out') opts.out = val();
    else throw usage(`unknown argument: ${a}`);
  }
  return opts;
}

// One pass over the root's direct children. rootReadable=false means the list file must not be
// touched (missing root, symlinked root, unreadable root, or no uid to filter by).
function listStale(opts) {
  const notes = [];
  const root = opts.root ? path.resolve(opts.root) : bigTmpRoot();
  let rst;
  try { rst = fs.lstatSync(root); } catch { return { root, listed: [], notes, rootReadable: false }; }
  if (!rst.isDirectory()) { // lstat: a symlinked root lists nothing
    notes.push(`root is not a real directory, listing nothing: ${root}`);
    return { root, listed: [], notes, rootReadable: false };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid === null) { // ownership cannot be determined → list nothing
    notes.push('getuid unavailable, listing nothing');
    return { root, listed: [], notes, rootReadable: false };
  }
  let names;
  try { names = fs.readdirSync(root); } catch (e) {
    notes.push(`root not readable, listing nothing: ${e.code || e.message}`);
    return { root, listed: [], notes, rootReadable: false };
  }
  const cutoff = Date.now() - opts.ageSecs * 1000;
  const listed = [];
  for (const name of names) {
    if (!RECORD_SHAPE.test(name)) continue; // not the record's fixed shape
    const full = path.join(root, name);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; } // vanished mid-scan
    if (st.isSymbolicLink()) continue; // never follow, never list
    if (!st.isFile()) continue; // regular files only
    if (st.uid !== myUid) continue; // own-account files only
    if (!(st.mtimeMs < cutoff)) continue; // not strictly older than --age-secs (future skipped)
    listed.push({ name, full, mtimeMs: st.mtimeMs, size: st.size });
  }
  listed.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { root, listed, notes, rootReadable: true };
}

function writeList(out, listed) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  let body = '';
  for (const c of listed) body += `${c.full}\n`;
  fs.writeFileSync(tmp, body, { flag: 'wx' });
  fs.renameSync(tmp, out);
}

function main(argv) {
  const opts = parseArgs(argv);
  const out = opts.out ? path.resolve(opts.out) : path.join(stateDir(), LIST_BASENAME);
  const res = listStale(opts);
  for (const n of res.notes) fs.writeSync(2, `grok-boundary-stale-list: ${n}\n`);
  if (!res.rootReadable) return 0; // the list file is left untouched
  writeList(out, res.listed);
  if (res.listed.length > 0) {
    const total = res.listed.reduce((s, c) => s + c.size, 0);
    const oldest = new Date(res.listed[0].mtimeMs).toISOString();
    fs.writeSync(2, `grok-boundary-stale-list: listed ${res.listed.length} stale grok boundary record(s), ${total} bytes total, oldest ${oldest}, root ${res.root}, list ${out}; nothing was deleted\n`);
  }
  return 0;
}

module.exports = { listStale, writeList, parseArgs, RECORD_SHAPE, DEFAULT_AGE_SECS, LIST_BASENAME };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) {
    fs.writeSync(2, `grok-boundary-stale-list: ${e.message}\n`);
    process.exitCode = e.usage ? 2 : 0; // a runtime problem never fails the dispatch
  }
}