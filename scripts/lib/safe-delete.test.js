'use strict';
// isolation-exempt: 會起真 bwrap 沙箱再測刪除，隔離裡開不了第二層
require('../../hooks/tests/isolate-self.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-delete-run-'));
const HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(HOME, { recursive: true });
const GITCONFIG = path.join(SANDBOX, 'gitconfig');
fs.writeFileSync(GITCONFIG, [
  '[user]',
  '\tname = Safe Delete Test',
  '\temail = t@t',
  '[protocol "file"]',
  '\tallow = always',
  '',
].join('\n'));
const ENV = {
  ...process.env,
  HOME,
  GIT_CONFIG_GLOBAL: GITCONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
};
for (const k of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_ALLOW_PROTOCOL', 'GIT_CEILING_DIRECTORIES',
]) delete ENV[k];
for (const k of Object.keys(ENV)) {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete ENV[k];
}
Object.assign(process.env, {
  HOME,
  GIT_CONFIG_GLOBAL: GITCONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_ALLOW_PROTOCOL',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CEILING_DIRECTORIES',
]) delete process.env[k];
for (const k of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete process.env[k];
}

const REAL_GIT = (spawnSync('which', ['git'], { encoding: 'utf8' }).stdout || 'git').trim();

const SD = require('./safe-delete.js');

test.after(() => { fs.rmSync(SANDBOX, { recursive: true, force: true }); });

function git(dir, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...ENV, ...(opts.env || {}) },
    timeout: 30000,
    maxBuffer: 64 << 20,
  });
  if (opts.allowFail) {
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
  }
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function mkdirT(t, label) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, `${label}-`));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function emptyProc(base) {
  const dir = fs.mkdtempSync(path.join(base, 'proc-benign-'));
  const pid = path.join(dir, '1');
  fs.mkdirSync(pid, { recursive: true });
  fs.mkdirSync(path.join(dir, 'self'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'self', 'mountinfo'), DEFAULT_SELF_MOUNTINFO);
  fs.writeFileSync(path.join(pid, 'cmdline'), 'node\0benign\0');
  fs.symlinkSync('/', path.join(pid, 'cwd'));
  return dir;
}

function trulyEmptyProc(base) {
  return fs.mkdtempSync(path.join(base, 'proc-truly-empty-'));
}

// A real /proc/<pid>/mountinfo always exists and is world-readable; the
// mount-in-target check reads it for `self`. Fake proc roots without an
// explicit selfMountinfo get this benign one-row view (mount point `/`,
// never at or under a test target).
const DEFAULT_SELF_MOUNTINFO = '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n';

function fakeProc(base, label, specs, opts = {}) {
  const dir = path.join(base, `proc-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  // Default: a real /proc/<pid>/mountinfo always exists and is
  // world-readable, and the mount-in-target check reads it for `self`.
  // Pass selfMountinfo explicitly (including undefined = no self view at
  // all) to override.
  if (!Object.prototype.hasOwnProperty.call(opts, 'selfMountinfo')) {
    opts = { ...opts, selfMountinfo: DEFAULT_SELF_MOUNTINFO };
  }
  if (opts.selfMountinfo !== undefined) {
    fs.mkdirSync(path.join(dir, 'self'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'self', 'mountinfo'), opts.selfMountinfo);
  }
  if (opts.selfErrs) {
    for (const [kind, code] of Object.entries(opts.selfErrs)) {
      fs.writeFileSync(path.join(dir, 'self', `${kind}.err`), `${code}\n`);
    }
  }
  for (const spec of specs) {
    const pidDir = path.join(dir, String(spec.pid));
    fs.mkdirSync(pidDir, { recursive: true });
    if (spec.cwd) fs.symlinkSync(spec.cwd, path.join(pidDir, 'cwd'));
    if (spec.exe) fs.symlinkSync(spec.exe, path.join(pidDir, 'exe'));
    if (spec.cmdline !== undefined) fs.writeFileSync(path.join(pidDir, 'cmdline'), spec.cmdline);
    else if (!spec.kernel) fs.writeFileSync(path.join(pidDir, 'cmdline'), 'node\0test\0');
    if (spec.fds) {
      fs.mkdirSync(path.join(pidDir, 'fd'), { recursive: true });
      for (const [fd, target] of Object.entries(spec.fds)) {
        fs.symlinkSync(target, path.join(pidDir, 'fd', String(fd)));
      }
    }
    if (spec.maps) fs.writeFileSync(path.join(pidDir, 'maps'), spec.maps);
    if (spec.stat) {
      // spec.stat: { state, flags } — the fields readProcStat extracts.
      // Layout after `)`: state ppid pgrp session tty_nr tpgid flags ...
      // (flags is field index 6 of the post-comm slice.)
      const fields = [spec.stat.state || 'S', '1', '0', '0', '-1', '0', String(spec.stat.flags ?? 0), '100', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0'];
      fs.writeFileSync(path.join(pidDir, 'stat'), `123 (${spec.stat.comm || 'fake'}) ${fields.join(' ')}\n`);
    }
    if (spec.status) {
      fs.writeFileSync(path.join(pidDir, 'status'), [
        `Name:\t${spec.status.name || 'fake'}`,
        'State:\tS (sleeping)',
        `Uid:\t${spec.status.real}\t${spec.status.eff}\t${spec.status.real}\t${spec.status.eff}`,
        `Gid:\t1000\t1000\t1000\t1000`,
        '',
      ].join('\n'));
    }
    if (spec.ns) fs.mkdirSync(path.join(pidDir, 'ns'), { recursive: true });
    if (spec.mountinfo) fs.writeFileSync(path.join(pidDir, 'mountinfo'), spec.mountinfo);
    for (const [kind, code] of Object.entries(spec.errs || {})) {
      fs.writeFileSync(path.join(pidDir, `${kind}.err`), `${code}\n`);
    }
  }
  return dir;
}

function ctxWith(procRoot, extra = {}) {
  // Default to a nonexistent temp config file so tests never read the
  // host's real ~/.autopilot/config.json; config-loading tests override
  // configFile explicitly.
  return SD.createContext({ procRoot, configFile: path.join(SANDBOX, 'no-such-config.json'), ...extra });
}

function ctxFor(procRoot) {
  return SD.createContext({ procRoot, configFile: path.join(SANDBOX, 'no-such-config.json') });
}

function fixture(t, label = 'fx', opts = {}) {
  const base = mkdirT(t, label);
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  git(base, ['init', '-q', '--bare', origin]);
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
  git(base, ['init', '-q', '-b', 'develop', repo]);
  fs.writeFileSync(path.join(repo, '.gitignore'), `${(opts.ignore || []).join('\n')}\n`);
  if (opts.ignore && opts.ignore.length) git(repo, ['add', '.gitignore']);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  git(repo, ['remote', 'add', 'origin', origin]);
  git(repo, ['push', '-q', '-u', 'origin', 'develop']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  if (opts.mainBranch) {
    git(repo, ['branch', opts.mainBranch, baseSha]);
    git(repo, ['push', '-q', 'origin', opts.mainBranch]);
  }
  return { base, origin, repo, baseSha };
}

function addWorktree(fx, name, branch, opts = {}) {
  const wt = path.join(fx.base, `wt-${name}`);
  const args = ['worktree', 'add', '-q'];
  if (opts.detach) args.push('--detach');
  else args.push('-b', branch);
  args.push(wt, opts.from || 'develop');
  git(fx.repo, args);
  return wt;
}

function commitFile(wt, file, content, msg = `add ${file}`, opts = {}) {
  fs.writeFileSync(path.join(wt, file), content);
  git(wt, ['add', file]);
  git(wt, ['commit', '-qm', msg], { env: opts.env || ENV });
  return git(wt, ['rev-parse', 'HEAD']);
}

function allRefs(repo) {
  return git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
}

function holdLock(t, lockPath) {
  const ready = `${lockPath}.ready-${process.pid}-${Date.now()}`;
  const child = spawn('flock', [lockPath, 'sh', '-c', `touch ${JSON.stringify(ready)}; sleep 30`], {
    stdio: 'ignore',
  });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    try { fs.rmSync(ready, { force: true }); } catch { /* gone */ }
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready)) {
    if (Date.now() > deadline) throw new Error('flock holder did not become ready');
    spawnSync('sleep', ['0.05']);
  }
  return child;
}

test('must-delete: merged, clean, unused worktree and branch are deletable and deleted', (t) => {
  const fx = fixture(t, 'merged');
  const wt = addWorktree(fx, 'merged', 'feat/merged');
  const branchTip = git(wt, ['rev-parse', 'HEAD']);
  const ctx = ctxFor(emptyProc(fx.base));
  const judgment = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(judgment.deletable, true, JSON.stringify(judgment));
  assert.deepEqual(judgment.reasons, []);
  assert.equal(judgment.branch, 'feat/merged');
  assert.equal(judgment.head, branchTip);
  assert.equal(judgment.unmerged.total, 0);

  const deleted = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(deleted.removed, true, JSON.stringify(deleted));
  assert.equal(fs.existsSync(wt), false);
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/merged']), branchTip);

  const branchJudgment = SD.judgeBranch({ repo: fx.repo, branch: 'feat/merged', ctx });
  assert.equal(branchJudgment.deletable, true, JSON.stringify(branchJudgment));
  const branchDeleted = SD.deleteBranch({ repo: fx.repo, branch: 'feat/merged', ctx });
  assert.equal(branchDeleted.removed, true, JSON.stringify(branchDeleted));
  assert.notEqual(
    git(fx.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/merged'], { allowFail: true }).status,
    0,
  );
});

test('must-keep: idle 30 days but unmerged worktree stays', (t) => {
  const fx = fixture(t, 'idle');
  const wt = addWorktree(fx, 'idle', 'feat/idle');
  const old = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' };
  commitFile(wt, 'idle.txt', 'idle\n', 'idle unmerged work', { env: old });
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('not_merged'), JSON.stringify(j));
  assert.ok(j.unmerged.total >= 1);
  assert.ok(j.unmerged.commits.some((c) => c.subject === 'idle unmerged work'));
  assert.equal(fs.existsSync(wt), true);
});

test('must-keep: source repo missing', (t) => {
  const fx = fixture(t, 'missing');
  const wt = addWorktree(fx, 'missing', 'feat/missing');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('parent_repo_missing'), JSON.stringify(j));
});

test('must-keep: cancelled ticket/marker is not a deletion reason and unmerged stays', (t) => {
  const fx = fixture(t, 'cancelled');
  const wt = addWorktree(fx, 'cancelled', 'feat/cancelled');
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'), [
    'schema=2',
    'ticket=01CANCELLED',
    'status=cancelled',
    'cancelled=true',
    'retention=cancelled',
    '',
  ].join('\n'));
  commitFile(wt, 'cancelled.txt', 'cancelled\n', 'cancelled unmerged work');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('not_merged'), JSON.stringify(j));
  assert.equal(j.reasons.some((r) => /cancel/i.test(r)), false);
});

test('must-keep: only ignored files in a data dir is dirty_ignored', (t) => {
  const fx = fixture(t, 'ignored', { ignore: ['data/', 'target/'] });
  const wt = addWorktree(fx, 'ignored', 'feat/ignored');
  fs.mkdirSync(path.join(wt, 'data'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'data', 'payload.bin'), 'x\n');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));

  fs.rmSync(path.join(wt, 'data'), { recursive: true, force: true });
  fs.mkdirSync(path.join(wt, 'target'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'target', 'build.o'), 'x\n');
  const junk = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(junk.deletable, true, JSON.stringify(junk));
});

test('must-keep: untracked file', (t) => {
  const fx = fixture(t, 'untracked');
  const wt = addWorktree(fx, 'untracked', 'feat/untracked');
  fs.writeFileSync(path.join(wt, 'new.txt'), 'unsaved\n');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
});

test('must-keep: squash into mainline is not merged', (t) => {
  const fx = fixture(t, 'squash');
  const wt = addWorktree(fx, 'squash', 'feat/squash');
  commitFile(wt, 'feat.txt', 'feat\n', 'squash change');
  git(fx.repo, ['merge', '--squash', 'feat/squash']);
  git(fx.repo, ['commit', '-qm', 'squash feat']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('not_merged'), JSON.stringify(j));
  assert.ok(j.unmerged.total >= 1);
});

test('must-keep: cherry-pick into mainline is not merged', (t) => {
  const fx = fixture(t, 'cherry');
  const wt = addWorktree(fx, 'cherry', 'feat/cherry');
  commitFile(wt, 'cherry.txt', 'cherry\n', 'cherry change');
  fs.writeFileSync(path.join(fx.repo, 'develop-moves.txt'), 'more\n');
  git(fx.repo, ['add', 'develop-moves.txt']);
  git(fx.repo, ['commit', '-qm', 'develop moves on']);
  git(fx.repo, ['cherry-pick', 'feat/cherry']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('not_merged'), JSON.stringify(j));
});

test('must-keep: unreachable origin is merge_unknown', (t) => {
  const fx = fixture(t, 'unreachable');
  const wt = addWorktree(fx, 'unreachable', 'feat/unreachable');
  git(fx.repo, ['remote', 'set-url', 'origin', path.join(fx.base, 'does-not-exist.git')]);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('merge_unknown'), JSON.stringify(j));
});

test('must-keep: process cwd inside worktree', (t) => {
  const fx = fixture(t, 'proc-cwd');
  const wt = addWorktree(fx, 'proc-cwd', 'feat/proc-cwd');
  const proc = fakeProc(fx.base, 'cwd', [{ pid: 4242, cwd: wt }]);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
});

test('must-keep: process exe, open fd and mapped file inside worktree', (t) => {
  const fx = fixture(t, 'proc-legs');
  const wt = addWorktree(fx, 'proc-legs', 'feat/proc-legs');
  const file = path.join(wt, 'base.txt');
  for (const [label, spec] of [
    ['exe', { pid: 5001, exe: file }],
    ['fd', { pid: 5002, fds: { 3: file } }],
    ['maps', { pid: 5003, maps: `7f00-8000 r--p 00000000 08:01 123 ${file}\n` }],
  ]) {
    const proc = fakeProc(fx.base, `legs-${label}`, [{ cmdline: 'node\0test\0', ...spec }]);
    const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) });
    assert.equal(j.deletable, false, `${label}: ${JSON.stringify(j)}`);
    assert.ok(j.reasons.includes('in_use'), `${label}: ${JSON.stringify(j)}`);
  }
});

test('must-keep: unreadable process means use_unknown; vanished process and kernel thread do not block', (t) => {
  const fx = fixture(t, 'proc-unreadable');
  const wt = addWorktree(fx, 'proc-unreadable', 'feat/proc-unreadable');
  const unreadable = fakeProc(fx.base, 'unreadable', [{ pid: 77, errs: { cwd: 'EACCES' }, cmdline: 'x\0' }]);
  const j1 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(unreadable) });
  assert.equal(j1.deletable, false);
  assert.ok(j1.reasons.includes('use_unknown'), JSON.stringify(j1));

  const benign = fakeProc(fx.base, 'benign', [
    { pid: 78, errs: { cwd: 'ENOENT' }, cmdline: 'x\0' },
    { pid: 79, kernel: true },
  ]);
  const j2 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(benign) });
  assert.equal(j2.deletable, true, JSON.stringify(j2));
});

test('must-keep: held lock is in_use', (t) => {
  const fx = fixture(t, 'lock');
  const wt = addWorktree(fx, 'lock', 'feat/lock');
  const lock = path.join(wt, '.autopilot-worktree.lock');
  fs.writeFileSync(lock, '');
  holdLock(t, lock);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
});

test('must-keep: branch checked out by another worktree; protected and main worktrees', (t) => {
  const fx = fixture(t, 'branch-co');
  const wt = addWorktree(fx, 'co', 'feat/co');
  const ctx = ctxFor(emptyProc(fx.base));
  const checkedOut = SD.judgeBranch({ repo: fx.repo, branch: 'feat/co', ctx });
  assert.equal(checkedOut.deletable, false);
  assert.ok(checkedOut.reasons.includes('checked_out'), JSON.stringify(checkedOut));

  const develop = SD.judgeBranch({ repo: fx.repo, branch: 'develop', ctx });
  assert.equal(develop.deletable, false);
  assert.ok(develop.reasons.includes('main_worktree'), JSON.stringify(develop));

  const main = SD.judgeWorktree({ path: fx.repo, repo: fx.repo, ctx });
  assert.equal(main.deletable, false);
  assert.ok(main.reasons.includes('main_worktree'), JSON.stringify(main));

  const tip = git(wt, ['rev-parse', 'HEAD']);
  git(fx.repo, ['branch', 'trunk-custom', tip]);
  git(fx.repo, ['push', '-q', 'origin', 'trunk-custom']);
  git(fx.origin, ['symbolic-ref', 'HEAD', 'refs/heads/trunk-custom']);
  const defaultBranch = SD.judgeBranch({ repo: fx.repo, branch: 'trunk-custom', ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(defaultBranch.deletable, false);
  assert.ok(defaultBranch.reasons.includes('main_worktree'), JSON.stringify(defaultBranch));
});

test('must-keep: in-progress operation and assume-unchanged/skip-worktree count dirty', (t) => {
  const fx = fixture(t, 'operations');
  const wt = addWorktree(fx, 'operations', 'feat/operations');
  const ctx = ctxFor(emptyProc(fx.base));
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${fx.baseSha}\n`);
  const merge = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(merge.deletable, false);
  assert.ok(merge.reasons.includes('dirty'), JSON.stringify(merge));
  fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));

  git(wt, ['update-index', '--assume-unchanged', 'base.txt']);
  const assume = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(assume.deletable, false);
  assert.ok(assume.reasons.includes('dirty'), JSON.stringify(assume));
  git(wt, ['update-index', '--no-assume-unchanged', 'base.txt']);

  git(wt, ['update-index', '--skip-worktree', 'base.txt']);
  const skip = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(skip.deletable, false);
  assert.ok(skip.reasons.includes('dirty'), JSON.stringify(skip));
  git(wt, ['update-index', '--no-skip-worktree', 'base.txt']);
});

test('unmerged list carries sha and subject and caps at 20 with total', (t) => {
  const fx = fixture(t, 'unmerged-list');
  const wt = addWorktree(fx, 'unmerged-list', 'feat/many');
  let lastSha = null;
  for (let i = 0; i < 22; i += 1) {
    lastSha = commitFile(wt, `f${i}.txt`, `${i}\n`, `commit ${i}`);
  }
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('not_merged'));
  assert.equal(j.unmerged.total, 22);
  assert.equal(j.unmerged.commits.length, 20);
  assert.ok(j.unmerged.commits.some((c) => c.sha === lastSha && c.subject === 'commit 21'));
});

test('judging never mutates refs, including when fetching a missing remote object', (t) => {
  const fx = fixture(t, 'refs');
  const wt = addWorktree(fx, 'refs', 'feat/refs');
  const branchAtBase = git(wt, ['rev-parse', 'HEAD']);
  git(fx.repo, ['branch', 'feat/refs2', branchAtBase]);

  const pusher = path.join(fx.base, 'pusher');
  git(fx.base, ['clone', '-q', fx.origin, pusher]);
  fs.writeFileSync(path.join(pusher, 'remote.txt'), 'remote advance\n');
  git(pusher, ['add', 'remote.txt']);
  git(pusher, ['commit', '-qm', 'remote advance']);
  git(pusher, ['push', '-q', 'origin', 'develop']);
  const remoteTip = git(pusher, ['rev-parse', 'HEAD']);
  assert.notEqual(
    git(fx.repo, ['cat-file', '-e', `${remoteTip}^{commit}`], { allowFail: true }).status,
    0,
    'fixture requires the new remote object to be absent locally',
  );

  const before = allRefs(fx.repo);
  const ctx = ctxFor(emptyProc(fx.base));
  const wj = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  const bj = SD.judgeBranch({ repo: fx.repo, branch: 'feat/refs2', ctx });
  const after = allRefs(fx.repo);
  assert.equal(wj.deletable, true, JSON.stringify(wj));
  assert.equal(bj.deletable, true, JSON.stringify(bj));
  assert.equal(after, before);
  assert.equal(
    git(fx.repo, ['cat-file', '-e', `${remoteTip}^{commit}`], { allowFail: true }).status,
    0,
    'the fetched object is present without changing any ref',
  );
});

test('negative controls: removing each of the three checks makes its keep case deletable', (t) => {
  const source = fs.readFileSync(path.join(__dirname, 'safe-delete.js'), 'utf8');
  const gitEnvPath = path.resolve(__dirname, '..', '..', 'src', 'status', 'git-env.js');
  const configPath = path.join(__dirname, 'config-path.js');
  const baseSource = source
    .replace(
      "require('../../src/status/git-env')",
      `require(${JSON.stringify(gitEnvPath)})`,
    )
    .replace(
      "require('./config-path.js')",
      `require(${JSON.stringify(configPath)})`,
    );
  function mutant(t, name, from, to) {
    assert.ok(baseSource.includes(from), `mutant ${name}: anchor not found`);
    const dir = mkdirT(t, `mutant-${name}`);
    const file = path.join(dir, 'safe-delete.js');
    fs.writeFileSync(file, baseSource.replace(from, to));
    delete require.cache[require.resolve(file)];
    return require(file);
  }

  const fxMerge = fixture(t, 'nc-merge');
  const wtMerge = addWorktree(fxMerge, 'nc-merge', 'feat/nc-merge');
  commitFile(wtMerge, 'nc-merge.txt', 'x\n', 'unmerged nc');
  const ctxMerge = ctxFor(emptyProc(fxMerge.base));
  assert.equal(SD.judgeWorktree({ path: wtMerge, repo: fxMerge.repo, ctx: ctxMerge }).deletable, false);
  const mergeMutant = mutant(
    t, 'merge',
    'const merge = checkMerged(owner, tips, c);',
    "const merge = { status: 'merged' };",
  );
  assert.equal(
    mergeMutant.judgeWorktree({ path: wtMerge, repo: fxMerge.repo, ctx: ctxMerge }).deletable,
    true,
  );

  const fxClean = fixture(t, 'nc-clean');
  const wtClean = addWorktree(fxClean, 'nc-clean', 'feat/nc-clean');
  fs.writeFileSync(path.join(wtClean, 'untracked.txt'), 'dirty\n');
  const ctxClean = ctxFor(emptyProc(fxClean.base));
  assert.equal(SD.judgeWorktree({ path: wtClean, repo: fxClean.repo, ctx: ctxClean }).deletable, false);
  const cleanMutant = mutant(
    t, 'clean',
    'const clean = checkClean(wt, c);',
    'const clean = { reasons: [] };',
  );
  assert.equal(
    cleanMutant.judgeWorktree({ path: wtClean, repo: fxClean.repo, ctx: ctxClean }).deletable,
    true,
  );

  const fxUse = fixture(t, 'nc-use');
  const wtUse = addWorktree(fxUse, 'nc-use', 'feat/nc-use');
  const proc = fakeProc(fxUse.base, 'nc-use', [{ pid: 6001, cwd: wtUse }]);
  const ctxUse = ctxFor(proc);
  assert.equal(SD.judgeWorktree({ path: wtUse, repo: fxUse.repo, ctx: ctxUse }).deletable, false);
  const useMutant = mutant(
    t, 'use',
    '  const use = checkUse(wt, c);\n  reasons.push(...use.reasons);',
    '  const use = { reasons: [] };',
  );
  assert.equal(
    useMutant.judgeWorktree({ path: wtUse, repo: fxUse.repo, ctx: ctxUse }).deletable,
    true,
  );
});

