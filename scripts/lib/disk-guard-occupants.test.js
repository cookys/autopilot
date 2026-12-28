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

// Write `total` real, non-sparse bytes to `file` so `du -s -B1` and the file length agree.
function writeRealBytes(file, total) {
  const buf = Buffer.alloc(8 * 1024 * 1024, 0x5a);
  const fd = fs.openSync(file, 'w', 0o644);
  for (let n = 0; n < total; n += buf.length) fs.writeSync(fd, buf);
  fs.closeSync(fd);
}

// A repo with one linked worktree that declares a build artifact but carries no dispatch marker,
// so the guard's scratch measurement ignores it: the estimate stays at the 512 MiB floor and the
// artifact's size only moves the reclaimable total. Used by the reclaimable-size tests.
function repoWithDeclaredArtifact(home, name = 'repo') {
  const repo = path.join(home, name);
  git(['init', '-q', '-b', 'main', repo]);
  git(['-C', repo, 'config', 'user.email', 't@t']);
  git(['-C', repo, 'config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'x\n');
  git(['-C', repo, 'add', 'f.txt']);
  git(['-C', repo, 'commit', '-q', '-m', 'base']);
  const wt = path.join(home, 'wt');
  git(['-C', repo, 'worktree', 'add', '-q', '-b', 'b0', wt]);
  fs.mkdirSync(path.join(wt, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.autopilot', 'build-artifacts.json'), JSON.stringify({ paths: ['build'] }));
  return { repo, wt };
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
  // A declared build artifact in one worktree: enough occupied blocks to cover a ~0.1G gap. The
  // worktree keeps no dispatch marker, so the guard's scratch estimate stays at the 512 MiB floor
  // and the artifact's size only moves the reclaimable total.
  fs.mkdirSync(path.join(home, 'wt0', '.autopilot'), { recursive: true });
  fs.rmSync(path.join(home, 'wt0', '.autopilot-worktree'), { force: true });
  const build = path.join(home, 'wt0', 'build');
  fs.mkdirSync(build);
  fs.writeFileSync(path.join(home, 'wt0', '.autopilot', 'build-artifacts.json'), JSON.stringify({ paths: ['build'] }));
  writeRealBytes(path.join(build, 'big.bin'), 128 * 1024 * 1024);
  fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(24.9 * GIB) }));
  try {
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--repo', repo, '--estimated-bytes', '4300', '--fallback', '--rerun-cmd', 'echo rerun-it'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /shortfall [0-9.]+G; to make the rerun pass now: .*reap-build-artifacts\.js' sweep --repo '.*' --idle-min 0 && echo rerun-it/);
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

// ---- six fixes for the disk switch (fleet 01MAQ031YN7KN6CV80WHQQY7DN) ---------------------------

// 1. A large fallback candidate is judged by the configured disk_guard.large_min_gb, not 100 GiB.
test('a large fallback candidate uses the configured large_min_gb even when the primary is small', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-largemin1-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const cand = path.join(home, 'cand');
  fs.mkdirSync(path.join(cand, 'worktrees'), { recursive: true });
  const check = (freeGiB, candFreeGiB, extra = {}) => {
    fs.writeFileSync(seam, JSON.stringify({
      total_bytes: 400 * GIB,
      free_bytes: Math.round(freeGiB * GIB),
      mounts: [{ root: cand, total_bytes: 1000 * GIB, free_bytes: Math.round(candFreeGiB * GIB) }],
    }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, ...extra },
    });
  };
  try {
    // The candidate is a large disk with 150G free: the configured 200G threshold refuses it and
    // the guard falls through to the plain refusal. Under the 100G default it wrongly fits.
    const refused = check(25.1, 150, { AUTOPILOT_DISK_GUARD_LARGE_MIN_GB: '200' });
    assert.equal(refused.status, 3, refused.stderr);
    assert.doesNotMatch(refused.stderr, /fallback-root/);
    // 250G free clears the configured 200G threshold and the worktree moves there.
    const moved = check(25.1, 250, { AUTOPILOT_DISK_GUARD_LARGE_MIN_GB: '200' });
    assert.equal(moved.status, 0, moved.stderr);
    assert.match(moved.stderr, /fallback-root/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 2. A fallback candidate inside any repository working tree is skipped in every sandbox mode.
test('fallback candidates inside a repository working tree are skipped in every sandbox mode', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-norepo2-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const nestedRepo = path.join(home, 'nested-repo');
  git(['init', '-q', '-b', 'main', nestedRepo]);
  git(['-C', nestedRepo, 'config', 'user.email', 't@t']);
  git(['-C', nestedRepo, 'config', 'user.name', 't']);
  const inRepo = path.join(nestedRepo, 'pool');
  fs.mkdirSync(path.join(inRepo, 'worktrees'), { recursive: true });
  const clean = path.join(home, 'clean');
  fs.mkdirSync(path.join(clean, 'worktrees'), { recursive: true });
  const seamData = {
    total_bytes: 400 * GIB,
    free_bytes: Math.round(25.1 * GIB),
    mounts: [
      { root: inRepo, total_bytes: 300 * GIB, free_bytes: 200 * GIB },
      { root: clean, total_bytes: 300 * GIB, free_bytes: 200 * GIB },
    ],
  };
  const env = { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam };
  try {
    // The scan finds only the candidate outside every repo; the in-repo pool is skipped.
    fs.writeFileSync(seam, JSON.stringify(seamData));
    const scanned = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], { encoding: 'utf8', timeout: 25000, env });
    assert.equal(scanned.status, 0, scanned.stderr);
    assert.match(scanned.stderr, new RegExp(`fallback-root: ${clean.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}/worktrees`));
    assert.doesNotMatch(scanned.stderr, /fallback-root:.*pool/);
    // A configured root inside a repo is refused the same way, leaving the plain refusal.
    const cfg = path.join(home, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ disk_guard: { fallback_roots: [inRepo] } }));
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(25.1 * GIB) }));
    const configured = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], {
      encoding: 'utf8', timeout: 25000, env: { ...env, AUTOPILOT_CONFIG_FILE: cfg },
    });
    assert.equal(configured.status, 3, configured.stderr);
    assert.doesNotMatch(configured.stderr, /fallback-root/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A configured fallback root that is a symlink into a repository working tree is skipped too:
// the check must resolve the link before walking up for .git.
test('fallback: a configured root symlinked into a repo is skipped, next candidate used', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-fb-symlink-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  const cfg = path.join(home, 'config.json');
  fs.mkdirSync(runs);
  const targetRepo = path.join(home, 'target-repo');
  git(['init', '-q', '-b', 'main', targetRepo]);
  const inside = path.join(targetRepo, 'pool');
  fs.mkdirSync(inside);
  const link = path.join(home, 'link');
  fs.symlinkSync(inside, link, 'dir');
  const clean = path.join(home, 'clean');
  fs.mkdirSync(clean);
  fs.writeFileSync(cfg, JSON.stringify({ disk_guard: { fallback_roots: [link, clean] } }));
  fs.writeFileSync(seam, JSON.stringify({
    total_bytes: 400 * GIB,
    free_bytes: Math.round(25.1 * GIB),
    mounts: [
      { root: link, total_bytes: 300 * GIB, free_bytes: 200 * GIB },
      { root: clean, total_bytes: 300 * GIB, free_bytes: 200 * GIB },
    ],
  }));
  try {
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_CONFIG_FILE: cfg, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`fallback-root: ${clean.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}`));
    assert.doesNotMatch(r.stderr, new RegExp(`fallback-root: ${link.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}$`, 'm'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 3. The mount scan accepts local disk filesystems only; fake seam mounts carry an fstype too.
test('the fallback mount scan accepts local disk filesystems only', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-localfs3-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const nfs = path.join(home, 'nfs-mount');
  const overlay = path.join(home, 'overlay-mount');
  const ext4 = path.join(home, 'ext4-mount');
  for (const d of [nfs, overlay, ext4]) fs.mkdirSync(path.join(d, 'worktrees'), { recursive: true });
  const env = { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam };
  const check = (mounts) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(25.1 * GIB), mounts }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], { encoding: 'utf8', timeout: 25000, env });
  };
  try {
    // nfs and overlay are never candidates; the ext4 mount next to them is.
    const mixed = check([
      { root: nfs, total_bytes: 300 * GIB, free_bytes: 200 * GIB, fstype: 'nfs' },
      { root: overlay, total_bytes: 300 * GIB, free_bytes: 200 * GIB, fstype: 'overlay' },
      { root: ext4, total_bytes: 300 * GIB, free_bytes: 200 * GIB, fstype: 'ext4' },
    ]);
    assert.equal(mixed.status, 0, mixed.stderr);
    assert.match(mixed.stderr, new RegExp(`fallback-root: ${ext4.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}/worktrees`));
    assert.doesNotMatch(mixed.stderr, /fallback-root:.*nfs/);
    assert.doesNotMatch(mixed.stderr, /fallback-root:.*overlay/);
    // With no acceptable filesystem at all the scan finds nothing and the refusal stands.
    const onlyNfs = check([{ root: nfs, total_bytes: 300 * GIB, free_bytes: 200 * GIB, fstype: 'nfs' }]);
    assert.equal(onlyNfs.status, 3, onlyNfs.stderr);
    assert.doesNotMatch(onlyNfs.stderr, /fallback-root/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 4. An unmeasurable main checkout keeps a 512 MiB floor over the measured worktree size.
test('an unmeasurable checkout floors the estimate at max(512 MiB, measured worktree size)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-floor4-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  const duSeam = path.join(home, 'du.json');
  fs.mkdirSync(runs);
  const repo = repoWithDispatchWorktrees(home);
  const check = (freeGiB, duMap) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(freeGiB * GIB) }));
    fs.writeFileSync(duSeam, JSON.stringify(duMap));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--repo', repo], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, AUTOPILOT_DISK_GUARD_FAKE_DU: duSeam },
    });
  };
  try {
    // The repo itself is missing from the du map (unmeasurable) while the worktrees measure
    // 300 KB: the reservation is max(512 MiB, 300 KB) = 0.5G, so 25.2G free must refuse.
    const tiny = {};
    for (let i = 0; i < 3; i++) tiny[path.join(home, `wt${i}`)] = 300 * 1024;
    const refused = check(25.2, tiny);
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, /estimate 0\.5G\/lane/);
    assert.equal(check(25.8, tiny).status, 0, '25.8G fits the 512 MiB floor');
    // A measured worktree bigger than the floor wins: 2 GiB scratch => 25 + 2 = 27G.
    const big = {};
    for (let i = 0; i < 3; i++) big[path.join(home, `wt${i}`)] = 2 * GIB;
    const bigRefused = check(26.5, big);
    assert.equal(bigRefused.status, 3, bigRefused.stderr);
    assert.match(bigRefused.stderr, /estimate 2G\/lane/);
    assert.equal(check(27.5, big).status, 0, '27.5G fits the 2G measured reservation');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 5. The reclaimable total counts occupied blocks on the primary filesystem only.
