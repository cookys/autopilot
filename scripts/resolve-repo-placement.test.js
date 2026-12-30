'use strict';

// Fast-root placement vs the main checkout's filesystem (fleet 01MB30XNN891MBFXA979TJMBB3):
// a fast root on the SAME device as the main checkout does not move the worktree off the
// system disk, so it is not chosen — the in-repo placement is kept and nothing is created
// under the fast root (the dev comparison happens before any mkdir). A fast root on a
// different device is no longer enough on its own (fleet 01MB3NYYH085V4KM5HTBEFVDEY): the
// system disk `/` is measured first, and the data disk is only used when `/` is short of
// room and the fast root measurably has room. With no main checkout the current behavior
// is unchanged: an available fast root is still chosen, "off" keeps the temp-dir fallback.
// The AUTOPILOT_TEST_FAST_DEV test seam pins the fast root's dev so a fixture whose
// "second disk" lives on the same real filesystem still exercises the different-device branch;
// the AUTOPILOT_TEST_FAKE_STATFS seam does the same for free space, so no test fills a real
// disk. When the host really has two writable devices, one test uses real statSync readings.
// Run: node --test scripts/resolve-repo-placement.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const R = path.join(__dirname, 'resolve-repo-placement.js');
const placement = require(R);
const FAKE_DEV = '2004318071'; // 0x77777777: a dev no real mount here carries

// Fake statfs readings for the AUTOPILOT_TEST_FAKE_STATFS seam. Mounts are matched by longest
// path prefix (the shape of disk-guard's AUTOPILOT_DISK_GUARD_FAKE_STATFS), so one file can make
// `/` read short and the fast root read roomy — or short — on a single real disk. Amounts are
// stated in GiB because the floors are: < 500 GiB total needs 25 GiB free, >= 500 GiB needs 100.
const GiB = (n) => n * 1024 ** 3;
const SYS_SHORT = { root: '/', total_bytes: GiB(100), free_bytes: GiB(10) }; // under the 25 GiB floor
const SYS_ROOMY = { root: '/', total_bytes: GiB(100), free_bytes: GiB(50) }; // over the 25 GiB floor
const fastMount = (root, totalGiB, freeGiB) => ({ root, total_bytes: GiB(totalGiB), free_bytes: GiB(freeGiB) });

function writeStatfs(dir, mounts) {
  const file = path.join(dir, 'fake-statfs.json');
  fs.writeFileSync(file, JSON.stringify({ mounts }));
  return file;
}