test('CLI judge emits one autopilot.safe-delete/1 JSON and does not delete', (t) => {
  const fx = fixture(t, 'cli');
  const wt = addWorktree(fx, 'cli', 'feat/cli');
  const other = addWorktree(fx, 'cli-other', 'feat/cli-other');
  const proc = emptyProc(fx.base);
  const r = spawnSync(process.execPath, [
    path.join(__dirname, 'safe-delete.js'),
    'judge', '--repo', fx.repo, '--worktree', wt, '--branch', 'feat/cli', '--json',
    '--test-proc-root', proc,
  ], {
    encoding: 'utf8',
    env: { ...ENV },
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.schema, 'autopilot.safe-delete/1');
  assert.equal(parsed.worktrees.length, 1);
  assert.equal(parsed.worktrees[0].path, wt);
  assert.equal(parsed.worktrees[0].deletable, true, JSON.stringify(parsed));
  assert.equal(parsed.branches.length, 1);
  assert.equal(parsed.branches[0].branch, 'feat/cli');
  assert.equal(parsed.branches[0].deletable, false);
  assert.ok(parsed.branches[0].reasons.includes('checked_out'));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(other), true);
});

test('deleteWorktree re-judges before deleting', (t) => {
  const fx = fixture(t, 'rejudge');
  const wt = addWorktree(fx, 'rejudge', 'feat/rejudge');
  const ctx = ctxFor(emptyProc(fx.base));
  assert.equal(SD.judgeWorktree({ path: wt, repo: fx.repo, ctx }).deletable, true);
  fs.writeFileSync(path.join(wt, 'late.txt'), 'late\n');
  const result = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(result.removed, false);
  assert.ok(result.reasons.includes('dirty'));
  assert.equal(fs.existsSync(wt), true);
});


function shQuote(text) {
  return `'${String(text).replace(/'/g, "'\\''")}'`;
}

function installGitWrapper(t, label, scriptBody) {
  const dir = mkdirT(t, `bin-${label}`);
  const file = path.join(dir, 'git');
  fs.writeFileSync(file, `#!/bin/sh\nREAL_GIT=${shQuote(REAL_GIT)}\n${scriptBody}\n`);
  fs.chmodSync(file, 0o755);
  return dir;
}

function withPathPrefix(dir, fn) {
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved || ''}`;
  try { return fn(); } finally { process.env.PATH = saved; }
}

test('must-keep: declared build artifacts are not dirty, directory rules reject same-name files', (t) => {
  const fx = fixture(t, 'declared-art', { ignore: ['courier/target/'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'));
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["courier/target"]}\n');
  git(fx.repo, ['add', '.autopilot/build-artifacts.json']);
  git(fx.repo, ['commit', '-qm', 'declare artifacts']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const wt = addWorktree(fx, 'declared', 'feat/declared', { from: 'develop' });
  fs.mkdirSync(path.join(wt, 'courier', 'target', 'debug'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'courier', 'target', 'debug', 'out.bin'), 'x\n');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, true, JSON.stringify(j));

  const fxFile = fixture(t, 'junk-file', { ignore: ['target'] });
  const wtFile = addWorktree(fxFile, 'junk-file', 'feat/junk-file');
  fs.writeFileSync(path.join(wtFile, 'target'), 'user data\n');
  const fileJ = SD.judgeWorktree({ path: wtFile, repo: fxFile.repo, ctx: ctxFor(emptyProc(fxFile.base)) });
  assert.equal(fileJ.deletable, false, JSON.stringify(fileJ));
  assert.ok(fileJ.reasons.includes('dirty_ignored'), JSON.stringify(fileJ));
  fs.rmSync(path.join(wtFile, 'target'));
  fs.mkdirSync(path.join(wtFile, 'target'));
  fs.writeFileSync(path.join(wtFile, 'target', 'build.o'), 'x\n');
  const dirJ = SD.judgeWorktree({ path: wtFile, repo: fxFile.repo, ctx: ctxFor(emptyProc(fxFile.base)) });
  assert.equal(dirJ.deletable, true, JSON.stringify(dirJ));
});

test('empty process table is use_unknown; own open file inside the worktree is in_use', (t) => {
  const fx = fixture(t, 'proc-empty-refuse');
  const wt = addWorktree(fx, 'proc-empty-refuse', 'feat/empty-refuse');
  const empty = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(trulyEmptyProc(fx.base)) });
  assert.equal(empty.deletable, false, JSON.stringify(empty));
  assert.ok(empty.reasons.includes('use_unknown'), JSON.stringify(empty));

  const fd = fs.openSync(path.join(wt, 'base.txt'), 'r');
  t.after(() => { try { fs.closeSync(fd); } catch { /* closed */ } });
  const real = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: SD.createContext({ procRoot: '/proc', configFile: path.join(SANDBOX, 'no-such-config.json') }) });
  fs.closeSync(fd);
  assert.equal(real.deletable, false, JSON.stringify(real));
  assert.ok(real.reasons.includes('in_use'), JSON.stringify(real));
});

test('incomplete probes retain independent reasons and paths', (t) => {
  const fx = fixture(t, 'incomplete-reasons');
  const wt = addWorktree(fx, 'incomplete-reasons', 'feat/incomplete');
  const proc = fakeProc(fx.base, 'cwd-plus-unreadable', [
    { pid: 88, cwd: wt, cmdline: 'x\0', errs: { maps: 'EACCES' } },
  ]);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) });
  assert.equal(j.deletable, false);
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
  assert.ok(j.reasons.includes('use_unknown'), JSON.stringify(j));

  fs.writeFileSync(path.join(fx.repo, 'untracked-main.txt'), 'dirty\n');
  const main = SD.judgeWorktree({ path: fx.repo, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(main.deletable, false);
  assert.ok(main.reasons.includes('main_worktree'), JSON.stringify(main));
  assert.ok(main.reasons.includes('dirty'), JSON.stringify(main));
});

test('porcelain parser rejects non-exempt rename sources and type changes', (t) => {
  const fx = fixture(t, 'porcelain');
  const wt = addWorktree(fx, 'renamed', 'feat/renamed');
  git(wt, ['mv', 'base.txt', '.autopilot-worktree']);
  const renamed = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(renamed.deletable, false, JSON.stringify(renamed));
  assert.ok(renamed.reasons.includes('dirty'), JSON.stringify(renamed));
  fs.rmSync(wt, { recursive: true, force: true });
  git(fx.repo, ['worktree', 'prune']);

  const fx2 = fixture(t, 'typechange');
  fs.symlinkSync('base.txt', path.join(fx2.repo, '.autopilot-worktree'));
  git(fx2.repo, ['add', '.autopilot-worktree']);
  git(fx2.repo, ['commit', '-qm', 'tracked marker symlink']);
  git(fx2.repo, ['push', '-q', 'origin', 'develop']);
  const wt2 = addWorktree(fx2, 'typechange', 'feat/typechange', { from: 'develop' });
  fs.rmSync(path.join(wt2, '.autopilot-worktree'));
  fs.writeFileSync(path.join(wt2, '.autopilot-worktree'), 'regular now\n');
  fs.writeFileSync(path.join(wt2, 'independent-untracked.txt'), 'unsaved\n');
  const typeChange = SD.judgeWorktree({ path: wt2, repo: fx2.repo, ctx: ctxFor(emptyProc(fx2.base)) });
  assert.equal(typeChange.deletable, false, JSON.stringify(typeChange));
  assert.ok(typeChange.reasons.includes('dirty'), JSON.stringify(typeChange));
});

test('symbolic branch refs are refused; guarded branch deletion keeps the target', (t) => {
  const fx = fixture(t, 'symbolic');
  git(fx.repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/develop']);
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeBranch({ repo: fx.repo, branch: 'alias', ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  const del = SD.deleteBranch({ repo: fx.repo, branch: 'alias', ctx });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(
    git(fx.repo, ['rev-parse', '--verify', 'refs/heads/develop'], { allowFail: true }).status,
    0,
  );
});

test('unknown remote default branch is merge_unknown even with stale local origin/HEAD', (t) => {
  const fx = fixture(t, 'default-unknown');
  git(fx.repo, ['branch', 'release', fx.baseSha]);
  git(fx.repo, ['push', '-q', 'origin', 'release']);
  git(fx.origin, ['symbolic-ref', 'HEAD', 'refs/heads/release']);
  git(fx.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']);
  const wrapper = installGitWrapper(t, 'no-symref', `
for a in "$@"; do
  if [ "$a" = "--symref" ]; then exit 128; fi
done
exec "$REAL_GIT" "$@"
`);
  const j = withPathPrefix(wrapper, () => SD.judgeBranch({
    repo: fx.repo, branch: 'release', ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('merge_unknown'), JSON.stringify(j));
});

test('deletion re-judges with fresh process snapshot and fresh remote tips', (t) => {
  const fx = fixture(t, 'stale-proc');
  const wt = addWorktree(fx, 'stale-proc', 'feat/stale-proc');
  const proc = emptyProc(fx.base);
  const ctx = ctxFor(proc);
  ctx.procSnapshot = SD.scanProcesses(proc);
  const pid = path.join(proc, '555');
  fs.mkdirSync(pid);
  fs.symlinkSync(wt, path.join(pid, 'cwd'));
  fs.writeFileSync(path.join(pid, 'cmdline'), 'x\0');
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.ok(del.reasons.includes('in_use'), JSON.stringify(del));
  assert.equal(fs.existsSync(wt), true);

  const fx2 = fixture(t, 'stale-remote');
  const wt2 = addWorktree(fx2, 'stale-remote', 'feat/stale-remote');
  commitFile(wt2, 'later.txt', 'later\n', 'later work');
  git(fx2.repo, ['merge', '-q', '--no-ff', 'feat/stale-remote', '-m', 'merge later']);
  git(fx2.repo, ['push', '-q', 'origin', 'develop']);
  git(fx2.repo, ['worktree', 'remove', '--force', wt2]);
  const ctx2 = ctxFor(emptyProc(fx2.base));
  const initial = SD.judgeBranch({ repo: fx2.repo, branch: 'feat/stale-remote', ctx: ctx2 });
  assert.equal(initial.deletable, true, JSON.stringify(initial));
  git(fx2.repo, ['push', '-q', '--force', 'origin', `${fx2.baseSha}:refs/heads/develop`]);
  const delBranch = SD.deleteBranch({ repo: fx2.repo, branch: 'feat/stale-remote', ctx: ctx2 });
  assert.equal(delBranch.removed, false, JSON.stringify(delBranch));
  assert.ok(delBranch.reasons.includes('not_merged'), JSON.stringify(delBranch));
  assert.equal(
    git(fx2.repo, ['rev-parse', '--verify', 'refs/heads/feat/stale-remote']),
    initial.head,
  );
});

test('deleteWorktree holds the lifetime lock through removal and preserves its inode on rollback', (t) => {
  const fx = fixture(t, 'lock-hold');
  const wt = addWorktree(fx, 'lock-hold', 'feat/lock-hold');
  const lock = path.join(wt, '.autopilot-worktree.lock');
  const marker = path.join(wt, '.autopilot-worktree');
  fs.writeFileSync(lock, 'lock-bytes\n');
  fs.writeFileSync(marker, 'marker-bytes\n');
  const lockIno = fs.lstatSync(lock).ino;
  const markerIno = fs.lstatSync(marker).ino;
  const obs = path.join(fx.base, 'lock-observed');
  const failBin = installGitWrapper(t, 'lock-fail', `
remove=0
for a in "$@"; do [ "$a" = "remove" ] && remove=1; done
if [ "$remove" = 1 ]; then
  if flock -n ${shQuote(lock)} true 2>/dev/null; then echo acquired > ${shQuote(obs)}; else echo held > ${shQuote(obs)}; fi
  echo "simulated remove failure" >&2
  exit 128
fi
exec "$REAL_GIT" "$@"
`);
  const failed = withPathPrefix(failBin, () => SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(failed.removed, false, JSON.stringify(failed));
  assert.equal(fs.readFileSync(obs, 'utf8').trim(), 'held');
  assert.equal(fs.lstatSync(lock).ino, lockIno);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'lock-bytes\n');
  assert.equal(fs.lstatSync(marker).ino, markerIno);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'marker-bytes\n');

  const okBin = installGitWrapper(t, 'lock-ok', `
remove=0
for a in "$@"; do [ "$a" = "remove" ] && remove=1; done
if [ "$remove" = 1 ]; then
  if flock -n ${shQuote(lock)} true 2>/dev/null; then echo acquired > ${shQuote(obs)}; else echo held > ${shQuote(obs)}; fi
fi
exec "$REAL_GIT" "$@"
`);
  const ok = withPathPrefix(okBin, () => SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(ok.removed, true, JSON.stringify(ok));
  assert.equal(fs.readFileSync(obs, 'utf8').trim(), 'held');
  assert.equal(fs.existsSync(wt), false);
});

test('checkout is rechecked before update-ref', (t) => {
  const fx = fixture(t, 'checkout-recheck');
  const tip = git(fx.repo, ['rev-parse', 'develop']);
  git(fx.repo, ['branch', 'feat/recheck', tip]);
  const trigWt = path.join(fx.base, 'recheck-added');
  const done = path.join(fx.base, 'recheck-triggered');
  const wrapper = installGitWrapper(t, 'trigger-checkout', `
"$REAL_GIT" "$@"
rc=$?
is_ls=0
has_develop=0
for a in "$@"; do
  [ "$a" = "ls-remote" ] && is_ls=1
  [ "$a" = "refs/heads/develop" ] && has_develop=1
done
if [ "$is_ls" = 1 ] && [ "$has_develop" = 1 ] && [ ! -e ${shQuote(done)} ]; then
  : > ${shQuote(done)}
  "$REAL_GIT" -C ${shQuote(fx.repo)} worktree add -q ${shQuote(trigWt)} feat/recheck >/dev/null 2>&1 || true
fi
exit $rc
`);
  const res = withPathPrefix(wrapper, () => SD.deleteBranch({
    repo: fx.repo, branch: 'feat/recheck', ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('checked_out'), JSON.stringify(res));
  assert.equal(fs.existsSync(trigWt), true);
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/recheck']), tip);
});

test('caller Git transport restrictions are preserved', (t) => {
  const fx = fixture(t, 'transport');
  const wt = addWorktree(fx, 'transport', 'feat/transport');
  const savedAllow = process.env.GIT_ALLOW_PROTOCOL;
  const savedCount = process.env.GIT_CONFIG_COUNT;
  const savedKey = process.env.GIT_CONFIG_KEY_0;
  const savedVal = process.env.GIT_CONFIG_VALUE_0;
  try {
    process.env.GIT_ALLOW_PROTOCOL = 'http';
    const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(j.deletable, false, JSON.stringify(j));
    assert.ok(j.reasons.includes('merge_unknown'), JSON.stringify(j));
    delete process.env.GIT_ALLOW_PROTOCOL;

    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
    process.env.GIT_CONFIG_VALUE_0 = 'never';
    const j2 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(j2.deletable, false, JSON.stringify(j2));
    assert.ok(j2.reasons.includes('merge_unknown'), JSON.stringify(j2));
  } finally {
    if (savedAllow === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = savedAllow;
    if (savedCount === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = savedCount;
    if (savedKey === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = savedKey;
    if (savedVal === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = savedVal;
  }
});

test('failed HEAD probe is not silently filled from inventory; unreadable index lstat is status_unknown', (t) => {
  const fx = fixture(t, 'head-probe');
  const wt = addWorktree(fx, 'head-probe', 'feat/head-probe');
  const wrapper = installGitWrapper(t, 'fail-head', `
is_rev=0; is_verify=0; is_head=0
for a in "$@"; do
  [ "$a" = "rev-parse" ] && is_rev=1
  [ "$a" = "--verify" ] && is_verify=1
  [ "$a" = "HEAD" ] && is_head=1
done
if [ "$is_rev" = 1 ] && [ "$is_verify" = 1 ] && [ "$is_head" = 1 ]; then
  echo "simulated HEAD inspection failure" >&2
  exit 128
fi
exec "$REAL_GIT" "$@"
`);
  const j = withPathPrefix(wrapper, () => SD.judgeWorktree({
    path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('status_unknown'), JSON.stringify(j));

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.mkdirSync(path.join(wt, 'sealed'));
    fs.writeFileSync(path.join(wt, 'sealed', 'secret.txt'), 'kept\n');
    git(wt, ['add', 'sealed/secret.txt']);
    git(wt, ['commit', '-qm', 'sealed file']);
    git(wt, ['update-index', '--assume-unchanged', 'sealed/secret.txt']);
    git(fx.repo, ['merge', '-q', '--no-ff', 'feat/head-probe', '-m', 'merge sealed']);
    git(fx.repo, ['push', '-q', 'origin', 'develop']);
    fs.chmodSync(path.join(wt, 'sealed'), 0o000);
    t.after(() => { try { fs.chmodSync(path.join(wt, 'sealed'), 0o755); } catch { /* gone */ } });
    const sealed = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    fs.chmodSync(path.join(wt, 'sealed'), 0o755);
    assert.equal(sealed.deletable, false, JSON.stringify(sealed));
    assert.ok(sealed.reasons.includes('status_unknown'), JSON.stringify(sealed));
  }
});


function mutantSafeDelete(t, name, from, to, all = false) {
  const source = fs.readFileSync(path.join(__dirname, 'safe-delete.js'), 'utf8');
  const gitEnvPath = path.resolve(__dirname, '..', '..', 'src', 'status', 'git-env.js');
  const configPath = path.join(__dirname, 'config-path.js');
  const baseSource = source
    .replace(
      "require('../../src/status/git-env')",
      `require(${JSON.stringify(gitEnvPath)})`,
    )
    .replace(
      "require('./config-path.js')",
      `require(${JSON.stringify(configPath)})`,
    );
  assert.ok(baseSource.includes(from), `mutant ${name}: anchor not found`);
  const dir = mkdirT(t, `mutant-${name}`);
  const file = path.join(dir, 'safe-delete.js');
  const mutated = all ? baseSource.replaceAll(from, to) : baseSource.replace(from, to);
  fs.writeFileSync(file, mutated);
  delete require.cache[require.resolve(file)];
  return require(file);
}

function mutantSafeDeleteMutations(t, name, pairs) {
  const source = fs.readFileSync(path.join(__dirname, 'safe-delete.js'), 'utf8');
  const gitEnvPath = path.resolve(__dirname, '..', '..', 'src', 'status', 'git-env.js');
  const configPath = path.join(__dirname, 'config-path.js');
  let mutated = source
    .replace(
      "require('../../src/status/git-env')",
      `require(${JSON.stringify(gitEnvPath)})`,
    )
    .replace(
      "require('./config-path.js')",
      `require(${JSON.stringify(configPath)})`,
    );
  for (const [from, to] of pairs) {
    assert.ok(mutated.includes(from), `mutant ${name}: anchor not found: ${from}`);
    mutated = mutated.replace(from, to);
  }
  const dir = mkdirT(t, `mutant-${name}`);
  const file = path.join(dir, 'safe-delete.js');
  fs.writeFileSync(file, mutated);
  delete require.cache[require.resolve(file)];
  return require(file);
}

test('round3: deletion queries remote before taking the lock and revalidating local state', (t) => {
  const fx = fixture(t, 'r3-stale', { ignore: ['data/'] });
  const wt = addWorktree(fx, 'r3-stale', 'feat/r3-stale');
  const payload = path.join(wt, 'data', 'payload.bin');
  const done = path.join(fx.base, 'r3-stale-done');
  const wrapper = installGitWrapper(t, 'r3-stale', `
"$REAL_GIT" "$@"
rc=$?
is_ls=0; has_develop=0
for a in "$@"; do
  [ "$a" = "ls-remote" ] && is_ls=1
  [ "$a" = "refs/heads/develop" ] && has_develop=1
done
if [ "$is_ls" = 1 ] && [ "$has_develop" = 1 ] && [ ! -e ${shQuote(done)} ]; then
  : > ${shQuote(done)}
  mkdir -p ${shQuote(path.join(wt, 'data'))}
  printf 'late ignored\\n' > ${shQuote(payload)}
fi
exit $rc
`);
  const res = withPathPrefix(wrapper, () => SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('dirty_ignored'), JSON.stringify(res));
  assert.equal(fs.existsSync(payload), true);
  assert.equal(fs.existsSync(wt), true);

  const fx2 = fixture(t, 'r3-stale-mut', { ignore: ['data/'] });
  const wt2 = addWorktree(fx2, 'r3-stale-mut', 'feat/r3-stale-mut');
  const payload2 = path.join(wt2, 'data', 'payload.bin');
  const done2 = path.join(fx2.base, 'r3-stale-mut-done');
  const wrapper2 = installGitWrapper(t, 'r3-stale-mut', `
"$REAL_GIT" "$@"
rc=$?
is_ls=0; has_develop=0
for a in "$@"; do
  [ "$a" = "ls-remote" ] && is_ls=1
  [ "$a" = "refs/heads/develop" ] && has_develop=1
done
if [ "$is_ls" = 1 ] && [ "$has_develop" = 1 ] && [ ! -e ${shQuote(done2)} ]; then
  : > ${shQuote(done2)}
  mkdir -p ${shQuote(path.join(wt2, 'data'))}
  printf 'late ignored\\n' > ${shQuote(payload2)}
