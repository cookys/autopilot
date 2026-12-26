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
for (const name of ['AUTOPILOT_DISK_GUARD_MIN_FREE_PCT', 'AUTOPILOT_DISK_GUARD_FLOOR_GB', 'AUTOPILOT_DISK_GUARD_EST_GB', 'AUTOPILOT_DISK_GUARD_FAKE_DU', 'AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS']) delete GUARD_ENV[name];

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
    // Small disks reserve the measured per-lane estimate; with nothing measurable that is the
    // 512 MiB floor, so 25.5 GiB is the one-lane threshold (25 floor + 0.5).
    assert.equal(check(400, 25).status, 3);
    assert.equal(check(400, 26).status, 0);
    // One live manifest on another filesystem adds a lane: 25 + 0.5 * 2 = 26.
    assert.equal(check(400, 25.9, { AUTOPILOT_DISPATCH_RUNS_DIR: externalRuns }).status, 3);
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
    const low = check(220, 24);
    assert.equal(low.status, 3);
    assert.match(low.stderr, /need 25\.5G/);
    for (let i = 0; i < 3; i++) {
      const wt = path.join(home, `wt${i}`);
      fs.mkdirSync(wt);
      fs.writeFileSync(path.join(runs, `${i}.manifest.json`), JSON.stringify({ pid: process.ppid, worktree: wt }));
    }
    const live = check(220, 24);
    assert.equal(live.status, 3);
    assert.match(live.stderr, /need 27G.*in_flight 3/);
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

// ---- per-lane estimate and fallback disk (fleet 01MAQ031YN7KN6CV80WHQQY7DN) --------------------

const GIB = 1024 ** 3;

function git(args) {
  return spawnSync('git', args, { encoding: 'utf8', timeout: 20000 });
}

