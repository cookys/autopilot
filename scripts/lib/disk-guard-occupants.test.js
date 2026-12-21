'use strict';

// Refusal (exit 3) also names disk occupants. Sandbox HOME only; never the real home.
// Run: node --test scripts/lib/disk-guard-occupants.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARD = process.env.DISK_GUARD_TEST_SCRIPT || path.join(__dirname, 'disk-guard.js');

// Keep host threshold and reservation overrides from changing the defaults under test.
const GUARD_ENV = { ...process.env };
for (const name of ['AUTOPILOT_DISK_GUARD_MIN_FREE_PCT', 'AUTOPILOT_DISK_GUARD_FLOOR_GB', 'AUTOPILOT_DISK_GUARD_EST_GB']) delete GUARD_ENV[name];

test('large disks use 100 GiB available; smaller disks use the lane reservation', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-capacity-'));
  const seam = path.join(home, 'statfs.json');
  const runs = path.join(home, 'runs');
  const externalRuns = path.join(home, 'external-runs');
  const worktree = path.join(home, 'external-worktree');
  const gib = 1024 ** 3;
  try {
    for (const dir of [runs, externalRuns, worktree]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(externalRuns, 'live.manifest.json'), JSON.stringify({ pid: process.ppid, worktree }));
    GUARD_ENV.AUTOPILOT_DISPATCH_RUNS_DIR = externalRuns;
    function check(total, free, extra = {}) {
      fs.writeFileSync(seam, JSON.stringify({ total_bytes: total * gib, free_bytes: free * gib, free_pct: 100 * free / total }));
      return spawnSync(process.execPath, [GUARD, 'check', '--path', home], {
        encoding: 'utf8', timeout: 25000,
        env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, ...extra },
      });
    }
    assert.equal(check(2800, 584).status, 0);
    assert.equal(check(2800, 100).status, 0);
    assert.equal(check(2800, 99).status, 3);
    assert.equal(check(400, 29).status, 3);
    assert.equal(check(400, 30, { AUTOPILOT_DISPATCH_RUNS_DIR: externalRuns }).status, 3);
    assert.equal(check(400, 30).status, 0);
  } finally {
    delete GUARD_ENV.AUTOPILOT_DISPATCH_RUNS_DIR;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('small disk reservations account for live same-filesystem manifests and overrides', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-lanes-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const gib = 1024 ** 3;
  const check = (total, free, extra = {}) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: total * gib, free_bytes: free * gib }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, ...extra },
    });
  };
  try {
    assert.equal(check(220, 39.6).status, 0);
    const low = check(220, 29);
    assert.equal(low.status, 3);
    assert.match(low.stderr, /need 30G/);
    for (let i = 0; i < 3; i++) {
      const wt = path.join(home, `wt${i}`);
      fs.mkdirSync(wt);
      fs.writeFileSync(path.join(runs, `${i}.manifest.json`), JSON.stringify({ pid: process.ppid, worktree: wt }));
    }
    const live = check(220, 39.6);
    assert.equal(live.status, 3);
    assert.match(live.stderr, /need 45G.*in_flight 3/);
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(runs, `${i}.manifest.json`), JSON.stringify({ pid: 2147483647, worktree: path.join(home, `wt${i}`) }));
    assert.equal(check(220, 39.6).status, 0);
    assert.equal(check(1024, 99).status, 3);
    assert.equal(check(1024, 101).status, 0);
    assert.equal(check(220, 39.6, { AUTOPILOT_DISK_GUARD_FLOOR_GB: '40' }).status, 3);
    assert.equal(check(220, 39.6, { AUTOPILOT_DISK_GUARD_MIN_FREE_PCT: '20' }).status, 3);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('refusal prints occupant lines from a sandbox HOME', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-home-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-path-'));
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  const seam = path.join(home, 'statfs.json');
  try {
    fs.mkdirSync(path.join(home, 'sub'));
    fs.writeFileSync(path.join(home, 'sub', 'big.bin'), Buffer.alloc(1024 * 1024, 1));
    fs.writeFileSync(seam, JSON.stringify({ free_pct: 5 }));
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', dir, '--min-free-pct', '20'], {
      encoding: 'utf8',
      timeout: 25000,
      env: {
        ...GUARD_ENV,
        HOME: home,
        AUTOPILOT_DISPATCH_RUNS_DIR: runs,
        AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam,
      },
    });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /disk-guard: refused: free 5\.0% < min 20%/);
    assert.match(r.stderr, /^disk-guard: occupant: /m);
    const occ = r.stderr.split('\n').filter((l) => l.startsWith('disk-guard: occupant: '));
    assert.ok(occ.length >= 1 && occ.length <= 5);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('occupants never list anything below ~/.claude, ~/.claude-pools, ~/.grok', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-excl-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-occ-path-'));
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  const seam = path.join(home, 'statfs.json');
  try {
    for (const d of ['.claude', '.claude-pools', '.grok']) {
      fs.mkdirSync(path.join(home, d, 'secretsub'), { recursive: true });
      fs.writeFileSync(path.join(home, d, 'secretsub', 'x.bin'), Buffer.alloc(2 * 1024 * 1024, 1));
    }
    fs.writeFileSync(seam, JSON.stringify({ free_pct: 5 }));
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', dir, '--min-free-pct', '20'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 3);
    assert.doesNotMatch(r.stderr, /secretsub/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
