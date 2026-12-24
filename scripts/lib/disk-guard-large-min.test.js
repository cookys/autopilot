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
