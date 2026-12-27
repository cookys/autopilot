#!/usr/bin/env node
'use strict';

// disk-guard.js - refuse to create a worktree on a nearly full disk.
//
//   node scripts/lib/disk-guard.js check --path <dir> [--repo <abs>] [--min-free-pct 20] [--reclaim]
//     [--estimated-bytes N]
//
// Exit 0 ok, 3 refused (one-line reason on stderr: free %, threshold, biggest reclaimable declared
// artifact dirs). Below the threshold it first runs `sweep` (non-dry) on the repo and re-checks.
// Disks >= 500 GiB require disk_guard.large_min_gb GiB free (default 100).
// An effective dispatch disk_stop_gb (seat override > fleet default) raises, never
// lowers, that floor; the env var above still wins outright over disk_stop_gb.
// That setting is parsed only when the large-disk rule applies (not --reclaim,
// and total >= 500 GiB) and only from the local model-pool cache — never the
// feed. An explicit --min-free-pct or AUTOPILOT_DISK_GUARD_MIN_FREE_PCT makes
// the threshold percent-based, so disk_stop_gb is not read at all then.
// Set it in ~/.autopilot/config.json or AUTOPILOT_DISK_GUARD_LARGE_MIN_GB (env wins).
// Blank, non-numeric, or values outside 1..10000 are ignored and 100 is used.
// Smaller disks require a 25 GiB floor plus 5 GiB per lane including this dispatch;
// both amounts are configurable. An explicit --min-free-pct or
// AUTOPILOT_DISK_GUARD_MIN_FREE_PCT retains the percentage rule. Percent-only
// test fixtures retain the 20% default.
// --reclaim: a disk-cleanup dispatch (fleet 01MA23GEBJB80Y5WMR4PRWKKKK). The threshold becomes
// "at least 1 GiB free" — the percentage and large-disk rules do not apply — so a P0 reclaim ticket
// can still be dispatched on a nearly full disk; below 1 GiB it still refuses.
// --estimated-bytes: what the coming checkout will write; it is taken off the free space before the
// rule is applied, and the refusal names free, estimate and threshold. Omitted = unchanged.
// Test seam: AUTOPILOT_DISK_GUARD_FAKE_STATFS = JSON file {"free_pct":[5,50]} (number or list; one value
// per statfs call, the last repeats) so no test fills a real disk.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const lib = require('./build-artifacts.js');
const { configPath } = require('./config-path.js');
const { runsDir } = require('./runtime-paths.js');
const { probeAlive } = require('../dispatch-status.js');

const LARGE_MIN_DEFAULT = 100;
const LARGE_MIN_ENV = 'AUTOPILOT_DISK_GUARD_LARGE_MIN_GB';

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

