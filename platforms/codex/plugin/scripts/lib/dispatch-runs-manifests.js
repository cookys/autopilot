'use strict';

// scripts/lib/dispatch-runs-manifests.js — the ONE place that resolves the dispatch runs directories and
// reads *.manifest.json out of them. Extracted verbatim from scripts/dispatch-closeout-table.js (Fleet-Task
// 01M9WDS16WZ3Y39S6JA05JB6V0) so the closeout table and every other reader see the same dirs and the same
// skip rules. Node >= 20.10, built-ins only.
//
//   RUNS_DIR_NAME          'autopilot-dispatch-runs' — the runs dir name under each root.
//   defaultRunsDirs(env)   the three default dirs, in order: $XDG_RUNTIME_DIR/autopilot/<name>
//                          (XDG_RUNTIME_DIR unset -> /run/user/<uid>/autopilot/<name>),
//                          ${TMPDIR:-/tmp}/<name>, and $AUTOPILOT_DISPATCH_RUNS_DIR (only when set).
//   dedupeDirs(dirs)       resolved-path de-duplication, order preserved.
//   toEpoch(v)             a manifest started_epoch (positive number or numeric string) or null.
//   readManifests(dirs, explicitDirs, opts)
//                          reads <dir>/*.manifest.json (regular files only, opened non-blocking so
//                          a FIFO swapped in at the path cannot hang the scan). Returns
//                          { manifests, scannedDirs, explicitMissing, discovered, skipped } where each
//                          manifest is { file, obj, epoch, uid }. A dir that does not exist (or cannot be
//                          read) is skipped silently when it came from the defaults, and named in
//                          explicitMissing when it was passed explicitly. A file that is not a JSON
//                          object, or whose started_epoch is missing / not positive, counts in skipped.
//                          opts.onlyUid (a number): keep only manifests whose FILE uid equals it —
//                          "belongs to the current account". UID information is per-file: the file is
//                          opened ONCE and both its fstat (regular-file check, inode uid) and its
//                          content are read through that same descriptor, so a manifest replaced at
//                          the path mid-read cannot lend its contents to the previous file's uid.
//                          When the platform has no usable uid (no process.getuid, or the fstat
//                          yields none), onlyUid keeps every manifest, so the filter never silently
//                          empties the list.
//
// READ-ONLY: this lib never writes, never deletes. Callers decide what to do with the manifests.

const fs = require('fs');
const path = require('path');

const RUNS_DIR_NAME = 'autopilot-dispatch-runs';

// Manifests are opened O_RDONLY plus O_NONBLOCK (where the platform defines it): a FIFO swapped
// in at the path between readdir and open cannot block the open when no writer is present. The
// descriptor-based regular-file check still runs on the opened inode and skips a FIFO (or any
// other non-regular file) instead of reading it.
const MANIFEST_OPEN_FLAGS =
  fs.constants.O_RDONLY | (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

function defaultRunsDirs(env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dirs = [];
  const xdg = env.XDG_RUNTIME_DIR;
  dirs.push(
    xdg
      ? path.join(xdg, 'autopilot', RUNS_DIR_NAME)
      : path.join('/run/user', String(uid), 'autopilot', RUNS_DIR_NAME),
  );
  dirs.push(path.join(env.TMPDIR || '/tmp', RUNS_DIR_NAME));
  if (env.AUTOPILOT_DISPATCH_RUNS_DIR) dirs.push(env.AUTOPILOT_DISPATCH_RUNS_DIR);
  return dirs;
}

// resolved-path de-duplication, order preserved
function dedupeDirs(dirs) {
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    const r = path.resolve(d);
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

function toEpoch(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number(v) > 0 && Number.isFinite(Number(v))) return Number(v);
  return null;
}

// Read an opened file whole through its descriptor. `size` is the fstat size of that same descriptor.
function readFdContents(fd, size) {
  if (size <= 0) return '';
  const buf = Buffer.alloc(size);
  let off = 0;
  while (off < size) {
    const n = fs.readSync(fd, buf, off, size - off, off);
    if (n === 0) break;
    off += n;
  }
  return buf.toString('utf8', 0, off);
}

// Returns { manifests, scannedDirs, explicitMissing, discovered, skipped }.
// A dir that does not exist (or cannot be read) is skipped silently when it came from the defaults,
// and named on stderr when it was passed explicitly via --runs-dir.
function readManifests(dirs, explicitDirs, opts = {}) {
  const onlyUid = typeof opts.onlyUid === 'number' && typeof process.getuid === 'function' ? opts.onlyUid : null;
  const manifests = [];
  const scannedDirs = [];
  const explicitMissing = [];
  let discovered = 0;
  let skipped = 0;
  for (const d of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (_e) {
      if (explicitDirs.has(d)) explicitMissing.push(d);
      continue;
    }
    scannedDirs.push(d);
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.manifest.json')) continue;
      discovered++;
      const file = path.join(d, e.name);
      let obj;
      let uid;
      let fd;
      let readOk = false;
      try {
        // Open ONCE (non-blocking, see MANIFEST_OPEN_FLAGS) and keep the descriptor for both the
        // identity check and the content, so a manifest replaced at the path between stat and read
        // cannot mix the old file's uid with the replacement's contents (or vice versa). fstat the
        // descriptor — not the path — and require a regular file before trusting its uid.
        fd = fs.openSync(file, MANIFEST_OPEN_FLAGS);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          skipped++;
          continue;
        }
        uid = typeof st.uid === 'number' ? st.uid : null;
        obj = JSON.parse(readFdContents(fd, st.size));
        readOk = true;
      } catch (_e) {
        skipped++;
        continue;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch (_closeErr) {
            // A close failure (e.g. EIO) stays inside this manifest's boundary: the manifest is
            // skipped below and the scan continues, exactly like any other per-manifest read error.
            readOk = false;
          }
        }
      }
      if (!readOk) {
        skipped++;
        continue;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        skipped++;
        continue;
      }
      const epoch = toEpoch(obj.started_epoch);
      if (epoch === null) {
        skipped++;
        continue;
      }
      if (onlyUid !== null && uid !== null && uid !== onlyUid) continue; // another account's manifest
      manifests.push({ file, obj, epoch, uid });
    }
  }
  return { manifests, scannedDirs, explicitMissing, discovered, skipped };
}

module.exports = { RUNS_DIR_NAME, defaultRunsDirs, dedupeDirs, toEpoch, readManifests };