test('reclaimable size counts occupied blocks on the primary filesystem only, not file length', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-blocks5-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const { repo, wt } = repoWithDeclaredArtifact(home);
  const check = (pathArg) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(25.45 * GIB) }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', pathArg, '--repo', repo, '--estimated-bytes', '4300'], {
      encoding: 'utf8', timeout: 30000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
  };
  try {
    // A sparse 128M file: its apparent length would cover the ~0.05G gap, its occupied blocks
    // do not, so no passing command is printed.
    fs.mkdirSync(path.join(wt, 'build'));
    fs.closeSync(fs.openSync(path.join(wt, 'build', 'big.bin'), 'w', 0o644));
    fs.truncateSync(path.join(wt, 'build', 'big.bin'), 128 * 1024 * 1024);
    const sparse = check(home);
    assert.equal(sparse.status, 3, sparse.stderr);
    assert.match(sparse.stderr, /還差 [0-9.]+G，沒有可自動清的東西/);
    assert.doesNotMatch(sparse.stderr, /reap-build-artifacts\.js/);
    // The same file occupying real blocks covers the gap and the command is printed.
    writeRealBytes(path.join(wt, 'build', 'big.bin'), 128 * 1024 * 1024);
    const real = check(home);
    assert.equal(real.status, 3, real.stderr);
    assert.match(real.stderr, /frees about/);
    // An artifact on another filesystem does not count toward this disk's gap (st.dev differs).
    if (process.platform === 'linux' && fs.existsSync('/dev/shm') && fs.statSync('/dev/shm').dev !== fs.statSync(home).dev) {
      const shmDir = fs.mkdtempSync(path.join('/dev/shm', 'dg-blocks5-'));
      try {
        const otherFs = check(shmDir);
        assert.equal(otherFs.status, 3, otherFs.stderr);
        assert.match(otherFs.stderr, /還差 [0-9.]+G，沒有可自動清的東西/);
        assert.doesNotMatch(otherFs.stderr, /reap-build-artifacts\.js/);
      } finally {
        fs.rmSync(shmDir, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 6. The printed cleanup command single-quotes its paths, escaping embedded quotes.
test('the printed cleanup command single-quotes paths and escapes embedded quotes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-quote6-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const { repo, wt } = repoWithDeclaredArtifact(home, "re'po");
  fs.mkdirSync(path.join(wt, 'build'));
  writeRealBytes(path.join(wt, 'build', 'big.bin'), 128 * 1024 * 1024);
  fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(25.45 * GIB) }));
  try {
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--repo', repo, '--estimated-bytes', '4300'], {
      encoding: 'utf8', timeout: 30000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 3, r.stderr);
    const expected = `sweep --repo '${repo.replace(/'/g, `'\\''`)}'`;
    assert.ok(r.stderr.includes(expected), `missing ${expected} in:\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /--repo "/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 7. A measured lane reservation already contains the checkout size, so enough() must not spend
// the checkout bytes a second time (fleet 01MAQ031YN7KN6CV80WHQQY7DN).
test('a measured lane estimate is not reduced by the checkout size a second time', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-nodouble7-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  // No --repo: nothing is measured, so the reservation is 2x the 10G checkout = 20G and the
  // one-lane threshold is floor 25G + 20G = 45G. No live lane, no fallback.
  const check = (freeGiB, extra = {}) => {
    fs.writeFileSync(seam, JSON.stringify({ total_bytes: 400 * GIB, free_bytes: Math.round(freeGiB * GIB) }));
    return spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', String(10 * GIB)], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam, ...extra },
    });
  };
  try {
    // Negative control: an explicit AUTOPILOT_DISK_GUARD_EST_GB estimate carries no checkout
    // size, so the deduction still applies and 50G free refuses with 50 - 10 = 40 < 45.
    const explicit = check(50, { AUTOPILOT_DISK_GUARD_EST_GB: '20' });
    assert.equal(explicit.status, 3, explicit.stderr);
    assert.match(explicit.stderr, /need 45G/);
    // The measured reservation contains the checkout: 50G free covers the 45G threshold.
    assert.equal(check(50).status, 0, 'spending the checkout twice turned 50G free into a refusal');
    // 40G free stays below the 45G threshold with or without the single deduction.
    assert.equal(check(40).status, 3);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 8. usableDir requires real write+search permission even when the directory is owned by us:
// a first fallback directory with mode 500 is skipped and the next candidate is used
// (fleet 01MAQ031YN7KN6CV80WHQQY7DN).
test('a fallback directory without write permission is skipped even when owned by us', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) t.skip('root writes anyway');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-usabledir8-'));
  const runs = path.join(home, 'runs');
  const seam = path.join(home, 'statfs.json');
  fs.mkdirSync(runs);
  const ro = path.join(home, 'ro-pool');
  const rw = path.join(home, 'rw-pool');
  fs.mkdirSync(path.join(ro, 'worktrees'), { recursive: true });
  fs.mkdirSync(path.join(rw, 'worktrees'), { recursive: true });
  fs.chmodSync(path.join(ro, 'worktrees'), 0o500);
  fs.writeFileSync(seam, JSON.stringify({
    total_bytes: 400 * GIB,
    free_bytes: Math.round(25.1 * GIB),
    mounts: [
      { root: ro, total_bytes: 300 * GIB, free_bytes: 200 * GIB },
      { root: rw, total_bytes: 300 * GIB, free_bytes: 200 * GIB },
    ],
  }));
  try {
    const r = spawnSync(process.execPath, [GUARD, 'check', '--path', home, '--estimated-bytes', '4300', '--fallback'], {
      encoding: 'utf8', timeout: 25000,
      env: { ...GUARD_ENV, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs, AUTOPILOT_DISK_GUARD_FAKE_STATFS: seam },
    });
    assert.equal(r.status, 0, r.stderr);
    // The first (read-only) candidate is passed over; the second is announced.
    assert.doesNotMatch(r.stderr, new RegExp(`fallback-root: ${ro.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}/worktrees`));
    assert.match(r.stderr, new RegExp(`fallback-root: ${rw.replace(/[^A-Za-z0-9/._-]/g, (c) => `\\${c}`)}/worktrees`));
  } finally {
    fs.chmodSync(path.join(ro, 'worktrees'), 0o700); // let the cleanup take the tree down
    fs.rmSync(home, { recursive: true, force: true });
  }
});
