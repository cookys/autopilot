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
//   readManifests(dirs, explicitDirs)
//                          reads <dir>/*.manifest.json (regular files only). Returns
//                          { manifests, scannedDirs, explicitMissing, discovered, skipped } where each
//                          manifest is { file, obj, epoch }. A dir that does not exist (or cannot be
//                          read) is skipped silently when it came from the defaults, and named in
//                          explicitMissing when it was passed explicitly. A file that is not a JSON
//                          object, or whose started_epoch is missing / not positive, counts in skipped.
//
// READ-ONLY: this lib never writes, never deletes. Callers decide what to do with the manifests.

const fs = require('fs');
const path = require('path');

const RUNS_DIR_NAME = 'autopilot-dispatch-runs';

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

// Returns { manifests, scannedDirs, explicitMissing, discovered, skipped }.
// A dir that does not exist (or cannot be read) is skipped silently when it came from the defaults,
// and named on stderr when it was passed explicitly via --runs-dir.
function readManifests(dirs, explicitDirs) {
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
      let obj;
      try {
        obj = JSON.parse(fs.readFileSync(path.join(d, e.name), 'utf8'));
      } catch (_e) {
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
      manifests.push({ file: path.join(d, e.name), obj, epoch });
    }
  }
  return { manifests, scannedDirs, explicitMissing, discovered, skipped };
}

module.exports = { RUNS_DIR_NAME, defaultRunsDirs, dedupeDirs, toEpoch, readManifests };