fi
exit $rc
`);
  // The mutant also drops the pre-delete cleanliness re-check: without
  // both, the late ignored file is no longer caught before removal.
  const mutant = mutantSafeDeleteMutations(t, 'r3-stale', [
    ['  getRemoteTrunk(structure.owner, freshCtx);', ''],
    ['  const clean = checkClean(wt, freshCtx);', '  const clean = { reasons: [] };'],
  ]);
  const res2 = withPathPrefix(wrapper2, () => mutant.deleteWorktree({
    path: wt2, repo: fx2.repo, ctx: ctxFor(emptyProc(fx2.base)),
  }));
  assert.equal(res2.removed, true, JSON.stringify(res2));
});

test('round3: build-junk exemptions stay anchored to declared directories and require directories', (t) => {
  const fx = fixture(t, 'r3-junk', { ignore: ['out/', 'customer/out/', 'target', 'secret.txt'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'));
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["out"]}\n');
  git(fx.repo, ['add', '.autopilot/build-artifacts.json']);
  git(fx.repo, ['commit', '-qm', 'declare out']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const wt = addWorktree(fx, 'r3-junk', 'feat/r3-junk', { from: 'develop' });
  fs.mkdirSync(path.join(wt, 'customer', 'out'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'customer', 'out', 'records.db'), 'precious\n');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));

  fs.writeFileSync(path.join(wt, 'target'), 'regular ignored file\n');
  const j2 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j2.deletable, false, JSON.stringify(j2));
  assert.ok(j2.reasons.includes('dirty_ignored'), JSON.stringify(j2));

  const wtGitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(wtGitDir, 'autopilot-build-junk-exclude'), 'secret.txt\n');
  fs.writeFileSync(path.join(wt, 'secret.txt'), 'not a build directory\n');
  fs.rmSync(path.join(wt, 'customer'), { recursive: true, force: true });
  const j3 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j3.deletable, false, JSON.stringify(j3));
  assert.ok(j3.reasons.includes('dirty_ignored'), JSON.stringify(j3));
  fs.rmSync(path.join(wtGitDir, 'autopilot-build-junk-exclude'));
  fs.rmSync(path.join(wt, 'secret.txt'));
  fs.mkdirSync(path.join(wt, 'customer', 'out'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'customer', 'out', 'records.db'), 'precious\n');
  fs.rmSync(path.join(wt, 'target'));

  const mutant = mutantSafeDelete(t, 'r3-junk',
    'out.push(`/${segments.join(\'/\')}/`);',
    'out.push(`${segments.join(\'/\')}/`);');
  const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round3: process root is not taken from the environment', (t) => {
  const fx = fixture(t, 'r3-procenv');
  const benign = emptyProc(fx.base);
  const saved = process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT;
  try {
    process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT = benign;
    assert.equal(SD.createContext().procRoot, '/proc');
    assert.equal(SD.createContext({ procRoot: benign }).procRoot, benign);
  } finally {
    if (saved === undefined) delete process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT;
    else process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT = saved;
  }
  const mutant = mutantSafeDelete(t, 'r3-procenv',
    "procRoot: opts.procRoot || '/proc',",
    "procRoot: opts.procRoot || process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT || '/proc',");
  process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT = benign;
  try {
    assert.equal(mutant.createContext().procRoot, benign);
  } finally {
    if (saved === undefined) delete process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT;
    else process.env.AUTOPILOT_SAFE_DELETE_PROC_ROOT = saved;
  }
});

test('round3: local replacement objects do not manufacture ancestry', (t) => {
  const fx = fixture(t, 'r3-replace');
  const wt = addWorktree(fx, 'r3-replace', 'feat/r3-replace');
  commitFile(fx.repo, 'develop-move.txt', 'dev\n', 'develop moves');
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const devTip = git(fx.repo, ['rev-parse', 'develop']);
  const topicTip = commitFile(wt, 'topic.txt', 'topic\n', 'topic unmerged');
  git(fx.repo, ['worktree', 'remove', '--force', wt]);
  git(fx.repo, ['replace', '--graft', devTip, topicTip]);
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeBranch({ repo: fx.repo, branch: 'feat/r3-replace', ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('not_merged'), JSON.stringify(j));
  const mutant = mutantSafeDelete(t, 'r3-replace',
    "  env.GIT_NO_REPLACE_OBJECTS = '1';\n  env.GIT_GRAFT_FILE = '/dev/null';",
    '');
  const jm = mutant.judgeBranch({ repo: fx.repo, branch: 'feat/r3-replace', ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round3: branch deletion refuses a repository discovered through an enclosing repo', (t) => {
  const fx = fixture(t, 'r3-ancestor');
  git(fx.repo, ['branch', 'feat/outer', fx.baseSha]);
  const nested = path.join(fx.repo, 'nested', 'lost-clone');
  fs.mkdirSync(nested, { recursive: true });
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeBranch({ repo: nested, branch: 'feat/outer', ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('git_metadata_missing'), JSON.stringify(j));
  const del = SD.deleteBranch({ repo: nested, branch: 'feat/outer', ctx });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/outer']), fx.baseSha);

  const mutant = mutantSafeDeleteMutations(t, 'r3-ancestor', [
    [
      "  const top = git(repo, ['rev-parse', '--show-toplevel']);\n"
      + "  if (top.status === 0 && top.stdout && samePath(top.stdout, repo)) return true;\n"
      + "  const bare = git(repo, ['rev-parse', '--is-bare-repository']);\n"
      + "  if (bare.status === 0 && bare.stdout === 'true') {\n"
      + "    const gd = git(repo, ['rev-parse', '--path-format=absolute', '--git-dir']);\n"
      + "    if (gd.status === 0 && gd.stdout && samePath(gd.stdout, repo)) return true;\n"
      + "  }\n"
      + "  return false;",
      "  return git(repo, ['rev-parse', '--git-dir']).status === 0;",
    ],
    ['  env.GIT_CEILING_DIRECTORIES = gitCeiling(cwd);\n', ''],
  ]);
  const dm = mutant.deleteBranch({ repo: nested, branch: 'feat/outer', ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(dm.removed, true, JSON.stringify(dm));
  assert.notEqual(
    git(fx.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/outer'], { allowFail: true }).status,
    0,
  );
});

test('round3: detached bisect and rebase worktrees keep their branch', (t) => {
  const fx = fixture(t, 'r3-op');
  const wtB = addWorktree(fx, 'r3-bisect', 'feat/r3-bisect');
  const gitDirB = git(wtB, ['rev-parse', '--absolute-git-dir']);
  git(wtB, ['checkout', '-q', '--detach', fx.baseSha]);
  fs.writeFileSync(path.join(gitDirB, 'BISECT_START'), 'feat/r3-bisect\n');
  const wtR = addWorktree(fx, 'r3-rebase', 'feat/r3-rebase');
  const gitDirR = git(wtR, ['rev-parse', '--absolute-git-dir']);
  git(wtR, ['checkout', '-q', '--detach', fx.baseSha]);
  fs.mkdirSync(path.join(gitDirR, 'rebase-merge'), { recursive: true });
  fs.writeFileSync(path.join(gitDirR, 'rebase-merge', 'head-name'), 'refs/heads/feat/r3-rebase\n');
  const ctx = ctxFor(emptyProc(fx.base));
  for (const branch of ['feat/r3-bisect', 'feat/r3-rebase']) {
    const j = SD.judgeBranch({ repo: fx.repo, branch, ctx });
    assert.equal(j.deletable, false, `${branch}: ${JSON.stringify(j)}`);
    assert.ok(j.reasons.includes('checked_out'), `${branch}: ${JSON.stringify(j)}`);
    const del = SD.deleteBranch({ repo: fx.repo, branch, ctx });
    assert.equal(del.removed, false, `${branch}: ${JSON.stringify(del)}`);
  }
  const mutant = mutantSafeDelete(t, 'r3-op',
    '    if (list.some((item) => item.branch === branch) || held.held) reasons.push(\'checked_out\');',
    '    if (list.some((item) => item.branch === branch)) reasons.push(\'checked_out\');');
  const jm = mutant.judgeBranch({ repo: fx.repo, branch: 'feat/r3-bisect', ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round3: a held lock keeps a newly created lock file in place', (t) => {
  const fx = fixture(t, 'r3-heldlock');
  const wt = addWorktree(fx, 'r3-heldlock', 'feat/r3-heldlock');
  const lock = path.join(wt, '.autopilot-worktree.lock');
  assert.equal(fs.existsSync(lock), false);
  const lockBin = mkdirT(t, 'r3-flock-bin');
  const flockFile = path.join(lockBin, 'flock');
  fs.writeFileSync(flockFile, '#!/bin/sh\nexit 75\n');
  fs.chmodSync(flockFile, 0o755);
  const res = withPathPrefix(lockBin, () => SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(lock), true);
  assert.equal(fs.existsSync(wt), true);

  const fx2 = fixture(t, 'r3-heldlock-mut');
  const wt2 = addWorktree(fx2, 'r3-heldlock-mut', 'feat/r3-heldlock-mut');
  const lock2 = path.join(wt2, '.autopilot-worktree.lock');
  const mutant = mutantSafeDelete(t, 'r3-heldlock',
    '  if (held.state === \'held\') {\n',
    '  if (held.state === \'held\') {\n    try { fs.unlinkSync(lockPath); } catch {}\n');
  withPathPrefix(lockBin, () => mutant.deleteWorktree({
    path: wt2, repo: fx2.repo, ctx: ctxFor(emptyProc(fx2.base)),
  }));
  assert.equal(fs.existsSync(lock2), false);
});

test('round3: undecodable index path fails closed as status_unknown', (t) => {
  const fx = fixture(t, 'r3-lossy');
  const wt = addWorktree(fx, 'r3-lossy', 'feat/r3-lossy');
  const badName = Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff])]);
  const badPath = Buffer.concat([Buffer.from(wt + '/'), badName]);
  fs.writeFileSync(badPath, 'v1\n');
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-qm', 'invalid utf8 name']);
  git(fx.repo, ['merge', '-q', '--no-ff', 'feat/r3-lossy', '-m', 'merge lossy']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const listed = spawnSync('git', ['-C', wt, 'ls-files', '-z'], { encoding: null, env: ENV });
  assert.equal(listed.status, 0);
  const entries = [];
  let start = 0;
  for (let i = 0; i < listed.stdout.length; i += 1) {
    if (listed.stdout[i] === 0) {
      entries.push(listed.stdout.subarray(start, i));
      start = i + 1;
    }
  }
  const badEntry = entries.find((entry) => entry.includes(0xff));
  assert.ok(badEntry, 'fixture requires an invalid UTF-8 tracked filename');
  const updated = spawnSync('git', ['-C', wt, 'update-index', '--assume-unchanged', '-z', '--stdin'], {
    input: Buffer.concat([badEntry, Buffer.from([0])]),
    env: ENV,
  });
  assert.equal(updated.status, 0);
  fs.writeFileSync(badPath, 'modified\n');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('status_unknown'), JSON.stringify(j));
  const mutant = mutantSafeDelete(t, 'r3-lossy',
    "    if (rel.includes('\\uFFFD')) return { unknown: true };\n",
    '');
  const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round3: a literal "(deleted)" directory name still matches live processes', (t) => {
  const fx = fixture(t, 'r3-literal');
  const wt = addWorktree(fx, 'lane (deleted)', 'feat/r3-literal');
  const proc = fakeProc(fx.base, 'r3-literal', [{ pid: 7001, cwd: wt }]);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
  const mutant = mutantSafeDelete(t, 'r3-literal',
    '  return stripped !== raw ? [raw, stripped] : [raw];',
    '  return stripped !== raw ? [stripped] : [raw];');
  const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round4: delete ignores only its own lifetime lock fd and still checks other fds', (t) => {
  const fx = fixture(t, 'r4-selflock');
  const wt = addWorktree(fx, 'r4-selflock', 'feat/r4-selflock');
  const lock = path.join(wt, '.autopilot-worktree.lock');
  const proc = fakeProc(fx.base, 'r4-selflock-own', [{ pid: process.pid, fds: { 3: lock } }]);
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);

  const fx2 = fixture(t, 'r4-selflock-other');
  const wt2 = addWorktree(fx2, 'r4-selflock-other', 'feat/r4-selflock-other');
  const lock2 = path.join(wt2, '.autopilot-worktree.lock');
  const other = path.join(wt2, 'base.txt');
  const proc2 = fakeProc(fx2.base, 'r4-selflock-own-other', [
    { pid: process.pid, fds: { 3: lock2, 4: other } },
  ]);
  const res2 = SD.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: ctxFor(proc2) });
  assert.equal(res2.removed, false, JSON.stringify(res2));
  assert.equal(res2.deletable, false, JSON.stringify(res2));
  assert.ok(res2.reasons.includes('in_use'), JSON.stringify(res2));
  assert.equal(fs.existsSync(wt2), true);

  const mutant = mutantSafeDelete(t, 'r4-selflock',
    '          if (isOwnLockFd(procRoot, name, pid, fd, targets, opts)) continue;\n',
    '');
  const fx3 = fixture(t, 'r4-selflock-mut');
  const wt3 = addWorktree(fx3, 'r4-selflock-mut', 'feat/r4-selflock-mut');
  const lock3 = path.join(wt3, '.autopilot-worktree.lock');
  const proc3 = fakeProc(fx3.base, 'r4-selflock-mut-own', [{ pid: process.pid, fds: { 3: lock3 } }]);
  const res3 = mutant.deleteWorktree({ path: wt3, repo: fx3.repo, ctx: ctxFor(proc3) });
  assert.equal(res3.removed, false, JSON.stringify(res3));
  assert.ok(res3.reasons.includes('in_use'), JSON.stringify(res3));
  assert.equal(fs.existsSync(wt3), true);
});

test('round4: delete checks expected head, branch and marker sha256 after locking', (t) => {
  function setup(label, branch) {
    const fx = fixture(t, label);
    const wt = addWorktree(fx, label, branch);
    const marker = path.join(wt, '.autopilot-worktree');
    fs.writeFileSync(marker, 'schema=2\nbranch=test\n');
    const proc = emptyProc(fx.base);
    const head = git(wt, ['rev-parse', 'HEAD']);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(marker)).digest('hex');
    return { fx, wt, proc, head, branch, sha };
  }
  function runCli(c, args) {
    return spawnSync(process.execPath, [
      path.join(__dirname, 'safe-delete.js'), 'delete',
      '--repo', c.fx.repo, '--worktree', c.wt, '--test-proc-root', c.proc,
      '--json', ...args,
    ], { encoding: 'utf8', env: { ...ENV }, timeout: 60000 });
  }
  const ok = setup('r4-exp-ok', 'feat/r4-exp-ok');
  const okRun = runCli(ok, [
    '--expect-head', ok.head, '--expect-branch', ok.branch,
    '--expect-marker-sha256', ok.sha,
  ]);
  assert.equal(okRun.status, 0, okRun.stderr);
  const okOut = JSON.parse(okRun.stdout).worktrees[0];
  assert.equal(okOut.removed, true, JSON.stringify(okOut));
  assert.equal(fs.existsSync(ok.wt), false);

  const cases = [
    ['r4-exp-head', 'feat/r4-exp-head', 'head', '0'.repeat(40)],
    ['r4-exp-branch', 'feat/r4-exp-branch', 'branch', 'feat/other-branch'],
    ['r4-exp-marker', 'feat/r4-exp-marker', 'marker', '0'.repeat(64)],
  ];
  for (const [label, branch, kind, wrong] of cases) {
    const c = setup(label, branch);
    const args = [
      '--expect-head', c.head,
      '--expect-branch', c.branch,
      '--expect-marker-sha256', c.sha,
    ];
    if (kind === 'head') args[1] = wrong;
    if (kind === 'branch') args[3] = wrong;
    if (kind === 'marker') args[5] = wrong;
    const r = runCli(c, args);
    assert.equal(r.status, 0, `${kind}: ${r.stderr}`);
    const out = JSON.parse(r.stdout).worktrees[0];
    assert.equal(out.removed, false, `${kind}: ${JSON.stringify(out)}`);
    assert.equal(out.deletable, false, `${kind}: ${JSON.stringify(out)}`);
    assert.ok(out.reasons.includes('status_unknown'), `${kind}: ${JSON.stringify(out)}`);
    assert.equal(out.error, 'identity_changed', `${kind}: ${JSON.stringify(out)}`);
    assert.equal(fs.existsSync(c.wt), true, `${kind}: kept`);
  }

  const mutant = mutantSafeDelete(t, 'r4-exp',
    '    if (expectedIdentityMismatch(expect, judgment, wt)) {\n',
    '    if (false) {\n');
  const m = setup('r4-exp-mut', 'feat/r4-exp-mut');
  const mRes = mutant.deleteWorktree({
    path: m.wt,
    repo: m.fx.repo,
    ctx: ctxFor(m.proc),
    expect: { head: '0'.repeat(40) },
  });
  assert.equal(mRes.removed, true, JSON.stringify(mRes));
});

test('round4: git calls set GIT_CEILING_DIRECTORIES and cannot discover an enclosing repo', (t) => {
  const fx = fixture(t, 'r4-ceiling');
  git(fx.repo, ['branch', 'feat/r4-outer', fx.baseSha]);
  const nested = path.join(fx.repo, 'nested', 'no-git');
  fs.mkdirSync(nested, { recursive: true });
  const expectedCeiling = path.dirname(fs.realpathSync(nested));
  const log = path.join(fx.base, 'r4-ceiling.log');
  const wrapper = installGitWrapper(t, 'r4-ceiling', `
for a in "$@"; do
  if [ "$a" = ${shQuote(nested)} ]; then
    printf '%s\\n' "\${GIT_CEILING_DIRECTORIES-<unset>}" >> ${shQuote(log)}
  fi
done
exec "$REAL_GIT" "$@"
`);
  const ctx = ctxFor(emptyProc(fx.base));
  const res = withPathPrefix(wrapper, () => SD.deleteBranch({
    repo: nested, branch: 'feat/r4-outer', ctx,
  }));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/r4-outer']), fx.baseSha);
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length > 0, 'deleteBranch must invoke git on the nested path');
  assert.ok(lines.every((line) => line === expectedCeiling), `ceiling log: ${lines.join('|')}`);

  const envNoCeiling = { ...ENV };
  delete envNoCeiling.GIT_CEILING_DIRECTORIES;
  const found = spawnSync(REAL_GIT, ['-C', nested, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8', env: envNoCeiling,
  });
  assert.equal(found.status, 0, found.stderr);
  assert.equal(fs.realpathSync(found.stdout.trim()), fs.realpathSync(fx.repo));
  const stopped = spawnSync(REAL_GIT, ['-C', nested, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8', env: { ...envNoCeiling, GIT_CEILING_DIRECTORIES: expectedCeiling },
  });
  assert.notEqual(stopped.status, 0);

  const mutant = mutantSafeDelete(t, 'r4-ceiling',
    '  env.GIT_CEILING_DIRECTORIES = gitCeiling(cwd);\n', '');
  const log2 = path.join(fx.base, 'r4-ceiling-mut.log');
  const wrapper2 = installGitWrapper(t, 'r4-ceiling-mut', `
for a in "$@"; do
  if [ "$a" = ${shQuote(nested)} ]; then
    printf '%s\\n' "\${GIT_CEILING_DIRECTORIES-<unset>}" >> ${shQuote(log2)}
  fi
done
exec "$REAL_GIT" "$@"
`);
  withPathPrefix(wrapper2, () => mutant.deleteBranch({
    repo: nested, branch: 'feat/r4-outer', ctx: ctxFor(emptyProc(fx.base)),
  }));
  const lines2 = fs.readFileSync(log2, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines2.length > 0);
  assert.ok(lines2.some((line) => line === '<unset>'), `mutant ceiling log: ${lines2.join('|')}`);
});

