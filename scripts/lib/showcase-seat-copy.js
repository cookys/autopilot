'use strict';

// showcase-seat-copy.js — one per-seat copy of the last successfully published
// showcase folder, so a hand-in can refresh the seat's own page without ever
// overwriting a hand-written page that has no copy yet.
//
//   seatKey(address)           -> md5("showcase:" + address) hex (page number)
//   copyRoot(env)              -> $AUTOPILOT_SHOWCASE_COPY_DIR, else
//                                 ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/showcase
//   saveCopy(srcDir, address, env, version) -> {saved:true, path} | {saved:false, reason}
//                                 copy to a sibling temp name then rename over
//                                 <copyRoot>/<seatKey> (dir mode 0700); skips
//                                 symlinks; > 50 MB total -> too_large. The old
//                                 version is dropped first and the new one
//                                 written last, so any failure leaves no
//                                 usable copy. Never throws.
//   savedCopy(address, env)    -> {path, version} when the copy is usable, else null.
//   versionFromOutput(text)    -> the page version in a publish response, else null.
//   lockPath(address, env)     -> per-seat flock file (its directory is created).
// The page version is the portal's expires_at: the server resets it on every
// publish, so an equal value in `list` means nobody has published since.
// CLI: node showcase-seat-copy.js save <dir>  (publish response on stdin)
//      node showcase-seat-copy.js lockfile
// address from FLEET_ADDRESS; always exit 0 (used by bin/showcase-publish).

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_BYTES = 50 * 1024 * 1024;

function seatKey(address) {
  return crypto.createHash('md5').update(`showcase:${String(address || '')}`, 'utf8').digest('hex');
}

function copyRoot(env = process.env) {
  const e = env || {};
  if (e.AUTOPILOT_SHOWCASE_COPY_DIR) return e.AUTOPILOT_SHOWCASE_COPY_DIR;
  const state = e.XDG_STATE_HOME || path.join(String(e.HOME || os.homedir() || ''), '.local', 'state');
  return path.join(state, 'autopilot', 'showcase');
}

function collect(srcDir) {
  // Walk with lstat; symlinks are skipped, not followed. Returns total bytes
  // and the list of entries relative to srcDir.
  const files = [];
  let total = 0;
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const r = rel ? path.join(rel, entry.name) : entry.name;
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { files.push({ rel: r, dir: true }); walk(full, r); }
      else if (st.isFile()) { total += st.size; files.push({ rel: r, file: true, size: st.size }); }
    }
  };
  walk(srcDir, '');
  return { total, files };
}

function lockPath(address, env = process.env) {
  const root = copyRoot(env);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return path.join(root, `${seatKey(address)}.lock`);
}

function versionPath(address, env) {
  return path.join(copyRoot(env), `${seatKey(address)}.version.json`);
}

function versionFromOutput(text) {
  for (const candidate of [String(text || ''), ...String(text || '').split(/\r\n|\r|\n/)]) {
    try {
      const v = JSON.parse(candidate);
      if (v && v.ok === true && Number.isFinite(v.expires_at)) return v.expires_at;
    } catch { /* not this one */ }
  }
  return null;
}

function saveCopy(srcDir, address, env = process.env, version = null) {
  try {
    if (!address || !srcDir) return { saved: false, reason: 'missing_arg' };
    const root = copyRoot(env);
    const dest = path.join(root, seatKey(address));
    fs.rmSync(versionPath(address, env), { force: true });
    if (!Number.isFinite(version)) return { saved: false, reason: 'no_version' };
    const srcAbs = path.resolve(String(srcDir));
    if (srcAbs !== dest) {
      if (!fs.statSync(srcAbs).isDirectory()) return { saved: false, reason: 'not_a_directory' };
      const { total, files } = collect(srcAbs);
      if (total > MAX_BYTES) return { saved: false, reason: 'too_large' };
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      const tmp = path.join(root, `.tmp-${seatKey(address)}-${process.pid}`);
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
        for (const f of files) {
          const target = path.join(tmp, f.rel);
          if (f.dir) fs.mkdirSync(target, { recursive: true, mode: 0o700 });
          else fs.copyFileSync(path.join(srcAbs, f.rel), target);
        }
        fs.rmSync(dest, { recursive: true, force: true });
        fs.renameSync(tmp, dest);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    fs.writeFileSync(versionPath(address, env), JSON.stringify({ version }), { mode: 0o600 });
    return { saved: true, path: dest };
  } catch (error) {
    return { saved: false, reason: String((error && error.message) || error) };
  }
}

function savedCopy(address, env = process.env) {
  try {
    if (!address) return null;
    const dest = path.join(copyRoot(env), seatKey(address));
    const { version } = JSON.parse(fs.readFileSync(versionPath(address, env), 'utf8'));
    if (!Number.isFinite(version) || !fs.statSync(path.join(dest, 'SHOWCASE.json')).isFile()) return null;
    return { path: dest, version };
  } catch {
    return null;
  }
}

if (require.main === module) {
  try {
    const address = process.env.FLEET_ADDRESS;
    if (process.argv[2] === 'save' && process.argv[3]) {
      saveCopy(process.argv[3], address, process.env, versionFromOutput(fs.readFileSync(0, 'utf8')));
    } else if (process.argv[2] === 'lockfile' && address) {
      process.stdout.write(lockPath(address, process.env));
    }
  } catch { /* never affect the caller's exit code */ }
  process.exit(0);
}

module.exports = { seatKey, copyRoot, lockPath, versionFromOutput, saveCopy, savedCopy, MAX_BYTES };
