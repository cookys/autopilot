#!/usr/bin/env node
'use strict';

// disk-guard.js - refuse to create a worktree on a nearly full disk.
//
//   node scripts/lib/disk-guard.js check --path <dir> [--repo <abs>] [--min-free-pct 20] [--reclaim]
//     [--estimated-bytes N] [--fallback] [--rerun-cmd S]
//
// Exit 0 ok, 3 refused (one-line reason on stderr: free %, threshold, biggest reclaimable declared
// artifact dirs). Below the threshold it first runs `sweep` (non-dry) on the repo and re-checks.
// Disks >= 500 GiB require disk_guard.large_min_gb GiB free (default 100).
// An effective dispatch disk_stop_gb (seat override > fleet default) raises, never
// lowers, that floor; the env var above still wins outright over disk_stop_gb.
// That setting is parsed only when the large-disk rule can refuse (--reclaim never does): the
// primary disk is >= 500 GiB, or --fallback runs in lane mode so a candidate disk may be — a
// small primary then reads the setting too, so a large fallback candidate is judged by the
// configured value, not the 100 GiB default. Other branches do not read it and do not warn.
// The floor reads only the local model-pool cache — never the feed. An explicit
// --min-free-pct or AUTOPILOT_DISK_GUARD_MIN_FREE_PCT makes the threshold percent-based, so
// disk_stop_gb is not read at all then. In that mode a fallback candidate is judged by the
// percentage on its own disk too — a >= 500 GiB candidate never gets the large-disk floor —
// while the primary disk's judgment is unchanged.
// Set it in ~/.autopilot/config.json or AUTOPILOT_DISK_GUARD_LARGE_MIN_GB (env wins).
// Blank, non-numeric, or values outside 1..10000 are ignored and 100 is used.
// Smaller disks require a 25 GiB floor plus a per-lane reservation for every lane including this
// dispatch; both amounts are configurable. The per-lane reservation (fleet 01MAQ031YN7KN6CV80WHQQY7DN)
// is the checkout size plus the measured build scratch: the checkout size is --estimated-bytes, or
// the measured size of the main checkout without it; the build scratch is the biggest of up to 3
// existing dispatch worktrees' disk usage minus the checkout size, measured within a shared 2 s
// budget (du, skipped when unmeasurable). With no measurement at all the scratch is 2x the checkout
// size, at least 512 MiB; an unmeasurable checkout with a measured worktree keeps that 512 MiB
// floor too, so a tiny worktree reading never becomes the whole reservation. There is no flat 5G
// any more; AUTOPILOT_DISK_GUARD_EST_GB, when explicitly set, still wins over all of that. An
// explicit --min-free-pct or AUTOPILOT_DISK_GUARD_MIN_FREE_PCT retains the percentage rule.
// Percent-only test fixtures retain the 20% default.
// --reclaim: a disk-cleanup dispatch (fleet 01MA23GEBJB80Y5WMR4PRWKKKK). The threshold becomes
// "at least 1 GiB free" — the percentage and large-disk rules do not apply — so a P0 reclaim ticket
// can still be dispatched on a nearly full disk; below 1 GiB it still refuses.
// --estimated-bytes: what the coming checkout will write; it is taken off the free space before the
// rule is applied — the lane threshold under a measured reservation is the only exception, because
// that reservation already contains the checkout size — and the refusal names free, estimate and
// threshold. Omitted = unchanged.
// --fallback: when the lane-threshold rule (or, fleet 01MB30XNN891MBFXA979TJMBB3, the percent
// threshold) refuses the primary disk, try other roots with the same threshold on that disk's own numbers: disk_guard.fallback_roots (string array, env
// AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS ':'-separated wins), else a scan of other local filesystems'
// mount points for an existing, writable <mount>/worktrees directory (W_OK|X_OK, owner or not;
// nothing is created, no host path hardcoded; the scan accepts local disk filesystems only — ext2/3/4,
// xfs, btrfs, zfs, f2fs, bcachefs — never tmpfs, overlay, nfs, cifs or fuse; a configured root
// bypasses the scan and that filter). A candidate inside any repository working tree (a .git entry anywhere
// above it) is skipped in every sandbox mode. The first fitting root is announced on stderr as
// "disk-guard: fallback-root: <root>" and the caller re-points the worktree there; none fitting →
// refusal as below. A lane-mode refusal ends with a command that passes when copied verbatim
// (reclaim the measured build artifacts, then the caller's argv from --rerun-cmd), or, when nothing
// reclaimable covers the gap, "還差 N G，沒有可自動清的東西" — never a command that fails again.
// That reclaimable total counts only declared artifacts on the same filesystem as the primary disk,
// sized by occupied blocks (du -s -B1; a single file: st.blocks * 512), not by file length, and the
// printed command single-quotes its paths.
// Test seams: AUTOPILOT_DISK_GUARD_FAKE_STATFS = JSON file {"free_pct":[5,50]} (number or list; one value
// per statfs call, the last repeats) or {"total_bytes":..,"free_bytes":..} so no test fills a real disk;
// an optional "mounts":[{"root":..,"total_bytes":..,"free_bytes":..}] list stands in for /proc/mounts and
// answers per-root readings by longest-prefix match. AUTOPILOT_DISK_GUARD_FAKE_DU = JSON file mapping
// absolute paths to du byte readings so no test writes gigabytes.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('./build-artifacts.js');
const { configPath } = require('./config-path.js');
const { runsDir } = require('./runtime-paths.js');
const { probeAlive } = require('../dispatch-status.js');