test('round4: unreadable operation marker keeps branch as status_unknown', (t) => {
  const fx = fixture(t, 'r4-opunknown');
  const wt = addWorktree(fx, 'r4-opunknown', 'feat/r4-opunknown');
  git(wt, ['checkout', '-q', '--detach', fx.baseSha]);
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.mkdirSync(path.join(gitDir, 'BISECT_START'));
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeBranch({ repo: fx.repo, branch: 'feat/r4-opunknown', ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('status_unknown'), JSON.stringify(j));
  const del = SD.deleteBranch({ repo: fx.repo, branch: 'feat/r4-opunknown', ctx });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.ok(del.reasons.includes('status_unknown'), JSON.stringify(del));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/r4-opunknown']), fx.baseSha);

  const mutant = mutantSafeDelete(t, 'r4-opunknown',
    "      if (code !== 'ENOENT' && code !== 'ENOTDIR') unknown = true;\n", '');
  const jm = mutant.judgeBranch({
    repo: fx.repo, branch: 'feat/r4-opunknown', ctx: ctxFor(emptyProc(fx.base)),
  });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round4: prunable worktree operations are read from the common admin dir', (t) => {
  const fx = fixture(t, 'r4-prunable');
  const wt = addWorktree(fx, 'r4-prunable', 'feat/r4-prunable');
  git(wt, ['checkout', '-q', '--detach', fx.baseSha]);
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(gitDir, 'BISECT_START'), 'feat/r4-prunable\n');
  fs.rmSync(wt, { recursive: true, force: true });
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeBranch({ repo: fx.repo, branch: 'feat/r4-prunable', ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('checked_out'), JSON.stringify(j));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/r4-prunable']), fx.baseSha);

  fs.rmSync(gitDir, { recursive: true, force: true });
  const j2 = SD.judgeBranch({
    repo: fx.repo, branch: 'feat/r4-prunable', ctx: ctxFor(emptyProc(fx.base)),
  });
  assert.equal(j2.deletable, true, JSON.stringify(j2));
});

test('round4: removal excludes live in the worktree admin dir and leave shared info/exclude untouched', (t) => {
  function setup(label) {
    const fx = fixture(t, label);
    fs.mkdirSync(path.join(fx.repo, '.autopilot'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.repo, '.autopilot', 'build-artifacts.json'),
      '{"paths":["buildout"]}\n',
    );
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-qm', 'declare buildout']);
    git(fx.repo, ['push', '-q', 'origin', 'develop']);
    const wt = addWorktree(fx, label, `feat/${label}`, { from: 'develop' });
    fs.mkdirSync(path.join(wt, 'buildout', 'debug'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'buildout', 'debug', 'out.bin'), 'artifact\n');
    const common = git(fx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const exclude = path.join(common, 'info', 'exclude');
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const content = 'original-exclude\n';
    fs.writeFileSync(exclude, content);
    const mtimeNs = fs.statSync(exclude, { bigint: true }).mtimeNs;
    return { fx, wt, exclude, content, mtimeNs };
  }
  function assertUnchanged(c) {
    assert.equal(fs.readFileSync(c.exclude, 'utf8'), c.content);
    assert.equal(fs.statSync(c.exclude, { bigint: true }).mtimeNs, c.mtimeNs);
  }

  const ok = setup('r4-exclude-ok');
  const res = SD.deleteWorktree({
    path: ok.wt, repo: ok.fx.repo, ctx: ctxFor(emptyProc(ok.fx.base)),
  });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(ok.wt), false);
  assertUnchanged(ok);

  const kept = setup('r4-exclude-kept');
  fs.writeFileSync(path.join(kept.wt, 'outside.txt'), 'keep me\n');
  const keptRes = SD.deleteWorktree({
    path: kept.wt, repo: kept.fx.repo, ctx: ctxFor(emptyProc(kept.fx.base)),
  });
  assert.equal(keptRes.removed, false, JSON.stringify(keptRes));
  assert.equal(keptRes.deletable, false, JSON.stringify(keptRes));
  assert.ok(keptRes.reasons.includes('dirty'), JSON.stringify(keptRes));
  assert.equal(fs.existsSync(kept.wt), true);
  assert.equal(fs.existsSync(path.join(kept.wt, 'outside.txt')), true);
  assertUnchanged(kept);

  const fail = setup('r4-exclude-fail');
  const argsLog = path.join(fail.fx.base, 'remove-args.log');
  const failBin = installGitWrapper(t, 'r4-exclude-fail', `
remove=0
for a in "$@"; do
  [ "$a" = "remove" ] && remove=1
done
if [ "$remove" = 1 ]; then
  printf '%s\\n' "$@" > ${shQuote(argsLog)}
  echo "simulated remove failure" >&2
  exit 128
fi
exec "$REAL_GIT" "$@"
`);
  const failRes = withPathPrefix(failBin, () => SD.deleteWorktree({
    path: fail.wt, repo: fail.fx.repo, ctx: ctxFor(emptyProc(fail.fx.base)),
  }));
  assert.equal(failRes.removed, false, JSON.stringify(failRes));
  assert.equal(fs.existsSync(fail.wt), true);
  const failGitDir = git(fail.wt, ['rev-parse', '--absolute-git-dir']);
  assert.equal(
    fs.existsSync(path.join(failGitDir, 'autopilot-remove-excludes')),
    false,
    'failed removal must delete the per-worktree exclude file',
  );
  assert.ok(
    fs.readFileSync(argsLog, 'utf8').includes('core.excludesFile='),
    'worktree remove must receive core.excludesFile',
  );
  assertUnchanged(fail);

  const overwriteMutant = mutantSafeDelete(t, 'r4-exclude-overwrite',
    '    const exclude = writeRemoveExcludes(gitDirRun.stdout, wt, freshCtx);\n',
    "    const commonRun = git(owner, ['rev-parse', '--path-format=absolute', '--git-common-dir']);\n"
    + "    if (commonRun.status === 0 && commonRun.stdout) fs.writeFileSync(path.join(commonRun.stdout, 'info', 'exclude'), 'mutated\\n');\n"
    + '    const exclude = writeRemoveExcludes(gitDirRun.stdout, wt, freshCtx);\n');
  const mut = setup('r4-exclude-mut');
  overwriteMutant.deleteWorktree({
    path: mut.wt, repo: mut.fx.repo, ctx: ctxFor(emptyProc(mut.fx.base)),
  });
  assert.notEqual(fs.readFileSync(mut.exclude, 'utf8'), mut.content);
});

test('round5: relative admin gitdir pointer resolves against the admin dir for prunable bisect', (t) => {
  const fx = fixture(t, 'r5-reladmin');
  const branch = 'feat/r5-reladmin';
  const wt = addWorktree(fx, 'r5-reladmin', branch);
  git(wt, ['checkout', '-q', '--detach', fx.baseSha]);
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(gitDir, 'BISECT_START'), `${branch}\n`);
  const relative = path.relative(gitDir, path.join(path.resolve(wt), '.git'));
  assert.equal(path.isAbsolute(relative), false);
  fs.writeFileSync(path.join(gitDir, 'gitdir'), `${relative}\n`);
  fs.rmSync(wt, { recursive: true, force: true });
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeBranch({ repo: fx.repo, branch, ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('checked_out'), JSON.stringify(j));
  const del = SD.deleteBranch({ repo: fx.repo, branch, ctx });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', `refs/heads/${branch}`]), fx.baseSha);

  const mutant = mutantSafeDelete(t, 'r5-reladmin',
    '    if (samePath(path.resolve(dir, pointer), root)) return { state: \'found\', dir };',
    '    if (samePath(pointer, root)) return { state: \'found\', dir };');
  const jm = mutant.judgeBranch({ repo: fx.repo, branch, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('round5: scan excludes at most one own lock descriptor', (t) => {
  function setup(label, fds) {
    const fx = fixture(t, label);
    const branch = `feat/${label}`;
    const wt = addWorktree(fx, label, branch);
    const lock = path.join(wt, '.autopilot-worktree.lock');
    const proc = fakeProc(fx.base, label, [
      { pid: process.pid, fds: Object.fromEntries(fds.map((fd) => [fd, lock])) },
    ]);
    return { fx, branch, wt, proc };
  }
  const two = setup('r5-ownlock2', [3, 4]);
  const res = SD.deleteWorktree({ path: two.wt, repo: two.fx.repo, ctx: ctxFor(two.proc) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(two.wt), true);

  const one = setup('r5-ownlock1', [3]);
  const resOne = SD.deleteWorktree({ path: one.wt, repo: one.fx.repo, ctx: ctxFor(one.proc) });
  assert.equal(resOne.removed, true, JSON.stringify(resOne));
  assert.equal(fs.existsSync(one.wt), false);

  const mutCase = setup('r5-ownlock-mut', [3, 4]);
  const mutant = mutantSafeDelete(t, 'r5-ownlock',
    '    if (opts.ownLockState && opts.ownLockState.excluded) return false;\n', '');
  const resMut = mutant.deleteWorktree({
    path: mutCase.wt, repo: mutCase.fx.repo, ctx: ctxFor(mutCase.proc),
  });
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
});

test('round5: removal excludes escape git glob characters without matching buildd', (t) => {
  function setup(label) {
    const fx = fixture(t, label);
    fs.mkdirSync(path.join(fx.repo, '.autopilot'), { recursive: true });
    fs.writeFileSync(
      path.join(fx.repo, '.autopilot', 'build-artifacts.json'),
      '{"paths":["build[debug]"]}\n',
    );
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-qm', 'declare bracketed build dir']);
    git(fx.repo, ['push', '-q', 'origin', 'develop']);
    const wt = addWorktree(fx, label, `feat/${label}`, { from: 'develop' });
    return { fx, wt };
  }
  const ok = setup('r5-brackets');
  fs.mkdirSync(path.join(ok.wt, 'build[debug]'), { recursive: true });
  fs.writeFileSync(path.join(ok.wt, 'build[debug]', 'artifact.bin'), 'artifact\n');
  const j = SD.judgeWorktree({ path: ok.wt, repo: ok.fx.repo, ctx: ctxFor(emptyProc(ok.fx.base)) });
  assert.equal(j.deletable, true, JSON.stringify(j));
  const res = SD.deleteWorktree({
    path: ok.wt, repo: ok.fx.repo, ctx: ctxFor(emptyProc(ok.fx.base)),
  });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(ok.wt), false);

  const kept = setup('r5-buildd');
  fs.mkdirSync(path.join(kept.wt, 'buildd'), { recursive: true });
  fs.writeFileSync(path.join(kept.wt, 'buildd', 'keep.txt'), 'keep\n');
  const resKept = SD.deleteWorktree({
    path: kept.wt, repo: kept.fx.repo, ctx: ctxFor(emptyProc(kept.fx.base)),
  });
  assert.equal(resKept.removed, false, JSON.stringify(resKept));
  assert.equal(fs.existsSync(kept.wt), true);
  assert.equal(fs.existsSync(path.join(kept.wt, 'buildd', 'keep.txt')), true);

  const mut = setup('r5-brackets-mut');
  fs.mkdirSync(path.join(mut.wt, 'build[debug]'), { recursive: true });
  fs.writeFileSync(path.join(mut.wt, 'build[debug]', 'artifact.bin'), 'artifact\n');
  const mutant = mutantSafeDelete(t, 'r5-brackets',
    '    ...buildJunkPatterns(worktree, ctx),\n  ].map(escapeGitDirPattern);',
    '    ...buildJunkPatterns(worktree, ctx),\n  ];');
  const resMut = mutant.deleteWorktree({
    path: mut.wt, repo: mut.fx.repo, ctx: ctxFor(emptyProc(mut.fx.base)),
  });
  assert.equal(resMut.removed, false, JSON.stringify(resMut));
  assert.equal(fs.existsSync(mut.wt), true);
});

test('round5: delete rejects --branch with any expect flag before deleting', (t) => {
  const fx = fixture(t, 'r5-branch-expect');
  const wtBranch = 'feat/r5-expect-wt';
  const wt = addWorktree(fx, 'r5-expect-wt', wtBranch);
  const bare = 'feat/r5-expect-bare';
  git(fx.repo, ['branch', bare, fx.baseSha]);
  const proc = emptyProc(fx.base);
  const runCli = (args) => spawnSync(process.execPath, [
    path.join(__dirname, 'safe-delete.js'), 'delete',
    '--repo', fx.repo, '--test-proc-root', proc, '--json', ...args,
  ], { encoding: 'utf8', env: { ...ENV }, timeout: 60000 });
  for (const [flag, value] of [
    ['--expect-head', fx.baseSha],
    ['--expect-branch', bare],
    ['--expect-marker-sha256', '0'.repeat(64)],
  ]) {
    const r = runCli(['--worktree', wt, '--branch', bare, flag, value]);
    assert.equal(r.status, 2, `${flag}: ${r.stdout}\n${r.stderr}`);
    assert.equal(fs.existsSync(wt), true, `${flag}: worktree kept`);
    assert.equal(git(fx.repo, ['rev-parse', '--verify', `refs/heads/${bare}`]), fx.baseSha);
  }

  const fxM = fixture(t, 'r5-branch-expect-mut');
  const wtM = addWorktree(fxM, 'r5-expect-wt-mut', 'feat/r5-expect-wt-mut');
  const bareM = 'feat/r5-expect-bare-mut';
  git(fxM.repo, ['branch', bareM, fxM.baseSha]);
  const procM = emptyProc(fxM.base);
  const mutant = mutantSafeDelete(t, 'r5-branch-expect',
    "  if (command === 'delete' && branches.length > 0\n"
    + '      && (expectHead !== null || expectBranch !== null || expectMarkerSha256 !== null)) {\n'
    + '    usage();\n'
    + '    return 2;\n'
    + '  }\n', '');
  const savedWrite = process.stdout.write;
  let rc;
  process.stdout.write = () => true;
  try {
    rc = mutant.main([
      'delete', '--repo', fxM.repo, '--worktree', wtM, '--branch', bareM,
      '--test-proc-root', procM, '--expect-head', fxM.baseSha, '--json',
    ]);
  } finally {
    process.stdout.write = savedWrite;
  }
  assert.equal(rc, 0);
  assert.equal(fs.existsSync(wtM), false);
  assert.notEqual(
    git(fxM.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${bareM}`], { allowFail: true }).status,
    0,
  );
});

test('round6: relative prunable worktree path keeps a branch held by BISECT_START', (t) => {
  const fx = fixture(t, 'r6-relpath');
  const branch = 'feat/r6-relpath';
  const wt = addWorktree(fx, 'r6-relpath', branch);
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(gitDir, 'BISECT_START'), `${branch}\n`);
  fs.rmSync(wt, { recursive: true, force: true });
  const relative = `relative-${path.basename(fx.base)}`;
  assert.equal(path.isAbsolute(relative), false);
  assert.equal(fs.existsSync(path.resolve(relative)), false);
  const wrapper = installGitWrapper(t, 'r6-relpath', `
is_worktree=0; is_list=0; is_porcelain=0
for a in "$@"; do
  [ "$a" = "worktree" ] && is_worktree=1
  [ "$a" = "list" ] && is_list=1
  [ "$a" = "--porcelain" ] && is_porcelain=1
done
if [ "$is_worktree" = 1 ] && [ "$is_list" = 1 ] && [ "$is_porcelain" = 1 ]; then
  printf 'worktree %s\\000' ${shQuote(relative)}
  printf 'HEAD %s\\000' ${shQuote(fx.baseSha)}
  printf 'detached\\000'
  printf 'prunable gitdir file points to non-existent location\\000'
  printf '\\000'
  exit 0
fi
exec "$REAL_GIT" "$@"
`);
  const ctx = ctxFor(emptyProc(fx.base));
  const j = withPathPrefix(wrapper, () => SD.judgeBranch({ repo: fx.repo, branch, ctx }));
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('status_unknown'), JSON.stringify(j));
  const del = withPathPrefix(wrapper, () => SD.deleteBranch({ repo: fx.repo, branch, ctx }));
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', `refs/heads/${branch}`]), fx.baseSha);

  const mutant = mutantSafeDeleteMutations(t, 'r6-relpath', [
    ["  if (!path.isAbsolute(worktreePath)) return { state: 'unknown' };\n", ''],
    ['    if (!path.isAbsolute(item.path)) { unknown = true; continue; }\n', ''],
  ]);
  const jm = withPathPrefix(wrapper, () => mutant.judgeBranch({
    repo: fx.repo, branch, ctx: ctxFor(emptyProc(fx.base)),
  }));
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

// ---- classified unreadable processes (PM rules 1-6) ----

const MY_UID = typeof process.getuid === 'function' ? process.getuid() : 1002;
const OTHER_UID = MY_UID === 1000 ? 1001 : 1000;

// Self mountinfo for a fake proc root, derived from the target's actual
// real path: the mount point is the target's top-level directory (the
// first path segment), so the fixture works whether the sandbox lives
// under /fast, /tmp, or anywhere else. `fsPath` converts a host path to
// the filesystem-internal root recorded in mountinfo (the host path
// minus the mount point). The extra `tail` rows are appended verbatim
// (e.g. a net:[...] namespace pseudo-file row).
function selfMountinfoFor(realWt, tail = '') {
  const mountPoint = `/${realWt.split('/')[1]}`;
  const selfMi = `73 48 9:127 / ${mountPoint} rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n${tail}`;
  const fsPath = (host) => {
    const rel = path.posix.relative(mountPoint, host);
    return rel === '' ? '/' : `/${rel}`;
  };
  return { selfMi, fsPath, mountPoint };
}

function judgeWith(t, label, wt, fx, procSpecs, extraCtx = {}) {
  const proc = fakeProc(fx.base, label, procSpecs);
  return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, extraCtx) });
}

test('rule 1: PF_KTHREAD stat flags skip an unreadable process; unreadable stat stays unknown', (t) => {
  const fx = fixture(t, 'kt');
  const wt = addWorktree(fx, 'kt', 'feat/kt');
  const ok = judgeWith(t, 'kt-ok', wt, fx, [
    { pid: 4242, stat: { flags: 0x200000 }, errs: { cwd: 'EACCES' } },
  ]);
  assert.equal(ok.deletable, true, JSON.stringify(ok));
  assert.deepEqual(ok.blockers, []);

  const fx2 = fixture(t, 'kt-badstat');
  const wt2 = addWorktree(fx2, 'kt-badstat', 'feat/kt-badstat');
  const bad = judgeWith(t, 'kt-badstat', wt2, fx2, [
    { pid: 4243, errs: { cwd: 'EACCES', stat: 'EACCES' }, cmdline: 'x\0' },
  ]);
  assert.equal(bad.deletable, false, JSON.stringify(bad));
  assert.ok(bad.reasons.includes('use_unknown'), JSON.stringify(bad));
  assert.equal(bad.blockers.length, 1);
  assert.equal(bad.blockers[0].pid, 4243);
  assert.equal(bad.blockers[0].category, 'unreadable');

  const fx3 = fixture(t, 'kt-user');
  const wt3 = addWorktree(fx3, 'kt-user', 'feat/kt-user');
  const user = judgeWith(t, 'kt-user', wt3, fx3, [
    { pid: 4244, stat: { flags: 0 }, errs: { cwd: 'EACCES' } },
  ]);
  assert.equal(user.deletable, false, JSON.stringify(user));
  assert.ok(user.reasons.includes('use_unknown'), JSON.stringify(user));
});

test('rule 2: other-uid unreadable process is excluded only under a private owned ancestor', (t) => {
  const fx = fixture(t, 'ou-priv');
  const wt = addWorktree(fx, 'ou-priv', 'feat/ou-priv');
  fs.chmodSync(fx.base, 0o700);
  // The foreign mountinfo is byte-identical to this process's: the
  // mountinfo check passes, so the private ancestor decides (as before).
  const realWt = fs.realpathSync(wt);
  const selfMi = `73 48 9:127 / /${realWt.split('/')[1]} rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n`;
  const proc = fakeProc(fx.base, 'ou-priv', [
    { pid: 5001, stat: { flags: 0 }, status: { real: OTHER_UID, eff: OTHER_UID }, errs: { cwd: 'EACCES' }, mountinfo: selfMi },
  ], { selfMountinfo: selfMi });
  const ok = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(ok.deletable, true, JSON.stringify(ok));

  const fx2 = fixture(t, 'ou-open');
  const wt2 = addWorktree(fx2, 'ou-open', 'feat/ou-open');
  const procSpec = { pid: 5002, paths: [], unreadable: 'EACCES', uids: { real: OTHER_UID, eff: OTHER_UID }, stat: { kthread: false }, nsId: null };
  const prefixes = [fs.realpathSync(wt2)];
  assert.equal(SD.classifyProcess(procSpec, { procRoot: '/proc', privateAncestorCache: new Map([[prefixes[0], false]]) }, prefixes, null).state, 'unknown');
  assert.equal(SD.classifyProcess(procSpec, { procRoot: '/proc', privateAncestorCache: new Map([[prefixes[0], true]]) }, prefixes, null).state, 'clear');

  fs.chmodSync(fx2.base, 0o755);
  // Without a mountinfo the new mount check cannot clear this process, so
  // it stays unknown whether or not a private ancestor exists. The
  // private-ancestor-only path is covered by the direct classifyProcess
  // calls above (no proc table) and the identical-mountinfo case.
  const open = judgeWith(t, 'ou-open', wt2, fx2, [
    { pid: 5002, stat: { flags: 0 }, status: { real: OTHER_UID, eff: OTHER_UID }, errs: { cwd: 'EACCES' } },
  ]);
  assert.equal(open.deletable, false, JSON.stringify(open));
  assert.ok(open.reasons.includes('use_unknown'), JSON.stringify(open));
  assert.equal(open.blockers[0].category, 'other_uid');

  // A named ACL entry defeats the exclusion even on a 700 ancestor. This
  // filesystem rejects named-user ACLs, so verify hasExtraAcl through a
  // PATH shim that fakes getfacl output instead of relying on setfacl.
  const aclDir = mkdirT(t, 'acl-shim');
  const fakeBin = path.join(aclDir, 'bin');
  fs.mkdirSync(fakeBin);
  const shim = path.join(fakeBin, 'getfacl');
  fs.writeFileSync(shim, '#!/bin/sh\ncat <<\'EOF\'\nuser::rwx\ngroup::---\nmask::rwx\nother::---\nuser:1000:r-x\nEOF\n');
  fs.chmodSync(shim, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${fakeBin}:${savedPath || ''}`;
  try {
    assert.equal(SD.hasPrivateOwnedAncestor(fx.base), false, 'named ACL must defeat the private-ancestor exclusion');
  } finally {
    process.env.PATH = savedPath;
  }
  fs.writeFileSync(shim, '#!/bin/sh\ncat <<\'EOF\'\nuser::rwx\ngroup::---\nother::---\nEOF\n');
  process.env.PATH = `${fakeBin}:${savedPath || ''}`;
  try {
    assert.equal(SD.hasPrivateOwnedAncestor(fx.base), true, 'plain 700 with no ACL lines is private');
  } finally {
    process.env.PATH = savedPath;
  }
});

test('rule 3: root unreadable process needs a complete read-only query verdict', (t) => {
  const mk = (label) => {
    const fx = fixture(t, label);
    const wt = addWorktree(fx, label, `feat/${label}`);
    return { fx, wt };
  };
  const spec = (pid) => ({
    pid, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' },
    // Verbatim copy of this process's own view: no foreign mount, so the
    // mountinfo check the clear verdict now passes through is a no-op.
    mountinfo: DEFAULT_SELF_MOUNTINFO,
  });
  // The query seam is a per-directory verdict map keyed by the target's
  // symlink-resolved absolute path; `rootQueryCommand` is the batch command
  // that would answer it in production.
  const clearFor = (wt) => new Map([[fs.realpathSync(wt), { state: 'clear' }]]);

  const noQuery = mk('root-noquery');
  const j1 = judgeWith(t, 'root-noquery', noQuery.wt, noQuery.fx, [spec(6001)]);
  assert.equal(j1.deletable, false, JSON.stringify(j1));
  assert.equal(j1.blockers[0].category, 'root');
  assert.ok(j1.reasons.includes('needs_root_query'), JSON.stringify(j1));
  assert.deepEqual(j1.needs_root_query, [fs.realpathSync(noQuery.wt)]);

  const cleared = mk('root-cleared');
  const j2 = judgeWith(t, 'root-cleared', cleared.wt, cleared.fx, [spec(6002)], {
    rootQueryResults: clearFor(cleared.wt),
  });
  assert.equal(j2.deletable, true, JSON.stringify(j2));

  const failures = [
    ['unknown', { state: 'unknown' }],
    ['in-use-shape', { state: 'in_use', users: [{ pid: 6003, comm: 'root-proc' }] }],
    ['malformed', 'not-an-object'],
  ];
  for (const [label, result] of failures) {
    const c = mk(`root-${label}`);
    const j = judgeWith(t, `root-${label}`, c.wt, c.fx, [spec(6003 + failures.indexOf([label, result]))], {
      rootQueryResults: new Map([[fs.realpathSync(c.wt), result]]),
    });
    assert.equal(j.deletable, false, `${label}: ${JSON.stringify(j)}`);
    if (label === 'in-use-shape') {
      assert.ok(j.reasons.includes('in_use'), `${label}: ${JSON.stringify(j)}`);
      assert.deepEqual(j.blockers[0].users, [{ pid: 6003, comm: 'root-proc' }]);
    } else {
      assert.ok(j.reasons.includes('needs_root_query'), `${label}: ${JSON.stringify(j)}`);
    }
  }
});

test('rule 5: own-uid unreadable process is decided by the root query like root', (t) => {
  const mk = (label) => {
    const fx = fixture(t, label);
    const wt = addWorktree(fx, label, `feat/${label}`);
    return { fx, wt };
  };
  const ownSpec = (pid) => ({
    pid, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, errs: { cwd: 'EACCES' },
    // Verbatim copy of this process's own view: no foreign mount, so the
    // mountinfo check the clear verdict now passes through is a no-op.
    mountinfo: DEFAULT_SELF_MOUNTINFO,
  });
  const clearFor = (wt) => new Map([[fs.realpathSync(wt), { state: 'clear' }]]);

  const cleared = mk('own-cleared');
  const jClear = judgeWith(t, 'own-cleared', cleared.wt, cleared.fx, [ownSpec(7101)], {
    rootQueryResults: clearFor(cleared.wt),
  });
  assert.equal(jClear.deletable, true, JSON.stringify(jClear));
  assert.deepEqual(jClear.blockers, []);

  const inUse = mk('own-inuse');
  const jInUse = judgeWith(t, 'own-inuse', inUse.wt, inUse.fx, [ownSpec(7102)], {
    rootQueryResults: new Map([[fs.realpathSync(inUse.wt), { state: 'in_use', users: [{ pid: 7102, comm: 'own-proc' }] }]]),
  });
  assert.equal(jInUse.deletable, false, JSON.stringify(jInUse));
  assert.ok(jInUse.reasons.includes('in_use'), JSON.stringify(jInUse));
  assert.equal(jInUse.blockers[0].category, 'own_uid');
  assert.deepEqual(jInUse.blockers[0].users, [{ pid: 7102, comm: 'own-proc' }]);

  const unknown = mk('own-unknown');
  const jUnknown = judgeWith(t, 'own-unknown', unknown.wt, unknown.fx, [ownSpec(7103)], {
    rootQueryResults: new Map([[fs.realpathSync(unknown.wt), { state: 'unknown' }]]),
  });
  assert.equal(jUnknown.deletable, false, JSON.stringify(jUnknown));
  assert.ok(jUnknown.reasons.includes('needs_root_query'), JSON.stringify(jUnknown));
  assert.deepEqual(jUnknown.needs_root_query, [fs.realpathSync(unknown.wt)]);
  assert.equal(jUnknown.blockers[0].category, 'own_uid');

  // No query set: still not deletable, and the reason is needs_root_query.
  const unset = mk('own-unset');
  const jUnset = judgeWith(t, 'own-unset', unset.wt, unset.fx, [ownSpec(7104)]);
  assert.equal(jUnset.deletable, false, JSON.stringify(jUnset));
  assert.ok(jUnset.reasons.includes('needs_root_query'), JSON.stringify(jUnset));
  assert.deepEqual(jUnset.needs_root_query, [fs.realpathSync(unset.wt)]);

  // Negative control: reverting the own-uid branch to an unconditional
  // unknown makes the clear case above keep, so that case must go red.
  const mutant = mutantSafeDelete(t, 'own-unread-mutant',
    '    return rootQueryDecision(ctx, proc, prefixes, \'own_uid\', procRoot, dir);',
    "    return { state: 'unknown', category: 'own_uid' };");
  const mutantClear = judgeWith(t, 'own-mutant-clear', cleared.wt, cleared.fx, [ownSpec(7101)], {
    rootQueryResults: clearFor(cleared.wt),
  });
  assert.equal(mutantClear.deletable, true, 'control: unmutated clear still deletes');
  const jm = mutant.judgeWorktree({
    path: cleared.wt, repo: cleared.fx.repo,
    ctx: ctxWith(fakeProc(cleared.fx.base, 'own-mutant', [ownSpec(7101)]), { rootQueryResults: clearFor(cleared.wt) }),
  });
  assert.equal(jm.deletable, false, JSON.stringify(jm));
  assert.ok(jm.reasons.includes('use_unknown'), JSON.stringify(jm));
});

test('mount in target: a mount point at or under the target keeps it; a name-prefix neighbor does not', (t) => {
  const foreignRow = (mp) => `812 700 0:41 / ${mp} rw,noatime - tmpfs tmpfs rw\n`;
  // One benign process (cwd outside, no namespace identity) so the fake
  // proc root scans as a known-empty table; the self mountinfo is built
  // from the judged worktree's real path.
  const judge = (label, selfMi, opts = {}) => {
    const fx = fixture(t, label);
    const wt = addWorktree(fx, label, `feat/${label}`);
    const real = fs.realpathSync(wt);
    const mi = typeof selfMi === 'function' ? selfMi(real) : selfMi;
    const proc = fakeProc(fx.base, label, [{ pid: 9100, cwd: '/' }], { selfMountinfo: mi, ...opts });
    const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
    return { j, fx, wt, real };
  };

  // An external directory bind-mounted under the target's node_modules:
  // deleting the target would take the mounted-over content with it.
  const under = judge('mount-under', (real) => `${DEFAULT_SELF_MOUNTINFO}${foreignRow(path.posix.join(real, 'node_modules', 'ext'))}\n`);
  assert.equal(under.j.deletable, false, JSON.stringify(under.j));
  assert.ok(under.j.reasons.includes('in_use'), JSON.stringify(under.j));

  // The target itself is a mount point: not deletable.
  const eq = judge('mount-eq', (real) => `${DEFAULT_SELF_MOUNTINFO}${foreignRow(real)}\n`);
  assert.equal(eq.j.deletable, false, JSON.stringify(eq.j));
  assert.ok(eq.j.reasons.includes('in_use'), JSON.stringify(eq.j));

  // A neighbor whose name only shares a prefix with the target's name is
  // not under the target: deletable.
  const nb = judge('mount-nb', (real) => `${DEFAULT_SELF_MOUNTINFO}${foreignRow(path.posix.join(path.posix.dirname(real), `${path.posix.basename(real)}-neighbor`))}\n`);
  assert.equal(nb.j.deletable, true, JSON.stringify(nb.j));

  // Unreadable own mountinfo: unknown, keep.
  const noMi = judge('mount-nomi', DEFAULT_SELF_MOUNTINFO, { selfErrs: { mountinfo: 'EACCES' } });
  assert.equal(noMi.j.deletable, false, JSON.stringify(noMi.j));
  assert.ok(noMi.j.reasons.includes('use_unknown'), JSON.stringify(noMi.j));

  // Negative control: with the mount-in-target check removed, the at/under
  // cases above must go red (the target would look deletable).
  const mutant = mutantSafeDelete(t, 'mount-in-target-mutant',
    '  const mountInside = ownMountInsideTarget(ctx && ctx.procRoot, worktree);\n'
    + '  if (mountInside === true) reasons.push(\'in_use\');\n'
    + '  else if (mountInside === null) reasons.push(\'use_unknown\');\n',
    '  const mountInside = false; // mutant: mount-in-target check removed\n');
  const mUnder = mutant.judgeWorktree({
    path: under.wt, repo: under.fx.repo,
    ctx: ctxWith(fakeProc(under.fx.base, 'mount-in-target-mutant', [{ pid: 9100, cwd: '/' }], {
      selfMountinfo: `${DEFAULT_SELF_MOUNTINFO}${foreignRow(path.posix.join(under.real, 'node_modules', 'ext'))}\n`,
    })),
  });
  assert.equal(mUnder.deletable, true, 'mutant: under-mount case turns deletable (red)');
  const mEq = mutant.judgeWorktree({
    path: eq.wt, repo: eq.fx.repo,
    ctx: ctxWith(fakeProc(eq.fx.base, 'mount-in-target-mutant-eq', [{ pid: 9100, cwd: '/' }], {
      selfMountinfo: `${DEFAULT_SELF_MOUNTINFO}${foreignRow(eq.real)}\n`,
    })),
  });
  assert.equal(mEq.deletable, true, JSON.stringify(mEq));
});

test('mount in target: unreadable root and own-uid processes pass the same check before a clear query is accepted', (t) => {
  const clearFor = (wt) => new Map([[fs.realpathSync(wt), { state: 'clear' }]]);
  // The target bound at /work inside the process's namespace: the path
  // based query answers clear, the mountinfo says in_use.
  const bindRow = (real) => `812 700 9:127 ${real} /work rw,noatime - xfs /dev/md127 rw,inode64\n`;
  const mk = (label, mountinfo) => {
    const fx = fixture(t, label);
    const wt = addWorktree(fx, label, `feat/${label}`);
    const real = fs.realpathSync(wt);
    const proc = fakeProc(fx.base, label, [
      { pid: 6101, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: mountinfo(real) },
      { pid: 7151, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, errs: { cwd: 'EACCES' }, mountinfo: mountinfo(real) },
    ]);
    return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryResults: clearFor(wt) }) });
  };

  const blocked = mk('qclear-mount', bindRow);
  assert.equal(blocked.deletable, false, JSON.stringify(blocked));
  assert.ok(blocked.reasons.includes('in_use'), JSON.stringify(blocked));
  assert.ok(blocked.blockers.some((b) => b.category === 'namespace'), JSON.stringify(blocked.blockers));

  // Both mountinfos hold no target mount: the clear verdict stands.
  const clear = mk('qclear-none', () => DEFAULT_SELF_MOUNTINFO);
  assert.equal(clear.deletable, true, JSON.stringify(clear));
});

test('rule 4 whole-filesystem rows: a foreign root `/` row blocks, a verbatim copy of our own rows does not', (t) => {
  // (a) Another process mounts the WHOLE filesystem (mount row root `/`)
  // at /mnt — read-write and read-only. The row's root is above every
  // filesystem-internal target root, so both block: the row says the
  // process has the target's filesystem mounted somewhere else, and a
  // read-only mount is still a mount.
  const fx = fixture(t, 'ns-wholefs');
  const wt = addWorktree(fx, 'ns-wholefs', 'feat/ns-wholefs');
  const realWt = fs.realpathSync(wt);
  const { selfMi } = selfMountinfoFor(realWt);
  const spec = (pid, mountinfo, extra = {}) => ({
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true, mountinfo, ...extra,
  });
  const judge = (label, specs, opts, ctxOpts) => {
    const proc = fakeProc(fx.base, label, specs, { selfMountinfo: selfMi, ...opts });
    return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, ctxOpts) });
  };

  const rw = judge('ns-wholefs-rw', [spec(8451, '812 700 9:127 / /mnt rw,noatime - xfs /dev/md127 rw,inode64\n')]);
  assert.equal(rw.deletable, false, JSON.stringify(rw));
  assert.ok(rw.reasons.includes('in_use'), JSON.stringify(rw));
  assert.equal(rw.blockers[0].category, 'namespace', JSON.stringify(rw.blockers));

  const ro = judge('ns-wholefs-ro', [spec(8452, '812 700 9:127 / /mnt ro,noatime - xfs /dev/md127 ro\n')]);
  assert.equal(ro.deletable, false, JSON.stringify(ro));
  assert.ok(ro.reasons.includes('in_use'), JSON.stringify(ro));

  // Same view plus a separate read-only bind of the target's parent: a
  // real bind into the target subtree — in_use even though read-only.
  const { fsPath } = selfMountinfoFor(realWt);
  const withParent = judge('ns-wholefs-parent', [
    spec(8455, `812 700 9:127 / /mnt ro,noatime - xfs /dev/md127 ro\n812 700 9:127 ${path.posix.dirname(fsPath(realWt))} /elsewhere ro,noatime - xfs /dev/md127 ro\n`),
  ]);
  assert.equal(withParent.deletable, false, JSON.stringify(withParent));
  assert.ok(withParent.reasons.includes('in_use'), JSON.stringify(withParent));

  // (b) Same read-only whole-filesystem row, but the process is
  // unreadable and the root query answers "not in use": the mount leg
  // still blocks.
  const bq = judge('ns-wholefs-query', [
    { pid: 8453, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' },
      mountinfo: '812 700 9:127 / /mnt ro,noatime - xfs /dev/md127 ro\n' },
  ], null, { rootQueryResults: new Map([[realWt, { state: 'clear' }]]) });
  assert.equal(bq.deletable, false, JSON.stringify(bq));
  assert.ok(bq.reasons.includes('in_use'), JSON.stringify(bq));

  // (c) Rows that are verbatim copies of this process's own mountinfo
  // are not real binds: a foreign namespace with exactly our own view
  // (here the whole root mounted at `/`) does not block.
  const ownCopy = judge('ns-wholefs-copy', [
    { pid: 8454, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true,
      mountinfo: DEFAULT_SELF_MOUNTINFO },
  ], { selfMountinfo: DEFAULT_SELF_MOUNTINFO });
  assert.equal(ownCopy.deletable, true, JSON.stringify(ownCopy));

  // Negative controls. Re-adding the removed whole-root read-only
  // exemption clears the read-only row, so (a) ro and (b) go green;
  // dropping the verbatim-own-row skip makes (c) block and go red.
  const roMutant = mutantSafeDelete(t, 'ns-wholefs-ro',
    '  return pathUnderOrEqual(m.root, target.root) || pathUnderOrEqual(target.root, m.root);',
    "  if (m.root === '/' && m.options.includes('ro')) return false;\n"
    + '  return pathUnderOrEqual(m.root, target.root) || pathUnderOrEqual(target.root, m.root);');
  const roMutProc = fakeProc(fx.base, 'ns-wholefs-ro-mutant', [
    spec(8452, '812 700 9:127 / /mnt ro,noatime - xfs /dev/md127 ro\n'),
  ], { selfMountinfo: selfMi });
  const roMut = roMutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(roMutProc) });
  assert.equal(roMut.deletable, true, JSON.stringify(roMut));

  const bqMutProc = fakeProc(fx.base, 'ns-wholefs-query-mutant', [
    { pid: 8453, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' },
      mountinfo: '812 700 9:127 / /mnt ro,noatime - xfs /dev/md127 ro\n' },
  ], { selfMountinfo: selfMi });
  const bqMut = roMutant.judgeWorktree({
    path: wt, repo: fx.repo,
    ctx: roMutant.createContext({
      procRoot: bqMutProc,
      configFile: path.join(SANDBOX, 'no-such-config.json'),
      rootQueryResults: new Map([[realWt, { state: 'clear' }]]),
    }),
  });
  assert.equal(bqMut.deletable, true, JSON.stringify(bqMut));

  const copyMutant = mutantSafeDelete(t, 'ns-wholefs-copy',
    '  if (ownMounts.some((o) => o.dev === m.dev && o.root === m.root && o.mountPoint === m.mountPoint)) {\n    return false;\n  }\n',
    '');
  const copyMutProc = fakeProc(fx.base, 'ns-wholefs-copy-mutant', [
    { pid: 8454, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true,
      mountinfo: DEFAULT_SELF_MOUNTINFO },
  ], { selfMountinfo: DEFAULT_SELF_MOUNTINFO });
  const copyMut = copyMutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(copyMutProc) });
  assert.equal(copyMut.deletable, false, JSON.stringify(copyMut));
});

