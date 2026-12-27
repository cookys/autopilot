'use strict';

// Per-host large-disk free floor (disk_guard.large_min_gb / AUTOPILOT_DISK_GUARD_LARGE_MIN_GB).
// Fake statfs and a fake HOME only. Never reads the real home or a live fleet.
// Run: node --test scripts/lib/disk-guard-large-min.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = path.join(__dirname, 'disk-guard.js');
const GIB = 1024 ** 3;

function run(totalGiB, freeGiB, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-large-min-'));
  const seam = path.join(home, 'statfs.json');
  const cfg = path.join(home, 'config.json');
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  fs.writeFileSync(seam, JSON.stringify({ total_bytes: totalGiB * GIB, free_bytes: freeGiB * GIB }));
  if (opts.config !== undefined) fs.writeFileSync(cfg, opts.config);
  const env = { ...process.env, HOME: home, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, AUTOPILOT_DISPATCH_RUNS_DIR: runs };
  for (const name of ['AUTOPILOT_DISK_GUARD_LARGE_MIN_GB', 'AUTOPILOT_DISK_GUARD_MIN_FREE_PCT', 'AUTOPILOT_DISK_GUARD_FLOOR_GB', 'AUTOPILOT_DISK_GUARD_EST_GB']) delete env[name];
  if (opts.env != null) env.AUTOPILOT_DISK_GUARD_LARGE_MIN_GB = opts.env;
  const args = [GUARD, 'check', '--path', home];
  if (opts.reclaim) args.push('--reclaim');
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 25000, env });
  fs.rmSync(home, { recursive: true, force: true });
  return r;
}

test('a: env 40 and 60 GiB free allows; 35 GiB free refuses and names 40G', () => {
  const ok = run(1000, 60, { env: '40' });
  assert.equal(ok.status, 0, ok.stderr);
  const no = run(1000, 35, { env: '40' });
  assert.equal(no.status, 3);
  assert.match(no.stderr, /< min 40G/);
});

test('a2: env 200 and 150 GiB free refuses with 200G, remaining, required, and the setting names', () => {
  const no = run(1000, 150, { env: '200' });
  assert.equal(no.status, 3);
  assert.match(no.stderr, /< min 200G/);
  assert.match(no.stderr, /remaining 150\.0G/);
  assert.match(no.stderr, /required 200 GiB/);
  assert.match(no.stderr, /disk_guard\.large_min_gb/);
  assert.match(no.stderr, /AUTOPILOT_DISK_GUARD_LARGE_MIN_GB/);
});

test('b: unset and 60 GiB free refuses with 100G; unset and 120 GiB free allows', () => {
  const no = run(1000, 60);
  assert.equal(no.status, 3);
  assert.match(no.stderr, /< min 100G/);
  assert.equal(run(1000, 120).status, 0);
});

test('c: reclaim with large min 40 still allows 2 GiB and refuses 0.5 GiB', () => {
  assert.equal(run(1000, 2, { env: '40', reclaim: true }).status, 0);
  const no = run(1000, 0.5, { env: '40', reclaim: true });
  assert.equal(no.status, 3);
  assert.match(no.stderr, /min 1G \(reclaim\)/);
  assert.doesNotMatch(no.stderr, /< min 40G/);
});

test('d: each invalid value with 60 GiB free refuses at the default 100G', () => {
  for (const env of ['', '   ', 'nope', '0', '-3', '0.5', '10001']) {
    const no = run(1000, 60, { env });
    assert.equal(no.status, 3, `env ${JSON.stringify(env)} status ${no.status} ${no.stderr}`);
    assert.match(no.stderr, /< min 100G/, env);
    assert.match(no.stderr, /invalid/, env);
  }
});

test('e: a 200 GiB disk ignores the large-disk setting', () => {
  const withSet = run(200, 20, { env: '40' });
  const without = run(200, 20);
  assert.equal(withSet.status, 3);
  assert.equal(without.status, 3);
  const reason = (s) => s.split(' on ')[0];
  assert.equal(reason(withSet.stderr), reason(without.stderr));
  assert.match(withSet.stderr, /need \d/);
  assert.doesNotMatch(withSet.stderr, /disk_guard\.large_min_gb/);
  assert.equal(run(200, 40, { env: '40' }).status, 0);
  assert.equal(run(200, 40).status, 0);
});

test('f: config and env each apply; env wins when both are set', () => {
  const fromFile = run(1000, 35, { config: JSON.stringify({ disk_guard: { large_min_gb: 40 } }) });
  assert.equal(fromFile.status, 3);
  assert.match(fromFile.stderr, /< min 40G/);
  const fromEnv = run(1000, 35, { env: '40' });
  assert.equal(fromEnv.status, 3);
  assert.match(fromEnv.stderr, /< min 40G/);
  const both = run(1000, 150, { env: '200', config: JSON.stringify({ disk_guard: { large_min_gb: 40 } }) });
  assert.equal(both.status, 3);
  assert.match(both.stderr, /< min 200G/);
  assert.match(both.stderr, /required 200 GiB/);
});