function main(argv) {
  if (argv.shift() !== 'check') { process.stderr.write('usage: disk-guard.js check --path <dir> [--repo <abs>] [--min-free-pct N] [--reclaim] [--estimated-bytes N]\n'); return 2; }
  const o = {};
  let reclaim = false;
  while (argv.length) {
    const a = argv.shift();
    if (a === '--reclaim') { reclaim = true; continue; }
    if (!['--path', '--repo', '--min-free-pct', '--estimated-bytes'].includes(a) || !argv.length) { process.stderr.write(`disk-guard: bad argument ${a}\n`); return 2; }
    o[a.slice(2)] = argv.shift();
  }
  if (!o.path) { process.stderr.write('disk-guard: --path required\n'); return 2; }
  const checkoutEstimate = o['estimated-bytes'] == null ? null : Number(o['estimated-bytes']);
  if (checkoutEstimate != null && (!Number.isSafeInteger(checkoutEstimate) || checkoutEstimate < 0)) { process.stderr.write('disk-guard: invalid estimated bytes\n'); return 2; }
  let min = Number(o['min-free-pct'] != null ? o['min-free-pct'] : process.env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT);
  if (!Number.isFinite(min) || min < 0 || min > 100) min = 20;
  const dir = nearestExisting(o.path);
  const repo = o.repo || lib.mainCheckoutOf(dir);

  const gib = 1024 ** 3;
  let free = freeSpace(dir);
  const percent = o['min-free-pct'] != null || process.env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT != null || !Number.isFinite(free.total);
  const floor = configuredGb('AUTOPILOT_DISK_GUARD_FLOOR_GB', 25);
  const estimate = configuredGb('AUTOPILOT_DISK_GUARD_EST_GB', 5);
  const flight = !reclaim && free.total < 500 * gib && !percent ? inFlight(dir, o.path) : { count: 0, unknown: false };
  if (flight.unknown) process.stderr.write('disk-guard: in_flight unknown (manifest directory unreadable; assuming 0)\n');
  const needed = floor + estimate * (1 + flight.count);
  // Skip the config/env read unless the large-disk floor can actually refuse.
  const explicitPercent = o['min-free-pct'] != null || process.env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT != null;
  const large = !reclaim && Number.isFinite(free.total) && free.total >= 500 * gib
    ? largeDiskMinGb({ useStopLine: !explicitPercent })
    : { gb: LARGE_MIN_DEFAULT, stop: null };
  const largeMin = large.gb;
  const enough = (space) => {
    // The bytes this checkout will write are spent before the rule is applied. A percent-only
    // fixture has no byte count to spend them from, so it keeps the plain percentage rule.
    const left = space.bytes - (checkoutEstimate || 0);
    if (reclaim) return left >= gib;
    if (space.total >= 500 * gib) return left >= largeMin * gib;
    if (!percent) return left >= needed * gib;
    return (Number.isFinite(space.total) ? (100 * left) / space.total : space.pct) >= min;
  };
  if (enough(free)) return 0;
  if (repo) {
    const r = lib.sweep(repo, { dryRun: false });
    lib.audit({ cmd: 'disk-guard-sweep', target: repo, removed: r.removed.length, bytes: r.removed.reduce((n, x) => n + x.bytes, 0) });
  }
  free = freeSpace(dir);
  if (enough(free)) return 0;
  let hint = 'none declared';
  if (repo) {
    const dry = lib.sweep(repo, { dryRun: true, idleMin: 0 });
    const top = dry.removed.sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((x) => `${x.worktree}/${x.path} ${human(x.bytes)}`);
    if (top.length) hint = top.join(', ');
  }
  const largeDisk = !reclaim && free.total >= 500 * gib;
  const minLabel = String(largeMin);
  const reason = reclaim
    ? `free ${human(free.bytes)} < min 1G (reclaim)`
    : largeDisk ? `free ${human(free.bytes)} < min ${minLabel}G` : percent ? `free ${free.pct.toFixed(1)}% < min ${min}%` : `free ${human(free.bytes)} < need ${needed}G (floor ${floor}G, estimate ${estimate}G/lane, in_flight ${flight.unknown ? 'unknown' : flight.count})`;
  // A disk-cleanup dispatch must not be dead-locked out: name the way past this refusal too.
  const fixHint = reclaim
    ? 'this check ran with --reclaim (min 1 GiB free); free at least 1 GiB and rerun'
    : 'if this is a disk-cleanup dispatch, add a whole line "Reclaim: disk" to the brief or rerun with --reclaim (min 1 GiB free)';
  const settingNote = largeDisk && large.stop
    ? `; remaining ${human(free.bytes)}; required ${minLabel} GiB; disk_stop_gb source: ${large.stop.source === 'override' ? '席位覆寫' : '機隊預設'}${large.stop.until ? ` until=${large.stop.until}` : ''}`
    : largeDisk
    ? `; remaining ${human(free.bytes)}; required ${minLabel} GiB; set disk_guard.large_min_gb or AUTOPILOT_DISK_GUARD_LARGE_MIN_GB`
    : '';
  const threshold = reclaim ? gib : largeDisk ? largeMin * gib : percent ? (free.total * min) / 100 : needed * gib;
  const estimateNote = checkoutEstimate == null || !Number.isFinite(free.bytes) ? ''
    : `; remaining ${human(free.bytes)} - estimated checkout ${human(checkoutEstimate)} < threshold ${human(threshold)}`;
  process.stderr.write(`disk-guard: refused: ${reason}${estimateNote} on ${dir}; biggest reclaimable declared artifacts: ${hint}; ${fixHint}${settingNote}\n`);
  printOccupants(repo);
  return 3;
}

process.exitCode = main(process.argv.slice(2));