// A repo with 3 linked dispatch worktrees (schema-2 marker), so the guard's scratch measurement
// finds them via `git worktree list`.
function repoWithDispatchWorktrees(home) {
  const repo = path.join(home, 'repo');
  git(['init', '-q', '-b', 'main', repo]);
  git(['-C', repo, 'config', 'user.email', 't@t']);
  git(['-C', repo, 'config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'x\n');
  git(['-C', repo, 'add', 'f.txt']);
  git(['-C', repo, 'commit', '-q', '-m', 'base']);
  for (let i = 0; i < 3; i++) {
    const wt = path.join(home, `wt${i}`);
    git(['-C', repo, 'worktree', 'add', '-q', '-b', `b${i}`, wt]);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree'), 'schema=2\n');
  }
  return repo;
}

test('replay 01MAQ031YN7: 42.4-42.7 GiB free, 3 lanes, 4.3 KB checkout dispatches five times', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-replay-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  // Three live lanes on the same filesystem as the planned worktree.
  for (let i = 0; i < 3; i++) {
    const lane = path.join(home, `lane${i}`);
    fs.mkdirSync(lane);
    fs.writeFileSync(path.join(runs, `lane${i}.manifest.json`), JSON.stringify({ pid: process.ppid, worktree: lane }));
  }
  const check = (freeBytes, extra = {}) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: freeBytes }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, ...extra },
    });
  };
  try {
    // The incident readings, replayed: the old flat 5G/lane rule needed 45G here and refused.
    for (const freeGiB of [42.4, 42.4, 42.7, 42.7, 42.7]) {
      const r = check(Math.round(freeGiB * GIB));
      assert.equal(r.status, 0, `${freeGiB} GiB free must dispatch: ${r.stderr}`);
    }
    // Negative control: the same numbers under the old flat 5G/lane reservation DO refuse with
    // in_flight 3 — the passes above are the fix, not a fixture that cannot refuse at all.
    const old = check(Math.round(42.4 * GIB), { AUTOPILOT_DISK_GUARD_EST_GB: '5' });
    assert.equal(old.status, 3);
    assert.match(old.stderr, /need 45G.*in_flight 3/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a large measured build scratch grows the estimate and blocks; unmeasured keeps the 512 MiB floor', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-scratch-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  const duSeam = path.join(home, 'du.json');
  fs.mkdirSync(runs);
  const repo = repoWithDispatchWorktrees(home);
  const check = (freeGiB, duMap, extra = {}) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(freeGiB * GIB) }));
    fs.writeFileSync(duSeam, JSON.stringify(duMap));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--repo', repo], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, AUTOPILOT_DISK_GUARD_FAKE_DU: duSeam, ...extra },
    });
  };
  try {
    // Measured scratch ~5 GiB/lane: 25 + 5 = 30G needed at 29G free -> refuses and says so.
    const big = { [repo]: 4300 };
    for (let i = 0; i < 3; i++) big[path.join(home, `wt${i}`)] = 5 * GIB;
    const blocked = check(29, big);
    assert.equal(blocked.status, 3);
    assert.match(blocked.stderr, /estimate 5G\/lane/);
    assert.match(blocked.stderr, /need 30G/);
    // Nothing measurable: the reservation falls back to 2x checkout, at least 512 MiB.
    const small = check(25.2, {});
    assert.equal(small.status, 3);
    assert.match(small.stderr, /estimate 0\.5G\/lane/);
    assert.equal(check(25.8, {}).status, 0, '25.8G free fits the 512 MiB floor reservation');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('fallback: a configured root that fits is announced and exported; without the flag the refusal stands', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-fb-cfg-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  const cfg = path.join(home, 'config.json');
  fs.mkdirSync(runs);
  const fb = path.join(home, 'fb');
  fs.mkdirSync(fb);
  fs.writeFileSync(cfg, JSON.stringify({ disk_guard: { fallback_roots: [fb] } }));
  const seamData = { total_bytes: 400 * GIB, free_bytes: Math.round(25.1 * GIB), mounts: [{ root: fb, total_bytes: 300 * GIB, free_bytes: 200 * GIB }] };
  fs.writeFileSync(seam, JSON.stringify(seamData));
  const env = { ...GUARD_ENV, HOME: home, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam };
  try {
    const moved = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], { encoding: 'utf8', timeout: 25000, env });
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stderr, new RegExp(`fallback-root: ${fb.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}`));
    assert.match(moved.stderr, /placing this worktree under/);
    // Negative control: the same full disk without --fallback refuses as before.
    const kept = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300'], { encoding: 'utf8', timeout: 25000, env });
    assert.equal(kept.status, 3);
    assert.doesNotMatch(kept.stderr, /fallback-root/);
    // An invalid fallback_roots warns and (with no scan candidates) refuses instead of moving.
    fs.writeFileSync(cfg, JSON.stringify({ disk_guard: { fallback_roots: 'nope' } }));
    const bad = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], { encoding: 'utf8', timeout: 25000, env });
    assert.equal(bad.status, 3);
    assert.match(bad.stderr, /fallback_roots is invalid/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('refusal with reclaimable artifacts covering the gap prints a verbatim passing command', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-reclaim-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const repo = repoWithDispatchWorktrees(home);
  // A declared 200 MB (sparse) build artifact in one worktree: enough to cover a ~0.1G gap.
  fs.mkdirSync(path.join(home, 'wt0', '.autopilot'), { recursive: true });
  const build = path.join(home, 'wt0', 'build');
  fs.mkdirSync(build);
  fs.writeFileSync(path.join(home, 'wt0', '.autopilot', 'build-artifacts.json'), JSON.stringify({ paths: ['build'] }));
  fs.closeSync(fs.openSync(path.join(build, 'big.bin'), 'w', 0o644));
  fs.truncateSync(path.join(build, 'big.bin'), 200 * 1024 * 1024);
  fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(24.9 * GIB) }));
  try {
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--repo', repo, '--estimated-bytes', '4300', '--fallback', '--rerun-cmd', 'echo rerun-it'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /shortfall [0-9.]+G; to make the rerun pass now: .*reap-build-artifacts\.js" sweep --repo ".*" --idle-min 0 && echo rerun-it/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('fallback: scanned <mount>/worktrees is used without config; nothing fitting refuses with the gap', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-fb-scan-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const disk2 = path.join(home, 'disk2');
  fs.mkdirSync(path.join(disk2, 'worktrees'), { recursive: true });
  const env = { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam };
  const check = (freeGiB, disk2FreeGiB) => {
    fs.writeFileSync(seam, JSON.stringify({
      total_bytes: 400 * GIB,
      free_bytes: Math.round(freeGiB * GIB),
      mounts: [{ root: disk2, total_bytes: 300 * GIB, free_bytes: Math.round(disk2FreeGiB * GIB) }],
    }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], { encoding: 'utf8', timeout: 25000, env });
  };
  try {
    // 25.1G on the primary, a big enough <disk2>/worktrees: the scan finds it.
    const moved = check(25.1, 200);
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stderr, new RegExp(`fallback-root: ${disk2.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}/worktrees`));
    // The second disk exists but is too small: refuse, name the gap, offer no failing command.
    const small = check(25.1, 5);
    assert.equal(small.status, 3);
    assert.match(small.stderr, /還差 .*G，沒有可自動清的東西/);
    assert.doesNotMatch(small.stderr, /reap-build-artifacts\.js/);
    // 24G, no second disk at all: the mount scan finds nothing (the seam lists no mounts).
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(24 * GIB) }));
    const alone = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], { encoding: 'utf8', timeout: 25000, env });
    assert.equal(alone.status, 3);
    assert.match(alone.stderr, /還差 [0-9.]+G，沒有可自動清的東西/);
    assert.doesNotMatch(alone.stderr, / && /);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
