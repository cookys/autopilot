/**
 * reap-scratch-checkouts: the --root-query CLI flag is gone. An unknown
 * flag is rejected (exit 2); the root-query verdict still works through
 * the run(argv, inj) injection seam, never through the CLI.
 * Run: node --test scripts/reap-scratch-checkouts-flag.test.js
 */
'use strict';
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cleanGitEnv } = require('../src/status/git-env');

const SCRIPT = path.join(__dirname, 'reap-scratch-checkouts.js');
const ROOT = path.join(__dirname, '..');

// Benign one-row root mount for a fake proc root's self/mountinfo
// (mount point `/`, never at or under a test target).
const SELF_MOUNTINFO = '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n';

function scratchDir() {
  const base = path.join(ROOT, '.scratch');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'reap-flag-'));
}

function gitEnv(tmp) {
  const config = path.join(tmp, 'gitconfig');
  fs.writeFileSync(config, '[protocol "file"]\n\tallow = always\n[user]\n\tname = Test\n\temail = t@t\n');
  return { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config };
}

function git(tmp, cwd, args) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...gitEnv(tmp), GIT_ALLOW_PROTOCOL: 'file' },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function fixture(tmp) {
  const origin = path.join(tmp, 'origin.git');
  const main = path.join(tmp, 'main');
  const scratch = path.join(tmp, 'scratch');
  fs.mkdirSync(scratch, { recursive: true });
  git(tmp, tmp, ['init', '-q', '--bare', origin]);
  git(tmp, origin, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
  git(tmp, tmp, ['init', '-q', '-b', 'develop', main]);
  fs.writeFileSync(path.join(main, 'f.txt'), 'a\n');
  git(tmp, main, ['add', '-A']);
  git(tmp, main, ['commit', '-qm', 'base']);
  git(tmp, main, ['remote', 'add', 'origin', origin]);
  git(tmp, main, ['push', '-q', '-u', 'origin', 'develop']);
  git(tmp, main, ['worktree', 'add', '-q', '-b', 'lane/merged', path.join(scratch, 'merged'), 'develop']);
  const proc = path.join(tmp, 'proc');
  fs.mkdirSync(path.join(proc, '1'), { recursive: true });
  fs.writeFileSync(path.join(proc, '1', 'cmdline'), 'node\0benign\0');
  fs.symlinkSync('/', path.join(proc, '1', 'cwd'));
  // A real /proc/<pid>/mountinfo always exists and is world-readable; the
  // safe-delete mount checks read <procRoot>/self/mountinfo and stay
  // unknown — keep everything — when it is missing. Same benign one-row
  // root mount scripts/lib/safe-delete.test.js uses: mount point `/`,
  // never at or under a test target.
  fs.mkdirSync(path.join(proc, 'self'), { recursive: true });
  fs.writeFileSync(path.join(proc, 'self', 'mountinfo'), SELF_MOUNTINFO);
  return { origin, main, scratch, proc };
}

function runCli(args, tmp) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...gitEnv(tmp), AUTOPILOT_CONFIG_FILE: path.join(tmp, 'no-config.json') },
  });
}

test('--root-query is rejected as an unknown CLI flag and never clears a pid', () => {
  const tmp = scratchDir();
  try {
    const { main, scratch, proc } = fixture(tmp);
    const r = runCli(['--root', scratch, '--repo', main, '--test-proc-root', proc, '--root-query', '4242'], tmp);
    assert.equal(r.status, 2, `expected usage rejection, got ${r.status}: ${r.stdout} ${r.stderr}`);
    assert.equal(fs.existsSync(path.join(scratch, 'merged')), true, 'rejected run removes nothing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rootQueryPids still works through the run(argv, inj) injection seam', () => {
  const tmp = scratchDir();
  try {
    const { main, scratch, proc } = fixture(tmp);
    // A root-uid unreadable process blocks the reap without a query.
    const pidDir = path.join(proc, '4244');
    fs.mkdirSync(pidDir, { recursive: true });
    fs.writeFileSync(path.join(pidDir, 'stat'), '4244 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n');
    fs.writeFileSync(path.join(pidDir, 'status'), 'Name:\tfake\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\nGid:\t1000\t1000\t1000\t1000\n\n');
    fs.writeFileSync(path.join(pidDir, 'cwd.err'), 'EACCES\n');
    fs.writeFileSync(path.join(pidDir, 'cmdline'), 'node\0test\0');
    // A cleared root query is accepted only after the same mountinfo check
    // runs on the process's own mountinfo: the benign one-row view whose
    // (device, root, mount point) matches this process's own row, skipped
    // as a copy, never a blocking mount.
    fs.writeFileSync(path.join(pidDir, 'mountinfo'), SELF_MOUNTINFO);
    const { run } = require(SCRIPT);
    const saved = process.env.GIT_CONFIG_NOSYSTEM;
    const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
    Object.assign(process.env, gitEnv(tmp), { GIT_ALLOW_PROTOCOL: 'file' });
    try {
      const before = run(['--root', scratch, '--repo', main, '--apply', '--test-proc-root', proc], { procDir: proc });
      assert.equal(before, 0);
      assert.equal(fs.existsSync(path.join(scratch, 'merged')), true, 'unqueried root process keeps the worktree');
      const cleared = run(['--root', scratch, '--repo', main, '--apply', '--test-proc-root', proc],
        { procDir: proc, rootQueryPids: new Set([4244]) });
      assert.equal(cleared, 0);
      assert.equal(fs.existsSync(path.join(scratch, 'merged')), false, 'injected root-query pid clears the blocker');
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = saved;
      if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a fake proc root without self/mountinfo keeps the clean merged worktree as use_unknown', () => {
  const tmp = scratchDir();
  try {
    const { main, scratch, proc } = fixture(tmp);
    // Same fixture, but this process's own mount view is unreadable
    // (the directory is there, the file is not): every verdict stays
    // unknown, so the clean merged worktree must survive --apply.
    fs.rmSync(path.join(proc, 'self', 'mountinfo'), { force: true });
    const r = runCli(['--root', scratch, '--repo', main, '--apply', '--test-proc-root', proc], tmp);
    assert.equal(r.status, 0, `expected clean apply, got ${r.status}: ${r.stdout} ${r.stderr}`);
    assert.equal(fs.existsSync(path.join(scratch, 'merged')), true, 'missing self/mountinfo keeps the merged worktree');
    assert.match(r.stdout, /use_unknown/, `expected use_unknown in output: ${r.stdout} ${r.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
