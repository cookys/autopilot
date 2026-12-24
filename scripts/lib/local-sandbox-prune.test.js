'use strict';
// isolation-exempt: 會起真 bwrap 沙箱再測修剪，隔離裡開不了第二層

// Reproduction for 2026-12-22: a linked worktree under a path the bwrap sandbox
// masks (/dev/shm or /run/user) is treated as missing by `git worktree prune`
// run inside the sandbox, so its registration is removed from the host repo.
//
// Uses bwrap when it can actually start a namespace; otherwise simulates the
// invisible path by renaming the worktree directory away for the prune call.
// Always prints which mechanism was used.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const GIT = [
  '-c', 'user.email=t@t',
  '-c', 'user.name=t',
  '-c', 'init.defaultBranch=develop',
  '-c', 'commit.gpgsign=false',
];

function git(args, opts = {}) {
  const r = spawnSync('git', [...GIT, ...args], { encoding: 'utf8', ...opts });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function bwrapProbe() {
  const probe = spawnSync('bwrap', [
    '--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/',
    '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/dev/shm', '--tmpfs', '/run/user',
    '--', 'true',
  ], { encoding: 'utf8' });
  if (probe.error) return { ok: false, why: probe.error.code || probe.error.message };
  if (probe.status !== 0) {
    const line = String(probe.stderr || '').trim().split('\n').find(Boolean);
    return { ok: false, why: line || `exit ${probe.status}` };
  }
  return { ok: true };
}

function registeredWorktrees(repo) {
  const out = git(['worktree', 'list', '--porcelain'], { cwd: repo });
  return out
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => fs.realpathSync(line.slice('worktree '.length)));
}

test('deleted masked worktree registration: git worktree prune drops a worktree hidden behind the sandbox tmpfs', () => {
  const repoRoot = fs.mkdtempSync(path.join('/tmp', 'local-sandbox-prune-repo-'));
  const maskedRoot = fs.mkdtempSync(path.join('/dev/shm', 'local-sandbox-prune-masked-'));
  const visibleRoot = fs.mkdtempSync(path.join('/tmp', 'local-sandbox-prune-visible-'));
  const repo = path.join(repoRoot, 'repo');
  const maskedWt = path.join(maskedRoot, 'wt');
  const visibleWt = path.join(visibleRoot, 'wt');
  let hiddenWt = null;
  try {
    fs.mkdirSync(repo);
    git(['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'f.txt'), 'base\n');
    git(['add', 'f.txt'], { cwd: repo });
    git(['commit', '-q', '-m', 'base'], { cwd: repo });
    git(['worktree', 'add', '-q', '-b', 'masked-branch', maskedWt], { cwd: repo });
    git(['worktree', 'add', '-q', '-b', 'visible-branch', visibleWt], { cwd: repo });

    const before = registeredWorktrees(repo);
    assert.equal(before.includes(fs.realpathSync(maskedWt)), true, 'masked worktree registered before prune');
    assert.equal(before.includes(fs.realpathSync(visibleWt)), true, 'visible worktree registered before prune');

    const probe = bwrapProbe();
    let method;
    if (probe.ok) {
      method = 'bwrap';
      const prune = spawnSync('bwrap', [
        '--die-with-parent', '--unshare-pid', '--ro-bind', '/', '/',
        '--dev', '/dev', '--proc', '/proc',
        '--tmpfs', '/dev/shm', '--tmpfs', '/run/user',
        '--bind', repo, repo,
        '--', 'git', '-C', repo, 'worktree', 'prune',
      ], { encoding: 'utf8' });
      assert.equal(prune.status, 0, `prune in bwrap failed: ${prune.stderr || prune.stdout}`);
    } else {
      method = `renamed directory (bwrap unavailable: ${probe.why})`;
      hiddenWt = `${maskedWt}.hidden`;
      fs.renameSync(maskedWt, hiddenWt);
      try {
        git(['worktree', 'prune'], { cwd: repo });
      } finally {
        fs.renameSync(hiddenWt, maskedWt);
        hiddenWt = null;
      }
    }
    process.stdout.write(`local-sandbox-prune: masked-path simulation used ${method}\n`);

    const after = registeredWorktrees(repo);
    assert.equal(after.includes(fs.realpathSync(maskedWt)), false, 'masked worktree registration is pruned as missing');
    assert.equal(after.includes(fs.realpathSync(visibleWt)), true, 'visible worktree registration survives');
  } finally {
    if (hiddenWt && fs.existsSync(hiddenWt) && !fs.existsSync(maskedWt)) {
      try { fs.renameSync(hiddenWt, maskedWt); } catch (_) { /* best effort */ }
    }
    fs.rmSync(repoRoot, { recursive: true, force: true });
    fs.rmSync(maskedRoot, { recursive: true, force: true });
    fs.rmSync(visibleRoot, { recursive: true, force: true });
  }
});