test('rule 4: a foreign mount point at or inside the target blocks even across devices', (t) => {
  const fx = fixture(t, 'ns-inmtp');
  const wt = addWorktree(fx, 'ns-inmtp', 'feat/ns-inmtp');
  const realWt = fs.realpathSync(wt);
  const { selfMi } = selfMountinfoFor(realWt);
  // Another process bind-mounts an external directory at the target's
  // node_modules: the mount point sits inside the target while the row's
  // device belongs to the external filesystem. Without the mount-point
  // rule the device check clears the row and the mounted-over content
  // goes away with the target.
  const specs = (pid) => [{
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true,
    mountinfo: `259 3 0:56 / ${realWt}/node_modules rw,noatime - tmpfs external rw\n`,
  }];
  const proc = fakeProc(fx.base, 'ns-inmtp', specs(8461), { selfMountinfo: selfMi });
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));

  // Negative control: dropping the mount-point rule makes the row clear
  // (device 0:56 is not the target's device), so the case goes red.
  const mutant = mutantSafeDelete(t, 'ns-inmtp',
    "  if (m.mountPoint === target.resolvedTarget\n    || m.mountPoint.startsWith(`${target.resolvedTarget}/`)) {\n    return true;\n  }\n", '');
  const mutantProc = fakeProc(fx.base, 'ns-inmtp-mutant', specs(8461), { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.equal(mutantJ.deletable, true, JSON.stringify(mutantJ));
});

test('partial removal: failures after removal started report partial_removal with the directory path', (t) => {
  // Permission failure mid-delete: git exits nonzero and the directory
  // remains — the report must not look like an untouched refusal.
  const fx = fixture(t, 'partial-perm');
  const wt = addWorktree(fx, 'partial-perm', 'feat/partial-perm');
  fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
  fs.chmodSync(wt, 0o555);
  let res;
  try {
    res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.chmodSync(wt, 0o755);
  }
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(res.deletable, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('partial_removal'), JSON.stringify(res));
  assert.equal(res.partialPath, wt, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'directory remains after the failed removal');

  // Timeout: the git shim hangs on worktree remove and is killed; the
  // tracked files may already be gone, so the report says partial_removal
  // (with use_unknown for the killed outcome), never bare use_unknown.
  const fx2 = fixture(t, 'partial-timeout');
  const wt2 = addWorktree(fx2, 'partial-timeout', 'feat/partial-timeout');
  fs.writeFileSync(path.join(wt2, '.autopilot-worktree.lock'), '');
  const bin = installGitWrapper(t, 'partial-timeout', `
remove=0
for a in "$@"; do
  [ "$a" = "remove" ] && remove=1
done
if [ "$remove" = 1 ]; then
  exec sleep 5
fi
exec "$REAL_GIT" "$@"
`);
  const res2 = withPathPrefix(bin, () => SD.deleteWorktree({
    path: wt2,
    repo: fx2.repo,
    ctx: SD.createContext({
      procRoot: emptyProc(fx2.base),
      configFile: path.join(SANDBOX, 'no-such-config.json'),
      removeTimeoutMs: 200,
    }),
  }));
  assert.equal(res2.removed, false, JSON.stringify(res2));
  assert.equal(res2.deletable, false, JSON.stringify(res2));
  assert.ok(res2.reasons.includes('partial_removal'), JSON.stringify(res2));
  assert.ok(res2.reasons.includes('use_unknown'), JSON.stringify(res2));
  assert.equal(res2.partialPath, wt2, JSON.stringify(res2));
  assert.equal(fs.existsSync(wt2), true, 'directory remains after the timeout');
});

