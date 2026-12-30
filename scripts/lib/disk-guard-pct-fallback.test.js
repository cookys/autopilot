'use strict';

// Percent-mode fallback (fleet 01MB30XNN891MBFXA979TJMBB3): when an explicit
// --min-free-pct refuses the primary disk, --fallback tries the other roots on
// THEIR OWN disk's numbers under the SAME percentage threshold; a candidate disk
// of 500 GiB or more is still judged by the percentage, not the large-disk floor.
// --reclaim never falls back. Fake statfs (the mounts seam) and a fake HOME only —
// no test fills a real disk and nothing reads the live home or fleet.
// Run: node --test scripts/lib/disk-guard-pct-fallback.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = path.join(__dirname, 'disk-guard.js');
const GIB = 1024 ** 3;

// The mounts seam gives each dir its own disk numbers: `primary` (the --path dir)
// and `fb` (the configured fallback root) stand in for two filesystems. Percentages
// are exact: free_bytes = round(total * pct / 100) and total stays a multiple that
// keeps 100 * free / total integral.
function runPct({ primaryTotalGiB = 200, primaryFreePct, fbTotalGiB = 600, fbFreePct, fallback = false, reclaim = false, pct = 18 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-pct-fb-'));
  const seam = path.join(home, 'statfs.json');
  const cfg = path.join(home, 'config.json');
  const runs = path.join(home, 'runs');
  const primary = path.join(home, 'primary');
  const fb = path.join(home, 'fb-worktrees');
  fs.mkdirSync(runs);
  fs.mkdirSync(primary);
  fs.mkdirSync(fb);
  fs.writeFileSync(seam, JSON.stringify({
    mounts: [
      { root: primary, total_bytes: primaryTotalGiB * GIB, free_bytes: Math.round(primaryTotalGiB * GIB * primaryFreePct / 100) },
      { root: fb, total_bytes: fbTotalGiB * GIB, free_bytes: Math.round(fbTotalGiB * GIB * fbFreePct / 100) },
    ],
  }));
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_CONFIG_FILE: cfg,
    AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam,
    AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS: fb, // configured, not scanned
  };
  for (const name of ['AUTOPILOT_DISK_GUARD_LARGE_MIN_GB', 'AUTOPILOT_DISK_GUARD_MIN_FREE_PCT', 'AUTOPILOT_DISK_GUARD_FLOOR_GB', 'AUTOPILOT_DISK_GUARD_EST_GB', 'AUTOPILOT_DISK_GUARD_FAKE_DU']) delete env[name];
  const args = [GUARD, 'check', '--path', primary, '--min-free-pct', String(pct)];
  if (reclaim) args.push('--reclaim');
  if (fallback) args.push('--fallback');
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60000, env });
  fs.rmSync(home, { recursive: true, force: true });
  return r;
}

test('a: primary 16% below the 18% threshold, candidate 50%, --fallback: passes and announces the fallback root', () => {
  const r = runPct({ primaryFreePct: 16, fbFreePct: 50, fallback: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /disk-guard: fallback-root: .*fb-worktrees/);
  assert.match(r.stderr, /placing this worktree under/);
  assert.doesNotMatch(r.stderr, /refused/);
});

test('b: the candidate is below the same threshold too: refused, no fallback root', () => {
  const r = runPct({ primaryFreePct: 16, fbFreePct: 16, fallback: true });
  assert.equal(r.status, 3, r.stderr);
  assert.doesNotMatch(r.stderr, /fallback-root/);
  assert.match(r.stderr, /free 16\.0% < min 18%/);
});

test('c: without --fallback the refusal is unchanged', () => {
  const r = runPct({ primaryFreePct: 16, fbFreePct: 50 });
  assert.equal(r.status, 3, r.stderr);
  assert.doesNotMatch(r.stderr, /fallback-root/);
  assert.match(r.stderr, /free 16\.0% < min 18%/);
});

test('d: a >= 500 GiB candidate is judged by the percentage, not the large-disk floor', () => {
  // 15% of 1000 GiB is 150 GiB free — above the default 100 GiB floor, so a largeMin
  // judgment would allow it; the percentage (15 < 18) must refuse.
  const low = runPct({ primaryFreePct: 16, fbTotalGiB: 1000, fbFreePct: 15, fallback: true });
  assert.equal(low.status, 3, low.stderr);
  assert.doesNotMatch(low.stderr, /fallback-root/);
  assert.match(low.stderr, /free 16\.0% < min 18%/);
  // At 19% the same 1000 GiB candidate passes — the threshold is exactly the percentage.
  const high = runPct({ primaryFreePct: 16, fbTotalGiB: 1000, fbFreePct: 19, fallback: true });
  assert.equal(high.status, 0, high.stderr);
  assert.match(high.stderr, /disk-guard: fallback-root: .*fb-worktrees/);
});

test('e: the threshold is not lowered: 17% primary and 17% candidate refuse', () => {
  const r = runPct({ primaryFreePct: 17, fbFreePct: 17, fallback: true });
  assert.equal(r.status, 3, r.stderr);
  assert.doesNotMatch(r.stderr, /fallback-root/);
});

test('e2: a primary exactly at the threshold passes without any fallback', () => {
  const r = runPct({ primaryFreePct: 18, fbFreePct: 0 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /fallback-root/);
});

test('f: --reclaim never falls back, even with --fallback', () => {
  // 0.5 GiB free on the primary is below the 1 GiB reclaim minimum; the healthy
  // candidate must not rescue a disk-cleanup dispatch.
  const r = runPct({ primaryFreePct: 0.25, fbFreePct: 50, fallback: true, reclaim: true });
  assert.equal(r.status, 3, r.stderr);
  assert.doesNotMatch(r.stderr, /fallback-root/);
  assert.match(r.stderr, /min 1G \(reclaim\)/);
});

test('g: a healthy percent primary passes plain, nothing announced', () => {
  const r = runPct({ primaryFreePct: 50 });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /fallback-root/);
});
