'use strict';
/**
 * handoff-migrate-v2: move one seat's legacy handoff dir <root>/<member> to <root>/v2/<base64url(full address)>
 * (plan fleet-views-resume §1.2, 1A). Runs only after the fleet daemons read v2 (1F), by the seat's own account.
 * Under the seat lock it renames the whole dir, so file names, seq numbers, index.jsonl, LATEST pointers, archive/
 * and every mtime carry over unchanged. It writes nothing outside <root>: auto-clear.toml, the seat fence and the
 * installers are never touched (the roster keeps its legacy handoff_dir; the reader derives the v2 dir from the address).
 * Never overwrites: a v2 dir that already holds handoff files wins and the legacy dir is left as is ("both -> v2").
 * Node built-ins only.
 */
const fs = require('fs');
const path = require('path');
const store = require('./handoff-store.js');

function eligible(dir) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) return `symlink: ${p}`;
      if (uid !== null && st.uid !== uid) return `other owner: ${p}`;
      if (st.isDirectory()) { const r = walk(p); if (r) return r; } else if (!st.isFile()) return `not a regular file: ${p}`;
    }
    return null;
  };
  return walk(dir);
}

// migrate({ address, env, apply }) -> { ok, action: 'moved'|'would_move'|'nothing'|'skipped', reason?, from, to }
function migrate({ address, env = process.env, apply = false } = {}) {
  const member = String(address || '').trim().replace(/@.*$/, '').split('/').pop();
  if (!store.validSeat(member)) return { ok: false, action: 'skipped', reason: 'bad_address' };
  const from = store.seatDir(member, env);
  let to;
  try { to = store.v2Dir(address, env); } catch { return { ok: false, action: 'skipped', reason: 'bad_address' }; }
  if (!store.handoffFiles(from).length) return { ok: true, action: 'nothing', reason: 'no_legacy_files', from, to };
  if (store.handoffFiles(to).length) return { ok: true, action: 'skipped', reason: 'v2_has_files', from, to };
  const bad = eligible(from);
  if (bad) return { ok: false, action: 'skipped', reason: bad, from, to };
  if (!apply) return { ok: true, action: 'would_move', from, to };
  const res = store.withLock(from, () => {
    store.mkdir0700(path.dirname(to));
    try { fs.rmdirSync(to); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, action: 'skipped', reason: `v2 dir not empty: ${e.code}`, from, to }; }
    fs.renameSync(from, to);
    return { ok: true, action: 'moved', from, to };
  });
  if (res.action === 'moved') {
    try { store.writeMigratedMarker(member, address, env); } catch { /* best effort; address-bearing callers still find v2 */ }
    try { fs.unlinkSync(path.join(to, '.lock')); } catch { /* lock file travelled with the dir */ }
  }
  return res.ok === false && !res.action ? { ok: false, action: 'skipped', reason: res.error, from, to } : res;
}

module.exports = { migrate };

if (require.main === module) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const address = args.find((a) => !a.startsWith('--'));
  if (!address) { process.stderr.write('usage: handoff-migrate-v2.js <full-address> [--apply]\n'); process.exit(2); }
  const r = migrate({ address, apply });
  process.stdout.write(`${JSON.stringify(r)}\n`);
  process.exit(r.ok ? 0 : 1);
}