test('broken config file uses 100 and says so', () => {
  const no = run(1000, 60, { config: '{not json' });
  assert.equal(no.status, 3);
  assert.match(no.stderr, /unreadable/);
  assert.match(no.stderr, /< min 100G/);
});

test('g: invalid large min is unread on reclaim and on a small disk', () => {
  const reclaim = run(1000, 0.5, { env: '0', reclaim: true });
  assert.equal(reclaim.status, 3);
  assert.match(reclaim.stderr, /min 1G \(reclaim\)/);
  assert.doesNotMatch(reclaim.stderr, /AUTOPILOT_DISK_GUARD_LARGE_MIN_GB/);
  const small = run(200, 10, { env: '0' });
  assert.equal(small.status, 3);
  assert.doesNotMatch(small.stderr, /AUTOPILOT_DISK_GUARD_LARGE_MIN_GB/);
  const large = run(1000, 60, { env: '0' });
  assert.equal(large.status, 3);
  assert.match(large.stderr, /AUTOPILOT_DISK_GUARD_LARGE_MIN_GB is invalid; using 100 GiB/);
  assert.match(large.stderr, /< min 100G/);
});

// Lane-mode reservation (fleet 01MAQ031YN7KN6CV80WHQQY7DN) vs the large-disk floor: the measured
// lane reservation already contains the checkout size, so the lane threshold line does not spend
// the estimate again — but the reclaim, large-disk and percentage rules always do. A small primary
// with a large fallback candidate must be judged on the free space left AFTER the checkout.
// Fixture: 400 GiB primary, a 3 GiB checkout (-> 2x = 6 GiB/lane reservation, 25+6 = 31 GiB lane
// threshold), and an optional fallback root whose own disk reads 600 GiB total.
function runLane(opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-lane-large-'));
  const seam = path.join(home, 'statfs.json');
  const cfg = path.join(home, 'config.json');
  const runs = path.join(home, 'runs');
  const fb = path.join(home, 'fb-worktrees');
  fs.mkdirSync(runs);
  fs.mkdirSync(fb);
  const seamData = { total_bytes: 400 * GIB, free_bytes: Math.round(opts.primaryFreeGiB * GIB) };
  if (opts.fbFreeGiB != null) {
    seamData.mounts = [{ root: fb, total_bytes: 600 * GIB, free_bytes: Math.round(opts.fbFreeGiB * GIB) }];
  }
  fs.writeFileSync(seam, JSON.stringify(seamData));
  if (opts.config !== undefined) fs.writeFileSync(cfg, opts.config);
  const env = { ...process.env, HOME: home, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam };
  for (const name of ['AUTOPILOT_DISK_GUARD_LARGE_MIN_GB', 'AUTOPILOT_DISK_GUARD_MIN_FREE_PCT', 'AUTOPILOT_DISK_GUARD_FLOOR_GB', 'AUTOPILOT_DISK_GUARD_EST_GB', 'AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS', 'AUTOPILOT_DISK_GUARD_FAKE_DU']) delete env[name];
  // The candidate is configured, not scanned: the scan only finds <mount>/worktrees directories,
  // while the fixture's seam entry answers statfs for the fallback root itself.
  env.AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS = fb;
  const args = [GUARD, 'check', '--path', home, '--estimated-bytes', String(3 * GIB)];
  if (opts.fallback) args.push('--fallback');
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 25000, env });
  fs.rmSync(home, { recursive: true, force: true });
  return r;
}

test('lane mode: a measured reservation blocks a small primary without spending the checkout twice', () => {
  // The reservation already contains the 3 GiB checkout, so 31 GiB free passes the 31 GiB
  // threshold; a naive extra deduction of the estimate would refuse here.
  assert.equal(runLane({ primaryFreeGiB: 31 }).status, 0);
  const no = runLane({ primaryFreeGiB: 30 });
  assert.equal(no.status, 3);
  assert.match(no.stderr, /need 31G/);
  assert.match(no.stderr, /estimate 6G\/lane/);
});

test('lane mode: a large fallback disk spends the checkout before the 100 GiB floor is applied', () => {
  // Free exactly at the large-disk floor: after the 3 GiB checkout only 97 GiB remain, below the
  // floor -> the candidate must be refused and the dispatch fails overall.
  const atFloor = runLane({ primaryFreeGiB: 30, fallback: true, fbFreeGiB: 100 });
  assert.equal(atFloor.status, 3, atFloor.stderr);
  assert.doesNotMatch(atFloor.stderr, /fallback-root/);
  // Floor plus the checkout: the checkout fits above the floor -> the candidate is used.
  const above = runLane({ primaryFreeGiB: 30, fallback: true, fbFreeGiB: 103 });
  assert.equal(above.status, 0, above.stderr);
  assert.match(above.stderr, /fallback-root/);
});