test('root query: root and own-uid unreadable processes share one batch ask per directory', (t) => {
  const fx = fixture(t, 'own-root-one-ask');
  const wt = addWorktree(fx, 'own-root-one-ask', 'feat/own-root-one-ask');
  const proc = fakeProc(fx.base, 'own-root-one-ask', [
    { pid: 7201, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
    { pid: 7202, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const asks = path.join(fx.base, 'asks.txt');
  const script = path.join(fx.base, 'counting-query.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  fs.appendFileSync(${JSON.stringify(asks)}, 'ask\\n');
  for (const d of dirs) {
    process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'clear', users: [], reason: '' }) + '\\n');
  }
});
`);
  const j = SD.judgeWorktree({
    path: wt, repo: fx.repo,
    ctx: ctxWith(proc, { rootQueryCommand: `${process.execPath} ${JSON.stringify(script)}` }),
  });
  assert.equal(j.deletable, true, JSON.stringify(j));
  assert.equal(fs.readFileSync(asks, 'utf8').trim().split('\n').length, 1, 'one batch ask for both processes');
});

test('root query: an other-uid process under a non-private ancestor is not cleared by a clear verdict', (t) => {
  const fx = fixture(t, 'own-mixed-other');
  const wt = addWorktree(fx, 'own-mixed-other', 'feat/own-mixed-other');
  const realWt = fs.realpathSync(wt);
  const proc = fakeProc(fx.base, 'own-mixed-other', [
    { pid: 7301, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
    { pid: 7302, stat: { flags: 0 }, status: { real: OTHER_UID, eff: OTHER_UID }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  // The clear verdict covers only the own-uid process; the other-uid one
  // stays unknown unless a private owned ancestor excludes it. Pin that
  // answer on the context (both prefix forms) so the mixed unknown is
  // judged end to end regardless of the sandbox's ancestor modes: when it
  // stays unknown the worktree is not deletable, the reason is
  // use_unknown, and there is no needs_root_query field because not every
  // unknown needs a root query.
  const ctx = ctxWith(proc, { rootQueryResults: new Map([[realWt, { state: 'clear' }]]) });
  ctx.privateAncestorCache = new Map([
    [path.resolve(wt), false],
    [realWt, false],
  ]);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('use_unknown'), JSON.stringify(j));
  assert.ok(!j.reasons.includes('needs_root_query'), JSON.stringify(j));
  assert.equal(j.needs_root_query, undefined, JSON.stringify(j));
  assert.ok(j.blockers.some((b) => b.category === 'other_uid'), JSON.stringify(j.blockers));
  assert.ok(!j.blockers.some((b) => b.category === 'own_uid'), JSON.stringify(j.blockers));
});

test('rule 4: bind mounts are judged by device + filesystem-internal root, not mountpoint', (t) => {
  const fx = fixture(t, 'ns');
  const wt = addWorktree(fx, 'ns', 'feat/ns');
  const realWt = fs.realpathSync(wt);
  // This process's mountinfo: one real root row, device 9:127, mounted
  // at the target's top-level directory. A filesystem-internal path is
  // therefore the host path minus the mount-point prefix — mountinfo
  // root fields never carry the mountpoint.
  const { selfMi, fsPath } = selfMountinfoFor(realWt);
  const spec = (pid, mountinfo, extra = {}) => ({
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true, mountinfo, ...extra,
  });
  const judge = (label, specs, opts) => {
    const proc = fakeProc(fx.base, label, specs, { selfMountinfo: selfMi, ...opts });
    return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  };

  // Target bound to a completely different mountpoint: blocks.
  const bound = judge('ns-bound', [spec(8001, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(bound.deletable, false, JSON.stringify(bound));
  assert.ok(bound.reasons.includes('in_use'), JSON.stringify(bound));
  assert.equal(bound.blockers[0].category, 'namespace');

  // An ancestor of the target bound in: blocks.
  const above = judge('ns-above', [spec(8002, `812 700 9:127 ${fsPath(fs.realpathSync(fx.base))} /elsewhere rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(above.deletable, false, JSON.stringify(above));
  assert.ok(above.reasons.includes('in_use'), JSON.stringify(above));

  // A sibling directory bound in: deletable.
  const sibling = judge('ns-sibling', [spec(8003, `812 700 9:127 ${fsPath(path.join(path.dirname(realWt), 'sibling'))} /other rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(sibling.deletable, true, JSON.stringify(sibling));

  // A row copied verbatim from this process's mountinfo: no effect.
  const copy = judge('ns-copy', [spec(8004, selfMi)]);
  assert.equal(copy.deletable, true, JSON.stringify(copy));

  // Same device, whole-root read-only mount: the row still says the
  // process has this filesystem mounted at `/` — it blocks.
  const ro = judge('ns-ro', [spec(8005, '812 700 9:127 / / ro,noatime - xfs /dev/md127 ro\n')]);
  assert.equal(ro.deletable, false, JSON.stringify(ro));
  assert.ok(ro.reasons.includes('in_use'), JSON.stringify(ro));

  // A path with a space (\040 in mountinfo) bound in: blocks.
  const spacedWt = path.join(path.dirname(realWt), 'lane with space');
  fs.mkdirSync(spacedWt, { recursive: true });
  const spacedProc = fakeProc(fx.base, 'ns-space', [
    spec(8006, `812 700 9:127 ${fsPath(spacedWt).replace(/ /g, '\\040')} /work rw,noatime - xfs /dev/md127 rw,inode64\n`),
  ], { selfMountinfo: selfMi });
  const spacedUsage = SD.processUsesDir(spacedWt, SD.scanProcesses(spacedProc), { procRoot: spacedProc });
  assert.deepEqual(spacedUsage.pids, [8006], JSON.stringify(spacedUsage));

  // Foreign mountinfo unreadable: unknown, even for own uid.
  const noMi = judge('ns-nomi', [spec(8007, '', { errs: { mountinfo: 'EACCES' } })]);
  assert.equal(noMi.deletable, false, JSON.stringify(noMi));
  assert.ok(noMi.reasons.includes('use_unknown'), JSON.stringify(noMi));
  assert.equal(noMi.blockers[0].category, 'namespace_unknown');

  // Own mountinfo unreadable: unknown. The fake proc has no `self` dir at
  // all in this case, which the same guard covers.
  const noSelf = judge('ns-noself', [spec(8008, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`)], { selfMountinfo: undefined });
  assert.equal(noSelf.deletable, false, JSON.stringify(noSelf));
  assert.ok(noSelf.reasons.includes('use_unknown'), JSON.stringify(noSelf));

  // A foreign line that does not parse: unknown, never skipped.
  const bad = judge('ns-badline', [spec(8009, 'this is not a mountinfo line\n')]);
  assert.equal(bad.deletable, false, JSON.stringify(bad));
  assert.ok(bad.reasons.includes('use_unknown'), JSON.stringify(bad));

  // Same namespace with the same mount: not blocked.
  const sameProc = path.join(fx.base, 'proc-ns-same');
  fs.mkdirSync(path.join(sameProc, '8001', 'ns'), { recursive: true });
  fs.mkdirSync(path.join(sameProc, 'self'), { recursive: true });
  fs.symlinkSync(path.join(sameProc, '8001', 'ns'), path.join(sameProc, 'self', 'ns'));
  fs.symlinkSync('/', path.join(sameProc, '8001', 'cwd'));
  fs.writeFileSync(path.join(sameProc, '8001', 'cmdline'), 'node\0test\0');
  fs.writeFileSync(path.join(sameProc, '8001', 'mountinfo'), `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`);
  fs.writeFileSync(path.join(sameProc, 'self', 'mountinfo'), selfMi);
  const sameSnap = SD.scanProcesses(sameProc);
  assert.equal(sameSnap.processes[0].nsId, sameSnap.ownNsId);
  assert.equal(SD.processUsesDir(wt, sameSnap, { procRoot: sameProc }).pids.length, 0);

  // Negative control: reading the filesystem type (tail[0]) as the root
  // — the old `source` field, skipped when it is not a `/` path — makes
  // the bound case go green, so the case above must be red on that mutant.
  const mutant = mutantSafeDeleteMutations(t, 'ns-type-field', [
    ['root: unescapeMountField(head[3]),', 'root: unescapeMountField(tail[0]),'],
    ['return pathUnderOrEqual(m.root, target.root) || pathUnderOrEqual(target.root, m.root);',
      "return m.root.startsWith('/') && (pathUnderOrEqual(m.root, target.root) || pathUnderOrEqual(target.root, m.root));"],
  ]);
  const mutantProc = fakeProc(fx.base, 'ns-mutant', [
    spec(8001, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`),
  ], { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.equal(mutantJ.deletable, true, JSON.stringify(mutantJ));
});

test('rule 4: an unreadable ns/mnt alone is unknown, never clear', (t) => {
  const fx = fixture(t, 'ns-noid');
  const wt = addWorktree(fx, 'ns-noid', 'feat/ns-noid');
  const realWt = fs.realpathSync(wt);
  const { selfMi, fsPath } = selfMountinfoFor(realWt);
  // The process has a readable mountinfo that would block, but no `ns`
  // directory at all: readNsId returns null, so the namespace leg cannot
  // be ruled out. Without an ns identity the verdict must be unknown,
  // not clear — a readable mountinfo alone never proves it is safe.
  const proc = fakeProc(fx.base, 'ns-noid', [
    { pid: 8101, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
      mountinfo: `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n` },
  ], { selfMountinfo: selfMi });
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  // Own-uid with an unknown namespace leg is decided by the root query
  // (needs_root_query), never by assuming clear.
  assert.ok(j.reasons.includes('needs_root_query') || j.reasons.includes('use_unknown'), JSON.stringify(j));
  assert.equal(j.blockers[0].category, 'own_uid', JSON.stringify(j.blockers));

  // Negative control: restoring the old `return false` for a missing
  // nsId makes the same fixture deletable, so the case above must go red.
  const mutant = mutantSafeDelete(t, 'ns-noid',
    '  if (!proc.nsId || !procRoot) return null;', '  if (!proc.nsId || !procRoot) return false;');
  const jm = mutant.judgeWorktree({
    path: wt, repo: fx.repo,
    ctx: mutant.createContext({ procRoot: fakeProc(fx.base, 'ns-noid-mutant', [
      { pid: 8101, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
        mountinfo: `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n` },
    ], { selfMountinfo: selfMi }), configFile: path.join(SANDBOX, 'no-such-config.json') }),
  });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('rule 4: net:[...] namespace rows in own mountinfo are skipped, not unparsable', (t) => {
  const fx = fixture(t, 'ns-netns');
  const wt = addWorktree(fx, 'ns-netns', 'feat/ns-netns');
  const realWt = fs.realpathSync(wt);
  // Docker hosts always carry namespace pseudo-file rows whose root field
  // is `net:[<inode>]`, not a filesystem-internal path.
  const { selfMi, fsPath } = selfMountinfoFor(realWt,
    '24 1 0:24 net:[4026531833] /proc/1/ns/net rw,nosuid,nodev,noexec,relatime - nsfs nsfs rw\n');
  const spec = (pid, mountinfo, extra = {}) => ({
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true, mountinfo, ...extra,
  });
  const judge = (label, specs) => {
    const proc = fakeProc(fx.base, label, specs, { selfMountinfo: selfMi });
    return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  };

  // A foreign-namespace process using nothing: clear once the net:[] row
  // is skipped instead of poisoning the whole own mountinfo.
  const free = judge('ns-netns-free', [spec(8101, `812 700 9:127 ${fsPath(path.join(path.dirname(realWt), 'sibling'))} /other rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(free.deletable, true, JSON.stringify(free));

  // The target really bound in: still blocked.
  const bound = judge('ns-netns-bound', [spec(8102, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(bound.deletable, false, JSON.stringify(bound));
  assert.ok(bound.reasons.includes('in_use'), JSON.stringify(bound));
  assert.equal(bound.blockers[0].category, 'namespace');

  // Negative control: drop the net:[] skip and the own mountinfo is
  // unparsable again, so the free case turns unknown.
  const mutant = mutantSafeDelete(t, 'ns-netns-skip',
    '    if (/^[a-z_]+:\\[\\d+\\]$/.test(head[3])) continue;\n', '');
  const mutantProc = fakeProc(fx.base, 'ns-netns-mutant', [
    spec(8101, `812 700 9:127 ${fsPath(path.join(path.dirname(realWt), 'sibling'))} /other rw,noatime - xfs /dev/md127 rw,inode64\n`),
  ], { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.equal(mutantJ.deletable, false, JSON.stringify(mutantJ));
  assert.ok(mutantJ.reasons.includes('use_unknown'), JSON.stringify(mutantJ));
});

test('rule 4: a root field that is neither /... nor a namespace row is still unknown', (t) => {
  const fx = fixture(t, 'ns-weirdroot');
  const wt = addWorktree(fx, 'ns-weirdroot', 'feat/ns-weirdroot');
  const { selfMi } = selfMountinfoFor(fs.realpathSync(wt));
  const spec = (pid, mountinfo) => ({
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true, mountinfo,
  });
  const weirdMi = '812 700 9:127 weirdroot /work rw,noatime - xfs /dev/md127 rw,inode64\n';
  const proc = fakeProc(fx.base, 'ns-weird', [spec(8201, weirdMi)], { selfMountinfo: selfMi });
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('use_unknown'), JSON.stringify(j));
  assert.equal(j.blockers[0].category, 'namespace_unknown');

  // Negative control: skipping ANY non-slash root makes the weird row
  // disappear and the process clear — the guard above must go red.
  const mutant = mutantSafeDelete(t, 'ns-weirdroot-skip',
    '    if (/^[a-z_]+:\\[\\d+\\]$/.test(head[3])) continue;',
    "    if (!head[3].startsWith('/')) continue;");
  const mutantProc = fakeProc(fx.base, 'ns-weird-mutant', [spec(8201, weirdMi)], { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.equal(mutantJ.deletable, true, JSON.stringify(mutantJ));
});

test('rule 4: the target is resolved through a symlink before the mount conversion', (t) => {
  const fx = fixture(t, 'ns-symlink');
  const wt = addWorktree(fx, 'ns-symlink', 'feat/ns-symlink');
  const realWt = fs.realpathSync(wt);
  const link = path.join(path.dirname(realWt), 'link-to-wt');
  fs.symlinkSync(realWt, link);
  const { selfMi, fsPath } = selfMountinfoFor(realWt);
  const spec = (pid, mountinfo) => ({
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true, mountinfo,
  });
  const proc = fakeProc(fx.base, 'ns-symlink', [
    spec(8301, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`),
  ], { selfMountinfo: selfMi });
  // Judged via the symlink, the foreign bind of the real path blocks.
  const j = SD.judgeWorktree({ path: link, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
  assert.equal(j.blockers[0].category, 'namespace');
  const usage = SD.processUsesDir(link, SD.scanProcesses(proc), { procRoot: proc });
  assert.deepEqual(usage.pids, [8301], JSON.stringify(usage));

  // Negative control: converting the unresolved symlink path misses the
  // bind, so the namespace leg clears. (The judge still reports
  // git_metadata_missing for a symlink path itself, which is not the
  // leg under test — the distinguishing signal is in_use / namespace.)
  const mutant = mutantSafeDelete(t, 'ns-symlink-realpath',
    '  let realTarget;\n  try { realTarget = fs.realpathSync(target); } catch { return null; }\n  const resolvedTarget = realTarget;',
    '  const resolvedTarget = target;');
  const mutantProc = fakeProc(fx.base, 'ns-symlink-mutant', [
    spec(8301, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`),
  ], { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: link, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.ok(!mutantJ.reasons.includes('in_use'), JSON.stringify(mutantJ));
  assert.ok(!mutantJ.blockers.some((b) => b.category === 'namespace'), JSON.stringify(mutantJ));
});

test('rule 4: a root mount with m.root === "/" in a foreign namespace blocks', (t) => {
  const fx = fixture(t, 'ns-rootmount');
  const wt = addWorktree(fx, 'ns-rootmount', 'feat/ns-rootmount');
  const realWt = fs.realpathSync(wt);
  // Own mountinfo: the whole filesystem mounted at the top-level
  // directory containing the target. A foreign-namespace
  // process whose mount row carries m.root === '/' (the whole root mounted
  // read-write at some mountpoint) is above every targetRoot, so it must
  // block. With the old pathUnderOrEqual, prefix '/' built '//' and the
  // containment check never fired, clearing the process.
  const mountPoint = `/${realWt.split('/')[1]}`;
  const selfMi = `73 48 9:127 / ${mountPoint} rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n`;
  const spec = (pid, mountinfo) => ({
    pid, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, ns: true, mountinfo,
  });
  const judge = (label, specs) => {
    const proc = fakeProc(fx.base, label, specs, { selfMountinfo: selfMi });
    return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  };

  // Root mounted rw at another mountpoint: the whole target is inside it.
  const rootMount = judge('ns-rootmount-rw', [spec(8401, '812 700 9:127 / /other rw,noatime - xfs /dev/md127 rw,inode64\n')]);
  assert.equal(rootMount.deletable, false, JSON.stringify(rootMount));
  assert.ok(rootMount.reasons.includes('in_use'), JSON.stringify(rootMount));
  assert.equal(rootMount.blockers[0].category, 'namespace', JSON.stringify(rootMount.blockers));

  // Same row read-only: still a mount of the whole root — it blocks.
  const rootRo = judge('ns-rootmount-ro', [spec(8402, '812 700 9:127 / /other ro,noatime - xfs /dev/md127 rw,inode64\n')]);
  assert.equal(rootRo.deletable, false, JSON.stringify(rootRo));
  assert.ok(rootRo.reasons.includes('in_use'), JSON.stringify(rootRo));

  // Negative control: reverting pathUnderOrEqual to the plain check makes
  // the rw root mount clear, so the first assertion must go red.
  const mutant = mutantSafeDelete(t, 'ns-rootmount',
    "  if (prefix === '/') return typeof p === 'string' && p.startsWith('/');\n", '');
  const mutantProc = fakeProc(fx.base, 'ns-rootmount-mutant', [
    spec(8401, '812 700 9:127 / /other rw,noatime - xfs /dev/md127 rw,inode64\n'),
  ], { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.equal(mutantJ.deletable, true, JSON.stringify(mutantJ));
});

test('rule 4 (real): a process really mounted into the target via bwrap keeps it', (t) => {
  const fx = fixture(t, 'bwrap');
  const wt = addWorktree(fx, 'bwrap', 'feat/bwrap');
  const probe = spawnSync('bwrap', [
    '--unshare-user', '--uid', '0', '--gid', '0', '--bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp',
    '--', 'sh', '-c', 'true',
  ], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.status !== 0) {
    t.skip(`bwrap cannot create a namespace on this host: ${(probe.stderr || probe.error?.message || '').trim().split('\n')[0]}`);
    return;
  }
  // Bind the target to a mountpoint whose name has nothing to do with the
  // host path, and keep the sandbox process's cwd at `/`, outside the
  // target: only the mountinfo leg can keep it.
  const child = spawn('bwrap', [
    '--unshare-user', '--uid', '0', '--gid', '0',
    '--bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp',
    '--bind', wt, '/unrelated-mountpoint',
    '--', 'sh', '-c', 'cd /; touch /tmp/ready; exec sleep 60',
  ], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const mi = fs.readFileSync(`/proc/${child.pid}/mountinfo`, 'utf8');
      if (mi.includes('/unrelated-mountpoint')) break;
    } catch { /* not yet */ }
    spawnSync('sleep', ['0.05']);
  }
  let mi;
  try { mi = fs.readFileSync(`/proc/${child.pid}/mountinfo`, 'utf8'); } catch (e) { mi = ''; }
  if (!mi.includes('/unrelated-mountpoint')) {
    t.skip(`bwrap bind not visible in mountinfo on this host: ${mi.slice(0, 200)}`);
    return;
  }
  assert.ok(mi.includes('/unrelated-mountpoint'), 'fixture requires the bind to be visible in mountinfo');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: SD.createContext({ configFile: path.join(SANDBOX, 'no-such-config.json') }) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.blockers.some((b) => b.pid === child.pid && b.category === 'namespace'), JSON.stringify(j));
});

test('blockers cap at 5 with a total; cmdlines and env are never emitted', (t) => {
  const fx = fixture(t, 'cap');
  const wt = addWorktree(fx, 'cap', 'feat/cap');
  const specs = [];
  for (let i = 0; i < 8; i += 1) {
    specs.push({ pid: 9000 + i, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID }, errs: { cwd: 'EACCES' }, cmdline: `SECRET-${i}\0` });
  }
  const j = judgeWith(t, 'cap', wt, fx, specs);
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.equal(j.blockers.length, 5);
  assert.equal(j.blocker_total, 8);
  const serialized = JSON.stringify(j);
  assert.ok(!/SECRET-/.test(serialized), 'blocker output must not carry cmdline contents');
});

test('rule 6: a process entering after the first judgment blocks deleteWorktree', (t) => {
  const fx = fixture(t, 'r6-recheck');
  const wt = addWorktree(fx, 'r6-recheck', 'feat/r6-recheck');
  const proc = emptyProc(fx.base);
  const ctx = ctxWith(proc);
  assert.equal(SD.judgeWorktree({ path: wt, repo: fx.repo, ctx }).deletable, true);
  const late = path.join(proc, '4242');
  fs.mkdirSync(late);
  fs.symlinkSync(wt, path.join(late, 'cwd'));
  fs.writeFileSync(path.join(late, 'cmdline'), 'late\0');
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);

  // Mutant: drop the re-scan; the late process then no longer protects.
  // The late pid enters on the SECOND ls-remote (after the first scan,
  // before the re-scan), so only the re-scan can catch it.
  const mutant = mutantSafeDelete(t, 'r6-recheck',
    '    refreshProcSnapshot(freshCtx);\n', '');
  const fx2 = fixture(t, 'r6-recheck-mut');
  const wt2 = addWorktree(fx2, 'r6-recheck-mut', 'feat/r6-recheck-mut');
  const proc2 = emptyProc(fx2.base);
  const late2 = path.join(proc2, '4242');
  const done2 = path.join(fx2.base, 'r6-recheck-mut-done');
  const wrapper2 = installGitWrapper(t, 'r6-recheck-mut', `
"$REAL_GIT" "$@"
rc=$?
is_ls=0; has_develop=0
for a in "$@"; do
  [ "$a" = "ls-remote" ] && is_ls=1
  [ "$a" = "refs/heads/develop" ] && has_develop=1
done
if [ "$is_ls" = 1 ] && [ "$has_develop" = 1 ]; then
  if [ -e ${shQuote(done2)} ]; then
    mkdir -p ${shQuote(late2)}
    ln -s ${shQuote(wt2)} ${shQuote(path.join(late2, 'cwd'))}
    printf 'late\\0' > ${shQuote(path.join(late2, 'cmdline'))}
  else
    : > ${shQuote(done2)}
  fi
fi
exit $rc
`);
  const resMut = withPathPrefix(wrapper2, () => mutant.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: ctxWith(proc2) }));
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
});

test('rule 2 mutant: removing the 700 check makes an open-ancestor other-uid process deletable', (t) => {
  const fx = fixture(t, 'r2-mutant');
  const wt = addWorktree(fx, 'r2-mutant', 'feat/r2-mutant');
  fs.chmodSync(fx.base, 0o755);
  const proc = { pid: 5101, paths: [], unreadable: 'EACCES', uids: { real: OTHER_UID, eff: OTHER_UID }, stat: { kthread: false }, nsId: null };
  const prefixes = [fs.realpathSync(wt)];
  const ctx = { procRoot: '/proc', privateAncestorCache: new Map([[prefixes[0], false]]) };
  assert.equal(SD.classifyProcess(proc, ctx, prefixes, null).state, 'unknown');
  const mutant = mutantSafeDelete(t, 'r2-mutant',
    'if (st.uid === myUid && (st.mode & 0o077) === 0 && !hasExtraAcl(cur)) return true;',
    'if (st.uid === myUid) return true;');
  assert.equal(
    mutant.classifyProcess(proc, { procRoot: '/proc', privateAncestorCache: new Map() }, prefixes, null).state,
    'clear',
  );
});

// ---- batch root query: fake commands, NUL batches, JSON verdicts ----

// A fake batch query command (node): reads NUL-separated directories from
// stdin and answers one JSON line per directory in input order. The mode
// is encoded in the script name; `stateful` writes a state file on the
// first ask and answers in_use from the second ask on.
function writeFakeRootQuery(t, fx, mode) {
  const dir = mkdirT(t, `rootquery-${mode}`);
  const file = path.join(dir, `root-query-${mode}.js`);
  const state = path.join(dir, 'state');
  const src = `'use strict';
const fs = require('node:fs');
const mode = ${JSON.stringify(mode)};
const stateFile = ${JSON.stringify(state)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  if (mode === 'slow') { setTimeout(() => process.exit(0), 25000); return; }
  if (mode === 'exit1') process.exit(1);
  if (mode === 'short') process.exit(0);
  if (mode === 'badjson') { process.stdout.write('not-json\\n'); return; }
  if (mode === 'wrongpath') {
    process.stdout.write(JSON.stringify({ v: 1, path: '/somewhere/else', state: 'clear', users: [], reason: '' }) + '\\n');
    return;
  }
  let already = false;
  try { already = fs.existsSync(stateFile); } catch { /* fresh */ }
  if (!already) { try { fs.writeFileSync(stateFile, 'asked\\n'); } catch { /* keep going */ } }
  for (const d of dirs) {
    let verdict;
    if (mode === 'in_use' || (mode === 'stateful' && already)) {
      verdict = { v: 1, path: d, state: 'in_use', users: [{ pid: 6002, comm: mode === 'stateful' ? 'late-root' : 'root-proc' }], reason: '' };
    } else if (mode === 'unknown') {
      verdict = { v: 1, path: d, state: 'unknown', users: [], reason: 'probe failed' };
    } else {
      verdict = { v: 1, path: d, state: 'clear', users: [], reason: '' };
    }
    process.stdout.write(JSON.stringify(verdict) + '\\n');
  }
});
`;
  fs.writeFileSync(file, src);
  return `${process.execPath} ${JSON.stringify(file)}`;
}

function rootQueryFixture(t, label, mode) {
  const fx = fixture(t, label);
  const wt = addWorktree(fx, label, `feat/${label}`);
  const proc = fakeProc(fx.base, label, [
    { pid: 6002, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const command = writeFakeRootQuery(t, fx, mode);
  return { fx, wt, proc, command };
}

test('batch root query: clear deletes, in_use blocks with users, unknown and unset keep', (t) => {
  const clear = rootQueryFixture(t, 'bq-clear', 'clear');
  const jClear = SD.judgeWorktree({
    path: clear.wt, repo: clear.fx.repo,
    ctx: ctxWith(clear.proc, { rootQueryCommand: clear.command }),
  });
  assert.equal(jClear.deletable, true, JSON.stringify(jClear));
  assert.deepEqual(jClear.blockers, []);

  const inUse = rootQueryFixture(t, 'bq-inuse', 'in_use');
  const jInUse = SD.judgeWorktree({
    path: inUse.wt, repo: inUse.fx.repo,
    ctx: ctxWith(inUse.proc, { rootQueryCommand: inUse.command }),
  });
  assert.equal(jInUse.deletable, false, JSON.stringify(jInUse));
  assert.ok(jInUse.reasons.includes('in_use'), JSON.stringify(jInUse));
  assert.equal(jInUse.blockers.length, 1);
  assert.deepEqual(jInUse.blockers[0].users, [{ pid: 6002, comm: 'root-proc' }]);
  assert.equal(jInUse.blockers[0].category, 'root');
  assert.equal(fs.existsSync(inUse.wt), true, 'judge never deletes');

  const unknown = rootQueryFixture(t, 'bq-unknown', 'unknown');
  const jUnknown = SD.judgeWorktree({
    path: unknown.wt, repo: unknown.fx.repo,
    ctx: ctxWith(unknown.proc, { rootQueryCommand: unknown.command }),
  });
  assert.equal(jUnknown.deletable, false, JSON.stringify(jUnknown));
  assert.ok(jUnknown.reasons.includes('needs_root_query'), JSON.stringify(jUnknown));
  assert.deepEqual(jUnknown.needs_root_query, [fs.realpathSync(unknown.wt)]);

  const unset = rootQueryFixture(t, 'bq-unset', 'clear');
  const jUnset = SD.judgeWorktree({ path: unset.wt, repo: unset.fx.repo, ctx: ctxWith(unset.proc) });
  assert.equal(jUnset.deletable, false, JSON.stringify(jUnset));
  assert.ok(jUnset.reasons.includes('needs_root_query'), JSON.stringify(jUnset));
  assert.deepEqual(jUnset.needs_root_query, [fs.realpathSync(unset.wt)]);
});

test('checkUse: onlyRootQuery needs usage.unknown and usage.needsRootQuery', (t) => {
  // Clean, merged, unused worktree: no unknown at all, so the result must
  // not carry a needs_root_query field even though every (zero) unknown
  // vacuously needs a root query.
  const fx = fixture(t, 'cu-clean');
  const wt = addWorktree(fx, 'cu-clean', 'feat/cu-clean');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(emptyProc(fx.base)) });
  assert.equal(j.deletable, true, JSON.stringify(j));
  assert.equal(j.needs_root_query, undefined, JSON.stringify(j));

  // Uncommitted files but no unknown processes: dirty only, still no
  // needs_root_query field.
  const fx2 = fixture(t, 'cu-dirty');
  const wt2 = addWorktree(fx2, 'cu-dirty', 'feat/cu-dirty');
  fs.writeFileSync(path.join(wt2, 'untracked.txt'), 'dirty\n');
  const j2 = SD.judgeWorktree({ path: wt2, repo: fx2.repo, ctx: ctxWith(emptyProc(fx2.base)) });
  assert.equal(j2.deletable, false, JSON.stringify(j2));
  assert.ok(j2.reasons.includes('dirty'), JSON.stringify(j2));
  assert.equal(j2.needs_root_query, undefined, JSON.stringify(j2));

  // Negative control: dropping the usage.unknown/needsRootQuery guards
  // makes the clean case carry a needs_root_query list.
  const mutant = mutantSafeDelete(t, 'cu-only-root',
    "  const onlyRootQuery = usage.unknown === true && usage.needsRootQuery === true\n    && usage.allUnknownsNeedRootQuery === true",
    '  const onlyRootQuery = usage.allUnknownsNeedRootQuery === true');
  const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: mutant.createContext({ procRoot: emptyProc(fx.base), configFile: path.join(SANDBOX, 'no-such-config.json') }) });
  assert.ok(Array.isArray(jm.needs_root_query), JSON.stringify(jm));
});

test('rule 5: partially readable process that is in use carries query users on the blocker', (t) => {
  const fx = fixture(t, 'partial-users');
  const wt = addWorktree(fx, 'partial-users', 'feat/partial-users');
  // cwd is unreadable (EACCES) but the fd leg still lands inside the
  // target, so the process blocks as readable and the unreadable leg is
  // judged by the root query separately. The query says in_use: the
  // blocker must carry the query's users.
  const proc = fakeProc(fx.base, 'partial-users', [{
    pid: 9101, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
    errs: { cwd: 'EACCES' }, fds: { 3: fs.realpathSync(wt) },
  }]);
  const ctx = ctxWith(proc, {
    rootQueryResults: new Map([[fs.realpathSync(wt), { state: 'in_use', users: [{ pid: 9101, comm: 'partial-proc' }] }]]),
  });
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
  assert.equal(j.blockers[0].category, 'readable', JSON.stringify(j.blockers));
  assert.deepEqual(j.blockers[0].users, [{ pid: 9101, comm: 'partial-proc' }], JSON.stringify(j.blockers));

  // Negative control: dropping the query users from the inUse verdict
  // leaves the first blocker without users.
  const mutant = mutantSafeDelete(t, 'partial-users',
    '        verdict.users = unreadable.users;', '        verdict.rootUsers = unreadable.users;');
  const jm = mutant.judgeWorktree({
    path: wt, repo: fx.repo,
    ctx: mutant.createContext({
      procRoot: fakeProc(fx.base, 'partial-users-mutant', [{
        pid: 9101, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
        errs: { cwd: 'EACCES' }, fds: { 3: fs.realpathSync(wt) },
      }]),
      rootQueryResults: new Map([[fs.realpathSync(wt), { state: 'in_use', users: [{ pid: 9101, comm: 'partial-proc' }] }]]),
      configFile: path.join(SANDBOX, 'no-such-config.json'),
    }),
  });
  assert.equal(jm.blockers[0].users, undefined, JSON.stringify(jm.blockers));
});

test('batch root query: non-zero exit, short output, bad JSON, wrong path are unknown', (t) => {
  for (const mode of ['exit1', 'short', 'badjson', 'wrongpath']) {
    const c = rootQueryFixture(t, `bq-${mode}`, mode);
    const j = SD.judgeWorktree({
      path: c.wt, repo: c.fx.repo,
      ctx: ctxWith(c.proc, { rootQueryCommand: c.command }),
    });
    assert.equal(j.deletable, false, `${mode}: ${JSON.stringify(j)}`);
    assert.ok(j.reasons.includes('needs_root_query'), `${mode}: ${JSON.stringify(j)}`);
    assert.deepEqual(j.needs_root_query, [fs.realpathSync(c.wt)]);
    assert.equal(fs.existsSync(c.wt), true);
  }
});

test('batch root query: timeout makes the batch unknown', (t) => {
  const c = rootQueryFixture(t, 'bq-slow', 'slow');
  const started = Date.now();
  const j = SD.judgeWorktree({
    path: c.wt, repo: c.fx.repo,
    ctx: ctxWith(c.proc, { rootQueryCommand: c.command }),
  });
  assert.ok(Date.now() - started >= 19000, 'timeout must be honored, not skipped');
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('needs_root_query'), JSON.stringify(j));
});

test('batch root query: the pre-delete re-check asks again and a late in_use blocks', (t) => {
  const c = rootQueryFixture(t, 'bq-recheck', 'stateful');
  const ctx = ctxWith(c.proc, { rootQueryCommand: c.command });
  // First judgment: the stateful command clears (and records the ask).
  assert.equal(SD.judgeWorktree({ path: c.wt, repo: c.fx.repo, ctx }).deletable, true);
  // deleteWorktree uses a fresh context, so the re-check asks again and
  // the command now answers in_use: no deletion.
  const res = SD.deleteWorktree({ path: c.wt, repo: c.fx.repo, ctx });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(c.wt), true);
});

test('batch root query: config file key selects the command, unset means no query', (t) => {
  const c = rootQueryFixture(t, 'bq-config', 'clear');
  const config = path.join(c.fx.base, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ safe_delete: { root_query_command: c.command } }));
  const j = SD.judgeWorktree({
    path: c.wt, repo: c.fx.repo,
    ctx: ctxWith(c.proc, { configFile: config }),
  });
  assert.equal(j.deletable, true, JSON.stringify(j));

  const emptyConfig = path.join(c.fx.base, 'empty-config.json');
  fs.writeFileSync(emptyConfig, JSON.stringify({}));
  const j2 = SD.judgeWorktree({
    path: c.wt, repo: c.fx.repo,
    ctx: ctxWith(c.proc, { configFile: emptyConfig }),
  });
  assert.equal(j2.deletable, false, JSON.stringify(j2));
  assert.ok(j2.reasons.includes('needs_root_query'), JSON.stringify(j2));

  const badConfig = path.join(c.fx.base, 'bad-config.json');
  fs.writeFileSync(badConfig, '{not json');
  const j3 = SD.judgeWorktree({
    path: c.wt, repo: c.fx.repo,
    ctx: ctxWith(c.proc, { configFile: badConfig }),
  });
  assert.equal(j3.deletable, false, JSON.stringify(j3));
  assert.ok(j3.reasons.includes('needs_root_query'), JSON.stringify(j3));
});

test('batch root query: unknown is the only blocking reason when other reasons exist, no needs_root_query list', (t) => {
  const c = rootQueryFixture(t, 'bq-mixed', 'unknown');
  fs.writeFileSync(path.join(c.wt, 'untracked.txt'), 'dirty\n');
  const j = SD.judgeWorktree({
    path: c.wt, repo: c.fx.repo,
    ctx: ctxWith(c.proc, { rootQueryCommand: c.command }),
  });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
  assert.ok(j.reasons.includes('use_unknown'), JSON.stringify(j));
  assert.equal(j.needs_root_query, undefined, JSON.stringify(j));
});

test('negative control: treating an unknown root query as clear makes the keep case deletable', (t) => {
  const c = rootQueryFixture(t, 'bq-nc', 'unknown');
  const ctx = ctxWith(c.proc, { rootQueryCommand: c.command });
  assert.equal(SD.judgeWorktree({ path: c.wt, repo: c.fx.repo, ctx }).deletable, false);
  const mutant = mutantSafeDelete(t, 'bq-nc-unknown',
    "  return { state: 'unknown', category, needsRootQuery: queried };",
    "  return { state: 'clear', category: 'root_cleared' };");
  const jm = mutant.judgeWorktree({
    path: c.wt, repo: c.fx.repo,
    ctx: ctxWith(c.proc, { rootQueryCommand: c.command }),
  });
  assert.equal(jm.deletable, true, JSON.stringify(jm));
});

test('gone process: mountinfo ENOENT/ESRCH with the process directory absent is not using', (t) => {
  const fx = fixture(t, 'gone-mi');
  const wt = addWorktree(fx, 'gone-mi', 'feat/gone-mi');
  const realWt = fs.realpathSync(wt);
  const { selfMi, fsPath } = selfMountinfoFor(realWt);
  // The process vanished between the scan and the mountinfo read: the
  // mountinfo leg errors ENOENT and the pid directory is gone. The
  // bind-shaped row that would block it is never read. Scan first (so the
  // pid is in the table), then remove the directory, then judge.
  const proc = fakeProc(fx.base, 'gone-mi', [
    {
      pid: 8601, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
      ns: true, errs: { mountinfo: 'ENOENT' },
    },
  ], { selfMountinfo: selfMi });
  const snapshot = SD.scanProcesses(proc);
  assert.equal(snapshot.processes.length, 1, JSON.stringify(snapshot));
  fs.rmSync(path.join(proc, '8601'), { recursive: true, force: true });
  const usage = SD.processUsesDir(wt, snapshot, { procRoot: proc });
  assert.deepEqual(usage.pids, [], JSON.stringify(usage));
  assert.equal(usage.unknown, false, JSON.stringify(usage));

  // Negative control: restoring the directory (the process is still
  // there, just unreadable) keeps the unknown.
  const proc2 = fakeProc(fx.base, 'gone-mi-alive', [
    {
      pid: 8602, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
      ns: true, errs: { mountinfo: 'ENOENT' },
    },
  ], { selfMountinfo: selfMi });
  const usage2 = SD.processUsesDir(wt, SD.scanProcesses(proc2), { procRoot: proc2 });
  assert.equal(usage2.unknown, true, JSON.stringify(usage2));

  // Other read errors stay unknown even when the directory is gone.
  const proc3 = fakeProc(fx.base, 'gone-mi-eacces', [
    {
      pid: 8603, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
      ns: true, errs: { mountinfo: 'EACCES' },
    },
  ], { selfMountinfo: selfMi });
  fs.rmSync(path.join(proc3, '8603'), { recursive: true, force: true });
  const usage3 = SD.processUsesDir(wt, SD.scanProcesses(proc3), { procRoot: proc3 });
  assert.equal(usage3.unknown, true, JSON.stringify(usage3));

  // Negative control on the code itself: dropping the gone check makes
  // the vanished case unknown again.
  const mutant = mutantSafeDelete(t, 'gone-mi',
    "    if (isGone(mounts.error) && !fs.existsSync(path.join(procRoot, String(proc.pid)))) return false;",
    '    if (false) return false;');
  const proc4 = fakeProc(fx.base, 'gone-mi-mutant', [
    {
      pid: 8604, cwd: '/', stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID },
      ns: true, errs: { mountinfo: 'ENOENT' },
    },
  ], { selfMountinfo: selfMi });
  const snapshot4 = mutant.scanProcesses(proc4);
  assert.equal(snapshot4.processes.length, 1, JSON.stringify(snapshot4));
  fs.rmSync(path.join(proc4, '8604'), { recursive: true, force: true });
  const usage4 = mutant.processUsesDir(wt, snapshot4, { procRoot: proc4 });
  assert.equal(usage4.unknown, true, JSON.stringify(usage4));
});

test('other-uid mountinfo: a direct bind of the target keeps it under a private ancestor', (t) => {
  const fx = fixture(t, 'ou-mi');
  const wt = addWorktree(fx, 'ou-mi', 'feat/ou-mi');
  const realWt = fs.realpathSync(wt);
  fs.chmodSync(fx.base, 0o700);
  // The mount point is the first segment of the target's real path (a
  // top-level directory), so the fixture does not depend on the sandbox
  // living under /fast.
  const mountPoint = `/${realWt.split('/')[1]}`;
  const selfMi = `73 48 9:127 / ${mountPoint} rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n`;
  const fsPath = (host) => {
    const rel = path.posix.relative(mountPoint, host);
    return rel === '' ? '/' : `/${rel}`;
  };
  const spec = (pid, mountinfo, extra = {}) => {
    const { errs, ...rest } = extra;
    return {
      pid, stat: { flags: 0 }, status: { real: OTHER_UID, eff: OTHER_UID },
      errs: { cwd: 'EACCES', ...(errs || {}) }, mountinfo, ...rest,
    };
  };
  // `extra.errs` merges into the base cwd error instead of replacing it,
  // so the unreadable leg survives a mountinfo error override.
  const judge = (label, specs, opts) => {
    const proc = fakeProc(fx.base, label, specs, { selfMountinfo: selfMi, ...opts });
    return SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  };

  // 1. The target itself mounted in: not clear, even under a 700 ancestor.
  const bound = judge('ou-mi-bound', [spec(9601, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(bound.deletable, false, JSON.stringify(bound));
  assert.ok(bound.reasons.includes('in_use'), JSON.stringify(bound));
  assert.equal(bound.blockers[0].category, 'namespace');

  // 2. An ancestor of the target, and a child of the target, bound in:
  // both keep.
  const above = judge('ou-mi-above', [spec(9602, `812 700 9:127 ${fsPath(fs.realpathSync(fx.base))} /elsewhere rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(above.deletable, false, JSON.stringify(above));
  assert.ok(above.reasons.includes('in_use'), JSON.stringify(above));
  const child = judge('ou-mi-child', [spec(9603, `812 700 9:127 ${fsPath(path.join(realWt, 'sub'))} /sub rw,noatime - xfs /dev/md127 rw,inode64\n`)]);
  assert.equal(child.deletable, false, JSON.stringify(child));
  assert.ok(child.reasons.includes('in_use'), JSON.stringify(child));

  // 3. Mountinfo unreadable, or present but unparsable: unknown.
  const unreadable = judge('ou-mi-unread', [spec(9604, '', { errs: { mountinfo: 'EACCES' } })]);
  assert.equal(unreadable.deletable, false, JSON.stringify(unreadable));
  assert.ok(unreadable.reasons.includes('use_unknown'), JSON.stringify(unreadable));
  assert.equal(unreadable.blockers[0].category, 'other_uid');
  const bad = judge('ou-mi-bad', [spec(9605, 'this is not a mountinfo line\n')]);
  assert.equal(bad.deletable, false, JSON.stringify(bad));
  assert.ok(bad.reasons.includes('use_unknown'), JSON.stringify(bad));
  assert.equal(bad.blockers[0].category, 'other_uid');

  // 4. Mountinfo byte-identical to this process's, under a private
  // ancestor: the original clear behaviour is preserved.
  const same = judge('ou-mi-same', [spec(9606, selfMi)]);
  assert.equal(same.deletable, true, JSON.stringify(same));

  // 5. An alias row in THIS process's own mountinfo (same device,
  // overlapping root, different mount point): unknown, even when the
  // foreign mountinfo is identical.
  const aliasMi = selfMi
    + `74 48 9:127 ${fsPath(realWt)} /alias rw,noatime shared:104 - xfs /dev/md127 rw,inode64\n`;
  const aliasProc = fakeProc(fx.base, 'ou-mi-alias', [spec(9607, aliasMi)], { selfMountinfo: aliasMi });
  const alias = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(aliasProc) });
  assert.equal(alias.deletable, false, JSON.stringify(alias));
  assert.ok(alias.reasons.includes('use_unknown'), JSON.stringify(alias));
  assert.equal(alias.blockers[0].category, 'other_uid');

  // Negative control: dropping the mountinfo check from
  // classifyUnreadable makes the bound case deletable under the 700
  // ancestor, so case 1 must go red on that mutant.
  const mutant = mutantSafeDelete(t, 'ou-mi-bound',
    '    if (procRoot && dir) {\n'
    + '      const mount = unreadableMountBlocks(procRoot, proc, dir, true);\n'
    + '      if (mount === true) return { state: \'blocks\', category: \'namespace\' };\n'
    + '      if (mount === null) return { state: \'unknown\', category: \'other_uid\' };\n    }',
    '    if (false && procRoot && dir) {\n'
    + '      const mount = unreadableMountBlocks(procRoot, proc, dir, true);\n'
    + '      if (mount === true) return { state: \'blocks\', category: \'namespace\' };\n'
    + '      if (mount === null) return { state: \'unknown\', category: \'other_uid\' };\n    }');
  const mutantProc = fakeProc(fx.base, 'ou-mi-mutant', [
    spec(9601, `812 700 9:127 ${fsPath(realWt)} /work rw,noatime - xfs /dev/md127 rw,inode64\n`),
  ], { selfMountinfo: selfMi });
  const mutantJ = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(mutantProc) });
  assert.equal(mutantJ.deletable, true, JSON.stringify(mutantJ));

  // Negative control for the alias: dropping the alias guard makes the
  // alias case clear, so case 5 must go red on that mutant.
  const aliasMutant = mutantSafeDelete(t, 'ou-mi-alias',
    '  if (alias) return null;', '  if (false && alias) return null;');
  const aliasMutantProc = fakeProc(fx.base, 'ou-mi-alias-mutant', [spec(9607, aliasMi)], { selfMountinfo: aliasMi });
  const aliasMutantJ = aliasMutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(aliasMutantProc) });
  assert.equal(aliasMutantJ.deletable, true, JSON.stringify(aliasMutantJ));
});

// ---- pre-delete re-check: changes made while the root query runs ----

// A root-query command that mutates the target BEFORE answering clear.
// The mutation happens inside the query, so the first judgment still
// sees a clean, unused worktree; only the pre-delete re-check can see
// it. `mode` is 'ignored-file' (write an ignored file), 'cwd-proc'
// (spawn a real sleep with its cwd inside the target, recording its
// pid in `pidFile` so the test can stop it by pid only), or
// 'mount-self' (append a mount row whose mount point sits inside the
// target to the fake proc root's self/mountinfo; `procRoot` required).
function writeMutatingQuery(t, fx, mode, wt, pidFile, procRoot) {
  const dir = mkdirT(t, `mutate-query-${mode}`);
  const file = path.join(dir, `mutate-query-${mode}.js`);
  const src = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mode = ${JSON.stringify(mode)};
const wt = ${JSON.stringify(wt)};
const pidFile = ${JSON.stringify(pidFile)};
const procRoot = ${JSON.stringify(procRoot)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  if (mode === 'ignored-file') {
    fs.mkdirSync(path.join(wt, 'data'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'data', 'payload.bin'), 'late ignored\\n');
  } else if (mode === 'cwd-proc') {
    const child = spawn('sleep', ['30'], { cwd: wt, stdio: 'ignore', detached: true });
    child.unref();
    fs.writeFileSync(pidFile, String(child.pid));
  } else if (mode === 'mount-self') {
    fs.appendFileSync(path.join(procRoot, 'self', 'mountinfo'),
      '259 3 0:34 / ' + wt + '/node_modules rw,noatime - tmpfs external rw\\n');
  }
  for (const d of dirs) {
    process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'clear', users: [], reason: '' }) + '\\n');
  }
});
`;
  fs.writeFileSync(file, src);
  return `${process.execPath} ${JSON.stringify(file)}`;
}

test('pre-delete re-check: an ignored file written during the root query keeps the worktree', (t) => {
  const fx = fixture(t, 'pdq-ignored', { ignore: ['data/'] });
  const wt = addWorktree(fx, 'pdq-ignored', 'feat/pdq-ignored');
  const proc = fakeProc(fx.base, 'pdq-ignored', [
    { pid: 6002, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const command = writeMutatingQuery(t, fx, 'ignored-file', wt, path.join(fx.base, 'pid'));
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('dirty_ignored'), JSON.stringify(res));
  assert.equal(fs.existsSync(path.join(wt, 'data', 'payload.bin')), true, 'late ignored file survives');
  assert.equal(fs.existsSync(wt), true);

  // Negative control: drop the pre-delete re-check; the first judgment
  // (before the mutation) clears and the worktree is removed.
  const mutant = mutantSafeDelete(t, 'pdq-ignored',
    '    const preDelete = preDeleteRecheck(wt, freshCtx, judgment);', '    const preDelete = { ok: true };');
  const fx2 = fixture(t, 'pdq-ignored-mut', { ignore: ['data/'] });
  const wt2 = addWorktree(fx2, 'pdq-ignored-mut', 'feat/pdq-ignored-mut');
  const proc2 = fakeProc(fx2.base, 'pdq-ignored-mut', [
    { pid: 6002, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const command2 = writeMutatingQuery(t, fx2, 'ignored-file', wt2, path.join(fx2.base, 'pid'));
  const resMut = mutant.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: mutant.createContext({ procRoot: proc2, configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command2 }) });
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
});

test('pre-delete re-check: a mount appearing inside the target during the root query keeps the worktree', (t) => {
  const fx = fixture(t, 'pdq-mount');
  const wt = addWorktree(fx, 'pdq-mount', 'feat/pdq-mount');
  const proc = fakeProc(fx.base, 'pdq-mount', [
    { pid: 6102, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  // The query appends a mount row at <target>/node_modules to the fake
  // proc root's self view AFTER the judgment read it: only the re-check
  // right before the removal can still see it.
  const command = writeMutatingQuery(t, fx, 'mount-self', fs.realpathSync(wt), path.join(fx.base, 'pid'), proc);
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'target with a late mount survives');

  // Negative control: drop the pre-removal mount re-check; the first
  // judgment (before the mount row appears) clears and the worktree is
  // removed with the mounted-over content.
  const mutant = mutantSafeDelete(t, 'pdq-mount',
    '    const mountInside = ownMountInsideTarget(freshCtx.procRoot, wt);', '    const mountInside = false;');
  const fx2 = fixture(t, 'pdq-mount-mut');
  const wt2 = addWorktree(fx2, 'pdq-mount-mut', 'feat/pdq-mount-mut');
  const proc2 = fakeProc(fx2.base, 'pdq-mount-mut', [
    { pid: 6102, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const command2 = writeMutatingQuery(t, fx2, 'mount-self', fs.realpathSync(wt2), path.join(fx2.base, 'pid'), proc2);
  const resMut = mutant.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: mutant.createContext({ procRoot: proc2, configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command2 }) });
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
});

// Spawn a real own-uid process that is unreadable (prctl
// PR_SET_DUMPABLE=0 hides cwd/exe/maps), so the judgment must ask the
// root query. The process writes its own pid to `pidFile` first, so
// the caller can stop it by the recorded pid only.
function spawnUnreadableProc(cwd, pidFile) {
  const script = [
    'import ctypes, os, sys, time',
    'libc = ctypes.CDLL(None, use_errno=True)',
    'if libc.prctl(4, 0, 0, 0, 0) != 0: sys.exit(2)',
    `open(${JSON.stringify(pidFile)}, 'w').write(str(os.getpid()))`,
    'time.sleep(300)',
  ].join('\n');
  return spawn('python3', ['-c', script], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
}

function waitForPidFile(pidFile) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch { /* not written yet */ }
    spawnSync('sleep', ['0.05']);
  }
  return null;
}

test('pre-delete re-check: a process entering during the root query keeps the worktree', (t) => {
  const fx = fixture(t, 'pdq-cwd');
  const wt = addWorktree(fx, 'pdq-cwd', 'feat/pdq-cwd');
  const pidFile = path.join(fx.base, 'late-pid');
  const unreadablePidFile = path.join(fx.base, 'unreadable-pid');
  spawnUnreadableProc(fx.base, unreadablePidFile);
  const unreadablePid = waitForPidFile(unreadablePidFile);
  assert.ok(unreadablePid, 'unreadable proc pid recorded');
  t.after(() => { try { process.kill(unreadablePid, 'SIGKILL'); } catch { /* gone */ } });
  // The query answers clear after spawning a real sleep inside the
  // target; the first judgment clears, the pre-delete re-scan must
  // see the sleep's cwd and keep the worktree.
  const command = writeMutatingQuery(t, fx, 'cwd-proc', wt, pidFile);
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith('/proc', { rootQueryCommand: command }) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `recorded late pid: ${pid}`);
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }

  // Negative control: drop the pre-delete re-check AND the final cwd
  // re-scan; the first judgment clears and the worktree is removed
  // despite the late process.
  const mutant = mutantSafeDeleteMutations(t, 'pdq-cwd', [
    ['    const preDelete = preDeleteRecheck(wt, freshCtx, judgment);', '    const preDelete = { ok: true };'],
    ['      const cwdInside = ownCwdInsideTarget(freshCtx.procRoot, wt);', '      const cwdInside = false;'],
  ]);
  const fx2 = fixture(t, 'pdq-cwd-mut');
  const wt2 = addWorktree(fx2, 'pdq-cwd-mut', 'feat/pdq-cwd-mut');
  const pidFile2 = path.join(fx2.base, 'late-pid');
  const unreadablePidFile2 = path.join(fx2.base, 'unreadable-pid');
  spawnUnreadableProc(fx2.base, unreadablePidFile2);
  const unreadablePid2 = waitForPidFile(unreadablePidFile2);
  assert.ok(unreadablePid2, 'unreadable proc pid recorded (mutant)');
  t.after(() => { try { process.kill(unreadablePid2, 'SIGKILL'); } catch { /* gone */ } });
  const command2 = writeMutatingQuery(t, fx2, 'cwd-proc', wt2, pidFile2);
  const resMut = mutant.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: mutant.createContext({ procRoot: '/proc', configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command2 }) });
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
  const pid2 = Number(fs.readFileSync(pidFile2, 'utf8'));
  assert.ok(Number.isSafeInteger(pid2) && pid2 > 0);
  try { process.kill(pid2, 'SIGKILL'); } catch { /* already gone */ }
});

// Late-injection git wrapper: the delete flow calls `rev-parse
// --absolute-git-dir` exactly three times — judgment's cleanliness check,
// pre-delete re-check's cleanliness check, then once between the pre-delete
// re-check and the final checks. The body fires on that third call, after
// every full process scan and before the final checks, so only a final
// re-scan can see what it plants.
function lateInjectionWrapper(t, label, procRoot, plant) {
  const calls = path.join(path.dirname(procRoot), `${label}-abs-git-dir-calls`);
  return installGitWrapper(t, label, `
is_abs=0
for a in "$@"; do [ "$a" = "--absolute-git-dir" ] && is_abs=1; done
if [ "$is_abs" = 1 ]; then
  n=0
  [ -e ${shQuote(calls)} ] && n="$(cat ${shQuote(calls)})"
  n=$((n + 1))
  printf '%s\\n' "$n" > ${shQuote(calls)}
  if [ "$n" -ge 3 ]; then
    ${plant}
  fi
fi
"$REAL_GIT" "$@"
`);
}

test('deleteWorktree: a process that appears with its cwd in the target after the scans keeps it (in_use)', (t) => {
  const fx = fixture(t, 'cwd-late');
  const wt = addWorktree(fx, 'cwd-late', 'feat/cwd-late');
  const proc = emptyProc(fx.base);
  const wrapper = lateInjectionWrapper(t, 'cwd-late', proc, `
mkdir -p ${shQuote(path.join(proc, '4321'))}
ln -s ${shQuote(wt)} ${shQuote(path.join(proc, '4321', 'cwd'))}
`);
  const res = withPathPrefix(wrapper, () => SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) }));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(path.join(wt, 'base.txt')), true);

  // Negative control: with the final cwd re-scan removed, the late
  // process is missed and the worktree is removed.
  const fx2 = fixture(t, 'cwd-late-mut');
  const wt2 = addWorktree(fx2, 'cwd-late-mut', 'feat/cwd-late-mut');
  const proc2 = emptyProc(fx2.base);
  const wrapper2 = lateInjectionWrapper(t, 'cwd-late-mut', proc2, `
mkdir -p ${shQuote(path.join(proc2, '4321'))}
ln -s ${shQuote(wt2)} ${shQuote(path.join(proc2, '4321', 'cwd'))}
`);
  const mutant = mutantSafeDeleteMutations(t, 'cwd-late', [
    ['      const cwdInside = ownCwdInsideTarget(freshCtx.procRoot, wt);', '      const cwdInside = false;'],
  ]);
  const resMut = withPathPrefix(wrapper2, () => mutant.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: mutant.createContext({ procRoot: proc2, configFile: path.join(SANDBOX, 'no-such-config.json') }) }));
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
  assert.equal(fs.existsSync(wt2), false);
});

test('deleteWorktree: a final check that blocks leaves no autopilot-remove-excludes behind', (t) => {
  const fx = fixture(t, 'exclude-clean');
  const wt = addWorktree(fx, 'exclude-clean', 'feat/exclude-clean');
  const proc = emptyProc(fx.base);
  // Same injection point, but the plant overwrites the fake proc root's
  // own mountinfo with a mount row at <wt>/node_modules: the judgment's
  // mount check already read the benign view, the final mount check
  // re-reads the planted one and blocks after the excludes file was
  // written.
  const wrapper = lateInjectionWrapper(t, 'exclude-clean', proc, `
printf '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\\n259 3 0:34 / %s/node_modules rw,noatime - tmpfs external rw\\n' ${shQuote(wt)} > ${shQuote(path.join(proc, 'self', 'mountinfo'))}
`);
  const res = withPathPrefix(wrapper, () => SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(proc) }));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  const adminDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  assert.equal(fs.existsSync(path.join(adminDir, 'autopilot-remove-excludes')), false,
    `blocked final check must not leave autopilot-remove-excludes in ${adminDir}`);
  assert.equal(fs.existsSync(wt), true);
});

// ---- head re-check, unreadable-directory status, transient re-scan ----

// A root-query command that mutates the worktree's HEAD BEFORE answering
// clear. `mode` is 'detached-commit' (new commit on a detached HEAD),
// 'branch-commit' (new commit on the checked-out branch), or 'switch'
// (switch to a new branch pointing at a new commit). The first judgment
// still sees the old HEAD; only the pre-delete HEAD re-read can catch it.
function writeHeadMutatingQuery(t, fx, mode, wt) {
  const dir = mkdirT(t, `head-query-${mode}`);
  const file = path.join(dir, `head-query-${mode}.js`);
  const src = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mode = ${JSON.stringify(mode)};
const wt = ${JSON.stringify(wt)};
function git(args) {
  const r = spawnSync('git', ['-C', wt, ...args], { encoding: 'utf8', env: process.env });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return (r.stdout || '').trim();
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  if (mode === 'detached-commit' || mode === 'branch-commit') {
    fs.writeFileSync(path.join(wt, 'late.txt'), 'late\\n');
    git(['add', 'late.txt']);
    git(['-c', 'user.name=Safe Delete Test', '-c', 'user.email=t@t', 'commit', '-qm', 'late commit']);
  } else if (mode === 'switch') {
    fs.writeFileSync(path.join(wt, 'late.txt'), 'late\\n');
    git(['add', 'late.txt']);
    git(['-c', 'user.name=Safe Delete Test', '-c', 'user.email=t@t', 'commit', '-qm', 'late commit']);
    git(['switch', '-q', '-c', 'feat/late-switch']);
  }
  for (const d of dirs) {
    process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'clear', users: [], reason: '' }) + '\\n');
  }
});
`;
  fs.writeFileSync(file, src);
  return `${process.execPath} ${JSON.stringify(file)}`;
}

test('pre-delete re-check: HEAD moving during the root query keeps the worktree', (t) => {
  for (const mode of ['detached-commit', 'branch-commit', 'switch']) {
    const fx = fixture(t, `pdh-${mode}`);
    const wt = mode === 'detached-commit'
      ? addWorktree(fx, `pdh-${mode}`, 'feat/pdh-detached', { detach: true })
      : addWorktree(fx, `pdh-${mode}`, `feat/pdh-${mode}`);
    const headBefore = git(wt, ['rev-parse', 'HEAD']);
    const proc = fakeProc(fx.base, `pdh-${mode}`, [
      { pid: 6002, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
    ]);
    const command = writeHeadMutatingQuery(t, fx, mode, wt);
    const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
    assert.equal(res.removed, false, `${mode}: ${JSON.stringify(res)}`);
    assert.ok(res.reasons.includes('head_changed'), `${mode}: ${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(wt), true, `${mode}: worktree survives`);
    assert.notEqual(git(wt, ['rev-parse', 'HEAD']), headBefore, `${mode}: the late commit is preserved`);

    // Negative control: dropping the HEAD re-read (and the branch/tip
    // re-reads that follow it) lets the same mutation through and the
    // worktree (with the late commit) is removed.
    const mutant = mutantSafeDeleteMutations(t, `pdh-${mode}`, [
      ["  const headNow = git(wt, ['rev-parse', '--verify', 'HEAD']);", '  const headNow = { status: 0, stdout: judgment.head };'],
      ["  const branchNow = git(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD']);", '  const branchNow = { status: judgment.branch ? 0 : 1, stdout: judgment.branch || "" };'],
      ["    const tipNow = git(wt, ['rev-parse', '--verify', `refs/heads/${judgment.branch}`]);", '    const tipNow = { status: 0, stdout: headNow.stdout };'],
    ]);
    const fx2 = fixture(t, `pdh-${mode}-mut`);
    const wt2 = mode === 'detached-commit'
      ? addWorktree(fx2, `pdh-${mode}-mut`, 'feat/pdh-detached-mut', { detach: true })
      : addWorktree(fx2, `pdh-${mode}-mut`, `feat/pdh-${mode}-mut`);
    const proc2 = fakeProc(fx2.base, `pdh-${mode}-mut`, [
      { pid: 6002, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
    ]);
    const command2 = writeHeadMutatingQuery(t, fx2, mode, wt2);
    const resMut = mutant.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: mutant.createContext({ procRoot: proc2, configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command2 }) });
    assert.equal(resMut.removed, true, `${mode} mutant: ${JSON.stringify(resMut)}`);
  }
});

