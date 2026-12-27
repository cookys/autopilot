'use strict';

// disk_stop_gb raising the large-disk floor in disk-guard.js.
// Fake statfs, temp AUTOPILOT_HOME, fake pool cache and seat overrides only.
// Run: node --test scripts/lib/disk-guard-stop-line.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = path.join(__dirname, 'disk-guard.js');
const GIB = 1024 ** 3;
const SEAT = 'test-seat';
const FUTURE = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString();
const PAST = new Date(Date.now() - 3600 * 1000).toISOString();

function poolCache(dispatchDefaults) {
  return {
    cache_schema: 'model-pool-cache/2',
    section_sources: {
      cloud_operators: 'builtin', data_class_policy: 'builtin',
      cn_repo_allowlist_families: 'builtin', private_code_exceptions: 'builtin',
      role_pools: 'builtin', trio: 'builtin', local_engines: 'builtin',
      runner_defaults: 'builtin', model_renames: 'builtin',
      dispatch_defaults: dispatchDefaults === undefined ? 'builtin' : 'feed',
    },
    doc: {
      schema: 'fleet.model-pool/1',
      ...(dispatchDefaults === undefined ? {} : { dispatch_defaults: dispatchDefaults }),
    },
  };
}

function run(totalGiB, freeGiB, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-stop-line-'));
  const seam = path.join(home, 'statfs.json');
  const cfg = path.join(home, 'config.json');
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  fs.writeFileSync(seam, JSON.stringify({ total_bytes: totalGiB * GIB, free_bytes: freeGiB * GIB }));
  if (opts.pool !== undefined) {
    const poolFile = path.join(home, 'model-pool.cache.json');
    fs.writeFileSync(poolFile, opts.pool);
    if (opts.staleCache) {
      const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
      fs.utimesSync(poolFile, old, old);
    }
  }
  let fleetMarker = null;
  let fleetBin = '/nonexistent-fleet';
  if (opts.fakeFleet) {
    const binDir = path.join(home, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fleetMarker = path.join(home, 'fleet-called');
    fleetBin = path.join(binDir, 'fleet');
    fs.writeFileSync(fleetBin, `#!/bin/sh\ntouch ${fleetMarker}\nsleep 5\n`);
    fs.chmodSync(fleetBin, 0o755);
  }
  if (opts.override !== undefined) {
    const dir = path.join(home, 'dispatch-config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SEAT}.json`), JSON.stringify({
      schema: 'fleet.dispatch-config-override/1',
      items: { disk_stop_gb: { value: opts.override.value, reason: 'test', until: opts.override.until, set_at: PAST } },
    }));
  }
  const env = {
    ...process.env, HOME: home, AUTOPILOT_HOME: home, AUTOPILOT_CONFIG_FILE: cfg,
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_FLEET_ADDRESS: SEAT, AUTOPILOT_FLEET_BIN: fleetBin,
    AUTOPILOT_MODEL_POOL_FEED_TIMEOUT_MS: '200',
  };
  for (const name of ['AUTOPILOT_DISK_GUARD_LARGE_MIN_GB', 'AUTOPILOT_DISK_GUARD_MIN_FREE_PCT', 'AUTOPILOT_DISK_GUARD_FLOOR_GB', 'AUTOPILOT_DISK_GUARD_EST_GB']) delete env[name];
  if (opts.minFreePctEnv != null) env.AUTOPILOT_DISK_GUARD_MIN_FREE_PCT = opts.minFreePctEnv;
  if (opts.env != null) env.AUTOPILOT_DISK_GUARD_LARGE_MIN_GB = opts.env;
  const args = [GUARD, 'check', '--path', home];
  if (opts.reclaim) args.push('--reclaim');
  if (opts.minFreePct) args.push('--min-free-pct', opts.minFreePct);
  const started = Date.now();
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 25000, env });
  r.elapsedMs = Date.now() - started;
  r.fleetCalled = fleetMarker ? fs.existsSync(fleetMarker) : null;
  fs.rmSync(home, { recursive: true, force: true });
  return r;
}

const default600 = () => JSON.stringify(poolCache({ disk_stop_gb: 600 }));

test('fleet default 600, free 500 of 2000: refuses, names 機隊預設', () => {
  const no = run(2000, 500, { pool: default600() });
  assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /< min 600G/);
  assert.match(no.stderr, /機隊預設/);
  assert.match(no.stderr, /remaining 500\.0G/);
  assert.match(no.stderr, /required 600 GiB/);
});

test('seat override 700 unexpired over default 300, free 500: refuses, names 席位覆寫 and expiry', () => {
  const no = run(2000, 500, { pool: JSON.stringify(poolCache({ disk_stop_gb: 300 })), override: { value: 700, until: FUTURE } });
  assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /< min 700G/);
  assert.match(no.stderr, /席位覆寫/);
  assert.match(no.stderr, new RegExp(FUTURE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('expired override falls back to the fleet default', () => {
  const no = run(2000, 200, { pool: JSON.stringify(poolCache({ disk_stop_gb: 300 })), override: { value: 700, until: PAST } });
  assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /< min 300G/);
  assert.doesNotMatch(no.stderr, /席位覆寫/);
  assert.match(no.stderr, /機隊預設/);
});

test('fleet default 50 never lowers the 100 floor', () => {
  const no = run(2000, 60, { pool: JSON.stringify(poolCache({ disk_stop_gb: 50 })) });
  assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /< min 100G/);
  assert.equal(run(2000, 120, { pool: JSON.stringify(poolCache({ disk_stop_gb: 50 })) }).status, 0);
});

test('fleet default 600, free 700: allows', () => {
  assert.equal(run(2000, 700, { pool: default600() }).status, 0);
});

test('broken pool cache keeps the original floor, no throw, no block beyond 100', () => {
  const no = run(2000, 60, { pool: '{not json' });
  assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /< min 100G/);
  assert.equal(run(2000, 120, { pool: '{not json' }).status, 0);
});

test('fleet default 600 with --reclaim: allows at 500', () => {
  assert.equal(run(2000, 500, { pool: default600(), reclaim: true }).status, 0);
});

test('small 300 GiB disk: disk_stop_gb does not apply', () => {
  const r = run(300, 60, { pool: default600() });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /600G|機隊預設/);
});

test('env 200 beats fleet default 600, free 500: allows', () => {
  assert.equal(run(2000, 500, { pool: default600(), env: '200' }).status, 0);
});

test('no cache: guard finishes <1s, never invokes the feed, uses the 100 floor', () => {
  const r = run(2000, 150, { fakeFleet: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.fleetCalled, false);
  assert.ok(r.elapsedMs < 1000, `elapsed ${r.elapsedMs}ms`);
});

test('stale but valid cache still applies disk_stop_gb', () => {
  const no = run(2000, 500, { pool: default600(), staleCache: true });
  assert.equal(no.status, 3, no.stderr);
  assert.match(no.stderr, /< min 600G/);
  assert.match(no.stderr, /機隊預設/);
});

test('percent threshold: broken pool cache is never read, no warning', () => {
  for (const opts of [{ minFreePct: '20' }, { minFreePctEnv: '20' }]) {
    const no = run(2000, 50, { pool: '{not json', ...opts });
    assert.equal(no.status, 3, no.stderr);
    assert.match(no.stderr, /< min 100G/);
    assert.doesNotMatch(no.stderr, /warn|model-pool/i);
  }
});

