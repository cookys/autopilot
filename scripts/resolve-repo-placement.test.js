'use strict';

// Fast-root placement vs the main checkout's filesystem (fleet 01MB30XNN891MBFXA979TJMBB3):
// a fast root on the SAME device as the main checkout does not move the worktree off the
// system disk, so it is not chosen — the in-repo placement is kept and nothing is created
// under the fast root (the dev comparison happens before any mkdir). A fast root on a
// different device still wins. With no main checkout the current behavior is unchanged:
// an available fast root is still chosen, "off" keeps the temp-dir fallback.
// The AUTOPILOT_TEST_FAST_DEV test seam pins the fast root's dev so a fixture whose
// "second disk" lives on the same real filesystem still exercises the different-device branch;
// when the host really has two writable devices, one test uses real statSync readings.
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
  };
  const set = (fastRoot, fastDev) => {
    process.env.HOME = home;
    process.env.TMPDIR = tmp;
    process.env.AUTOPILOT_FAST_ROOT = fastRoot;
    if (fastDev === undefined) delete process.env.AUTOPILOT_TEST_FAST_DEV;
    else process.env.AUTOPILOT_TEST_FAST_DEV = fastDev;
  };
  const unset = () => {
    for (const [k, v] of Object.entries({ HOME: prev.HOME, TMPDIR: prev.TMPDIR, AUTOPILOT_FAST_ROOT: prev.FAST, AUTOPILOT_TEST_FAST_DEV: prev.DEV })) {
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

test('fast root on a different dev (test seam) is still chosen', () => {
  const s = sandbox();
  try {
    s.set(s.fastroot, FAKE_DEV); // seam: the fast root stands for a real second disk
    const ans = placement.worktreeTemplate(s.repo, 'wt', 'b');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(s.fastroot, 'hetero-wt', 'wt-b-XXXXXX'));
    assert.ok(fs.existsSync(path.join(s.fastroot, 'hetero-wt')));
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

test('real second disk: different-dev fast root still wins (real statSync)', { skip: REAL_TWO ? false : 'host has no two writable devices on different filesystems' }, () => {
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
  const prev = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, FAST: process.env.AUTOPILOT_FAST_ROOT, DEV: process.env.AUTOPILOT_TEST_FAST_DEV };
  process.env.HOME = home;
  process.env.TMPDIR = tmp;
  process.env.AUTOPILOT_FAST_ROOT = fastroot;
  delete process.env.AUTOPILOT_TEST_FAST_DEV;
  try {
    const ans = placement.worktreeTemplate(repo, 'wt', 'real');
    assert.equal(ans.fallback, false);
    assert.equal(ans.template, path.join(fastroot, 'hetero-wt', 'wt-real-XXXXXX'));
    assert.ok(fs.existsSync(path.join(fastroot, 'hetero-wt')));
  } finally {
    for (const [k, v] of Object.entries({ HOME: prev.HOME, TMPDIR: prev.TMPDIR, AUTOPILOT_FAST_ROOT: prev.FAST, AUTOPILOT_TEST_FAST_DEV: prev.DEV })) {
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