function git(cwd, args) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.error}`);
}

// One sandbox: HOME, TMPDIR, the main checkout and the fast root all live under one
// mkdtemp, so everything is on ONE real filesystem unless a test says otherwise.
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rrp-'));
  const repo = path.join(home, 'proj');
  const fastroot = path.join(home, 'fast');
  const tmp = path.join(home, 'tmp');
  fs.mkdirSync(repo);
  fs.mkdirSync(fastroot);
  fs.mkdirSync(tmp);
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  const prev = {
    HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    FAST: process.env.AUTOPILOT_FAST_ROOT, DEV: process.env.AUTOPILOT_TEST_FAST_DEV,
    STATFS: process.env.AUTOPILOT_TEST_FAKE_STATFS,
  };
  const set = (fastRoot, fastDev, statfsFile) => {
    process.env.HOME = home;
    process.env.TMPDIR = tmp;
    process.env.AUTOPILOT_FAST_ROOT = fastRoot;
    if (fastDev === undefined) delete process.env.AUTOPILOT_TEST_FAST_DEV;
    else process.env.AUTOPILOT_TEST_FAST_DEV = fastDev;
    if (statfsFile === undefined) delete process.env.AUTOPILOT_TEST_FAKE_STATFS;
    else process.env.AUTOPILOT_TEST_FAKE_STATFS = statfsFile;
  };
  const unset = () => {
    for (const [k, v] of Object.entries({ HOME: prev.HOME, TMPDIR: prev.TMPDIR, AUTOPILOT_FAST_ROOT: prev.FAST, AUTOPILOT_TEST_FAST_DEV: prev.DEV, AUTOPILOT_TEST_FAKE_STATFS: prev.STATFS })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  return { home, repo, fastroot, tmp, set, unset };
}

// A bare repo plus a linked worktree: mainCheckout answers null.
function addBareWorktree(s) {
  const bare = path.join(s.home, 'bare.git');
  const bw = path.join(s.home, 'b-wt');
  git(s.home, ['init', '-q', '--bare', '-b', 'develop', bare]);
  git(s.repo, ['push', '-q', bare, 'develop']);
  git(bare, ['worktree', 'add', '-q', bw, 'develop']);
  return bw;
}

test('fast root on the same dev as the main checkout is not chosen', () => {
  const s = sandbox();
  try {
    s.set(s.fastroot); // real statSync: fast and repo share one device
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'a');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(fs.realpathSync(s.repo), '.claude', 'worktrees', 'wt-a-XXXXXX'));
    assert.ok(fs.existsSync(path.join(fs.realpathSync(s.repo), '.claude', 'worktrees')));
    // Decided before creating: the fast root must not have been mkdir'd.
    assert.ok(!fs.existsSync(path.join(s.fastroot, 'hetero-wt')));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

// fleet 01MB3NYYH085V4KM5HTBEFVDEY: a different device is no longer sufficient on its own. The
// system disk is measured first; the data disk is used only when `/` is short and the fast root
// measurably has room. The three cases below pin that decision table.
test('system disk has room: a different-dev fast root is not chosen (in-repo)', () => {
  const s = sandbox();
  try {
    const statfs = writeStatfs(s.home, [SYS_ROOMY, fastMount(s.fastroot, 2000, 500)]);
    s.set(s.fastroot, FAKE_DEV, statfs); // different dev, but `/` has room
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'b');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(fs.realpathSync(s.repo), '.claude', 'worktrees', 'wt-b-XXXXXX'));
    // Decided before creating: the fast root must not have been mkdir'd.
    assert.ok(!fs.existsSync(path.join(s.fastroot, 'hetero-wt')));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

test('system disk short and fast root roomy: the fast root is chosen', () => {
  const s = sandbox();
  try {
    const statfs = writeStatfs(s.home, [SYS_SHORT, fastMount(s.fastroot, 2000, 500)]);
    s.set(s.fastroot, FAKE_DEV, statfs); // seam: a real second disk, and `/` is short
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'b2');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(s.fastroot, 'hetero-wt', 'wt-b2-XXXXXX'));
    assert.ok(fs.existsSync(path.join(s.fastroot, 'hetero-wt')));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

test('system disk short and fast root short too: in-repo, disk-guard decides', () => {
  const s = sandbox();
  try {
    // Both short: the fast root is a 2000 GiB disk (>= 500 => 100 GiB floor) with only 50 GiB free.
    const statfs = writeStatfs(s.home, [SYS_SHORT, fastMount(s.fastroot, 2000, 50)]);
    s.set(s.fastroot, FAKE_DEV, statfs);
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'b3');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(fs.realpathSync(s.repo), '.claude', 'worktrees', 'wt-b3-XXXXXX'));
    assert.ok(!fs.existsSync(path.join(s.fastroot, 'hetero-wt')), 'never silently placed on the data disk');
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

// A failed statfs carries no evidence: placement must degrade to the device-only answer above
// rather than block or second-guess itself.
test('unreadable system disk: the device-only answer stands', () => {
  const s = sandbox();
  try {
    const statfs = writeStatfs(s.home, [fastMount(s.fastroot, 2000, 500)]); // no `/` entry, no fallback
    s.set(s.fastroot, FAKE_DEV, statfs);
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'b4');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(s.fastroot, 'hetero-wt', 'wt-b4-XXXXXX'));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

// A fast root that is not created yet (its root dir missing) is answered null
// by fastWorktreeRoot, so worktreeTemplate must land in-repo (the main checkout
// exists), never under the missing root, and must not mkdir the missing root
// into being. This end-to-end guard passes before and after the ancestor-dev
// fix (a missing root was never stat'able); the devOfNearestExistingAncestor
// test below is the one that pins the fix itself.
test('fast root not yet created under an existing same-dev parent is not chosen', () => {
  const s = sandbox();
  const missing = path.join(s.home, 'missing-fast'); // parent s.home exists, same dev as the repo
  try {
    s.set(missing); // no seam: real stat; the root itself does not exist
    assert.ok(!fs.existsSync(missing));
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'c');
    assert.equal(ans.fallback, false);
    assert.ok(!ans.template.startsWith(missing), `in-repo, not under the missing fast root: ${ans.template}`);
    assert.ok(!fs.existsSync(missing), 'the missing fast root must not be mkdir\'d into existence');
    assert.equal(ans.template, path.join(fs.realpathSync(s.repo), '.claude', 'worktrees', 'wt-c-XXXXXX'));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

// The ancestor-dev helper: stat p, else walk up to the nearest existing
// ancestor, else null past the root. Comparing from <root>/hetero-wt means a
// not-yet-created fast root is judged by its root's device (or higher), never
// silently kept on a failed stat.
test('devOfNearestExistingAncestor: nearest existing ancestor, null only past the root', () => {
  const s = sandbox();
  try {
    const { devOfNearestExistingAncestor } = placement;
    assert.equal(typeof devOfNearestExistingAncestor, 'function', 'helper is exported');
    assert.equal(devOfNearestExistingAncestor(path.join(s.home, 'no1', 'no2', 'no3')), fs.statSync(s.home).dev);
    assert.equal(devOfNearestExistingAncestor(path.join(s.fastroot, 'hetero-wt')), fs.statSync(s.fastroot).dev);
    assert.equal(devOfNearestExistingAncestor(s.fastroot), fs.statSync(s.fastroot).dev);
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

// When the host really has two writable devices (a data disk distinct from the temp
// filesystem), the different-device branch is also verified with real statSync readings.
function findRealSecondDisk() {
  const cands = [os.tmpdir(), '/fast'];
  const dirs = [];
  for (const base of cands) {
    try {
      const d = fs.mkdtempSync(`${base === os.tmpdir() ? path.join(os.tmpdir(), 'rrp-probe-') : `${base}/rrp-probe-`}`);
      dirs.push(d);
    } catch { /* not writable */ }
  }
  if (dirs.length < 2) { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); return null; }
  const devs = dirs.map((d) => { try { return fs.statSync(d).dev; } catch { return null; } });
  if (devs.some((d) => d == null) || dirs[0] === dirs[1] || devs[0] === devs[1]) {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    return null;
  }
  return dirs; // [tmpfs dir, other-disk dir]
}
const REAL_TWO = findRealSecondDisk();

test('real second disk: different-dev fast root wins when the system disk is short (real statSync dev)', { skip: REAL_TWO ? false : 'host has no two writable devices on different filesystems' }, () => {
  const [tmpDir, otherDir] = REAL_TWO;
  const home = path.join(otherDir, 'home'); // non-sandbox-looking HOME: the fast-root guard stays quiet
  const fastroot = path.join(otherDir, 'fast');
  const repo = path.join(tmpDir, 'proj');
  const tmp = path.join(tmpDir, 'tmp');
  fs.mkdirSync(home);
  fs.mkdirSync(fastroot);
  fs.mkdirSync(repo);
  fs.mkdirSync(tmp);
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  const prev = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, FAST: process.env.AUTOPILOT_FAST_ROOT, DEV: process.env.AUTOPILOT_TEST_FAST_DEV, STATFS: process.env.AUTOPILOT_TEST_FAKE_STATFS };
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  process.env.AUTOPILOT_FAST_ROOT = fastroot;
  delete process.env.AUTOPILOT_TEST_FAST_DEV; // the dev comparison stays real
  // The space side is pinned instead: this test is about real statSync DEV readings, and whether
  // the host's `/` happens to have room must not decide the answer.
  process.env.AUTOPILOT_TEST_FAKE_STATFS = writeStatfs(home, [SYS_SHORT, fastMount(fastroot, 2000, 500)]);
  try {
    const ans = placement.worktreeTemplate(repo, 'wt', 'real');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(fastroot, 'hetero-wt', 'wt-real-XXXXXX'));
    assert.ok(fs.existsSync(path.join(fastroot, 'hetero-wt')));
  } finally {
    for (const [k, v] of Object.entries({ HOME: prev.HOME, TMPDIR: prev.TMPDIR, AUTOPILOT_FAST_ROOT: prev.FAST, AUTOPILOT_TEST_FAST_DEV: prev.DEV, AUTOPILOT_TEST_FAKE_STATFS: prev.STATFS })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test('no main checkout: the temp-dir fallback is unchanged', () => {
  const s = sandbox();
  try {
    const bw = addBareWorktree(s);
    s.set('off');
    const ans = placement.worktreeTemplate(bw, 'wt', 'c');
    assert.equal(ans.fallback, true);
    assert.equal(ans.reason, 'no non-bare main checkout');
    assert.equal(ans.template, path.join(s.tmp, 'wt-c-XXXXXX'));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});

test('no main checkout: an available fast root is still chosen (unchanged)', () => {
  const s = sandbox();
  try {
    const bw = addBareWorktree(s);
    s.set(s.fastroot); // nothing to compare against: the old behavior keeps the fast root
    const ans = placement.worktreeTemplate(bw, 'wt', 'd');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(s.fastroot, 'hetero-wt', 'wt-d-XXXXXX'));
  } finally {
    s.unset();
    fs.rmSync(s.home, { recursive: true, force: true });
  }
});