const LARGE_MIN_DEFAULT = 100;
const LARGE_MIN_ENV = 'AUTOPILOT_DISK_GUARD_LARGE_MIN_GB';

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;
// Shared budget for one measurement round (the up-to-3 worktree du's; the checkout size du gets
// its own round). A measurement over the budget is killed and skipped, never a refusal.
const MEASURE_BUDGET_MS = 2000;
// Filesystems from /proc/mounts that may host a worktree: local disk filesystems only. Everything
// else — tmpfs, overlay, nfs, cifs, fuse and the kernel virtual ones — is never scanned. A
// configured fallback root bypasses the scan and this list entirely.
const LOCAL_FS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'bcachefs']);

// 5 -> "5", 0.500004 -> "0.5": thresholds in the refusal line stay as readable as before.
function fmtG(n) {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function parseLargeMinGb(raw) {
  if (typeof raw === 'string') {
    if (raw.trim() === '') return null;
    raw = Number(raw.trim());
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1 || raw > 10000) return null;
  return raw;
}

// Host config disk_guard.large_min_gb, overridden by AUTOPILOT_DISK_GUARD_LARGE_MIN_GB.
// Invalid values and a broken config file use 100 and say so on stderr. A missing file is the default.
// Returns { gb, stop } where stop is the disk_stop_gb entry (source/until) only when it
// raised gb above the env/config/default floor; env wins outright and never consults it.
// A pool/override that cannot be read, is broken, expired or unset leaves gb untouched.
function largeDiskMinGb({ useStopLine = true } = {}) {
  const base = () => {
    if (process.env[LARGE_MIN_ENV] != null) {
      const n = parseLargeMinGb(process.env[LARGE_MIN_ENV]);
      if (n == null) {
        process.stderr.write(`disk-guard: ${LARGE_MIN_ENV} is invalid; using 100 GiB (need a number from 1 to 10000)\n`);
        return { gb: LARGE_MIN_DEFAULT, stop: null };
      }
      return { gb: n, stop: null };
    }
    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    } catch (e) {
      if (e && e.code === 'ENOENT') return { gb: LARGE_MIN_DEFAULT, stop: null };
      process.stderr.write('disk-guard: config.json is unreadable; disk_guard.large_min_gb ignored, using 100 GiB\n');
      return { gb: LARGE_MIN_DEFAULT, stop: null };
    }
    if (!cfg || typeof cfg !== 'object') return { gb: LARGE_MIN_DEFAULT, stop: null };
    const block = cfg.disk_guard;
    if (block == null) return { gb: LARGE_MIN_DEFAULT, stop: null };
    if (typeof block !== 'object' || Array.isArray(block) || block.large_min_gb === undefined) {
      if (typeof block === 'object' && !Array.isArray(block) && block.large_min_gb === undefined) return { gb: LARGE_MIN_DEFAULT, stop: null };
      process.stderr.write('disk-guard: disk_guard.large_min_gb is invalid; using 100 GiB (need a number from 1 to 10000)\n');
      return { gb: LARGE_MIN_DEFAULT, stop: null };
    }
    const n = parseLargeMinGb(block.large_min_gb);
    if (n == null) {
      process.stderr.write('disk-guard: disk_guard.large_min_gb is invalid; using 100 GiB (need a number from 1 to 10000)\n');
      return { gb: LARGE_MIN_DEFAULT, stop: null };
    }
    return { gb: n, stop: null };
  };
  const result = base();
  if (!useStopLine || process.env[LARGE_MIN_ENV] != null) return result; // percent threshold / env wins; disk_stop_gb never consulted
  try {
    // Cache only: no feed, no network, no wait. loadCache parses and validates
    // with model-pool's own rules and ignores cache age; !ok keeps the floor.
    const cached = require('./model-pool').loadCache();
    if (!cached || !cached.ok) return result;
    const eff = require('./dispatch-config').effectiveItem('disk_stop_gb', { poolDoc: cached.doc });
    if (eff && (eff.source === 'override' || eff.source === 'default')
      && Number.isSafeInteger(eff.value) && eff.value > result.gb) {
      return { gb: eff.value, stop: { source: eff.source, until: eff.until || null } };
    }
  } catch { /* unreadable/broken/expired pool or override: keep the original floor */ }
  return result;
}