test('checkClean: unreadable subdirectory is status_unknown, not clean', (t) => {
  const fx = fixture(t, 'sealed-dir');
  const wt = addWorktree(fx, 'sealed-dir', 'feat/sealed-dir');
  fs.mkdirSync(path.join(wt, 'sealed'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'sealed', 'secret.txt'), 'kept\n');
  git(wt, ['add', 'sealed/secret.txt']);
  git(wt, ['commit', '-qm', 'sealed file']);
  git(fx.repo, ['merge', '-q', '--no-ff', 'feat/sealed-dir', '-m', 'merge sealed']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  fs.chmodSync(path.join(wt, 'sealed'), 0o000);
  t.after(() => { try { fs.chmodSync(path.join(wt, 'sealed'), 0o755); } catch { /* gone */ } });
  try {
    const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(j.deletable, false, JSON.stringify(j));
    assert.ok(j.reasons.includes('status_unknown'), JSON.stringify(j));
    const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(res.removed, false, JSON.stringify(res));
    assert.ok(res.reasons.includes('status_unknown'), JSON.stringify(res));
    assert.equal(fs.existsSync(wt), true, 'worktree survives');
    assert.equal(git(wt, ['rev-parse', '--verify', 'HEAD']), git(fx.repo, ['rev-parse', 'feat/sealed-dir']), 'HEAD intact');
  } finally {
    fs.chmodSync(path.join(wt, 'sealed'), 0o755);
  }
  assert.equal(fs.readFileSync(path.join(wt, 'sealed', 'secret.txt'), 'utf8'), 'kept\n');
  assert.equal(git(wt, ['ls-files', '--', 'sealed/secret.txt']), 'sealed/secret.txt');

  // Negative control: dropping the stderr check makes the sealed tree
  // look clean and deletable.
  const mutant = mutantSafeDelete(t, 'sealed-dir',
    "  } else if (/could not open (?:directory|file)|Permission denied/i.test(status.stderr || '')) {",
    '  } else if (false) {');
  fs.chmodSync(path.join(wt, 'sealed'), 0o000);
  try {
    const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: mutant.createContext({ procRoot: emptyProc(fx.base), configFile: path.join(SANDBOX, 'no-such-config.json') }) });
    assert.equal(jm.deletable, true, JSON.stringify(jm));
  } finally {
    fs.chmodSync(path.join(wt, 'sealed'), 0o755);
  }
});

