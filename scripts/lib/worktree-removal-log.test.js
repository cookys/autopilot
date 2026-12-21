'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { classifyProc, removalHold } = require('./worktree-removal-log');

function writePid(root, pid, name, uid, gid, code) {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'status'), `Name:\t${name}\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${gid}\t${gid}\t${gid}\t${gid}\n`);
  fs.writeFileSync(path.join(dir, 'cwd.err'), `${code}\n`);
}

test('same-uid systemd with EACCES cwd is counted, not unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-systemd-'));
  try {
    writePid(root, 7, 'systemd', process.getuid(), process.getgid(), 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, false);
    assert.equal(meta.proc_unreadable_system, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('same-uid agy with a different gid and EACCES cwd holds the worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-agy-'));
  try {
    const otherGid = process.getgid() === 65534 ? 1 : 65534;
    writePid(root, 8, 'agy', process.getuid(), otherGid, 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, true);
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt);
    const hold = removalHold(wt, { procRoot: root, seats: { ok: true, members: [] } });
    assert.equal(hold.hold, true);
    assert.equal(hold.why, 'proc_unavailable');
    assert.equal(fs.existsSync(wt), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Name systemd-foo is not the systemd helper and stays unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-prefix-'));
  try {
    writePid(root, 9, 'systemd-foo', process.getuid(), process.getgid(), 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, true);
    assert.equal(meta.proc_unreadable_system, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Name with a space is never truncated to a helper name (proc-name-space-truncation)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-space-'));
  try {
    // comm may contain spaces: "systemd worker" must NOT match the "systemd" helper.
    writePid(root, 10, 'systemd worker', process.getuid(), process.getgid(), 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, true);
    assert.equal(meta.proc_unreadable_system, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Name trailing spaces remain part of the process name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-trailing-'));
  try {
    writePid(root, 11, 'systemd ', process.getuid(), process.getgid(), 'EACCES');
    const { meta } = classifyProc(root);
    assert.equal(meta.unknown, true);
    assert.equal(meta.proc_unreadable_system, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function readableProc(root, cwd) {
  const proc = path.join(root, 'proc');
  writePid(proc, 123, 'worker', process.getuid(), process.getgid(), '');
  fs.unlinkSync(path.join(proc, '123', 'cwd.err'));
  fs.symlinkSync(cwd, path.join(proc, '123', 'cwd'));
  return proc;
}

test('unavailable git lock list holds the worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-no-repo-'));
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = root;
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt);
    const hold = removalHold(wt, { repo: wt, procRoot: readableProc(root, root), seats: { ok: true, members: [] } });
    assert.equal(hold.hold, true);
    assert.equal(hold.why, 'git_lock_unavailable');
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git lock is found despite an unrelated GIT_DIR', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-git-lock-'));
  const previous = process.env.GIT_DIR;
  try {
    const { execFileSync } = require('node:child_process');
    const git = (...args) => execFileSync('git', args, { stdio: 'pipe' });
    const repo = path.join(root, 'repo');
    const other = path.join(root, 'other');
    const wt = path.join(root, 'wt');
    git('init', '-q', repo);
    git('-C', repo, 'config', 'user.name', 'Test');
    git('-C', repo, 'config', 'user.email', 't@t');
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'locked', wt);
    git('-C', repo, 'worktree', 'lock', wt);
    git('init', '-q', other);
    process.env.GIT_DIR = path.join(other, '.git');
    const hold = removalHold(wt, { repo, procRoot: readableProc(root, root), seats: { ok: true, members: [] } });
    assert.equal(hold.hold, true);
    assert.equal(hold.why, 'git_locked');
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