function inFlight(dir, target) {
  let files;
  try { files = fs.readdirSync(runsDir()); } catch { return { count: 0, unknown: true }; }
  let count = 0;
  const dev = fs.statSync(dir).dev;
  for (const file of files) {
    if (!file.endsWith('.manifest.json')) continue;
    const p = path.join(runsDir(), file);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > 86400000) continue;
      const m = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!m || m.artifact_type === 'plan_review_panel_manifest' || m.ended_at || m.final_status || m.pid === process.ppid || !m.worktree) continue;
      if (path.resolve(m.worktree) === path.resolve(target)) continue;
      if (fs.statSync(m.worktree).dev === dev && probeAlive(m).alive === true) count++;
    } catch { /* unreadable or vanished manifest/worktree */ }
  }
  return { count, unknown: false };
}

function configuredGb(name, fallback) {
  const value = process.env[name];
  if (value == null || !value.trim()) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Never du these (or anything under them). A size line for the directory itself is fine.
const OCCUPANT_EXCLUDE = ['.claude', '.claude-pools', '.grok'];

let fakeCalls = 0;
function freeSpace(dir) {
  const seam = process.env.AUTOPILOT_DISK_GUARD_FAKE_STATFS;
  if (seam) {
    const fake = JSON.parse(fs.readFileSync(seam, 'utf8'));
    if (Array.isArray(fake && fake.mounts)) {
      // Per-root readings stand in for per-disk statfs: the entry whose root contains dir wins.
      const hit = fake.mounts
        .filter((m) => m && typeof m.root === 'string' && Number.isFinite(m.total_bytes) && Number.isFinite(m.free_bytes))
        .filter((m) => dir === m.root || dir.startsWith(m.root.endsWith('/') ? m.root : `${m.root}/`))
        .sort((a, b) => b.root.length - a.root.length)[0];
      if (hit) return { total: hit.total_bytes, bytes: hit.free_bytes, pct: 100 * hit.free_bytes / hit.total_bytes };
    }
    if (Number.isFinite(fake.total_bytes) && Number.isFinite(fake.free_bytes)) {
      return { total: fake.total_bytes, bytes: fake.free_bytes, pct: 100 * fake.free_bytes / fake.total_bytes };
    }
    const v = fake.free_pct;
    const list = Array.isArray(v) ? v : [v];
    return { pct: list[Math.min(fakeCalls++, list.length - 1)] };
  }
  const s = fs.statfsSync(dir);
  return { total: s.blocks * s.bsize, bytes: s.bavail * s.bsize, pct: s.blocks ? (100 * s.bavail) / s.blocks : 100 };
}

function nearestExisting(p) {
  let cur = path.resolve(p);
  while (!fs.existsSync(cur)) { const up = path.dirname(cur); if (up === cur) break; cur = up; }
  return cur;
}

function human(n) {
  const u = ['B', 'K', 'M', 'G', 'T'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)}${u[i]}`;
}

function homeDir() {
  return process.env.HOME || '';
}

// True when `p` is exactly ~/.claude, ~/.claude-pools, ~/.grok, or anything under them.
function forbiddenDuRoot(p) {
  const home = homeDir();
  if (!home || !p) return false;
  let r;
  try { r = path.resolve(p); } catch { return false; }
  for (const name of OCCUPANT_EXCLUDE) {
    const ban = path.resolve(home, name);
    if (r === ban || r.startsWith(ban + path.sep)) return true;
  }
  return false;
}

// Contents under the three excluded dirs must not be listed. The dir itself may be.
function belowExcluded(p) {
  const home = homeDir();
  if (!home || !p) return false;
  let r;
  try { r = path.resolve(p); } catch { return false; }
  for (const name of OCCUPANT_EXCLUDE) {
    const ban = path.resolve(home, name);
    if (r.startsWith(ban + path.sep)) return true;
  }
  return false;
}

let uidNames;
function ownerOf(p) {
  let uid;
  try { uid = fs.statSync(p).uid; } catch { return null; }
  try {
    if (!uidNames) {
      uidNames = new Map();
      for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const parts = line.split(':');
        if (parts.length >= 3 && parts[0]) uidNames.set(Number(parts[2]), parts[0]);
      }
    }
    return uidNames.get(uid) || String(uid);
  } catch {
    return String(uid);
  }
}

function occupantRoots(repo) {
  const roots = [];
  if (process.env.HOME) roots.push(process.env.HOME);
  roots.push('/tmp');
  if (!repo) return roots;
  const nested = path.join(repo, '.claude', 'worktrees');
  if (fs.existsSync(nested)) roots.push(nested);
  let parent = '';
  try { parent = path.dirname(path.resolve(repo)); } catch { return roots; }
  if (!parent || parent === path.resolve(repo)) return roots;
  let ents = [];
  try { ents = fs.readdirSync(parent, { withFileTypes: true }); } catch { return roots; }
  const repoReal = path.resolve(repo);
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const full = path.join(parent, ent.name);
    if (path.resolve(full) === repoReal) continue;
    // Linked worktrees keep a .git file, not a .git directory.
    let st;
    try { st = fs.lstatSync(path.join(full, '.git')); } catch { continue; }
    if (st.isFile()) roots.push(full);
  }
  return roots;
}

// Up to 5 `disk-guard: occupant:` lines. Never throws; a failure prints nothing.
function printOccupants(repo) {
  try {
    const rows = [];
    const seenRoot = new Set();
    const deadline = Date.now() + 10000; // one shared budget for all roots
    for (const root of occupantRoots(repo)) {
      if (!root || forbiddenDuRoot(root)) continue;
      let key;
      try { key = path.resolve(root); } catch { continue; }
      if (seenRoot.has(key)) continue;
      if (Date.now() >= deadline) break;
      seenRoot.add(key);
      if (!fs.existsSync(root)) continue;
      const args = ['-x', '--max-depth=2', '-B1'];
      for (const name of OCCUPANT_EXCLUDE) args.push(`--exclude=${name}`);
      args.push(root);
      let out = '';
      try {
        const r = spawnSync('du', args, { timeout: Math.max(500, deadline - Date.now()), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        out = (r && r.stdout) || '';
      } catch { continue; }
      for (const line of String(out).split('\n')) {
        const m = /^(\d+)\s+(.+)$/.exec(line);
        if (!m) continue;
        const p = m[2];
        if (belowExcluded(p)) continue;
        rows.push({ bytes: Number(m[1]), p });
      }
    }
    rows.sort((a, b) => b.bytes - a.bytes || (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
    const seenPath = new Set();
    let n = 0;
    for (const row of rows) {
      if (seenPath.has(row.p)) continue;
      seenPath.add(row.p);
      const owner = ownerOf(row.p);
      if (owner == null) continue;
      process.stderr.write(`disk-guard: occupant: ${row.p} ${human(row.bytes)} ${owner}\n`);
      if (++n >= 5) break;
    }
  } catch { /* listing must not change the refusal */ }
}

// Disk usage of p in bytes, or null when unmeasurable. With AUTOPILOT_DISK_GUARD_FAKE_DU the JSON
// file maps absolute paths to readings and nothing is really measured. `deadline` is shared by one
// measurement round so up to 3 worktree du's can never exceed the budget in total.
function duBytes(p, deadline) {
  const seam = process.env.AUTOPILOT_DISK_GUARD_FAKE_DU;
  if (seam) {
    let map;
    try { map = JSON.parse(fs.readFileSync(seam, 'utf8')); } catch { return null; }
    return map && Number.isFinite(map[p]) ? map[p] : null;
  }
  let r;
  try {
    r = spawnSync('du', ['-s', '-B1', '-x', '--exclude=.git', p], { timeout: Math.max(200, deadline - Date.now()), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  } catch { return null; }
  const m = r && !r.error && r.status === 0 ? /^(\d+)\s+(.+)$/.exec(r.stdout.trim()) : null;
  return m ? Number(m[1]) : null;
}

// Occupied blocks of p: a directory via `du -s -B1` (no --apparent-size), a single file via
// st.blocks * 512 — never the file length, which a sparse file overstates. 0 when unmeasurable;
// the artifact then just does not count.
function usedBytes(p) {
  let st;
  try { st = fs.statSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.blocks * 512;
  let r;
  try {
    r = spawnSync('du', ['-s', '-B1', p], { timeout: MEASURE_BUDGET_MS, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch { return 0; }
  const m = r && !r.error && r.status === 0 ? /^(\d+)\s+(.+)$/.exec(r.stdout.trim()) : null;
  return m ? Number(m[1]) : 0;
}

// Single-quote `s` as one shell word; an embedded ' becomes '\''.
function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// Existing dispatch worktrees of this repo (schema-2 marker), at most 3. Never throws.
function dispatchWorktrees(repo) {
  let out = '';
  try {
    const r = spawnSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    out = (r && r.status === 0 && r.stdout) || '';
  } catch { return []; }
  const list = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice(9);
    try { if (fs.statSync(path.join(wt, '.autopilot-worktree')).isFile()) list.push(wt); } catch { /* not a dispatch worktree */ }
    if (list.length >= 3) break;
  }
  return list;
}

// Build scratch = an existing dispatch worktree's measured usage minus the checkout it started
// from; the biggest of up to 3. null when nothing was measurable.
function measuredScratchBytes(repo, checkoutBytes) {
  if (!repo) return null;
  const wts = dispatchWorktrees(repo);
  if (!wts.length) return null;
  const deadline = Date.now() + MEASURE_BUDGET_MS;
  let best = null;
  for (const wt of wts) {
    const used = duBytes(wt, deadline);
    if (used == null) continue;
    const scratch = checkoutBytes == null ? used : Math.max(used - checkoutBytes, 0);
    if (best == null || scratch > best) best = scratch;
  }
  return best;
}

// Per-lane reservation in GiB: checkout size plus measured build scratch; with no measurement at
// all the scratch is 2x the checkout size, at least 512 MiB. Best-effort, never throws.
function perLaneEstimateGiB(repo, checkoutEstimate) {
  let checkout = checkoutEstimate;
  try {
    if (checkout == null && repo) checkout = duBytes(repo, Date.now() + MEASURE_BUDGET_MS);
    const scratch = measuredScratchBytes(repo, checkout);
    if (scratch != null) {
      // An unmeasurable main checkout must not shrink the reservation to whatever small piece a
      // measured worktree happens to be: the estimate is then at least the larger of 512 MiB and
      // the measured worktree size (which is exactly the scratch when the checkout is unknown).
      const total = checkout == null ? Math.max(scratch, 512 * MIB) : checkout + scratch;
      return total / GIB;
    }
  } catch { /* fall through to the no-measurement floor */ }
  return Math.max(2 * (checkout || 0), 512 * MIB) / GIB;
}

// disk_guard.fallback_roots (string array, read like disk_guard.large_min_gb: env
// AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS ':'-separated wins; junk warns and counts as unset).
// Returns null when unset (the caller then scans mounts), else the root list, maybe empty.
function configFallbackRoots() {
  const env = process.env.AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS;
  if (env != null) return env.split(':').map((s) => s.trim()).filter(Boolean);
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch (e) {
    if (e && e.code !== 'ENOENT') process.stderr.write('disk-guard: config.json is unreadable; disk_guard.fallback_roots ignored\n');
    return null;
  }
  const block = cfg && cfg.disk_guard;
  if (block == null || typeof block !== 'object' || Array.isArray(block) || block.fallback_roots === undefined) return null;
  if (!Array.isArray(block.fallback_roots)) {
    process.stderr.write('disk-guard: disk_guard.fallback_roots is invalid; need an array of strings\n');
    return null;
  }
  return block.fallback_roots.filter((p) => typeof p === 'string' && p.trim());
}

// Existing directory we can actually use: writable and enterable, owner or not — an own directory
// with mode 500 still cannot hold a worktree. Nothing is ever created.
function usableDir(p) {
  let st;
  try { st = fs.statSync(p); } catch { return false; }
  if (!st.isDirectory()) return false;
  try { fs.accessSync(p, fs.constants.W_OK | fs.constants.X_OK); return true; } catch { return false; }
}

// True when `p` sits inside a repository working tree: some directory from p upwards holds a .git
// entry (a directory on a main checkout, a file in a linked worktree). A fallback location inside
// a repo is skipped in every sandbox mode; dispatch-hetero.sh keeps its own bwrap backstop.
function insideRepoTree(p) {
  let cur;
  try { cur = fs.realpathSync(p); } catch { return true; }
  for (;;) {
    try { if (fs.existsSync(path.join(cur, '.git'))) return true; } catch { return true; }
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

// Mount points of OTHER local filesystems, each with an existing <mount>/worktrees directory that
// is owned by us or writable. From AUTOPILOT_DISK_GUARD_FAKE_STATFS "mounts" when set, else Linux
// /proc/mounts. No host path is hardcoded and no directory is created.
function scannedFallbackRoots(primaryDir) {
  const seam = process.env.AUTOPILOT_DISK_GUARD_FAKE_STATFS;
  let entries;
  let seamMode = false;
  if (seam) {
    let fake;
    try { fake = JSON.parse(fs.readFileSync(seam, 'utf8')); } catch { return []; }
    // The seam's mount list stands in for /proc/mounts wholesale — including the dev filter,
    // so a fixture's "second disk" may live on the same real filesystem as the primary.
    seamMode = true;
    entries = (Array.isArray(fake && fake.mounts) ? fake.mounts : [])
      .filter((m) => m && typeof m.root === 'string' && m.root.startsWith('/'))
      // An entry may carry its own fstype (filtered by the same allowlist as real mounts);
      // without one it stands for a local disk and always passes.
      .map((m) => ({ mp: m.root, fstype: typeof m.fstype === 'string' ? m.fstype : 'seam' }));
  } else {
    let text = '';
    try { text = fs.readFileSync('/proc/mounts', 'utf8'); } catch { return []; }
    entries = text.split('\n').map((line) => line.split(' ')).filter((f) => f.length >= 3)
      .map((f) => ({ mp: f[1].replace(/\\040/g, ' ').replace(/\\134/g, '\\'), fstype: f[2] }));
  }
  let primaryDev = null;
  try { primaryDev = fs.statSync(primaryDir).dev; } catch { /* no same-fs filter then */ }
  const out = [];
  const seen = new Set();
  for (const { mp, fstype } of entries) {
    if (!mp.startsWith('/')) continue;
    // Real mounts must be a local disk filesystem; a seam entry without an explicit fstype
    // ('seam') stands for one. tmpfs, overlay, nfs, cifs and fuse never pass.
    if (fstype !== 'seam' && !LOCAL_FS.has(fstype)) continue;
    let st;
    try { st = fs.statSync(mp); } catch { continue; }
    if (!st.isDirectory()) continue;
    if (!seamMode && primaryDev != null && st.dev === primaryDev) continue; // same filesystem as the primary
    const cand = path.join(mp, 'worktrees');
    if (seen.has(cand)) continue;
    seen.add(cand);
    if (usableDir(cand)) out.push(cand);
  }
  return out;
}

function main(argv) {
  if (argv.shift() !== 'check') { process.stderr.write('usage: disk-guard.js check --path <dir> [--repo <abs>] [--min-free-pct N] [--reclaim] [--estimated-bytes N] [--fallback] [--rerun-cmd S]\n'); return 2; }
  const o = {};
  let reclaim = false;
  let fallback = false;
  while (argv.length) {
    const a = argv.shift();
    if (a === '--reclaim') { reclaim = true; continue; }
    if (a === '--fallback') { fallback = true; continue; }
    if (!['--path', '--repo', '--min-free-pct', '--estimated-bytes', '--rerun-cmd'].includes(a) || !argv.length) { process.stderr.write(`disk-guard: bad argument ${a}\n`); return 2; }
    o[a.slice(2)] = argv.shift();
  }
  if (!o.path) { process.stderr.write('disk-guard: --path required\n'); return 2; }
  const rerunCmd = o['rerun-cmd'] || null;
  const checkoutEstimate = o['estimated-bytes'] == null ? null : Number(o['estimated-bytes']);
  if (checkoutEstimate != null && (!Number.isSafeInteger(checkoutEstimate) || checkoutEstimate < 0)) { process.stderr.write('disk-guard: invalid estimated bytes\n'); return 2; }
  let min = Number(o['min-free-pct'] != null ? o['min-free-pct'] : process.env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT);
  if (!Number.isFinite(min) || min < 0 || min > 100) min = 20;
  const dir = nearestExisting(o.path);
  const repo = o.repo || lib.mainCheckoutOf(dir);

  const gib = GIB;
  let free = freeSpace(dir);
  const percent = o['min-free-pct'] != null || process.env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT != null || !Number.isFinite(free.total);
  const floor = configuredGb('AUTOPILOT_DISK_GUARD_FLOOR_GB', 25);
  const flight = !reclaim && free.total < 500 * gib && !percent ? inFlight(dir, o.path) : { count: 0, unknown: false };
  if (flight.unknown) process.stderr.write('disk-guard: in_flight unknown (manifest directory unreadable; assuming 0)\n');
  // The lane-threshold rule: floor + a per-lane reservation for every lane including this one.
  const laneMode = !reclaim && !percent && Number.isFinite(free.total) && free.total < 500 * gib;
  let estimate = 0;
  let neededFor = () => 0;
  // True when the reservation already contains the checkout size, so the bytes must not be spent
  // twice: a measured estimate (perLaneEstimateGiB) adds the checkout itself. An explicit
  // AUTOPILOT_DISK_GUARD_EST_GB estimate carries no checkout size, and no non-lane rule does,
  // so only the measured-lane case skips the deduction.
  let measuredLane = false;
  if (laneMode) {
    // An explicit AUTOPILOT_DISK_GUARD_EST_GB still wins; otherwise the reservation is measured.
    const explicitEst = configuredGb('AUTOPILOT_DISK_GUARD_EST_GB', -1);
    estimate = explicitEst >= 0 ? explicitEst : perLaneEstimateGiB(repo, checkoutEstimate);
    measuredLane = explicitEst < 0;
    neededFor = (count) => floor + estimate * (1 + count);
  }
  // Read the config/env unless the large-disk floor can never refuse: --reclaim never consults it,
  // and without --fallback only a large primary does. A small primary with --fallback reads it
  // too, so a large fallback candidate is judged by the configured value, not the 100 GiB default.
  const explicitPercent = o['min-free-pct'] != null || process.env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT != null;
  const large = !reclaim && Number.isFinite(free.total) && (free.total >= 500 * gib || (fallback && laneMode))
    ? largeDiskMinGb({ useStopLine: !explicitPercent })
    : { gb: LARGE_MIN_DEFAULT, stop: null };
  const largeMin = large.gb;
  // Checkout bytes this run will write are spent before a rule is applied. The only exception is
  // the lane threshold line: a measured lane estimate already contains the checkout size and would
  // count it twice, so spentCheckout() is 0 there. The reclaim, large-disk and percentage rules
  // always spend the estimate, so a large fallback disk is judged on the space left after checkout.
  // A percent-only fixture has no byte count to spend them from, so it keeps the plain percentage
  // rule.
  const spentCheckout = () => (measuredLane ? 0 : checkoutEstimate || 0);
  const enough = (space, count) => {
    const left = space.bytes - (checkoutEstimate || 0);
    if (reclaim) return left >= gib;
    if (space.total >= 500 * gib) return left >= largeMin * gib;
    if (!percent) return space.bytes - spentCheckout() >= neededFor(count) * gib;
    return (Number.isFinite(space.total) ? (100 * left) / space.total : space.pct) >= min;
  };
  if (enough(free, flight.count)) return 0;
  if (repo) {
    const r = lib.sweep(repo, { dryRun: false });
    lib.audit({ cmd: 'disk-guard-sweep', target: repo, removed: r.removed.length, bytes: r.removed.reduce((n, x) => n + x.bytes, 0) });
  }
  free = freeSpace(dir);
  if (enough(free, flight.count)) return 0;
  // The primary disk does not fit. With --fallback, try other roots under the same threshold on
  // that disk's own numbers (its size, its free space, its in-flight lanes): the lane mode always
  // did, and the percent mode does too (fleet 01MB30XNN891MBFXA979TJMBB3) — the workspace may live
  // on another disk. First fit wins; the caller re-points the worktree at the announced root before
  // anything is created. --reclaim never falls back (it only needs 1 GiB on any disk).
  if (fallback && !reclaim && (laneMode || percent)) {
    const configured = configFallbackRoots();
    const candidates = configured == null ? scannedFallbackRoots(dir) : configured.filter(usableDir);
    for (const cand of candidates) {
      // A fallback location inside any repository working tree is refused in every sandbox mode
      // (a worktree nested in a repo breaks sandbox binds and teardown); try the next candidate.
      if (insideRepoTree(cand)) continue;
      let space;
      try { space = freeSpace(cand); } catch { continue; }
      if (!Number.isFinite(space.total) || !Number.isFinite(space.bytes)) continue;
      const candFlight = inFlight(cand, o.path);
      // Percent mode (fleet 01MB30XNN891MBFXA979TJMBB3): the candidate is judged by the same
      // percentage on its OWN disk — a >= 500 GiB candidate is never judged by the large-disk
      // floor. Lane mode keeps the shared rule. space.total is finite (checked above).
      const candFit = percent
        ? (100 * (space.bytes - (checkoutEstimate || 0))) / space.total >= min
        : enough(space, candFlight.count);
      if (!candFit) continue;
      process.stderr.write(`disk-guard: ${human(free.bytes)} free left on ${dir}; placing this worktree under ${cand} (${human(space.bytes)} free there)\n`);
      process.stderr.write(`disk-guard: fallback-root: ${cand}\n`);
      return 0;
    }
  }
  let hint = 'none declared';
  let reclaimableTotal = 0;
  if (repo) {
    const dry = lib.sweep(repo, { dryRun: true, idleMin: 0 });
    // Only artifacts on the same filesystem as the primary disk help close THIS gap, and they
    // count at their occupied blocks (du -s -B1; a single file: st.blocks * 512), not the file
    // length a sparse file would overstate.
    let primaryDev = null;
    try { primaryDev = fs.statSync(dir).dev; } catch { /* no same-fs filter then */ }
    reclaimableTotal = dry.removed.reduce((n, x) => {
      const full = x.worktree && x.path ? path.join(x.worktree, x.path) : null;
      if (!full) return n;
      try { if (primaryDev != null && fs.statSync(full).dev !== primaryDev) return n; } catch { return n; }
      return n + usedBytes(full);
    }, 0);
    const top = dry.removed.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((x) => `${x.worktree}/${x.path} ${human(x.bytes)}`);
    if (top.length) hint = top.join(', ');
  }
  const largeDisk = !reclaim && free.total >= 500 * gib;
  const minLabel = String(largeMin);
  const reason = reclaim
    ? `free ${human(free.bytes)} < min 1G (reclaim)`
    : largeDisk ? `free ${human(free.bytes)} < min ${minLabel}G` : percent ? `free ${free.pct.toFixed(1)}% < min ${min}%` : `free ${human(free.bytes)} < need ${fmtG(neededFor(flight.count))}G (floor ${floor}G, estimate ${fmtG(estimate)}G/lane, in_flight ${flight.unknown ? 'unknown' : flight.count})`;
  // A disk-cleanup dispatch must not be dead-locked out: name the way past this refusal too.
  const fixHint = reclaim
    ? 'this check ran with --reclaim (min 1 GiB free); free at least 1 GiB and rerun'
    : 'if this is a disk-cleanup dispatch, add a whole line "Reclaim: disk" to the brief or rerun with --reclaim (min 1 GiB free)';
  const settingNote = largeDisk && large.stop
    ? `; remaining ${human(free.bytes)}; required ${minLabel} GiB; disk_stop_gb source: ${large.stop.source === 'override' ? '席位覆寫' : '機隊預設'}${large.stop.until ? ` until=${large.stop.until}` : ''}`
    : largeDisk
    ? `; remaining ${human(free.bytes)}; required ${minLabel} GiB; set disk_guard.large_min_gb or AUTOPILOT_DISK_GUARD_LARGE_MIN_GB`
    : '';
  const threshold = reclaim ? gib : largeDisk ? largeMin * gib : percent ? (free.total * min) / 100 : neededFor(flight.count) * gib;
  const estimateNote = checkoutEstimate == null || !Number.isFinite(free.bytes) ? ''
    : `; remaining ${human(free.bytes)} - estimated checkout ${human(checkoutEstimate)} < threshold ${human(threshold)}`;
  process.stderr.write(`disk-guard: refused: ${reason}${estimateNote} on ${dir}; biggest reclaimable declared artifacts: ${hint}; ${fixHint}${settingNote}\n`);
  printOccupants(repo);
  // The refusal ends with an action that passes when copied verbatim: reclaim the measured build
  // artifacts when they cover the shortfall (then the caller's own argv), or the honest gap with
  // no command — never a command that fails again.
  if (laneMode && Number.isFinite(free.bytes)) {
    const shortfallG = Math.ceil((Math.max(neededFor(flight.count) * gib - (free.bytes - spentCheckout()), 0) / gib) * 10) / 10;
    const sweepCmd = `node ${shQuote(path.join(__dirname, '..', 'reap-build-artifacts.js'))} sweep --repo ${shQuote(repo)} --idle-min 0`;
    if (repo && reclaimableTotal > 0 && reclaimableTotal >= neededFor(flight.count) * gib - (free.bytes - spentCheckout())) {
      process.stderr.write(rerunCmd
        ? `disk-guard: shortfall ${shortfallG}G; to make the rerun pass now: ${sweepCmd} && ${rerunCmd}\n`
        : `disk-guard: shortfall ${shortfallG}G; ${sweepCmd} frees about ${human(reclaimableTotal)}\n`);
    } else {
      process.stderr.write(`disk-guard: 還差 ${shortfallG}G，沒有可自動清的東西\n`);
    }
  }
  return 3;
}

process.exitCode = main(process.argv.slice(2));