test('checkClean: graft advice hint does not block a clean tree', (t) => {
  const fx = fixture(t, 'graft-hint');
  const wt = addWorktree(fx, 'graft-hint', 'feat/graft-hint');
  const head = git(wt, ['rev-parse', 'HEAD']);
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'info', 'grafts'), `${head} ${head}\n`);
  const commonDir = git(wt, ['rev-parse', '--git-common-dir']);
  fs.mkdirSync(path.join(commonDir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(commonDir, 'info', 'grafts'), `${head} ${head}\n`);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, true, JSON.stringify(j));
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);

  // Negative control: a grafts file in the worktree's own git dir does
  // not produce a hint for a linked worktree (git reads the common dir),
  // so place it there and confirm the flag is what silences it.
  const fx2 = fixture(t, 'graft-raw');
  const wt2 = addWorktree(fx2, 'graft-raw', 'feat/graft-raw');
  const head2 = git(wt2, ['rev-parse', 'HEAD']);
  const gitDir2 = git(wt2, ['rev-parse', '--absolute-git-dir']);
  fs.mkdirSync(path.join(gitDir2, 'info'), { recursive: true });
  fs.writeFileSync(path.join(gitDir2, 'info', 'grafts'), `${head2} ${head2}\n`);
  // Negative control: a grafts file written to the COMMON git dir (where
  // git actually reads it for a linked worktree) still produces the hint
  // when the flag is absent, and none when the flag is passed.
  const commonDir2 = git(wt2, ['rev-parse', '--git-common-dir']);
  fs.mkdirSync(path.join(commonDir2, 'info'), { recursive: true });
  fs.writeFileSync(path.join(commonDir2, 'info', 'grafts'), `${head2} ${head2}\n`);
  const raw = spawnSync('git', ['-C', wt2, 'status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=all', '-z'], { encoding: 'utf8', env: ENV });
  assert.match(raw.stderr, /graftFileDeprecated|info\/grafts is deprecated/, 'hint present without the flag');
  const flagged = spawnSync('git', ['-C', wt2, '-c', 'advice.graftFileDeprecated=false', 'status', '--porcelain=v1', '--ignored=traditional', '--untracked-files=all', '-z'], { encoding: 'utf8', env: ENV });
  assert.doesNotMatch(flagged.stderr, /graftFileDeprecated|info\/grafts is deprecated/, 'flag silences the hint');
});

test('pre-delete re-check: a transient unreadable process that is gone by re-read does not block', (t) => {
  // The fake proc root starts with an unreadable root-uid pid (6001) so
  // the first judgment asks the root query. The query adds a second
  // unreadable root-uid pid (6002) and answers clear; a git wrapper then
  // removes 6002 during the pre-delete re-check's `git status` (after
  // the re-scan, before the presence re-read), so the re-scan saw it but
  // the presence re-read finds it gone: the deletion must proceed.
  const fx = fixture(t, 'pd-transient');
  const wt = addWorktree(fx, 'pd-transient', 'feat/pd-transient');
  const proc = fakeProc(fx.base, 'pd-transient', [
    { pid: 6001, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const dir = mkdirT(t, 'pd-transient-query');
  const file = path.join(dir, 'transient-query.js');
  const src = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const procRoot = ${JSON.stringify(proc)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  const pidDir = path.join(procRoot, '6002');
  fs.mkdirSync(pidDir, { recursive: true });
  fs.writeFileSync(path.join(pidDir, 'stat'), '6002 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\\n');
  fs.writeFileSync(path.join(pidDir, 'status'), 'Name:\\tfake\\nState:\\tS (sleeping)\\nUid:\\t0\\t0\\t0\\t0\\nGid:\\t1000\\t1000\\t1000\\t1000\\n');
  fs.writeFileSync(path.join(pidDir, 'cwd.err'), 'EACCES\\n');
  fs.writeFileSync(path.join(pidDir, 'cmdline'), 'x\\0');
  fs.writeFileSync(${JSON.stringify(path.join(dir, 'added'))}, 'added\\n');
  for (const d of dirs) {
    process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'clear', users: [], reason: '' }) + '\\n');
  }
});
`;
  fs.writeFileSync(file, src);
  const command = `${process.execPath} ${JSON.stringify(file)}`;
  // Remove 6002 on the first `git status` issued AFTER the query ran
  // (the pre-delete re-check), not on the judgment's own status call:
  // the query writes an `added` marker, so the wrapper only acts when
  // that marker exists.
  const wrapper = installGitWrapper(t, 'pd-transient', `
"$REAL_GIT" "$@"
rc=$?
if [ -e ${shQuote(path.join(dir, 'added'))} ] && [ ! -e ${shQuote(path.join(dir, 'removed'))} ]; then
  for a in "$@"; do [ "$a" = "status" ] && rm -rf ${shQuote(path.join(proc, '6002'))} && : > ${shQuote(path.join(dir, 'removed'))}; done
fi
exit $rc
`);
  const res = withPathPrefix(wrapper, () => SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }),
  }));
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);

  // A still-present new unreadable root-uid pid must keep the target:
  // the same setup, but 6002 is left in place.
  const fx2 = fixture(t, 'pd-transient-live');
  const wt2 = addWorktree(fx2, 'pd-transient-live', 'feat/pd-transient-live');
  const proc2 = fakeProc(fx2.base, 'pd-transient-live', [
    { pid: 6001, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  const dir2 = mkdirT(t, 'pd-transient-live-query');
  const file2 = path.join(dir2, 'transient-live-query.js');
  const src2 = src.replace(JSON.stringify(proc), JSON.stringify(proc2));
  fs.writeFileSync(file2, src2);
  const command2 = `${process.execPath} ${JSON.stringify(file2)}`;
  const res2 = SD.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: ctxWith(proc2, { rootQueryCommand: command2 }) });
  assert.equal(res2.removed, false, JSON.stringify(res2));
  assert.ok(res2.reasons.includes('use_unknown'), JSON.stringify(res2));
  assert.equal(fs.existsSync(wt2), true);
  t.after(() => { try { fs.rmSync(path.join(proc2, '6002'), { recursive: true, force: true }); } catch { /* gone */ } });
});
