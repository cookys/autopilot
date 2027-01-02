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
// Existing deletion tests must not pay the real 2s re-check delay; the
// delay-specific tests below unset this and inject a recorder instead.
process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0';
const OB = require('./orphan-backup.js');
const WC = require('./worktree-collapse.js');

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
      // spec.stat: { state, flags, starttime } — the fields readProcStat
      // and readProcStartTime extract. Layout after `)`: state ppid pgrp
      // session tty_nr tpgid flags ... starttime (field index 19 of the
      // post-comm slice).
      const fields = [spec.stat.state || 'S', '1', '0', '0', '-1', '0', String(spec.stat.flags ?? 0), '100', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', String(spec.stat.starttime ?? 0)];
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

test('must-keep: a commit lands after the caller judged deletable, before the removal', (t) => {
  // repo-residue-sweep's release condition judged the scan tip merged and calls with
  // expect.head = that tip (removeMarkerWorktree / removeNoMarkerWorktree pass expect: w.head).
  // By the time the shared rule runs, an unmerged commit has landed in the worktree: the rule's
  // own merge verdict is FINAL — not_merged keeps the tree, expect.head is never consulted.
  const fx = fixture(t, 'late-unmerged');
  const wt = addWorktree(fx, 'late', 'feat/late');
  const scanTip = git(wt, ['rev-parse', 'HEAD']);
  commitFile(wt, 'late.txt', 'late\n', 'late unmerged work');
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)), expect: { head: scanTip } });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(res.deletable, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('not_merged'), JSON.stringify(res));
  assert.equal(res.head, git(wt, ['rev-parse', 'HEAD']));
  assert.equal(fs.existsSync(wt), true);
  // the caller's stale expectation (the old tip) is NOT what kept the tree: a re-run without
  // expect keeps it the same way — only the merge verdict decides.
  const resNoExpect = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(resNoExpect.removed, false, JSON.stringify(resNoExpect));
  assert.ok(resNoExpect.reasons.includes('not_merged'), JSON.stringify(resNoExpect));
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
    )
    .replace(
      "require('./worktree-collapse.js')",
      `require(${JSON.stringify(path.join(__dirname, 'worktree-collapse.js'))})`,
    )
    .replace(
      "require('./orphan-backup.js')",
      `require(${JSON.stringify(path.join(__dirname, 'orphan-backup.js'))})`,
    )
    .replace(
      "require('./worktree-removal-log.js')",
      `require(${JSON.stringify(path.join(__dirname, 'worktree-removal-log.js'))})`,
    )
    .replace(
      "require('./fleet-task.js')",
      `require(${JSON.stringify(path.join(__dirname, 'fleet-task.js'))})`,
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
  // judgeWorktree's use leg, not judgeMissingDir's or pruneMissingWorktree's
  // (all three call checkUse and push its reasons): anchor on the push as
  // judgeWorktree writes it — inside the waiver's else branch, at four
  // spaces, followed by the needs_root_query carry-over — which no other
  // leg produces. 01MB8ZEW5W0N2PQ6699VC4N3CH moved these lines under that
  // branch, so the old three-line anchor no longer matched.
  const useMutant = mutant(
    t, 'use',
    '    reasons.push(...use.reasons);\n'
    + '    if (use.needs_root_query) result.needs_root_query = use.needs_root_query;',
    '    void use;',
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

test('recheckDelayMs parses strictly: whitespace and non-decimal values fall back to the default', () => {
  assert.equal(SD.recheckDelayMs({}), 2000);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: '' }), 2000);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: ' ' }), 2000);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: '0x10' }), 2000);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: '1e3' }), 2000);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: '-1' }), 2000);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: '0' }), 0);
  assert.equal(SD.recheckDelayMs({ AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS: '37' }), 37);
});

test('deleteWorktree waits the default 2000ms between judge and pre-delete re-check', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-default');
  const wt = addWorktree(fx, 'delay-default', 'feat/delay-default');
  const calls = [];
  const ctx = ctxFor(emptyProc(fx.base));
  ctx.recheckDelay = (ms) => { calls.push(ms); };
  const result = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(result.removed, true, JSON.stringify(result));
  assert.deepEqual(calls, [2000]);
});

test('re-check delay honours AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS override', (t) => {
  process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '37';
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-env');
  const wt = addWorktree(fx, 'delay-env', 'feat/delay-env');
  const calls = [];
  const ctx = ctxFor(emptyProc(fx.base));
  ctx.recheckDelay = (ms) => { calls.push(ms); };
  const result = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(result.removed, true, JSON.stringify(result));
  assert.deepEqual(calls, [37]);
});

test('re-check delay 0 disables the wait', (t) => {
  process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0';
  const fx = fixture(t, 'recheck-delay-zero');
  const wt = addWorktree(fx, 'delay-zero', 'feat/delay-zero');
  const started = Date.now();
  const result = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(result.removed, true, JSON.stringify(result));
  assert.ok(Date.now() - started < 1500, 'delay 0 must not wait the 2000ms default');
});

test('judge-only never calls the re-check delay', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-judge');
  const wt = addWorktree(fx, 'delay-judge', 'feat/delay-judge');
  const calls = [];
  const ctx = ctxFor(emptyProc(fx.base));
  ctx.recheckDelay = (ms) => { calls.push(ms); };
  assert.equal(SD.judgeWorktree({ path: wt, repo: fx.repo, ctx }).deletable, true);
  assert.deepEqual(calls, []);
});

test('state change during the re-check delay keeps the worktree', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-change');
  const wt = addWorktree(fx, 'delay-change', 'feat/delay-change');
  const ctx = ctxFor(emptyProc(fx.base));
  ctx.recheckDelay = () => { fs.writeFileSync(path.join(wt, 'appears-during-delay.txt'), 'late\n'); };
  const result = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(result.removed, false, JSON.stringify(result));
  assert.ok(result.reasons.includes('dirty'), JSON.stringify(result));
  assert.equal(fs.existsSync(wt), true);
});

test('deleteBranch waits, re-judges, and keeps the branch when the delay moves its tip', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-branch');
  const wt = addWorktree(fx, 'delay-branch', 'feat/delay-branch');
  const ctx = ctxFor(emptyProc(fx.base));
  assert.equal(SD.deleteWorktree({ path: wt, repo: fx.repo, ctx }).removed, true);
  const calls = [];
  const ctx2 = ctxFor(emptyProc(fx.base));
  ctx2.recheckDelay = (ms) => {
    calls.push(ms);
    const child = git(fx.repo, ['commit-tree', `${fx.baseSha}^{tree}`, '-p', fx.baseSha, '-m', 'unmerged during delay']);
    git(fx.repo, ['update-ref', 'refs/heads/feat/delay-branch', child]);
  };
  const result = SD.deleteBranch({ repo: fx.repo, branch: 'feat/delay-branch', ctx: ctx2 });
  assert.deepEqual(calls, [2000]);
  assert.equal(result.removed, false, JSON.stringify(result));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/delay-branch'], { allowFail: true }).status, 0);
});

test('deleteBranch re-judge re-reads the remote trunk moved during the delay', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-trunk');
  const wt = addWorktree(fx, 'delay-trunk', 'feat/delay-trunk');
  const ctx = ctxFor(emptyProc(fx.base));
  assert.equal(SD.deleteWorktree({ path: wt, repo: fx.repo, ctx }).removed, true);
  const ctx2 = ctxFor(emptyProc(fx.base));
  ctx2.recheckDelay = () => {
    // Force-move the remote trunk to an unrelated root commit during the gap:
    // the branch tip is no longer reachable from the remote trunk.
    const orphan = git(fx.repo, ['commit-tree', `${fx.baseSha}^{tree}`, '-m', 'orphan trunk']);
    git(fx.repo, ['push', '-q', '--force', 'origin', `${orphan}:refs/heads/develop`]);
  };
  const result = SD.deleteBranch({ repo: fx.repo, branch: 'feat/delay-trunk', ctx: ctx2 });
  assert.equal(result.removed, false, JSON.stringify(result));
  assert.ok(result.reasons.includes('not_merged'), JSON.stringify(result));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/delay-trunk'], { allowFail: true }).status, 0);
});

test('deleteWorktree re-judge re-reads the remote trunk moved during the delay', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-wt-trunk');
  const wt = addWorktree(fx, 'delay-wt-trunk', 'feat/delay-wt-trunk');
  const ctx = ctxFor(emptyProc(fx.base));
  ctx.recheckDelay = () => {
    const orphan = git(fx.repo, ['commit-tree', `${fx.baseSha}^{tree}`, '-m', 'orphan trunk']);
    git(fx.repo, ['push', '-q', '--force', 'origin', `${orphan}:refs/heads/develop`]);
  };
  const result = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(result.removed, false, JSON.stringify(result));
  assert.ok(result.reasons.includes('not_merged'), JSON.stringify(result));
  assert.equal(fs.existsSync(wt), true);
});

test('deleteWorktree re-judge catches a branch switch at the same commit during the delay', (t) => {
  delete process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS;
  t.after(() => { process.env.AUTOPILOT_SAFE_DELETE_RECHECK_DELAY_MS = '0'; });
  const fx = fixture(t, 'recheck-delay-identity');
  const wt = addWorktree(fx, 'delay-identity', 'feat/delay-identity');
  git(fx.repo, ['branch', 'feat/delay-other', fx.baseSha]);
  const ctx = ctxFor(emptyProc(fx.base));
  ctx.recheckDelay = () => { git(wt, ['checkout', '-q', 'feat/delay-other']); };
  const result = SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx,
    expect: { head: fx.baseSha, branch: 'feat/delay-identity', markerSha256: null },
  });
  assert.equal(result.removed, false, JSON.stringify(result));
  assert.equal(result.error, 'identity_changed', JSON.stringify(result));
  assert.equal(fs.existsSync(wt), true);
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

test('must-keep: a worktree-declared build artifact dir is dirty; directory rules reject same-name files', (t) => {
  const fx = fixture(t, 'declared-art', { ignore: ['courier/target/'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'));
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["courier/target"]}\n');
  git(fx.repo, ['add', '.autopilot/build-artifacts.json']);
  git(fx.repo, ['commit', '-qm', 'declare artifacts']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const wt = addWorktree(fx, 'declared', 'feat/declared', { from: 'develop' });
  fs.mkdirSync(path.join(wt, 'courier', 'target', 'debug'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'courier', 'target', 'debug', 'out.bin'), 'x\n');
  // Deep ignored `target/` is exempt at any depth (like node_modules/);
  // the worktree's own declaration is irrelevant to the exemption.
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, true, JSON.stringify(j));
  assert.ok(!j.reasons.includes('dirty_ignored'), JSON.stringify(j));
  assert.equal(fs.existsSync(path.join(wt, 'courier', 'target', 'debug', 'out.bin')), true);
  // Any other deep ignored name stays dirt.
  fs.appendFileSync(path.join(fx.repo, '.git', 'info', 'exclude'), '\nbuild/\n');
  fs.mkdirSync(path.join(wt, 'courier', 'build'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'courier', 'build', 'out.bin'), 'x\n');
  const deep = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(deep.deletable, false, JSON.stringify(deep));
  assert.ok(deep.reasons.includes('dirty_ignored'), JSON.stringify(deep));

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
    // An explicit, non-empty GIT_ALLOW_PROTOCOL is the caller's restriction: it stands,
    // the file transport stays refused and the merge verdict reads merge_unknown (keep).
    process.env.GIT_ALLOW_PROTOCOL = 'http';
    const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(j.deletable, false, JSON.stringify(j));
    assert.ok(j.reasons.includes('merge_unknown'), JSON.stringify(j));
    delete process.env.GIT_ALLOW_PROTOCOL;

    // A config-level protocol.file.allow=never does NOT blind the rule: the rule judges
    // the remote tip through its own `-c protocol.file.allow=always` (the same posture
    // repo-residue-sweep's git() has always had), otherwise every ambient restriction
    // would fail the merge leg closed and nothing would ever be deletable.
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
    process.env.GIT_CONFIG_VALUE_0 = 'never';
    const j2 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(j2.deletable, true, JSON.stringify(j2));
    assert.ok(!j2.reasons.includes('merge_unknown'), JSON.stringify(j2));
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;

    // The degenerate deny-all (an EMPTY GIT_ALLOW_PROTOCOL means "no transport at all")
    // is dropped by the rule's env: it would otherwise outrank every config and make
    // every local-path origin judge merge_unknown on any host that exports it.
    process.env.GIT_ALLOW_PROTOCOL = '';
    const j3 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(j3.deletable, true, JSON.stringify(j3));
    assert.ok(!j3.reasons.includes('merge_unknown'), JSON.stringify(j3));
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
    )
    .replace(
      "require('./worktree-collapse.js')",
      `require(${JSON.stringify(path.join(__dirname, 'worktree-collapse.js'))})`,
    )
    .replace(
      "require('./orphan-backup.js')",
      `require(${JSON.stringify(path.join(__dirname, 'orphan-backup.js'))})`,
    )
    .replace(
      "require('./worktree-removal-log.js')",
      `require(${JSON.stringify(path.join(__dirname, 'worktree-removal-log.js'))})`,
    )
    .replace(
      "require('./fleet-task.js')",
      `require(${JSON.stringify(path.join(__dirname, 'fleet-task.js'))})`,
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
    )
    .replace(
      "require('./worktree-collapse.js')",
      `require(${JSON.stringify(path.join(__dirname, 'worktree-collapse.js'))})`,
    )
    .replace(
      "require('./orphan-backup.js')",
      `require(${JSON.stringify(path.join(__dirname, 'orphan-backup.js'))})`,
    )
    .replace(
      "require('./worktree-removal-log.js')",
      `require(${JSON.stringify(path.join(__dirname, 'worktree-removal-log.js'))})`,
    )
    .replace(
      "require('./fleet-task.js')",
      `require(${JSON.stringify(path.join(__dirname, 'fleet-task.js'))})`,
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
  // The mutant also drops BOTH pre-delete cleanliness checks (residued13-1224
  // added the second one after the root query): without all three, the late
  // ignored file is no longer caught before removal.
  const mutant = mutantSafeDeleteMutations(t, 'r3-stale', [
    ['  getRemoteTrunk(structure.owner, freshCtx);', ''],
    ['  const clean = checkClean(wt, freshCtx);', '  const clean = { reasons: [] };'],
    ['  const cleanAfterQuery = checkClean(wt, freshCtx);', '  const cleanAfterQuery = { reasons: [] };'],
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
    "if (xy !== '!!') return false;",
    '');
  const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, false,
    `the declaration no longer exempts, so dropping the ignored-only guard does not free the tree: ${JSON.stringify(jm)}`);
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

  // Both identity checks (pre-delay and post-delay recheck) must go for the
  // negative control: the delay recheck re-reads HEAD/branch and would
  // otherwise catch the same wrong expectation.
  const mutant = mutantSafeDeleteMutations(t, 'r4-exp', [
    ['    if (expectedIdentityMismatch(expect, judgment0, wt)) {\n', '    if (false) {\n'],
    ['    if (mergeRecheck && expectedIdentityMismatch(expect, mergeRecheck, wt)) {\n', '    if (false) {\n'],
  ]);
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
      '{"paths":["build"]}\n',
    );
    // build/ is an entirely ignored top-level build-output directory, so it
    // is exempt on its own; the build-artifacts.json declaration no longer
    // widens the disposable range, but the removal-exclude plumbing below is
    // exercised on a genuinely deletable tree either way.
    fs.writeFileSync(path.join(fx.repo, '.gitignore'), 'build/\n');
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-qm', 'declare build']);
    git(fx.repo, ['push', '-q', 'origin', 'develop']);
    const wt = addWorktree(fx, label, `feat/${label}`, { from: 'develop' });
    fs.mkdirSync(path.join(wt, 'build', 'debug'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'build', 'debug', 'out.bin'), 'artifact\n');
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
    // sdgap3t: the repo must ignore the literal `build[debug]` directory — with
    // the brackets ESCAPED for git's glob semantics, in the same commit as the
    // declaration. `buildd` matches no ignore line and stays real untracked dirt.
    fs.writeFileSync(path.join(fx.repo, '.gitignore'), 'build\\[debug\\]/\n');
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-qm', 'declare bracketed build dir']);
    git(fx.repo, ['push', '-q', 'origin', 'develop']);
    const wt = addWorktree(fx, label, `feat/${label}`, { from: 'develop' });
    return { fx, wt };
  }
  const ok = setup('r5-brackets');
  fs.mkdirSync(path.join(ok.wt, 'build[debug]'), { recursive: true });
  fs.writeFileSync(path.join(ok.wt, 'build[debug]', 'artifact.bin'), 'artifact\n');
  // The declaration no longer exempts: ignored content of build[debug]/ is
  // dirt and the tree is kept.
  const j = SD.judgeWorktree({ path: ok.wt, repo: ok.fx.repo, ctx: ctxFor(emptyProc(ok.fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));
  const res = SD.deleteWorktree({
    path: ok.wt, repo: ok.fx.repo, ctx: ctxFor(emptyProc(ok.fx.base)),
  });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(ok.wt), true);

  const kept = setup('r5-buildd');
  fs.mkdirSync(path.join(kept.wt, 'buildd'), { recursive: true });
  fs.writeFileSync(path.join(kept.wt, 'buildd', 'keep.txt'), 'keep\n');
  const resKept = SD.deleteWorktree({
    path: kept.wt, repo: kept.fx.repo, ctx: ctxFor(emptyProc(kept.fx.base)),
  });
  assert.equal(resKept.removed, false, JSON.stringify(resKept));
  // sdgap3t: under the ignored-only rule the tree is kept because `buildd` is
  // REAL untracked dirt (never ignored), not because of the removal excludes —
  // pin the reason so the keep stays tied to the rule under test.
  assert.ok(resKept.reasons.includes('dirty'), JSON.stringify(resKept));
  assert.equal(fs.existsSync(kept.wt), true);
  assert.equal(fs.existsSync(path.join(kept.wt, 'buildd', 'keep.txt')), true);

  // Declared dirs no longer feed the removal excludes at all, so the excludes
  // file is verified directly on a deletable tree: it must carry the generic
  // junk patterns and no build[debug] entry (escaped or raw).
  function captureRemoveExcludes(label) {
    const cap = setup(label);
    const captured = path.join(cap.fx.base, 'captured-remove-excludes');
    const bin = installGitWrapper(t, label, `
for a in "$@"; do
  case "$a" in
    core.excludesFile=*) cp "\${a#core.excludesFile=}" ${shQuote(captured)} ;;
  esac
done
exec "$REAL_GIT" "$@"
`);
    return { cap, captured, bin };
  }

  const escOk = captureRemoveExcludes('r5-brackets-esc');
  withPathPrefix(escOk.bin, () => SD.deleteWorktree({
    path: escOk.cap.wt, repo: escOk.cap.fx.repo, ctx: ctxFor(emptyProc(escOk.cap.fx.base)),
  }));
  const escOkContent = fs.readFileSync(escOk.captured, 'utf8');
  assert.ok(escOkContent.includes('target/'), `capture worked: ${escOkContent}`);
  assert.ok(
    !escOkContent.includes('build[debug]/') && !escOkContent.includes('build\\[debug\\]/'),
    `declared dir must not appear in removal excludes: ${escOkContent}`,
  );

  const mut = captureRemoveExcludes('r5-brackets-mut');
  const mutant = mutantSafeDelete(t, 'r5-brackets',
    '    ...buildJunkPatterns(worktree, ctx),\n  ].map(escapeGitDirPattern);',
    '    ...buildJunkPatterns(worktree, ctx),\n  ];');
  withPathPrefix(mut.bin, () => mutant.deleteWorktree({
    path: mut.cap.wt, repo: mut.cap.fx.repo, ctx: ctxFor(emptyProc(mut.cap.fx.base)),
  }));
  const mutContent = fs.readFileSync(mut.captured, 'utf8');
  assert.ok(mutContent.includes('target/'), `capture worked: ${mutContent}`);
  assert.ok(
    !mutContent.includes('build[debug]/') && !mutContent.includes('build\\[debug\\]/'),
    `dropping the escaping does not resurrect the declared dir in removal excludes: ${mutContent}`,
  );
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
    '  const resolvedTarget = realTarget;',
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

  // Mutant: drop the pre-delete re-scan and the post-delay merge re-check
  // (the latter would issue the second ls-remote that creates the late pid).
  const mutant = mutantSafeDeleteMutations(t, 'r6-recheck', [
    ['  refreshProcSnapshot(freshCtx);\n', ''],
    ['function recheckMergeAfterDelay(wt, owner, freshCtx, registeredMode, judgment0) {', 'function recheckMergeAfterDelay(wt, owner, freshCtx, registeredMode, judgment0) { return null;'],
  ]);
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
    'if (st.uid === myUid && (st.mode & 0o077) === 0 && !hasExtraAcl(real)) return true;',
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
    '    const preDelete = preDeleteRecheck(wt, freshCtx, judgment0);', '    const preDelete = { ok: true };');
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
    ['    const preDelete = preDeleteRecheck(wt, freshCtx, judgment0);', '    const preDelete = { ok: true };'],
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
  // Every checkClean now makes two `--absolute-git-dir` calls (its own plus worktree-collapse inspect), so
  // the plant first fires inside the re-check's post-query cleanliness check (residued13-1224) and may
  // fire several times from there on: keep the plant idempotent (`ln -sfn`, not `ln -s` — a second
  // `ln -s` would dereference the existing cwd symlink and plant a self-symlink INTO the target).
  return installGitWrapper(t, label, `
is_abs=0
for a in "$@"; do [ "$a" = "--absolute-git-dir" ] && is_abs=1; done
if [ "$is_abs" = 1 ]; then
  n=0
  [ -e ${shQuote(calls)} ] && n="$(cat ${shQuote(calls)})"
  n=$((n + 1))
  printf '%s\\n' "$n" > ${shQuote(calls)}
  if [ "$n" -ge 5 ]; then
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
ln -sfn ${shQuote(wt)} ${shQuote(path.join(proc, '4321', 'cwd'))}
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
ln -sfn ${shQuote(wt2)} ${shQuote(path.join(proc2, '4321', 'cwd'))}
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
  const doneMarker = path.join(dir, 'mutated');
  const src = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const mode = ${JSON.stringify(mode)};
const wt = ${JSON.stringify(wt)};
const doneMarker = ${JSON.stringify(doneMarker)};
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
  // The re-check asks the query again (residued12-1224): move the HEAD
  // only on the first ask — a second commit has nothing to commit, git
  // exits 1 and the script would crash instead of answering.
  const firstAsk = !fs.existsSync(doneMarker);
  fs.writeFileSync(doneMarker, '1\\n');
  if (firstAsk) {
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
    // head_changed (pre-delete re-read) or not_merged (post-delay merge
    // re-check sees the late commit on the branch tip): either keeps it.
    assert.ok(res.reasons.includes('head_changed') || res.reasons.includes('not_merged'), `${mode}: ${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(wt), true, `${mode}: worktree survives`);
    assert.notEqual(git(wt, ['rev-parse', 'HEAD']), headBefore, `${mode}: the late commit is preserved`);

    // Negative control: dropping the HEAD re-read (and the branch/tip
    // re-reads that follow it) lets the same mutation through and the
    // worktree (with the late commit) is removed.
    const mutant = mutantSafeDeleteMutations(t, `pdh-${mode}`, [
      ['function recheckMergeAfterDelay(wt, owner, freshCtx, registeredMode, judgment0) {', 'function recheckMergeAfterDelay(wt, owner, freshCtx, registeredMode, judgment0) { return null;'],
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
  // The re-check asks the query again (residued12-1224): create 6002 only
  // on the first ask so a second run cannot resurrect the transient
  // process the git wrapper removes. The marker lives INSIDE the proc
  // root so a copied script (a replaced procRoot) stays self-contained.
  const added = path.join(procRoot, 'query-added');
  if (!fs.existsSync(added)) {
    const pidDir = path.join(procRoot, '6002');
    fs.mkdirSync(pidDir, { recursive: true });
    fs.writeFileSync(path.join(pidDir, 'stat'), '6002 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\\n');
    fs.writeFileSync(path.join(pidDir, 'status'), 'Name:\\tfake\\nState:\\tS (sleeping)\\nUid:\\t0\\t0\\t0\\t0\\nGid:\\t1000\\t1000\\t1000\\t1000\\n');
    fs.writeFileSync(path.join(pidDir, 'cwd.err'), 'EACCES\\n');
    fs.writeFileSync(path.join(pidDir, 'cmdline'), 'x\\0');
  }
  fs.writeFileSync(added, 'added\\n');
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
if [ -e ${shQuote(path.join(proc, 'query-added'))} ] && [ ! -e ${shQuote(path.join(dir, 'removed'))} ]; then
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

// ---- residued12-1224: the pre-delete re-check asks the root query again ----

// A root-query command that answers clear on the first ask; the second ask
// answers `second` ('clear' | 'in_use' | 'exit1' | 'unknown' | 'badjson').
// Every ask overwrites the `asks` file with the ask count so the test can
// assert how often the command actually ran. `mutate` (optional) rewrites
// a fake proc stat file on the first ask — pid-reuse scenarios.
function writeReaskQuery(t, fx, second, mutate) {
  const dir = mkdirT(t, `reask-query-${second}`);
  const file = path.join(dir, `reask-query-${second}.js`);
  const asksFile = path.join(dir, 'asks');
  const src = `'use strict';
const fs = require('node:fs');
const asksFile = ${JSON.stringify(asksFile)};
const mutate = ${JSON.stringify(mutate)};
const second = ${JSON.stringify(second)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  const asks = fs.existsSync(asksFile) ? Number(fs.readFileSync(asksFile, 'utf8')) : 0;
  fs.writeFileSync(asksFile, String(asks + 1));
  if (asks === 0 && mutate && mutate.statFile) fs.writeFileSync(mutate.statFile, mutate.statText);
  if (asks >= 1) {
    if (second === 'exit1') process.exit(1);
    if (second === 'badjson') { process.stdout.write('not-json\\n'); return; }
  }
  for (const d of dirs) {
    let verdict = { v: 1, path: d, state: 'clear', users: [], reason: '', note: 'extra fields are ignored' };
    if (asks >= 1 && second === 'in_use') {
      verdict = { v: 1, path: d, state: 'in_use', users: [{ pid: 6002, comm: 'late-root' }], reason: '' };
    } else if (asks >= 1 && second === 'unknown') {
      verdict = { v: 1, path: d, state: 'unknown', users: [], reason: 'second probe failed' };
    }
    process.stdout.write(JSON.stringify(verdict) + '\\n');
  }
});
`;
  fs.writeFileSync(file, src);
  return { command: `${process.execPath} ${JSON.stringify(file)}`, asksFile };
}

function reaskFixture(t, label, statSpec, opts = {}) {
  const fx = fixture(t, label, opts);
  const wt = addWorktree(fx, label, `feat/${label}`);
  const proc = fakeProc(fx.base, label, [
    { pid: 6002, stat: statSpec || { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' }, mountinfo: DEFAULT_SELF_MOUNTINFO },
  ]);
  return { fx, wt, proc };
}

test('residued12: the pre-delete re-check asks the root query again and the second verdict keeps', (t) => {
  for (const second of ['in_use', 'unknown', 'exit1', 'badjson']) {
    const { fx, wt, proc } = reaskFixture(t, `reask-${second}`, null);
    const { command } = writeReaskQuery(t, fx, second, null);
    const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
    assert.equal(res.removed, false, `${second}: ${JSON.stringify(res)}`);
    assert.ok(
      res.reasons.includes(second === 'in_use' ? 'in_use' : 'use_unknown'),
      `${second}: ${JSON.stringify(res)}`,
    );
    assert.equal(fs.existsSync(wt), true, `${second}: target survives`);
  }

  // Negative control: without clearing the cached verdict the re-check
  // never asks again, reuses the judgment's clear, and deletes — the
  // second-in_use case above must go red.
  const mutant = mutantSafeDelete(t, 'reask-no-clear',
    '  if (freshCtx.rootQueryBatchCache) freshCtx.rootQueryBatchCache.clear();',
    '  // mutant: the cached root-query verdict is never cleared');
  const { fx, wt, proc } = reaskFixture(t, 'reask-inuse-mut', null);
  const { command } = writeReaskQuery(t, fx, 'in_use', null);
  const resMut = mutant.deleteWorktree({
    path: wt, repo: fx.repo,
    ctx: mutant.createContext({ procRoot: proc, configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command }),
  });
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
});

test('residued12: both asks clear deletes and the query command ran exactly twice', (t) => {
  const { fx, wt, proc } = reaskFixture(t, 'reask-clear', null);
  const { command, asksFile } = writeReaskQuery(t, fx, 'clear', null);
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);
  assert.equal(Number(fs.readFileSync(asksFile, 'utf8')), 2, 'one ask per judgment round: judgment + pre-delete re-check');
});

test('residued12: a reused pid with a different or unreadable start time is a new process and keeps the target', (t) => {
  // Same pid, new incarnation: the first ask rewrites the pid's stat with
  // a different start time, so only the re-scan sees pid 6002 with
  // starttime 2000 while the first snapshot recorded 1000. Both verdicts
  // are clear and the target still keeps.
  const { fx, wt, proc } = reaskFixture(t, 'reask-reuse', { flags: 0, starttime: 1000 });
  const { command } = writeReaskQuery(t, fx, 'clear', {
    statFile: path.join(proc, '6002', 'stat'),
    statText: '6002 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 2000\n',
  });
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
  // The rewritten stat must land where the program reads it: the program's
  // own parser reads the re-scan start time as 2000, not one field off.
  const rescanned = SD.refreshProcSnapshot({ procRoot: proc });
  const reread = rescanned.processes.find((p) => p.pid === 6002);
  assert.equal(reread.startTime, 2000, JSON.stringify(reread));
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('use_unknown'), JSON.stringify(res));
  assert.deepEqual(res.blockers, [{ pid: 6002, uid: 0, category: 'root' }], JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);

  // Start time unreadable on the re-scan: a stat whose start-time field
  // cannot be parsed is a new process too.
  const { fx: fx2, wt: wt2, proc: proc2 } = reaskFixture(t, 'reask-reuse-corrupt', { flags: 0, starttime: 1000 });
  const { command: command2 } = writeReaskQuery(t, fx2, 'clear', {
    statFile: path.join(proc2, '6002', 'stat'),
    statText: '6002 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 not-a-number\n',
  });
  const res2 = SD.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: ctxWith(proc2, { rootQueryCommand: command2 }) });
  // Same field-count guard: the corrupt start time parses as unreadable.
  const rescanned2 = SD.refreshProcSnapshot({ procRoot: proc2 });
  const reread2 = rescanned2.processes.find((p) => p.pid === 6002);
  assert.equal(reread2.startTime, null, JSON.stringify(reread2));
  assert.equal(res2.removed, false, JSON.stringify(res2));
  assert.ok(res2.reasons.includes('use_unknown'), JSON.stringify(res2));
  assert.equal(fs.existsSync(wt2), true);

  // Reverse control: a comparison that treats an unreadable re-scan start
  // time as the SAME process must go red on the corrupt case above — the
  // reused pid would no longer keep the target.
  const mutant = mutantSafeDelete(t, 'reask-starttime-null-same',
    'if (firstStart != null && proc.startTime != null && firstStart === proc.startTime) continue;',
    'if (firstStart != null && (proc.startTime == null || firstStart === proc.startTime)) continue;');
  const { fx: fx3, wt: wt3, proc: proc3 } = reaskFixture(t, 'reask-reuse-corrupt-mut', { flags: 0, starttime: 1000 });
  const { command: command3 } = writeReaskQuery(t, fx3, 'clear', {
    statFile: path.join(proc3, '6002', 'stat'),
    statText: '6002 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 not-a-number\n',
  });
  const resMut = mutant.deleteWorktree({
    path: wt3, repo: fx3.repo,
    ctx: mutant.createContext({ procRoot: proc3, configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command3 }),
  });
  assert.equal(resMut.removed, true, JSON.stringify(resMut));
});

test('residued12: the per-directory result seam answers the re-check separately', (t) => {
  // Array seam: element 0 answers the judgment's ask, element 1 the
  // re-check's ask.
  const { fx, wt, proc } = reaskFixture(t, 'reask-seam', null);
  const seam = new Map([[fs.realpathSync(wt), [
    { state: 'clear' },
    { state: 'in_use', users: [{ pid: 6002, comm: 'late-root' }] },
  ]]]);
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryResults: seam }) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);

  // A plain-object seam keeps answering every ask unchanged.
  const { fx: fx2, wt: wt2, proc: proc2 } = reaskFixture(t, 'reask-seam-plain', null);
  const seam2 = new Map([[fs.realpathSync(wt2), { state: 'clear' }]]);
  const res2 = SD.deleteWorktree({ path: wt2, repo: fx2.repo, ctx: ctxWith(proc2, { rootQueryResults: seam2 }) });
  assert.equal(res2.removed, true, JSON.stringify(res2));
  assert.equal(fs.existsSync(wt2), false);
});

// ---- residued13-1224: after the second root query, the re-check looks at the
// worktree contents once more before the HEAD re-read ----

// A root-query command that answers clear on both asks; on the SECOND ask it
// writes files into the target — the window between the re-check's own
// cleanliness check (which runs before the query) and the removal. kinds:
// 'ignored' (matches the fixture's .gitignore), 'tracked' (rewrites tracked
// base.txt — invisible to git status in a collapsed worktree), 'untracked'
// (a plain new file).
function writeLateWriteQuery(t, label, kinds) {
  const dir = mkdirT(t, `latewrite-${label}`);
  const file = path.join(dir, `latewrite-${label}.js`);
  const asksFile = path.join(dir, 'asks');
  const src = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const asksFile = ${JSON.stringify(asksFile)};
const kinds = ${JSON.stringify(kinds)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  const asks = fs.existsSync(asksFile) ? Number(fs.readFileSync(asksFile, 'utf8')) : 0;
  fs.writeFileSync(asksFile, String(asks + 1));
  if (asks >= 1) {
    for (const d of dirs) {
      if (kinds.includes('ignored')) fs.writeFileSync(path.join(d, 'late-ignored.log'), 'written during the second ask\\n');
      if (kinds.includes('tracked')) fs.writeFileSync(path.join(d, 'base.txt'), 'rewritten during the second ask\\n');
      if (kinds.includes('untracked')) fs.writeFileSync(path.join(d, 'late-untracked.txt'), 'written during the second ask\\n');
    }
  }
  for (const d of dirs) {
    process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'clear', users: [], reason: '' }) + '\\n');
  }
});
`;
  fs.writeFileSync(file, src);
  return { command: `${process.execPath} ${JSON.stringify(file)}`, asksFile };
}

test('residued13: files written into the target during the second root query keep it', (t) => {
  const scenarios = [
    { kind: 'ignored', ignore: ['*.log'], file: 'late-ignored.log', content: 'written during the second ask\n', reason: 'dirty_ignored' },
    { kind: 'tracked', collapse: true, file: 'base.txt', content: 'rewritten during the second ask\n', reason: 'collapsed_stray' },
    { kind: 'untracked', file: 'late-untracked.txt', content: 'written during the second ask\n', reason: 'dirty' },
  ];
  for (const sc of scenarios) {
    const { fx, wt, proc } = reaskFixture(t, `latewrite-${sc.kind}`, null, { ignore: sc.ignore });
    if (sc.collapse) {
      const folded = WC.collapse(wt);
      assert.equal(folded.ok, true, JSON.stringify(folded));
    }
    const { command } = writeLateWriteQuery(t, sc.kind, [sc.kind]);
    const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc, { rootQueryCommand: command }) });
    assert.equal(res.removed, false, `${sc.kind}: ${JSON.stringify(res)}`);
    assert.ok(res.reasons.includes(sc.reason), `${sc.kind}: ${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(wt), true, `${sc.kind}: target survives`);
    assert.equal(fs.readFileSync(path.join(wt, sc.file), 'utf8'), sc.content, `${sc.kind}: content intact`);
  }

  // Negative control: without the post-query cleanliness check the ignored
  // and tracked cases lose their late files — the re-check's own check ran
  // before the query, and git's removal is blind to both. The untracked case
  // is omitted: git's removal itself refuses untracked files there.
  const mutant = mutantSafeDelete(t, 'latewrite-no-reclean',
    'const cleanAfterQuery = checkClean(wt, freshCtx);',
    'const cleanAfterQuery = { reasons: [] }; // mutant: no re-clean after the query');
  for (const sc of scenarios.filter((s) => s.kind !== 'untracked')) {
    const { fx, wt, proc } = reaskFixture(t, `latewrite-${sc.kind}-mut`, null, { ignore: sc.ignore });
    if (sc.collapse) assert.equal(WC.collapse(wt).ok, true);
    const { command } = writeLateWriteQuery(t, `${sc.kind}-mut`, [sc.kind]);
    const resMut = mutant.deleteWorktree({
      path: wt, repo: fx.repo,
      ctx: mutant.createContext({ procRoot: proc, configFile: path.join(SANDBOX, 'no-such-config.json'), rootQueryCommand: command }),
    });
    assert.equal(resMut.removed, true, `${sc.kind} mutant: ${JSON.stringify(resMut)}`);
  }
});

// ── residueb1-1224: tampered .git files ───────────────────────────────────

test('residueb1 tampered: .git file pointing at a non-directory never deletes', (t) => {
  const fx = fixture(t, 'tamper-file');
  const wt = addWorktree(fx, 'tamper-file', 'feat/tamper-file');
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(fx.base, 'not-a-dir'), 'x\n');
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(fx.base, 'not-a-dir')}\n`);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('tampered'), JSON.stringify(j));
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/tamper-file']), fx.baseSha);
});

test('residueb1 tampered: .git file whose admin gitdir points back elsewhere never deletes', (t) => {
  const fx = fixture(t, 'tamper-back');
  const wt = addWorktree(fx, 'tamper-back', 'feat/tamper-back');
  const other = addWorktree(fx, 'tamper-back-other', 'feat/tamper-back-other');
  const gitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  fs.writeFileSync(path.join(gitDir, 'gitdir'), `${path.join(other, '.git')}\n`);
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('tampered'), JSON.stringify(j));
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(fs.existsSync(wt), true);
});

test('residueb1 tampered: malformed .git file is not judged as a live worktree', (t) => {
  const fx = fixture(t, 'tamper-garbage');
  const wt = addWorktree(fx, 'tamper-garbage', 'feat/tamper-garbage');
  fs.writeFileSync(path.join(wt, '.git'), 'not a gitdir pointer at all\n');
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.equal(fs.existsSync(wt), true);
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(fs.existsSync(wt), true);
});

// ── residueb1-1224: pin detached / non-tip HEAD before removal ────────────

test('residueb1 pin: detached HEAD worktree is pinned under refs/archive before removal', (t) => {
  const fx = fixture(t, 'pin-detached');
  const wt = addWorktree(fx, 'pin-detached', 'feat/pin-detached', { detach: true });
  const head = git(wt, ['rev-parse', 'HEAD']);
  assert.equal(head, fx.baseSha);
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, true, JSON.stringify(j));
  assert.equal(j.branch, null);
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(del.removed, true, JSON.stringify(del));
  assert.equal(fs.existsSync(wt), false);
  const pins = git(fx.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
  assert.ok(pins.length >= 1, `expected an archive pin, got: ${pins.join('; ')}`);
  assert.ok(pins.some((line) => line.endsWith(` ${head}`)), JSON.stringify(pins));
  // The pin is create-only: deleting a second worktree at the same
  // pinned HEAD must not overwrite it.
  const wt2 = addWorktree(fx, 'pin-detached-2', 'feat/pin-detached-2', { detach: true });
  const del2 = SD.deleteWorktree({ path: wt2, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(del2.removed, true, JSON.stringify(del2));
  assert.equal(fs.existsSync(wt2), false);
});

test('residueb1 pin: a branch worktree whose HEAD is ahead of its tip is pinned', (t) => {
  const fx = fixture(t, 'pin-nontip');
  const wt = addWorktree(fx, 'pin-nontip', 'feat/pin-nontip');
  const head = commitFile(wt, 'pin.txt', 'pin\n', 'pin ahead');
  // Detach onto the new commit while the branch stays at base: the
  // worktree is clean, merged (HEAD is an ancestor of no trunk only
  // via its own branch, but the commit is reachable from develop once
  // pushed below), and HEAD is not any branch tip.
  git(wt, ['checkout', '-q', '--detach', head]);
  git(fx.repo, ['branch', '-f', 'feat/pin-nontip', fx.baseSha]);
  git(fx.repo, ['push', '-q', '--force', 'origin', 'feat/pin-nontip']);
  git(fx.repo, ['merge', '-q', '--ff-only', head, '-m', 'merge pin']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const ctx = ctxFor(emptyProc(fx.base));
  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, true, JSON.stringify(j));
  assert.equal(j.branch, null);
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(del.removed, true, JSON.stringify(del));
  const pins = git(fx.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
  assert.ok(pins.some((line) => line.endsWith(` ${head}`)), JSON.stringify(pins));
});

// ── residueb1b-1224: --list mode, pruneMissingWorktree, deleteOrphanDir ────

function sha256hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function findAdminDir(repo, wt) {
  const root = path.join(repo, '.git', 'worktrees');
  let names;
  try { names = fs.readdirSync(root); } catch { return null; }
  const target = path.resolve(path.join(wt, '.git'));
  for (const name of names) {
    const dir = path.join(root, name);
    let pointer;
    try { pointer = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim(); } catch { continue; }
    if (path.resolve(dir, pointer) === target) return dir;
  }
  return null;
}

function addMissingDir(fx, name) {
  const wt = addWorktree(fx, name, `feat/${name}`);
  const admin = findAdminDir(fx.repo, wt);
  assert.ok(admin, `admin dir for ${name}`);
  fs.rmSync(wt, { recursive: true, force: true });
  return { wt, admin };
}

function addOrphanDir(fx, name) {
  const wt = addWorktree(fx, name, `feat/${name}`);
  const admin = findAdminDir(fx.repo, wt);
  assert.ok(admin, `admin dir for ${name}`);
  // residuec1-1224 #2: the backup must be a real verified archive now —
  // deleteOrphanDir re-extracts it and compares it with the live directory.
  const packed = OB.backupDir(wt, fx.base);
  fs.rmSync(admin, { recursive: true, force: true });
  return { dir: wt, archive: packed.archive, backup: { archive: packed.archive, sha256: packed.sha256 } };
}

function runListCli(fx, list, { command = 'judge', yes = false, proc } = {}) {
  const file = path.join(fx.base, `list-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, typeof list === 'string' ? list : JSON.stringify(list));
  const args = [
    path.join(__dirname, 'safe-delete.js'),
    command, '--repo', fx.repo, '--list', file,
    '--test-proc-root', proc || emptyProc(fx.base),
  ];
  if (yes) args.push('--yes');
  args.push('--json');
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...ENV }, timeout: 30000 });
  const rows = r.stdout.trim() ? r.stdout.trim().split('\n').map((line) => JSON.parse(line)) : [];
  return { ...r, rows };
}

function flipAfterFirstArchiveRead(archive) {
  const orig = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === archive) {
      reads += 1;
      const buf = orig.call(fs, p);
      if (reads > 1) {
        const flipped = Buffer.from(buf);
        flipped[0] ^= 1;
        return flipped;
      }
      return buf;
    }
    return orig.call(fs, p, ...rest);
  };
  return { restore: () => { fs.readFileSync = orig; }, reads: () => reads };
}

function loadMutant(name, replacements) {
  const source = fs.readFileSync(path.join(__dirname, 'safe-delete.js'), 'utf8');
  let mutated = source;
  for (const [from, to] of replacements) {
    assert.ok(mutated.includes(from), `mutant ${name}: anchor not found`);
    mutated = mutated.replace(from, to);
  }
  const file = path.join(__dirname, `safe-delete.mutant-${name}.js`);
  fs.writeFileSync(file, mutated);
  let mod;
  try {
    delete require.cache[require.resolve(file)];
    mod = require(file);
  } finally {
    fs.rmSync(file, { force: true });
  }
  return mod;
}

test('residueb1b list: judge mode deletes nothing and reports every item', (t) => {
  const fx = fixture(t, 'list-judge');
  const good = addMissingDir(fx, 'lj-good');
  const blocked = addMissingDir(fx, 'lj-blocked');
  fs.writeFileSync(path.join(blocked.admin, 'locked'), 'locked\n');
  const orphan = addOrphanDir(fx, 'lj-orphan');
  const r = runListCli(fx, [
    { kind: 'missing-dir', path: good.wt },
    { kind: 'missing-dir', path: blocked.wt },
    { kind: 'orphan-dir', path: orphan.dir, backup: orphan.backup },
  ], { command: 'judge' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows.length, 3, r.stdout);
  assert.equal(r.rows[0].deletable, true, JSON.stringify(r.rows));
  assert.deepEqual(r.rows[0].reasons, []);
  assert.equal(r.rows[1].deletable, false, JSON.stringify(r.rows));
  assert.ok(r.rows[1].reasons.includes('in_use'), JSON.stringify(r.rows));
  assert.equal(r.rows[2].deletable, true, JSON.stringify(r.rows));
  for (const row of r.rows) {
    assert.equal(row.removed, false, JSON.stringify(row));
    assert.equal(row.judged_only, true, JSON.stringify(row));
  }
  assert.equal(fs.existsSync(good.admin), true);
  assert.equal(fs.existsSync(blocked.admin), true);
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residueb1b list: malformed manifests reject the whole batch with exit 2 and zero deletions', (t) => {
  const fx = fixture(t, 'list-bad');
  const good = addMissingDir(fx, 'lb-good');
  const cases = [
    '{"kind":"missing-dir"}',
    JSON.stringify([{ kind: 'wat', path: good.wt }]),
    JSON.stringify([{ kind: 'worktree' }]),
    JSON.stringify([{ kind: 'branch' }]),
    JSON.stringify([{ kind: 'orphan-dir', path: good.wt }]),
    JSON.stringify([
      { kind: 'missing-dir', path: good.wt },
      { kind: 'bogus', path: good.wt },
    ]),
  ];
  for (const raw of cases) {
    const r = runListCli(fx, raw, { command: 'delete', yes: true });
    assert.equal(r.status, 2, raw);
    assert.equal(r.stdout, '', raw);
    assert.equal(fs.existsSync(good.admin), true, raw);
  }
});

test('residueb3 list: a JSONL manifest (one object per line) judges like an array; a broken line rejects the batch', (t) => {
  const fx = fixture(t, 'list-jsonl');
  const orphan = addOrphanDir(fx, 'lj-jsonl-orphan');
  const raw = [
    JSON.stringify({ kind: 'orphan-dir', path: orphan.dir, backup: orphan.backup }),
    '',
    JSON.stringify({ kind: 'missing-dir', path: addMissingDir(fx, 'lj-jsonl-missing').wt }),
  ].join('\n');
  const r = runListCli(fx, raw, { command: 'judge' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows.length, 2, r.stdout);
  assert.equal(r.rows[0].deletable, true, JSON.stringify(r.rows));
  assert.equal(r.rows[0].kind, 'orphan-dir');
  assert.equal(r.rows[1].deletable, true, JSON.stringify(r.rows));
  assert.equal(fs.existsSync(orphan.dir), true, 'judge mode deletes nothing');

  const bad = runListCli(fx, `{"kind": "orphan-dir"\n{"broken"`, { command: 'judge' });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /list_parse_failed/);
});

test('residueb1b list: --yes deletes only judged-passing items and records reasons for the rest', (t) => {
  const fx = fixture(t, 'list-yes');
  const good = addMissingDir(fx, 'ly-good');
  const locked = addMissingDir(fx, 'ly-locked');
  fs.writeFileSync(path.join(locked.admin, 'locked'), 'locked\n');
  const orphanGood = addOrphanDir(fx, 'ly-orphan-good');
  const orphanBad = addOrphanDir(fx, 'ly-orphan-bad');
  const badBytes = Buffer.from(fs.readFileSync(orphanBad.archive));
  badBytes[0] ^= 1;
  fs.writeFileSync(orphanBad.archive, badBytes);
  const r = runListCli(fx, [
    { kind: 'missing-dir', path: good.wt },
    { kind: 'missing-dir', path: locked.wt },
    { kind: 'orphan-dir', path: orphanGood.dir, backup: orphanGood.backup },
    { kind: 'orphan-dir', path: orphanBad.dir, backup: orphanBad.backup },
  ], { command: 'delete', yes: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows.length, 4, r.stdout);
  assert.equal(r.rows[0].removed, true, JSON.stringify(r.rows));
  assert.equal(fs.existsSync(good.admin), false);
  assert.equal(r.rows[1].removed, false, JSON.stringify(r.rows));
  assert.ok(r.rows[1].reasons.includes('in_use'), JSON.stringify(r.rows));
  assert.equal(fs.existsSync(locked.admin), true);
  assert.equal(r.rows[2].removed, true, JSON.stringify(r.rows));
  assert.equal(fs.existsSync(orphanGood.dir), false);
  assert.equal(r.rows[3].removed, false, JSON.stringify(r.rows));
  assert.ok(r.rows[3].reasons.length > 0, JSON.stringify(r.rows));
  assert.equal(fs.existsSync(orphanBad.dir), true);
});

test('residueb1b pruneMissingWorktree: absent path whose registration points back is pruned', (t) => {
  const fx = fixture(t, 'prune-ok');
  const { wt, admin } = addMissingDir(fx, 'prune-ok');
  const judged = SD.judgeMissingDir({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, true, JSON.stringify(judged));
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(res.deletable, true, JSON.stringify(res));
  assert.deepEqual(res.reasons, []);
  assert.equal(fs.existsSync(admin), false);
  assert.ok(!git(fx.repo, ['worktree', 'list', '--porcelain']).includes(wt));
});

test('residueb1b pruneMissingWorktree: keeps registration while the path still exists', (t) => {
  const fx = fixture(t, 'prune-present');
  const wt = addWorktree(fx, 'prune-present', 'feat/prune-present');
  const admin = findAdminDir(fx.repo, wt);
  assert.ok(admin);
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('git_metadata_missing'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(admin), true);
});

test('residueb1b pruneMissingWorktree: keeps registration when the admin dir is locked', (t) => {
  const fx = fixture(t, 'prune-locked');
  const { wt, admin } = addMissingDir(fx, 'prune-locked');
  fs.writeFileSync(path.join(admin, 'locked'), 'locked\n');
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(admin), true);
});

test('residueb1b pruneMissingWorktree: keeps registration when the admin gitdir does not point back', (t) => {
  const fx = fixture(t, 'prune-elsewhere');
  const { wt, admin } = addMissingDir(fx, 'prune-elsewhere');
  const other = addWorktree(fx, 'prune-elsewhere-other', 'feat/prune-elsewhere-other');
  fs.writeFileSync(path.join(admin, 'gitdir'), `${path.join(other, '.git')}\n`);
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(admin), true);
  assert.equal(fs.existsSync(other), true);
});

test('residueb1b pruneMissingWorktree: keeps registration when a process uses the absent path', (t) => {
  const fx = fixture(t, 'prune-use');
  const { wt, admin } = addMissingDir(fx, 'prune-use');
  const proc = fakeProc(fx.base, 'prune-use', [{ pid: 9101, cwd: wt }]);
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(proc) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(admin), true);
});

test('residueb1b deleteOrphanDir: verified archive, own dir, dead gitdir deletes', (t) => {
  const fx = fixture(t, 'orphan-ok');
  const orphan = addOrphanDir(fx, 'orphan-ok');
  const judged = SD.judgeOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, true, JSON.stringify(judged));
  const res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(res.deletable, true, JSON.stringify(res));
  assert.deepEqual(res.reasons, []);
  assert.equal(fs.existsSync(orphan.dir), false);
});

test('residueb1b deleteOrphanDir: keeps dir when the archive hash mismatches', (t) => {
  const fx = fixture(t, 'orphan-badhash');
  const orphan = addOrphanDir(fx, 'orphan-badhash');
  const bytes = Buffer.from(fs.readFileSync(orphan.archive));
  bytes[0] ^= 1;
  fs.writeFileSync(orphan.archive, bytes);
  const res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('status_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residueb1b deleteOrphanDir: keeps dir when the archive is missing', (t) => {
  const fx = fixture(t, 'orphan-noarchive');
  const orphan = addOrphanDir(fx, 'orphan-noarchive');
  fs.rmSync(orphan.archive);
  const res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('status_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residueb1b deleteOrphanDir: keeps target when the path is a symlink', (t) => {
  const fx = fixture(t, 'orphan-symlink');
  const orphan = addOrphanDir(fx, 'orphan-symlink');
  const link = path.join(fx.base, 'orphan-link');
  fs.symlinkSync(orphan.dir, link);
  const res = SD.deleteOrphanDir({ path: link, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('git_metadata_missing'), JSON.stringify(res));
  assert.equal(fs.existsSync(link), true);
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residueb1b deleteOrphanDir: keeps dir when a process uses it', (t) => {
  const fx = fixture(t, 'orphan-use');
  const orphan = addOrphanDir(fx, 'orphan-use');
  const proc = fakeProc(fx.base, 'orphan-use', [{ pid: 9102, cwd: orphan.dir }]);
  const res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(proc) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('in_use'), JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residueb1b deleteOrphanDir: keeps dir while its gitdir still exists', (t) => {
  const fx = fixture(t, 'orphan-live');
  const wt = addWorktree(fx, 'orphan-live', 'feat/orphan-live');
  const admin = findAdminDir(fx.repo, wt);
  assert.ok(admin);
  const archive = path.join(fx.base, 'orphan-live.tar');
  const content = 'orphan-live backup bytes\n';
  fs.writeFileSync(archive, content);
  const res = SD.deleteOrphanDir({
    path: wt,
    backup: { archive, sha256: sha256hex(content) },
    ctx: ctxFor(emptyProc(fx.base)),
  });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('git_metadata_missing'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(admin), true);
});

test('residueb1b deleteOrphanDir: re-verifies the archive hash immediately before removal', (t) => {
  const fx = fixture(t, 'orphan-reverify');
  const orphan = addOrphanDir(fx, 'orphan-reverify');
  const patch = flipAfterFirstArchiveRead(orphan.archive);
  let res;
  try {
    res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    patch.restore();
  }
  assert.ok(patch.reads() >= 2, `expected a second archive read, got ${patch.reads()}`);
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('status_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residueb1b negative control: dropping the path-absence legs makes prune delete a present worktree', (t) => {
  const fx = fixture(t, 'nc-prune-absence');
  const wt = addWorktree(fx, 'nc-prune-absence', 'feat/nc-prune-absence');
  assert.equal(
    SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) }).removed,
    false,
  );
  assert.equal(fs.existsSync(wt), true);
  const mutant = loadMutant('prune-absence', [
    ['  if (!isAbsentPath(wt)) {\n    reasons.push(\'git_metadata_missing\');\n    return { ...result, reasons, deletable: false };\n  }', ''],
    ['  if (!isAbsentPath(wt)) {\n    return { ...result, reasons: [\'git_metadata_missing\'], deletable: false };\n  }', ''],
  ]);
  const res = mutant.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);
});

test('residueb1b negative control: dropping the pre-removal hash re-check lets a tampered archive through', (t) => {
  const fx = fixture(t, 'nc-orphan-reverify');
  const orphan = addOrphanDir(fx, 'nc-orphan-reverify');
  const patch = flipAfterFirstArchiveRead(orphan.archive);
  let res;
  try {
    res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    patch.restore();
  }
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true);
  const mutant = loadMutant('orphan-reverify', [
    // 舊: 移除再雜湊與第二次比對三行（residued2 時代）。
    // 新: residued6 #3 之後 matchAgain.listing 在最後重列比對仍被引用，
    // 且最終 sha 再查（backup_changed）也會讀到被翻動的封存——因此改為
    // 帶入當下目錄的全新 walk 當 matchAgain，並把兩處最終 sha 再查一併拿掉；
    // 拿掉的檢查不變：封存內容在移除前不再被驗證。
    ['  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) return fail([\'status_unknown\']);\n  const matchAgain = backupMatchesDir(archive, dir);\n  if (!matchAgain.ok) return fail([\'status_unknown\'], { error: `backup_mismatch:${matchAgain.why}` });',
     '  const matchAgain = { ok: true, listing: orphanBackup.walkTree(dir, new Set(orphanBackup.buildExclusions(dir).keys())) };'],
    ['  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) {\n    return fail([\'backup_changed\'], { error: \'backup_changed:sha256\' });\n  }', ''],
  ]);
  const patch2 = flipAfterFirstArchiveRead(orphan.archive);
  let res2;
  try {
    res2 = mutant.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    patch2.restore();
  }
  assert.equal(res2.removed, true, JSON.stringify(res2));
  assert.equal(fs.existsSync(orphan.dir), false);
});

test('residueb1b negative control: dropping the archive pin leaves a detached HEAD unpinned', (t) => {
  const fx = fixture(t, 'nc-pin-drop');
  const wt = addWorktree(fx, 'nc-pin-drop', 'feat/nc-pin-drop', { detach: true });
  const head = git(wt, ['rev-parse', 'HEAD']);
  const del = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(del.removed, true, JSON.stringify(del));
  const pinsBefore = git(fx.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
  assert.ok(pinsBefore.some((line) => line.endsWith(` ${head}`)), JSON.stringify(pinsBefore));
  const wt2 = addWorktree(fx, 'nc-pin-drop-2', 'feat/nc-pin-drop-2', { detach: true });
  const mutant = loadMutant('pin-drop', [
    ['const pin = pinDetachedHead(owner, wt, judgment0);', 'const pin = {};'],
  ]);
  const del2 = mutant.deleteWorktree({ path: wt2, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(del2.removed, true, JSON.stringify(del2));
  assert.equal(fs.existsSync(wt2), false);
  const pinsAfter = git(fx.repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']).split('\n').filter(Boolean);
  assert.deepEqual(pinsAfter, pinsBefore);
});

// ── residueb2b-1224: removeOwnScratch ─────────────────────────────────────

test('removeOwnScratch deletes a direct child of the system temp root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remove-own-scratch-'));
  fs.writeFileSync(path.join(dir, 'scratch.txt'), 'x\n');
  assert.equal(SD.removeOwnScratch(dir), true);
  assert.equal(fs.existsSync(dir), false);
});

test('removeOwnScratch keeps a directory outside the system temp root', () => {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'remove-own-scratch-outside-'));
  try {
    assert.equal(SD.removeOwnScratch(dir), false);
    assert.equal(fs.existsSync(dir), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('removeOwnScratch keeps a symlink whose target is inside the temp root', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'remove-own-scratch-target-'));
  const link = path.join(os.tmpdir(), `remove-own-scratch-link-${process.pid}`);
  try {
    fs.symlinkSync(target, link, 'dir');
    assert.equal(SD.removeOwnScratch(link), false);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), true);
  } finally {
    try { fs.unlinkSync(link); } catch { /* gone */ }
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('removeOwnScratch keeps a regular file in the temp root', () => {
  const file = path.join(os.tmpdir(), `remove-own-scratch-file-${process.pid}`);
  try {
    fs.writeFileSync(file, 'x\n');
    assert.equal(SD.removeOwnScratch(file), false);
    assert.equal(fs.existsSync(file), true);
  } finally { fs.rmSync(file, { force: true }); }
});

test('removeOwnScratch negative control: dropping the temp-root check deletes an outside directory', () => {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'remove-own-scratch-nc-'));
  try {
    assert.equal(SD.removeOwnScratch(dir), false);
    assert.equal(fs.existsSync(dir), true);
    const mutant = loadMutant('scratch-tmp-root', [
      ['  if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir())) return false;\n', ''],
    ]);
    assert.equal(mutant.removeOwnScratch(dir), true);
    assert.equal(fs.existsSync(dir), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── residuec1-1224: the five review gaps ─────────────────────────────────────

// Lines that run `git worktree remove` together with --force, in the command-string
// form (`worktree remove --force`) or the array form (`'worktree', 'remove', '--force'`).
// Comment lines (// or #) are skipped.
function flagsForcedWorktreeRemove(src) {
  return src.split('\n')
    .map((l, i) => [l, i + 1])
    .filter(([l]) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('#'))
    .filter(([l]) => (/worktree\s+remove|'worktree'\s*,\s*'remove'/.test(l)) && l.includes('--force'))
    .map(([, n]) => n);
}

test('residuec1 #1: an untracked file under build/ keeps the tree; a whole ignored top-level build/ may be deleted', (t) => {
  const fx = fixture(t, 'c1-untracked-build');
  const wt = addWorktree(fx, 'c1u', 'feat/c1u');
  fs.mkdirSync(path.join(wt, 'build'));
  fs.writeFileSync(path.join(wt, 'build', 'uncommitted.txt'), 'work in progress\n');
  const judged = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, false, JSON.stringify(judged));
  assert.ok(judged.reasons.includes('dirty'), JSON.stringify(judged));
  const r = runListCli(fx, [{ kind: 'worktree', path: wt }], { command: 'delete', yes: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows[0].removed, false, JSON.stringify(r.rows));
  assert.equal(fs.readFileSync(path.join(wt, 'build', 'uncommitted.txt'), 'utf8'), 'work in progress\n');

  const fx2 = fixture(t, 'c1-ignored-build', { ignore: ['build/'] });
  const wt2 = addWorktree(fx2, 'c1b', 'feat/c1b');
  fs.mkdirSync(path.join(wt2, 'build'));
  fs.writeFileSync(path.join(wt2, 'build', 'artifact.o'), 'x\n');
  const judged2 = SD.judgeWorktree({ path: wt2, repo: fx2.repo, ctx: ctxFor(emptyProc(fx2.base)) });
  assert.equal(judged2.deletable, true, JSON.stringify(judged2));
  const r2 = runListCli(fx2, [{ kind: 'worktree', path: wt2 }], { command: 'delete', yes: true });
  assert.equal(r2.rows[0].removed, true, JSON.stringify(r2.rows));
  assert.equal(fs.existsSync(wt2), false);
});

test('residuec1 #1: a deep ignored secret.env and an ignored .env keep the tree', (t) => {
  const fx = fixture(t, 'c1-deep-env', { ignore: ['*.env'] });
  const wt = addWorktree(fx, 'c1env', 'feat/c1env');
  fs.mkdirSync(path.join(wt, 'pkg', 'build'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'pkg', 'build', 'secret.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(wt, 'deploy.env'), 'TOKEN=1\n');
  const judged = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, false, JSON.stringify(judged));
  assert.ok(judged.reasons.includes('dirty_ignored'), JSON.stringify(judged));
  const r = runListCli(fx, [{ kind: 'worktree', path: wt }], { command: 'delete', yes: true });
  assert.equal(r.rows[0].removed, false, JSON.stringify(r.rows));
  assert.equal(fs.readFileSync(path.join(wt, 'pkg', 'build', 'secret.env'), 'utf8'), 'SECRET=1\n');
  assert.equal(fs.readFileSync(path.join(wt, 'deploy.env'), 'utf8'), 'TOKEN=1\n');
});

test('residuec1 #1 negative control: deep junk matching on untracked entries deletes the build/ file', (t) => {
  const fx = fixture(t, 'c1-nc-untracked');
  const wt = addWorktree(fx, 'c1nc', 'feat/c1nc');
  fs.mkdirSync(path.join(wt, 'build'));
  fs.writeFileSync(path.join(wt, 'build', 'uncommitted.txt'), 'work in progress\n');
  const mutant = loadMutant('c1-deep-junk', [[
    "  if (xy === '!!' && p.endsWith('/')",
    "  if (xy === '??') return clean.split('/').some((seg) => AUTO_CLEAN_IGNORED_DIRS.has(seg));\n  if (xy === '!!' && p.endsWith('/')",
  ]]);
  const judged = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, true, JSON.stringify(judged));
});

test('residuec1 #2: files added to the orphan after the backup keep it (delete --list --yes really runs)', (t) => {
  const fx = fixture(t, 'c2-added');
  const orphan = addOrphanDir(fx, 'c2-added');
  fs.writeFileSync(path.join(orphan.dir, 'added-after-backup.txt'), 'new work\n');
  const judged = SD.judgeOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, false, JSON.stringify(judged));
  const r = runListCli(fx, [{ kind: 'orphan-dir', path: orphan.dir, backup: orphan.backup }], { command: 'delete', yes: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows[0].removed, false, JSON.stringify(r.rows));
  assert.equal(fs.readFileSync(path.join(orphan.dir, 'added-after-backup.txt'), 'utf8'), 'new work\n');
  assert.equal(fs.existsSync(orphan.dir), true);
});

test('residuec1 #2: a plain-text file as the backup is refused; a backup inside the target is refused', (t) => {
  const fx = fixture(t, 'c2-text');
  const orphan = addOrphanDir(fx, 'c2-text');
  const textBackup = path.join(fx.base, 'not-a-backup.tar');
  fs.writeFileSync(textBackup, 'plain text, not a tar.gz\n');
  const textEntry = { archive: textBackup, sha256: sha256hex('plain text, not a tar.gz\n') };
  const judged = SD.judgeOrphanDir({ path: orphan.dir, backup: textEntry, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, false, JSON.stringify(judged));
  const r = runListCli(fx, [
    { kind: 'orphan-dir', path: orphan.dir, backup: textEntry },
    { kind: 'orphan-dir', path: orphan.dir, backup: { archive: path.join(orphan.dir, 'self.tar'), sha256: orphan.backup.sha256 } },
  ], { command: 'delete', yes: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows[0].removed, false, JSON.stringify(r.rows));
  assert.equal(r.rows[1].removed, false, JSON.stringify(r.rows));
  assert.equal(fs.existsSync(orphan.dir), true, 'the target must survive both refusals');
  assert.equal(fs.existsSync(textBackup), true);
});

test('residuec1 #2: a temporarily unreadable parent repo keeps a live registered worktree', (t) => {
  const fx = fixture(t, 'c2-eacces');
  const wt = addWorktree(fx, 'c2e', 'feat/c2e');
  commitFile(wt, 'precious.txt', 'unmerged work\n', 'precious');
  const sha = git(wt, ['rev-parse', 'HEAD']);
  const packed = OB.backupDir(wt, fx.base);
  const backup = { archive: packed.archive, sha256: packed.sha256 };
  const gitDir = path.join(fx.repo, '.git');
  fs.chmodSync(gitDir, 0o000);
  try {
    const judged = SD.judgeOrphanDir({ path: wt, backup, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(judged.deletable, false, JSON.stringify(judged));
    const res = SD.deleteOrphanDir({ path: wt, backup, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(res.removed, false, JSON.stringify(res));
    assert.equal(fs.existsSync(path.join(wt, 'precious.txt')), true);
    assert.equal(fs.existsSync(wt), true, 'the live worktree must survive');
  } finally {
    fs.chmodSync(gitDir, 0o755);
  }
  assert.equal(git(fx.repo, ['rev-parse', '--verify', `${sha}^{commit}`]), sha, 'commit still reachable');
});

test('residuec1 #2 negative control: without the backup comparison a changed orphan is deleted', (t) => {
  const fx = fixture(t, 'c2-nc');
  const orphan = addOrphanDir(fx, 'c2-nc');
  fs.writeFileSync(path.join(orphan.dir, 'added-after-backup.txt'), 'new work\n');
  const mutant = loadMutant('c2-no-backup-match', [
    // 舊: 兩處 backupMatchesDir 改成永遠 ok（residued6 之前足夠）。
    // 新: residued6 #3 的最後重列會拿 matchAgain.listing 與新 walk 比對，
    // matchAgain 必須帶入當下目錄的全新 walk，重列比對才不會误擋；
    // 該重列是 dir 對 dir 的自比，偵測不到「與備份的差異」，因此
    // 拿掉備份比對後新增檔仍會被刪——負對照語意不變。
    ['  const match = backupMatchesDir(archive, dir);\n  if (!match.ok) return fail([\'status_unknown\'], { error: `backup_mismatch:${match.why}` });',
     '  const match = { ok: true, why: \'\' };'],
    ['  const matchAgain = backupMatchesDir(archive, dir);',
     '  const matchAgain = { ok: true, why: \'\', listing: orphanBackup.walkTree(dir, new Set(orphanBackup.buildExclusions(dir).keys())) };'],
  ]);
  const res = mutant.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(path.join(orphan.dir, 'added-after-backup.txt')), false);
});

test('residuec1 #3: a dirty directory that reappears after the checks is kept, never forced', (t) => {
  const fx = fixture(t, 'c3-reappear');
  const wt = addWorktree(fx, 'c3r', 'feat/c3r');
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'precious\n');
  const admin = findAdminDir(fx.repo, wt);
  const orig = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) {
    if (String(p) === wt) {
      const e = new Error('fake gone');
      e.code = 'ENOENT';
      throw e;
    }
    return orig.call(fs, p, ...rest);
  };
  try {
    const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
    assert.equal(res.removed, false, JSON.stringify(res));
  } finally {
    fs.lstatSync = orig;
  }
  assert.equal(fs.readFileSync(path.join(wt, 'uncommitted.txt'), 'utf8'), 'precious\n');
  assert.equal(fs.existsSync(admin), true, 'the registration must remain');
});

test('residuec1 #3 negative control: with --force the reappeared dirty directory is deleted', (t) => {
  const fx = fixture(t, 'c3-nc-force');
  const wt = addWorktree(fx, 'c3f', 'feat/c3f');
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'precious\n');
  const orig = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) {
    if (String(p) === wt) {
      const e = new Error('fake gone');
      e.code = 'ENOENT';
      throw e;
    }
    return orig.call(fs, p, ...rest);
  };
  let res;
  try {
    const mutant = loadMutant('c3-force', [[
      "const r = git(repo, ['worktree', 'remove', wt]);",
      "const r = git(repo, ['worktree', 'remove', '--force', wt]);",
    ]]);
    res = mutant.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.lstatSync = orig;
  }
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);
});

test('residuec1 #3 static: no worktree remove carries --force anywhere (string and array forms)', () => {
  // Negative controls first: the checker must catch both shapes before the repo scan stays green.
  assert.equal(flagsForcedWorktreeRemove("git(repo, ['worktree', 'remove', '--force', wt])").length, 1);
  assert.equal(flagsForcedWorktreeRemove('git x "worktree remove --force"').length, 1);
  assert.equal(flagsForcedWorktreeRemove("git(repo, ['worktree', 'remove', wt])").length, 0);
  const root = path.join(__dirname, '..', '..');
  const out = spawnSync('git', ['-C', root, 'ls-files', '*.js', '*.sh'], { encoding: 'utf8' });
  // Scope: the residue-deletion family this tool owns — its sources and the
  // generated codex mirrors (sync-all.sh copies the clean sources over them).
  // Other scripts (dispatch-hetero.sh, evals fixture packs, test drivers) keep
  // their own reviewed force usages and are outside this lane's whitelist.
  const family = (file) => /^(scripts\/lib\/safe-delete\.js|scripts\/repo-residue-sweep\.js|scripts\/lib\/orphan-backup\.js|platforms\/codex\/plugin\/scripts\/lib\/safe-delete\.js|platforms\/codex\/plugin\/scripts\/repo-residue-sweep\.js)$/.test(file);
  const offenders = [];
  for (const file of out.stdout.split('\n').filter(f => family(f))) {
    let src;
    try { src = fs.readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    for (const line of flagsForcedWorktreeRemove(src)) offenders.push(`${file}:${line}`);
  }
  assert.deepEqual(offenders, []);
});

test('residuec1 #4a: a missing dir under a private 700 ancestor is judged on the nearest existing layer', (t) => {
  const fx = fixture(t, 'c4-priv');
  const wt = addWorktree(fx, 'c4p', 'feat/c4p');
  const admin = findAdminDir(fx.repo, wt);
  fs.rmSync(wt, { recursive: true, force: true });
  fs.chmodSync(fx.base, 0o700);
  const selfMi = `73 48 9:127 / /${fx.base.split('/')[1]} rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n`;
  const proc = fakeProc(fx.base, 'c4-priv', [
    { pid: 6001, stat: { flags: 0 }, status: { real: OTHER_UID, eff: OTHER_UID }, errs: { cwd: 'EACCES' }, mountinfo: selfMi },
  ], { selfMountinfo: selfMi });
  const judged = SD.judgeMissingDir({ repo: fx.repo, path: wt, ctx: ctxFor(proc) });
  assert.equal(judged.deletable, true, JSON.stringify(judged));
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(proc) });
  assert.equal(res.removed, true, JSON.stringify(res));
});

test('residuec1 #4a negative control: judging only the literal (gone) path keeps the registration forever', (t) => {
  const fx = fixture(t, 'c4-priv-nc');
  const wt = addWorktree(fx, 'c4pn', 'feat/c4pn');
  fs.rmSync(wt, { recursive: true, force: true });
  fs.chmodSync(fx.base, 0o700);
  const selfMi = `73 48 9:127 / /${fx.base.split('/')[1]} rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n`;
  const proc = fakeProc(fx.base, 'c4-priv-nc', [
    { pid: 6002, stat: { flags: 0 }, status: { real: OTHER_UID, eff: OTHER_UID }, errs: { cwd: 'EACCES' }, mountinfo: selfMi },
  ], { selfMountinfo: selfMi });
  const mutant = loadMutant('c4-no-nearest', [[
    '  const start = nearestExistingLayer(path.resolve(dir));',
    '  const start = path.resolve(dir);',
  ]]);
  const judgedMutant = mutant.judgeMissingDir({ repo: fx.repo, path: wt, ctx: ctxFor(proc) });
  assert.equal(judgedMutant.deletable, false, JSON.stringify(judgedMutant));
});

test('residuec1 #4b: a detached unmerged registration is kept and its commit stays reachable', (t) => {
  const fx = fixture(t, 'c4-detached');
  const wt = addWorktree(fx, 'c4d', '', { detach: true });
  commitFile(wt, 'only.txt', 'precious\n', 'only here');
  const sha = git(wt, ['rev-parse', 'HEAD']);
  const admin = findAdminDir(fx.repo, wt);
  fs.rmSync(wt, { recursive: true, force: true });
  const judged = SD.judgeMissingDir({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, false, JSON.stringify(judged));
  assert.ok(judged.reasons.includes('not_merged'), JSON.stringify(judged));
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(admin), true, 'the registration must remain');
  assert.equal(git(fx.repo, ['rev-parse', '--verify', `${sha}^{commit}`]), sha, 'commit still reachable');
});

test('residuec1 #4b negative control: without the remote-ancestor leg the detached registration is pruned', (t) => {
  const fx = fixture(t, 'c4-detached-nc');
  const wt = addWorktree(fx, 'c4dn', '', { detach: true });
  commitFile(wt, 'only.txt', 'precious\n', 'only here');
  const sha = git(wt, ['rev-parse', 'HEAD']);
  const admin = findAdminDir(fx.repo, wt);
  fs.rmSync(wt, { recursive: true, force: true });
  const mutant = loadMutant('c4-no-merge-leg', [
    // The push line occurs twice (judge + prune); the first replacement
    // consumes the judge occurrence, the second the prune occurrence.
    // residued7-1224 #1: the prune call now passes the snapshotted tip.
    ['  reasons.push(...missingDirMergeReasons(repo, admin.dir, c));', ''],
    ['  reasons.push(...missingDirMergeReasons(repo, admin.dir, c, regTip));', ''],
  ]);
  const judged = mutant.judgeMissingDir({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(judged.deletable, true, JSON.stringify(judged));
  const res = mutant.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(admin), false);
  assert.equal(git(fx.repo, ['rev-parse', '--verify', `${sha}^{commit}`]), sha, 'the commit survives only by luck');
});

test('residuec1 #5: a --list manifest carrying the superseded expect fields is rejected; an unmerged worktree is never deleted', (t) => {
  const fx = fixture(t, 'c5-list');
  const wt = addWorktree(fx, 'c5l', 'feat/c5l');
  commitFile(wt, 'unmerged.txt', 'work\n', 'unmerged c5');
  const head = git(wt, ['rev-parse', 'HEAD']);
  const rejected = runListCli(fx, [{
    kind: 'worktree', path: wt,
    expect: { supersededPin: { ref: 'refs/archive/2026-12-24/x' }, supersededLandedIn: fx.baseSha },
  }], { command: 'delete', yes: true });
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.equal(fs.existsSync(wt), true);
  const r = runListCli(fx, [{ kind: 'worktree', path: wt, expect: { head: head } }], { command: 'delete', yes: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows[0].removed, false, JSON.stringify(r.rows));
  assert.ok(r.rows[0].reasons.includes('not_merged'), JSON.stringify(r.rows));
  assert.equal(fs.readFileSync(path.join(wt, 'unmerged.txt'), 'utf8'), 'work\n');
});

test('residuec1 #5 negative control: the old supersededPin expect no longer deletes an unmerged worktree', (t) => {
  const fx = fixture(t, 'c5-superseded');
  const base = git(fx.repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(fx, 'c5s', 'lane/old');
  commitFile(wt, 'old.txt', 'old work\n', 'old c5');
  const oldSha = git(wt, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'),
    `created_at=${Math.floor(Date.now() / 1000)}\nbranch=lane/old\nbase_sha=${base}\nrun_id=c5\nroot_run_id=c5\nloop_id=c5\nschema=2\nsuperseded_by=lane/new\n`);
  git(fx.repo, ['checkout', '-q', '-b', 'lane/new']);
  commitFile(fx.repo, 'new.txt', 'new work\n', 'new c5');
  git(fx.repo, ['checkout', '-q', 'develop']);
  git(fx.repo, ['merge', '-q', '--no-ff', 'lane/new', '-m', 'merge c5']);
  const landed = git(fx.repo, ['rev-parse', 'develop']);
  const pin = `refs/archive/${new Date().toISOString().slice(0, 10)}/lane/old`;
  git(fx.repo, ['update-ref', pin, oldSha]);
  // The exception is gone: even with the exact expect shape the old code
  // needed, the unmerged worktree is judged not_merged and kept.
  const del = SD.deleteWorktree({
    path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)),
    expect: { supersededPin: { ref: pin }, supersededLandedIn: landed },
  });
  assert.equal(del.removed, false, JSON.stringify(del));
  assert.equal(fs.readFileSync(path.join(wt, 'old.txt'), 'utf8'), 'old work\n');
  assert.equal(git(fx.repo, ['rev-parse', '--verify', `${oldSha}^{commit}`]), oldSha, 'commit still reachable');
});

// ── residued2-1224 B: a TRACKED change inside a declared build dir is dirt ────────────────────────

test('residued2 B: a tracked file changed inside a declared build dir is dirty (modified, staged, deleted)', (t) => {
  // sdgap3t: only out/cache/ is ignored — out/new.log written below stays a
  // REAL untracked file (`??`), dirt under the sdgap1 ignored-only rule.
  const fx = fixture(t, 'residued2-tracked', { ignore: ['out/cache/'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'), { recursive: true });
  fs.mkdirSync(path.join(fx.repo, 'out'), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["out"]}\n');
  fs.writeFileSync(path.join(fx.repo, 'out', 'keep.txt'), 'tracked build input\n');
  git(fx.repo, ['add', '-f', '.autopilot/build-artifacts.json', 'out/keep.txt']);
  git(fx.repo, ['commit', '-qm', 'declare out with a tracked file']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const wt = addWorktree(fx, 'residued2-b', 'feat/residued2-b');
  const judge = () => SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  const keep = path.join(wt, 'out', 'keep.txt');

  // sdgap1-1225 #2: an UNTRACKED file inside the declared dir is dirt now — the tree keeps
  fs.writeFileSync(path.join(wt, 'out', 'new.log'), 'untracked output\n');
  let juntracked = judge();
  assert.equal(juntracked.deletable, false, JSON.stringify(juntracked));
  assert.ok(juntracked.reasons.includes('dirty'), JSON.stringify(juntracked));
  fs.rmSync(path.join(wt, 'out', 'new.log'));

  // modified (unstaged)
  fs.writeFileSync(keep, 'modified tracked input\n');
  let j = judge();
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
  fs.writeFileSync(keep, 'tracked build input\n');

  // staged
  fs.writeFileSync(keep, 'staged change\n');
  git(wt, ['add', '-f', 'out/keep.txt']);
  j = judge();
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
  git(wt, ['reset', '-q', 'out/keep.txt']);
  fs.writeFileSync(keep, 'tracked build input\n');

  // deleted
  fs.rmSync(keep);
  j = judge();
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
  git(fx.repo, ['worktree', 'remove', '--force', wt]);

  // negative control: dropping the ignored-only guard alone no longer frees
  // the tree — with no declared-artifact patterns left, there is nothing for
  // the guard removal to whitewash the tracked modification with.
  const mutant = mutantSafeDelete(t, 'residued2-no-xy-guard',
    "if (xy !== '!!') return false;",
    '');
  const wt2 = addWorktree(fx, 'residued2-b2', 'feat/residued2-b2');
  fs.writeFileSync(path.join(wt2, 'out', 'keep.txt'), 'modified tracked input\n');
  const jm = mutant.judgeWorktree({ path: wt2, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, false,
    `without declared patterns the guard removal still keeps the tree: ${JSON.stringify(jm)}`);
});

// ── sdgap1-1225: a declared disposable dir excuses only IGNORED (`!!`) content ───────────────────

test('sdgap1: an untracked file in a declared disposable dir keeps the worktree (dirty)', (t) => {
  const fx = fixture(t, 'sdgap1-untracked', { ignore: ['*.log'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'), { recursive: true });
  fs.mkdirSync(path.join(fx.repo, 'out'), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["out"]}\n');
  fs.writeFileSync(path.join(fx.repo, 'out', 'keep.txt'), 'tracked input\n');
  git(fx.repo, ['add', '-f', '.autopilot/build-artifacts.json', 'out/keep.txt']);
  git(fx.repo, ['commit', '-qm', 'declare out']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const judge = (wt) => SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  const wt = addWorktree(fx, 'sdgap1-a', 'feat/sdgap1-a');
  // notes.txt matches no ignore pattern, so git reports `??` — dirt under the
  // sdgap1 rule even though the tree declares out/ disposable.
  fs.writeFileSync(path.join(wt, 'out', 'notes.txt'), 'work in progress\n');
  const j = judge(wt);
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
  git(fx.repo, ['worktree', 'remove', '--force', wt]);

  // negative control: dropping the ignored-only guard alone no longer frees
  // the untracked file — the declaration that used to exempt it is gone, so
  // there is no pattern left for the guard removal to whitewash it with.
  const mutant = mutantSafeDelete(t, 'sdgap1-no-xy-guard',
    "if (xy !== '!!') return false;",
    '');
  const wt2 = addWorktree(fx, 'sdgap1-a2', 'feat/sdgap1-a2');
  fs.writeFileSync(path.join(wt2, 'out', 'notes.txt'), 'work in progress\n');
  const jm = mutant.judgeWorktree({ path: wt2, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, false,
    `without declared patterns the guard removal still keeps the tree: ${JSON.stringify(jm)}`);
  git(fx.repo, ['worktree', 'remove', '--force', wt2]);
});

test('sdgap1: a declared disposable dir holding only ignored files is dirty and kept', (t) => {
  const fx = fixture(t, 'sdgap1-ignored', { ignore: ['*.log'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'), { recursive: true });
  fs.mkdirSync(path.join(fx.repo, 'out'), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["out"]}\n');
  fs.writeFileSync(path.join(fx.repo, 'out', 'keep.txt'), 'tracked input\n');
  git(fx.repo, ['add', '-f', '.autopilot/build-artifacts.json', 'out/keep.txt']);
  git(fx.repo, ['commit', '-qm', 'declare out']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const judge = (wt) => SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  // build.log matches the ignore pattern, so git reports `!!` — but the
  // declaration no longer exempts it: ignored content of a declared dir is
  // dirt and the tree is kept.
  const wt = addWorktree(fx, 'sdgap1-b', 'feat/sdgap1-b');
  fs.writeFileSync(path.join(wt, 'out', 'build.log'), 'ignored build output\n');
  const j = judge(wt);
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));
  assert.equal(fs.existsSync(path.join(wt, 'out', 'build.log')), true);
  git(fx.repo, ['worktree', 'remove', '--force', wt]);

  // dropping the ignored-only guard changes nothing either: no declared
  // patterns remain to exempt the file.
  const mutant = mutantSafeDelete(t, 'sdgap1-b-no-xy-guard',
    "if (xy !== '!!') return false;",
    '');
  const wt2 = addWorktree(fx, 'sdgap1-b2', 'feat/sdgap1-b2');
  fs.writeFileSync(path.join(wt2, 'out', 'build.log'), 'ignored build output\n');
  const jm = mutant.judgeWorktree({ path: wt2, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, false, JSON.stringify(jm));
  git(fx.repo, ['worktree', 'remove', '--force', wt2]);
});

// ── safejunk: .scratch/ and .local/state/ are dirt, not disposable ──────────

test('safejunk: only ignored files under .scratch/ and .local/state/ keep the worktree', (t) => {
  const fx = fixture(t, 'safejunk-scratch-state', { ignore: ['.scratch/', '.local/state/'] });
  const wt = addWorktree(fx, 'safejunk-ss', 'feat/safejunk-ss');
  const ctx = ctxFor(emptyProc(fx.base));

  fs.mkdirSync(path.join(wt, '.scratch'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.scratch', 'note.txt'), 'scratch note\n');
  let j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(path.join(wt, '.scratch', 'note.txt')), true);
  fs.rmSync(path.join(wt, '.scratch'), { recursive: true, force: true });

  fs.mkdirSync(path.join(wt, '.local', 'state'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.local', 'state', 'x.json'), '{}\n');
  j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));
  const res2 = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(res2.removed, false, JSON.stringify(res2));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(path.join(wt, '.local', 'state', 'x.json')), true);
});

test('safejunk: a worktree-declared out/ with only ignored files is dirty; target/ stays clean', (t) => {
  const fx = fixture(t, 'safejunk-declared-out', { ignore: ['out/', 'target/'] });
  fs.mkdirSync(path.join(fx.repo, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(fx.repo, '.autopilot', 'build-artifacts.json'), '{"paths":["out"]}\n');
  git(fx.repo, ['add', '.autopilot/build-artifacts.json']);
  git(fx.repo, ['commit', '-qm', 'declare out']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const wt = addWorktree(fx, 'safejunk-decl', 'feat/safejunk-decl', { from: 'develop' });
  const ctx = ctxFor(emptyProc(fx.base));

  fs.mkdirSync(path.join(wt, 'out'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'out', 'artifact.bin'), 'ignored artifact\n');
  let j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty_ignored'), JSON.stringify(j));
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(path.join(wt, 'out', 'artifact.bin')), true);
  fs.rmSync(path.join(wt, 'out'), { recursive: true, force: true });

  // control: an entirely ignored top-level target/ is still disposable.
  fs.mkdirSync(path.join(wt, 'target'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'target', 'build.o'), 'build output\n');
  j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(j.deletable, true, JSON.stringify(j));
});

// ── residued2-1224 C: the junk-exclude file only honors what dispatch-hetero.sh itself writes ────

test('residued2 C: a private junk-exclude entry is not disposable build output; the dispatcher names are', (t) => {
  const fx = fixture(t, 'residued2-junk', { ignore: [] });
  const wt = addWorktree(fx, 'residued2-c', 'feat/residued2-c');
  const wtGitDir = git(wt, ['rev-parse', '--absolute-git-dir']);
  // exactly what dispatch-hetero.sh's _wt_junk_excludes_file writes: the fixed names, then the
  // user's global ignore file appended verbatim (here: the repo ignore carries private/)
  fs.writeFileSync(path.join(wtGitDir, 'autopilot-build-junk-exclude'),
    ['target/', '.target-local/', '.scratch/', 'node_modules/', '.local/state/', 'private/'].join('\n') + '\n');
  fs.mkdirSync(path.join(wt, 'private'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'private', 'note.txt'), 'my own private dir\n');
  fs.mkdirSync(path.join(wt, 'target'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'target', 'obj.o'), 'build output\n');

  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), `the private dir is dirt: ${JSON.stringify(j)}`);
  assert.ok(!j.reasons.includes('dirty_ignored'), JSON.stringify(j));

  // sdgap1-1225 #2: untracked content inside the declared junk dir is dirt now —
  // only IGNORED content keeps its exemption, so the tree keeps here.
  fs.rmSync(path.join(wt, 'private'), { recursive: true, force: true });
  const j2 = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j2.deletable, false, JSON.stringify(j2));
  assert.ok(j2.reasons.includes('dirty'), JSON.stringify(j2));

  // negative control: without the name restriction any /-ended line is honored, and
  // without the ignored-only guard even untracked content reads exempt — red
  const mutant = mutantSafeDeleteMutations(t, 'residued2-no-name-filter', [
    ['if (!DISPATCH_JUNK_DIR_SET.has(line)) continue;', ''],
    ["if (xy !== '!!') return false;", ''],
  ]);
  fs.mkdirSync(path.join(wt, 'private'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'private', 'note.txt'), 'my own private dir\n');
  const jm = mutant.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(jm.deletable, true,
    `without the guards the private dir reads disposable again — the fixed assertions above go red: ${JSON.stringify(jm)}`);
});

test('residued2 C: DISPATCH_JUNK_DIRS is the dispatcher names minus .scratch/ and .local/state/', () => {
  const rail = fs.readFileSync(path.join(__dirname, '..', 'dispatch-hetero.sh'), 'utf8');
  const fnAt = rail.indexOf('_wt_junk_excludes_file()');
  assert.ok(fnAt > 0, 'dispatch-hetero.sh still has _wt_junk_excludes_file');
  const body = rail.slice(fnAt, fnAt + 2000);
  const line = body.split('\n').find((l) => l.trim().startsWith('for pattern in '));
  assert.ok(line, 'the fixed-name for-pattern list line is there');
  const quoted = line.match(/'([^']+)'/g).map((s) => s.slice(1, -1)).filter((s) => s.endsWith('/'));
  // dispatch-hetero.sh still writes .scratch/ and .local/state/ into the
  // junk-exclude file, but safe-delete no longer honors those two (59f1976e80):
  // anything under them counts as dirt. 74c2a6e636 moved the names from a single
  // printf line into `for pattern in ...` and added .tmp/, __pycache__/ and
  // .pytest_cache/; those three ARE honored junk, so the shipped constant is
  // the dispatcher's names with exactly the first two dropped.
  const honored = quoted.filter((name) => name !== '.scratch/' && name !== '.local/state/');
  assert.deepEqual([...SD.DISPATCH_JUNK_DIRS].sort(), honored.sort(),
    'the constant is the dispatcher names minus .scratch/ and .local/state/');
});

// ── residued2-1224 D: the delete names what the backup excluded, before removing the tree ┒───────

test('residued2 D: deleteOrphanDir prints the backup-excluded rows to stderr and reports them', (t) => {
  const fx = fixture(t, 'residued2-orphan');
  const wt = addWorktree(fx, 'residued2-d', 'feat/residued2-d');
  fs.mkdirSync(path.join(wt, 'build'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'build', 'release.js'), 'console.log(1)\n'.repeat(1));
  const admin = findAdminDir(fx.repo, wt);
  assert.ok(admin, 'admin dir for the orphan');
  const packed = OB.backupDir(wt, fx.base);
  fs.rmSync(admin, { recursive: true, force: true });
  const excluded = packed.excluded.find((e) => e.path === 'build');
  assert.ok(excluded && excluded.files === 1, JSON.stringify(packed.excluded));

  const errChunks = [];
  const origErr = process.stderr.write;
  process.stderr.write = (chunk) => { errChunks.push(String(chunk)); return true; };
  let res;
  try {
    res = SD.deleteOrphanDir({ path: wt, backup: { archive: packed.archive, sha256: packed.sha256, excluded: packed.excluded }, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    process.stderr.write = origErr;
  }
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.deepEqual(res.excluded, packed.excluded, 'the result carries the excluded rows');
  const printed = errChunks.join('');
  assert.ok(printed.includes('backup excludes build'), `stderr names the excluded dir: ${printed}`);
  assert.ok(/1 file\(s\)/.test(printed), `stderr carries the file count: ${printed}`);
  assert.equal(fs.existsSync(wt), false, 'the orphan is removed');

  // the CLI --list row carries the same field (--json output)
  const wt2 = addWorktree(fx, 'residued2-d2', 'feat/residued2-d2');
  fs.mkdirSync(path.join(wt2, 'build'), { recursive: true });
  fs.writeFileSync(path.join(wt2, 'build', 'x.js'), 'x\n');
  const admin2 = findAdminDir(fx.repo, wt2);
  const packed2 = OB.backupDir(wt2, fx.base);
  fs.rmSync(admin2, { recursive: true, force: true });
  const r = runListCli(fx, [
    { kind: 'orphan-dir', path: wt2, backup: { archive: packed2.archive, sha256: packed2.sha256, excluded: packed2.excluded } },
  ], { command: 'delete', yes: true });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.rows.length, 1, r.stdout);
  assert.equal(r.rows[0].removed, true, JSON.stringify(r.rows));
  assert.deepEqual(r.rows[0].excluded, packed2.excluded, `the JSON row carries excluded: ${JSON.stringify(r.rows)}`);
});

// ── residued7-1224: the pre-removal last look ──────────────────────────────

test('residued7 #1: a registration whose HEAD changed to a local-only commit after the judgment is kept (registration_changed)', (t) => {
  const fx = fixture(t, 'd7-regchange');
  const { wt, admin } = addMissingDir(fx, 'd7-regchange');
  // A commit only this checkout has: no parent, never pushed, not an
  // ancestor of the remote mainline.
  const tree = git(fx.repo, ['rev-parse', 'HEAD^{tree}']);
  const localOnly = git(fx.repo, ['commit-tree', tree, '-m', 'local only']);
  const headPath = path.join(admin, 'HEAD');
  const orig = fs.readFileSync;
  let headReads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === headPath) {
      headReads += 1;
      if (headReads >= 2) return `${localOnly}\n`;
    }
    return orig.call(fs, p, ...rest);
  };
  let res;
  try {
    res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.readFileSync = orig;
  }
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('registration_changed'), JSON.stringify(res));
  assert.equal(fs.existsSync(admin), true, 'the registration must remain');
  assert.equal(fs.existsSync(wt), false);
});

test('residued7 #1 negative control: without the pre-removal re-read the changed registration is pruned', (t) => {
  const fx = fixture(t, 'd7-regchange-nc');
  const { wt, admin } = addMissingDir(fx, 'd7-regchange-nc');
  const tree = git(fx.repo, ['rev-parse', 'HEAD^{tree}']);
  const localOnly = git(fx.repo, ['commit-tree', tree, '-m', 'local only']);
  const headPath = path.join(admin, 'HEAD');
  const orig = fs.readFileSync;
  let headReads = 0;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === headPath) {
      headReads += 1;
      if (headReads >= 2) return `${localOnly}\n`;
    }
    return orig.call(fs, p, ...rest);
  };
  let res;
  try {
    const mutant = loadMutant('d7-no-regchange', [[
      '  if (!nowReg\n'
      + '      || nowReg.dev !== regStat.dev || nowReg.ino !== regStat.ino\n'
      + '      || nowHead === null\n'
      + '      || nowHead !== regHead\n'
      + '      || adminHeadTip(repo, nowHead) !== regTip) {\n'
      + '    return { ...result, reasons: [\'registration_changed\'], deletable: false };\n'
      + '  }',
      '',
    ]]);
    res = mutant.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.readFileSync = orig;
  }
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(admin), false);
});

test('residued7 #2: a backup inside the target keeps the orphan — via a symlinked parent alias and via a ..backup subdir', (t) => {
  const fx = fixture(t, 'd7-inside');
  // (a) the target is named through a symlink alias of its parent directory
  const vault = path.join(fx.base, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  fs.symlinkSync(vault, path.join(fx.base, 'alias'), 'dir');
  const realDir = path.join(vault, 'orphan-alias');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, '.git'), `gitdir: ${path.join(fx.base, 'gone', '.git', 'worktrees', 'orphan-alias')}\n`);
  fs.writeFileSync(path.join(realDir, 'payload.txt'), 'precious\n');
  // Pack externally, then place the archive inside the target: backupDir
  // refuses to pack a tree that changes under it, and an archive appearing
  // inside the target is exactly such a change.
  const packedA = OB.backupDir(realDir, fx.base);
  const archiveA = path.join(realDir, 'orphan-alias.tar.gz');
  fs.renameSync(packedA.archive, archiveA);
  const aliasPath = path.join(fx.base, 'alias', 'orphan-alias');
  const resA = SD.deleteOrphanDir({
    path: aliasPath,
    backup: { archive: archiveA, sha256: packedA.sha256 },
    ctx: ctxFor(emptyProc(fx.base)),
  });
  assert.equal(resA.removed, false, JSON.stringify(resA));
  assert.equal(resA.error, 'backup_inside_target', JSON.stringify(resA));
  assert.equal(fs.existsSync(path.join(realDir, 'payload.txt')), true, 'the target survives');
  assert.equal(fs.existsSync(archiveA), true, 'the backup survives');

  // (b) the backup lives in a subdirectory whose name merely starts with two dots
  const dirB = path.join(fx.base, 'orphan-dots');
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirB, '.git'), `gitdir: ${path.join(fx.base, 'gone', '.git', 'worktrees', 'orphan-dots')}\n`);
  fs.writeFileSync(path.join(dirB, 'payload.txt'), 'precious\n');
  const packedB = OB.backupDir(dirB, fx.base);
  const archiveB = path.join(dirB, '..backup', 'orphan-dots.tar.gz');
  fs.mkdirSync(path.join(dirB, '..backup'), { recursive: true });
  fs.renameSync(packedB.archive, archiveB);
  const resB = SD.deleteOrphanDir({
    path: dirB,
    backup: { archive: archiveB, sha256: packedB.sha256 },
    ctx: ctxFor(emptyProc(fx.base)),
  });
  assert.equal(resB.removed, false, JSON.stringify(resB));
  assert.equal(resB.error, 'backup_inside_target', JSON.stringify(resB));
  assert.equal(fs.existsSync(path.join(dirB, 'payload.txt')), true, 'the target survives');
  assert.equal(fs.existsSync(archiveB), true, 'the backup survives');
});

test('residued7 #2 negative control: without the inside-target check the orphan and its backup are deleted', (t) => {
  const fx = fixture(t, 'd7-inside-nc');
  const dirB = path.join(fx.base, 'orphan-dots-nc');
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirB, '.git'), `gitdir: ${path.join(fx.base, 'gone', '.git', 'worktrees', 'orphan-dots-nc')}\n`);
  fs.writeFileSync(path.join(dirB, 'payload.txt'), 'precious\n');
  // The declaration keeps `..backup/` out of the verified walk, so the only
  // check standing between the mutant and the deletion is the inside-target
  // rule itself.
  fs.mkdirSync(path.join(dirB, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dirB, '.autopilot', 'build-artifacts.json'), '{"paths":["..backup/"]}');
  const packed = OB.backupDir(dirB, fx.base);
  const archive = path.join(dirB, '..backup', 'orphan-dots-nc.tar.gz');
  fs.mkdirSync(path.join(dirB, '..backup'), { recursive: true });
  fs.renameSync(packed.archive, archive);
  const mutant = loadMutant('d7-no-inside', [
    ['  if (backupInsideTarget(archive, dir)) return fail([\'status_unknown\'], { error: \'backup_inside_target\' });', ''],
    ['  if (backupInsideTarget(archive, dir)) return fail([\'status_unknown\'], { error: \'backup_inside_target_recheck\' });', ''],
  ]);
  const res = mutant.deleteOrphanDir({
    path: dirB,
    backup: { archive, sha256: packed.sha256 },
    ctx: ctxFor(emptyProc(fx.base)),
  });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(dirB), false);
  assert.equal(fs.existsSync(archive), false, 'the backup went with the tree');
});

// ── residued7-1224 #3: the source and the backup are re-verified last ──────

test('residued7 #3: a file added to the source during verification keeps the orphan (source_changed)', (t) => {
  const fx = fixture(t, 'd7-source');
  const orphan = addOrphanDir(fx, 'd7-source');
  const origWalk = OB.walkTree;
  let walks = 0;
  OB.walkTree = function (dir, ...rest) {
    const r = origWalk.call(OB, dir, ...rest);
    walks += 1;
    // Between the verified comparison and the final re-list a new file appears.
    if (walks === 2) fs.writeFileSync(path.join(dir, 'late-arrival.txt'), 'new\n');
    return r;
  };
  let res;
  try {
    res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    OB.walkTree = origWalk;
  }
  assert.ok(walks >= 3, `the re-list ran (walks ${walks})`);
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('source_changed'), JSON.stringify(res));
  assert.equal(fs.readFileSync(path.join(orphan.dir, 'late-arrival.txt'), 'utf8'), 'new\n', 'the late file survives');
});

test('residued7 #3: a backup file swapped for a same-content copy keeps the orphan (backup_changed)', (t) => {
  const fx = fixture(t, 'd7-backupswap');
  const orphan = addOrphanDir(fx, 'd7-backupswap');
  const origLstat = fs.lstatSync;
  let archiveLstats = 0;
  fs.lstatSync = function (p, ...rest) {
    const st = origLstat.call(fs, p, ...rest);
    if (String(p) === orphan.archive) {
      archiveLstats += 1;
      if (archiveLstats === 1) {
        // Replace the archive with a byte-identical copy: new inode, same sha. The copy is
        // built while the original still exists and renamed over it — unlink-then-write can
        // be handed the SAME inode back, which would make this fixture flake (residued9-1224).
        const bytes = fs.readFileSync(orphan.archive);
        const before = origLstat.call(fs, orphan.archive);
        const staged = `${orphan.archive}.new-inode`;
        fs.writeFileSync(staged, bytes);
        fs.renameSync(staged, orphan.archive);
        const after = origLstat.call(fs, orphan.archive);
        assert.notEqual(after.ino, before.ino, 'the swap must really change the inode');
      }
    }
    return st;
  };
  let res;
  try {
    res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.lstatSync = origLstat;
  }
  assert.equal(archiveLstats >= 2, true, 'the archive was re-stat\'ed before removal');
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('backup_changed'), JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true, 'the orphan survives');
});

test('residued7 #3 negative control: without the final re-list and backup identity checks both changes go through', (t) => {
  const fx = fixture(t, 'd7-reverify-nc');
  const orphanSource = addOrphanDir(fx, 'd7-nc-source');
  const orphanBackup = addOrphanDir(fx, 'd7-nc-backup');
  const mutant = loadMutant('d7-no-reverify', [
    ['  if (relist.dirChanged && relist.dirChanged.length) {\n    return fail([\'source_changed\'], { error: \'source_relist:changed_during_walk\' });\n  }', ''],
    ['  if (listing(relist) !== listing(matchAgain.listing || [])) {\n    return fail([\'source_changed\'], { error: \'source_changed_since_verify\' });\n  }', ''],
    ['  if (archiveNow.dev !== archiveStat.dev || archiveNow.ino !== archiveStat.ino || archiveNow.size !== archiveStat.size) {\n    return fail([\'backup_changed\'], { error: \'backup_changed:identity\' });\n  }', ''],
    ['  if (sha256File(archive) !== String(backup.sha256).toLowerCase()) {\n    return fail([\'backup_changed\'], { error: \'backup_changed:sha256\' });\n  }', ''],
  ]);
  const origWalk = OB.walkTree;
  let walks = 0;
  OB.walkTree = function (dir, ...rest) {
    const r = origWalk.call(OB, dir, ...rest);
    walks += 1;
    if (walks === 2) fs.writeFileSync(path.join(dir, 'late-arrival.txt'), 'new\n');
    return r;
  };
  let resSource;
  try {
    resSource = mutant.deleteOrphanDir({ path: orphanSource.dir, backup: orphanSource.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    OB.walkTree = origWalk;
  }
  assert.equal(resSource.removed, true, JSON.stringify(resSource));
  assert.equal(fs.existsSync(path.join(orphanSource.dir, 'late-arrival.txt')), false);

  const origLstat = fs.lstatSync;
  let archiveLstats = 0;
  fs.lstatSync = function (p, ...rest) {
    const st = origLstat.call(fs, p, ...rest);
    if (String(p) === orphanBackup.archive) {
      archiveLstats += 1;
      if (archiveLstats === 1) {
        // Same build-then-rename swap as above: unlink-then-write can reuse the inode
        // and the fixture would flake (residued9-1224).
        const bytes = fs.readFileSync(orphanBackup.archive);
        const before = origLstat.call(fs, orphanBackup.archive);
        const staged = `${orphanBackup.archive}.new-inode`;
        fs.writeFileSync(staged, bytes);
        fs.renameSync(staged, orphanBackup.archive);
        const after = origLstat.call(fs, orphanBackup.archive);
        assert.notEqual(after.ino, before.ino, 'the swap must really change the inode');
      }
    }
    return st;
  };
  let resBackup;
  try {
    resBackup = mutant.deleteOrphanDir({ path: orphanBackup.dir, backup: orphanBackup.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.lstatSync = origLstat;
  }
  assert.equal(resBackup.removed, true, JSON.stringify(resBackup));
});

// ── residued7-1224 #4: the post-judgment identity of an orphan dir ─────────

function orphanFixtureWithAdmin(fx, name) {
  const wt = addWorktree(fx, name, `feat/${name}`);
  const admin = findAdminDir(fx.repo, wt);
  assert.ok(admin, `admin dir for ${name}`);
  const packed = OB.backupDir(wt, fx.base);
  fs.rmSync(admin, { recursive: true, force: true });
  return { dir: wt, admin, backup: { archive: packed.archive, sha256: packed.sha256 } };
}

test('residued7 #4: a gitdir that becomes unreadable (EACCES) between the judgment and the removal keeps the orphan', (t) => {
  const fx = fixture(t, 'd7-eacces');
  const orphan = orphanFixtureWithAdmin(fx, 'd7-eacces');
  const origStat = fs.statSync;
  let gitdirStats = 0;
  fs.statSync = function (p, ...rest) {
    if (String(p) === orphan.admin) {
      gitdirStats += 1;
      if (gitdirStats === 2) {
        // Exactly the post-judgment re-read of the registration pointer.
        const e = new Error('denied');
        e.code = 'EACCES';
        throw e;
      }
    }
    return origStat.call(fs, p, ...rest);
  };
  let res;
  try {
    res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.statSync = origStat;
  }
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('status_unknown'), JSON.stringify(res));
  assert.equal(res.error, 'gitdir_unreadable:EACCES', JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true, 'the orphan survives');
});

test('residued7 #4: an orphan dir that changes owner after the judgment keeps (use_unknown)', (t) => {
  const fx = fixture(t, 'd7-uid');
  const orphan = orphanFixtureWithAdmin(fx, 'd7-uid');
  const myUid = process.getuid();
  const origLstat = fs.lstatSync;
  let dirLstats = 0;
  const foreignUid = (st) => {
    // A real Stats instance with a different owner: prototype-preserving copy.
    const copy = Object.assign(Object.create(Object.getPrototypeOf(st)), st);
    copy.uid = myUid + 1;
    return copy;
  };
  fs.lstatSync = function (p, ...rest) {
    const st = origLstat.call(fs, p, ...rest);
    if (String(p) === orphan.dir) {
      dirLstats += 1;
      if (dirLstats >= 2) return foreignUid(st);
    }
    return st;
  };
  let res;
  try {
    res = SD.deleteOrphanDir({ path: orphan.dir, backup: orphan.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.lstatSync = origLstat;
  }
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('use_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(orphan.dir), true, 'the orphan survives');
});

test('residued7 #4 negative control: without the owner and gitdir re-checks both changed orphans are deleted', (t) => {
  const fx = fixture(t, 'd7-identity-nc');
  const orphanUid = orphanFixtureWithAdmin(fx, 'd7-nc-uid');
  const orphanGitdir = orphanFixtureWithAdmin(fx, 'd7-nc-gitdir');
  const mutant = loadMutant('d7-no-identity', [
    ['  if (myUid != null && st.uid !== myUid) return fail([\'use_unknown\']);', ''],
    ['  if (myUid != null && nowStat.uid !== myUid) return fail([\'use_unknown\']);', ''],
    ['  if (parsedAgain.gitdirError) {\n    return fail([\'status_unknown\'], { error: `gitdir_unreadable:${parsedAgain.gitdirError}` });\n  }', ''],
  ]);
  const myUid = process.getuid();
  const origLstat = fs.lstatSync;
  let dirLstats = 0;
  const foreignUid = (st) => {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(st)), st);
    copy.uid = myUid + 1;
    return copy;
  };
  fs.lstatSync = function (p, ...rest) {
    const st = origLstat.call(fs, p, ...rest);
    if (String(p) === orphanUid.dir) {
      dirLstats += 1;
      if (dirLstats >= 2) return foreignUid(st);
    }
    return st;
  };
  let resUid;
  try {
    resUid = mutant.deleteOrphanDir({ path: orphanUid.dir, backup: orphanUid.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.lstatSync = origLstat;
  }
  assert.equal(resUid.removed, true, JSON.stringify(resUid));

  const origStat = fs.statSync;
  let gitdirStats = 0;
  fs.statSync = function (p, ...rest) {
    if (String(p) === orphanGitdir.admin) {
      gitdirStats += 1;
      if (gitdirStats === 2) {
        const e = new Error('denied');
        e.code = 'EACCES';
        throw e;
      }
    }
    return origStat.call(fs, p, ...rest);
  };
  let resGitdir;
  try {
    resGitdir = mutant.deleteOrphanDir({ path: orphanGitdir.dir, backup: orphanGitdir.backup, ctx: ctxFor(emptyProc(fx.base)) });
  } finally {
    fs.statSync = origStat;
  }
  assert.equal(resGitdir.removed, true, JSON.stringify(resGitdir));
});

// ── residued7-1224 #5: an unreadable whitelist entry is not the lifecycle file ─

test('residued7 #5: a whitelist entry whose lstat fails is not exempt and the tree is not clean', (t) => {
  const fx = fixture(t, 'd7-wl');
  const wt = addWorktree(fx, 'd7-wl', 'feat/d7-wl');
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'), 'lifecycle\n');
  // Sanity: with a readable entry the tree is clean.
  assert.equal(SD.statusPathExempt(wt, '??', '.autopilot-worktree', []), true);
  assert.deepEqual(SD.checkClean(wt, ctxFor(emptyProc(fx.base))).reasons, []);
  // The entry cannot be stat'ed: it is not provably the lifecycle file.
  const entry = path.join(wt, '.autopilot-worktree');
  const origLstat = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) {
    if (String(p) === entry) {
      const e = new Error('denied');
      e.code = 'EACCES';
      throw e;
    }
    return origLstat.call(fs, p, ...rest);
  };
  try {
    assert.equal(SD.statusPathExempt(wt, '??', '.autopilot-worktree', []), false);
    const dirty = SD.checkClean(wt, ctxFor(emptyProc(fx.base)));
    assert.ok(dirty.reasons.includes('dirty'), JSON.stringify(dirty));
  } finally {
    fs.lstatSync = origLstat;
  }
});

test('residued7 #5 negative control: an unconditional whitelist exemption calls the unreadable tree clean', (t) => {
  const fx = fixture(t, 'd7-wl-nc');
  const wt = addWorktree(fx, 'd7-wl-nc', 'feat/d7-wl-nc');
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'), 'lifecycle\n');
  const entry = path.join(wt, '.autopilot-worktree');
  const mutant = loadMutant('d7-wl-blind', [[
    '    try {\n'
    + '      const st = fs.lstatSync(path.join(worktree, clean));\n'
    + '      return st.isFile() && !st.isSymbolicLink();\n'
    + '    } catch { return false; }',
    '    return true;',
  ]]);
  const origLstat = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) {
    if (String(p) === entry) {
      const e = new Error('denied');
      e.code = 'EACCES';
      throw e;
    }
    return origLstat.call(fs, p, ...rest);
  };
  try {
    const clean = mutant.checkClean(wt, ctxFor(emptyProc(fx.base)));
    assert.deepEqual(clean.reasons, [], JSON.stringify(clean));
  } finally {
    fs.lstatSync = origLstat;
  }
});

// ── sdgap1-1225 #1: a repo with no origin is NEVER deletable ──────────────────────
// residued10-1224 used to adopt the caller merge verdict for no-origin repos; it no
// longer does and the verdict parameters are gone. A repo WITH an origin sits under
// the 8f8155794849 rule unchanged: the tip must be an ancestor of the REMOTE trunk —
// a tip merged only into a LOCAL integration branch, an origin that cannot be
// answered (ls-remote fails), or an origin whose config cannot be read all keep the
// worktree/branch. A repo with NO origin keeps with no_remote_backup whatever a
// caller verdict says (residued11-1224: an unreadable read is its own keep —
// merge_unknown, no remote leg).

function mergeIntoLocalIntegration(fx, branch, label) {
  const head = git(fx.repo, ['rev-parse', `refs/heads/${branch}`]);
  git(fx.repo, ['branch', `integration-${label}`, 'develop']);
  // residued11-1224: the fixture used to merge into the CHECKED-OUT branch
  // (develop), so the designated integration branch never held the merge. Check
  // the integration branch out first, merge into IT, and prove the ancestry
  // before the caller passes the merge verdict.
  git(fx.repo, ['checkout', '-q', `integration-${label}`]);
  git(fx.repo, ['merge', '--no-ff', branch, '-m', `merge ${branch} into integration-${label}`]);
  const merged = git(fx.repo, ['merge-base', '--is-ancestor', head, `integration-${label}`], { allowFail: true });
  assert.equal(merged.status, 0, `fixture: ${head} must be an ancestor of integration-${label} before the verdict is passed (${merged.stderr})`);
  git(fx.repo, ['checkout', '-q', 'develop']);
  return head;
}

test('residued10: with an origin, a tip merged only into a LOCAL integration branch keeps worktree and branch', (t) => {
  const fx = fixture(t, 'r10-local-merge');
  const wt = addWorktree(fx, 'r10-local', 'feat/r10-local');
  const head = commitFile(wt, 'r10.txt', 'local merge work\n', 'r10 local work');
  mergeIntoLocalIntegration(fx, 'feat/r10-local', 'r10local');
  const ctx = ctxFor(emptyProc(fx.base));

  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('not_merged'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'a local-only merge keeps the worktree');

  // free the worktree so the branch itself can face the deletion path
  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  const br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/r10-local', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('not_merged'), JSON.stringify(br));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/r10-local']), head);
});

test('residued10: with an origin whose ls-remote fails, the verdict is not adopted and the tree keeps', (t) => {
  const fx = fixture(t, 'r10-dead-origin');
  const wt = addWorktree(fx, 'r10-dead', 'feat/r10-dead');
  const head = commitFile(wt, 'r10d.txt', 'dead origin\n', 'r10 dead-origin work');
  mergeIntoLocalIntegration(fx, 'feat/r10-dead', 'r10dead');
  // the origin entry stays readable in config; only ls-remote against it fails
  git(fx.repo, ['remote', 'set-url', 'origin', path.join(fx.base, 'origin-gone.git')]);
  const ctx = ctxFor(emptyProc(fx.base));

  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('merge_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'an unanswerable origin keeps the worktree');

  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  const br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/r10-dead', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('merge_unknown'), JSON.stringify(br));
});

test('residued10: a failed origin-config read is not "no origin" — the tree keeps', (t) => {
  const fx = fixture(t, 'r10-cfg-fail');
  const wt = addWorktree(fx, 'r10-cfg', 'feat/r10-cfg');
  const head = commitFile(wt, 'r10c.txt', 'cfg fail\n', 'r10 cfg work');
  mergeIntoLocalIntegration(fx, 'feat/r10-cfg', 'r10cfg');
  // every `git remote ...` call fails: the origin config cannot be read
  const bin = installGitWrapper(t, 'r10-remote-fails', `
for a in "$@"; do
  [ "$a" = "remote" ] && { echo 'boom' >&2; exit 75; }
done
exec "$REAL_GIT" "$@"
`);
  const ctx = ctxFor(emptyProc(fx.base));
  let res = null;
  withPathPrefix(bin, () => {
    res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('merge_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'an unreadable origin config keeps the worktree');

  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  let br = null;
  withPathPrefix(bin, () => {
    br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/r10-cfg', ctx, expect: { tip: head }, mergedVerdict: true });
  });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('merge_unknown'), JSON.stringify(br));
});

// residued11-1224: the origin READ itself failing (the bare `git remote` list) is its own
// keep verdict — merge_unknown, before any remote query runs, whether or not the caller
// passed a merge verdict. Here every LATER remote leg answers (get-url, ls-remote) and the
// commit is already on the remote develop: the failed read alone must keep tree and branch.
test('residued11: a failed `git remote` read keeps worktree and branch even with the commit on the remote develop', (t) => {
  const fx = fixture(t, 'r11-read-fails');
  const wt = addWorktree(fx, 'r11-rrf', 'feat/r11-rrf');
  const head = commitFile(wt, 'r11rrf.txt', 'pushed\n', 'r11 pushed work');
  git(fx.repo, ['merge', '--no-ff', 'feat/r11-rrf', '-m', 'merge r11 pushed work']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  // Only the argument-less `git remote` list fails (safe-delete's git() carries
  // its own -c/-C prefix, so the subcommand is the LAST argument); every later
  // remote leg succeeds.
  const bin = installGitWrapper(t, 'r11-remote-read-fails', `
last=""
for a in "$@"; do last="$a"; done
if [ "$last" = "remote" ]; then
  echo 'boom' >&2
  exit 75
fi
exec "$REAL_GIT" "$@"
`);
  const ctx = ctxFor(emptyProc(fx.base));
  let res = null;
  withPathPrefix(bin, () => {
    res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('merge_unknown'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'a failed origin-config read keeps the worktree');

  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  let br = null;
  withPathPrefix(bin, () => {
    br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/r11-rrf', ctx, expect: { tip: head }, mergedVerdict: true });
  });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('merge_unknown'), JSON.stringify(br));
});

test('residued10: with an origin, a tip already on the remote develop stays deletable (8f8155794849 behavior)', (t) => {
  const fx = fixture(t, 'r10-remote');
  const wt = addWorktree(fx, 'r10-remote', 'feat/r10-remote');
  const head = commitFile(wt, 'r10r.txt', 'pushed\n', 'r10 pushed work');
  git(fx.repo, ['merge', '--no-ff', 'feat/r10-remote', '-m', 'merge pushed work']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const ctx = ctxFor(emptyProc(fx.base));

  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, true, JSON.stringify(res));
  const br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/r10-remote', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, true, JSON.stringify(br));
});

// sdgap1-1225 #1: the caller verdict no longer deletes a no-origin repo. Red on the
// old rule (the verdict adopted there deleted both the worktree and the branch).
test('sdgap1: without an origin, a worktree merged into the local integration branch keeps (no_remote_backup)', (t) => {
  const fx = fixture(t, 'sdgap1-no-origin-wt');
  const wt = addWorktree(fx, 'sdgap1-noo', 'feat/sdgap1-noo');
  const head = commitFile(wt, 'sdgap1n.txt', 'no origin\n', 'sdgap1 no-origin work');
  git(fx.repo, ['remote', 'remove', 'origin']);
  mergeIntoLocalIntegration(fx, 'feat/sdgap1-noo', 'sdgap1noo');
  const ctx = ctxFor(emptyProc(fx.base));

  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('no_remote_backup'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'no remote backup keeps the worktree');
});

test('sdgap1: without an origin, a branch merged into the local integration branch keeps (no_remote_backup)', (t) => {
  const fx = fixture(t, 'sdgap1-no-origin-br');
  const wt = addWorktree(fx, 'sdgap1-nob', 'feat/sdgap1-nob');
  const head = commitFile(wt, 'sdgap1b.txt', 'no origin\n', 'sdgap1 no-origin branch work');
  git(fx.repo, ['remote', 'remove', 'origin']);
  mergeIntoLocalIntegration(fx, 'feat/sdgap1-nob', 'sdgap1nob');
  const ctx = ctxFor(emptyProc(fx.base));

  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  const br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/sdgap1-nob', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('no_remote_backup'), JSON.stringify(br));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/sdgap1-nob']), head, 'the branch survives');
});

// 对照题 (green on the old rule too): with an origin and the tip on the remote trunk,
// deletion stands — the verdict key is inert either way.
test('sdgap1: with an origin, a tip on the remote trunk stays deletable (control)', (t) => {
  const fx = fixture(t, 'sdgap1-origin-trunk');
  const wt = addWorktree(fx, 'sdgap1-ot', 'feat/sdgap1-ot');
  const head = commitFile(wt, 'sdgap1o.txt', 'pushed\n', 'sdgap1 pushed work');
  git(fx.repo, ['merge', '--no-ff', 'feat/sdgap1-ot', '-m', 'merge sdgap1 pushed work']);
  git(fx.repo, ['push', '-q', 'origin', 'develop']);
  const ctx = ctxFor(emptyProc(fx.base));

  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, true, JSON.stringify(res));
  fs.rmSync(path.join(fx.repo, '.autopilot-worktree.lock'), { force: true });
  const br = SD.deleteBranch({ repo: fx.repo, branch: 'feat/sdgap1-ot', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, true, JSON.stringify(br));
});

// residued11-1224: the SAME gate-removal variant for the three-state read — a failed
// read no longer answers 'unknown', and the answer is always "no origin", so the caller
// verdict is adopted even with an origin: every keep below must flip to deletable.
function verdictAlwaysMutant(name) {
  return loadMutant(name, [
    ["if (r.status !== 0) return 'unknown';", "if (r.status === -1) return 'unknown';"],
    ["return names.includes('origin') ? 'yes' : 'no';", "return 'no';"],
  ]);
}

// sdgap1-1225 negative control: the mutant forces repoOriginState to 'no' for a repo
// WITH an origin — the shared rule must keep the tree with no_remote_backup even though
// the caller passed its merge verdict (red on the old rule: the mutant deleted).
test('sdgap1 negative control: a repo forced to originState "no" keeps with no_remote_backup even with a caller verdict', (t) => {
  const fx = fixture(t, 'r10-negctl');
  const wt = addWorktree(fx, 'r10-nc', 'feat/r10-nc');
  const head = commitFile(wt, 'r10nc.txt', 'negctl\n', 'r10 negctl work');
  mergeIntoLocalIntegration(fx, 'feat/r10-nc', 'r10nc');
  const mutant = verdictAlwaysMutant('r10-verdict-always');
  const ctx = ctxFor(emptyProc(fx.base));
  const res = mutant.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('no_remote_backup'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'the forced-no mutant keeps the worktree');
  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  const br = mutant.deleteBranch({ repo: fx.repo, branch: 'feat/r10-nc', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('no_remote_backup'), JSON.stringify(br));
});

// sdgap1-1225 negative control, unanswerable-origin shape: the SAME forced-'no' mutant
// keeps with no_remote_backup (the verdict is inert), where the old rule deleted.
test('sdgap1 negative control: the forced-no mutant keeps against an unanswerable origin too', (t) => {
  const fx = fixture(t, 'r11-dead-nc');
  const wt = addWorktree(fx, 'r11-dnc', 'feat/r11-dnc');
  const head = commitFile(wt, 'r11dnc.txt', 'dead origin\n', 'r11 dead-origin work');
  mergeIntoLocalIntegration(fx, 'feat/r11-dnc', 'r11dnc');
  // the origin entry stays readable in config; only ls-remote against it fails
  git(fx.repo, ['remote', 'set-url', 'origin', path.join(fx.base, 'origin-gone.git')]);
  const mutant = verdictAlwaysMutant('r11-dead-always');
  const ctx = ctxFor(emptyProc(fx.base));
  const res = mutant.deleteWorktree({ path: wt, repo: fx.repo, ctx, expect: { head }, mergedVerdict: true });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('no_remote_backup'), JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true, 'the forced-no mutant keeps the unanswerable-origin tree');
  fs.rmSync(path.join(wt, '.autopilot-worktree.lock'), { force: true });
  git(fx.repo, ['worktree', 'remove', wt]);
  const br = mutant.deleteBranch({ repo: fx.repo, branch: 'feat/r11-dnc', ctx, expect: { tip: head }, mergedVerdict: true });
  assert.equal(br.removed, false, JSON.stringify(br));
  assert.ok(br.reasons.includes('no_remote_backup'), JSON.stringify(br));
});

// ---- 01MAW5KDN37R35MB6QM8S6RJ79: a branch whose tip object is not a readable commit ----
// rev-parse can RESOLVE a ref whose tip object is not a commit (a ref updated to a
// non-commit object, or an object the store can no longer read); the old rule then
// judged on the resolved sha alone. judgeBranch now probes the object itself —
// `cat-file -t` must answer "commit" — or keeps the branch with
// commit_unreadable_in_main_repo. A normal commit branch is untouched by the new check.
//
// `git update-ref` refuses to point refs/heads/* at a non-commit object, so the
// corruption is forged the way it actually happens in the wild: the loose ref FILE
// is written directly (bypassing the ref-update guard), leaving a ref that
// rev-parse resolves but whose object is not a commit.
function forgeBlobTippedBranch(t, fx, branchName, label) {
  const blobFile = path.join(fx.base, `${label}.txt`);
  fs.writeFileSync(blobFile, `not a commit (${label})\n`);
  const blobSha = git(fx.repo, ['hash-object', '-w', blobFile]);
  const refDir = path.join(fx.repo, '.git', 'refs', 'heads', ...branchName.split('/').slice(0, -1));
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, branchName.split('/').at(-1)), `${blobSha}\n`);
  return blobSha;
}

test('01MAW5KDN must-keep: a branch whose ref resolves but tip object is a blob is kept', (t) => {
  const fx = fixture(t, 'unreadable-tip');
  // Control: a real commit branch (merged into origin's develop) — the new check
  // adds no reason to it and it stays deletable.
  git(fx.repo, ['branch', 'feat/normal', 'develop']);
  const normal = SD.judgeBranch({ repo: fx.repo, branch: 'feat/normal', ctx: ctxFor(emptyProc(fx.base)) });
  assert.ok(!normal.reasons.includes('commit_unreadable_in_main_repo'), JSON.stringify(normal));
  assert.equal(normal.deletable, true, JSON.stringify(normal));

  // A blob in the object store, with a branch ref pointing at it: the ref resolves
  // (probe state "ok", head = the blob sha) but `cat-file -t` answers "blob".
  const blobSha = forgeBlobTippedBranch(t, fx, 'feat/blobtip', 'blobtip');

  const j = SD.judgeBranch({ repo: fx.repo, branch: 'feat/blobtip', ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('commit_unreadable_in_main_repo'), JSON.stringify(j));
  assert.equal(j.head, blobSha, JSON.stringify(j));
  // The ref itself still resolves: the judgment is about the OBJECT, not the ref.
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/blobtip']), blobSha);
  assert.equal(git(fx.repo, ['cat-file', '-t', blobSha]), 'blob');
  // The branch was kept: nothing was removed.
  assert.ok(fs.existsSync(fx.repo));
});

// 01MAW5KDN negative control: deleteBranch goes through judgeBranch, so a blob-tipped
// branch is NOT removed, even though its ref resolves cleanly.
test('01MAW5KDN must-keep: deleteBranch refuses a blob-tipped branch with commit_unreadable_in_main_repo', (t) => {
  const fx = fixture(t, 'unreadable-tip-del');
  const blobSha = forgeBlobTippedBranch(t, fx, 'feat/blobtip-del', 'blobtip-del');
  const res = SD.deleteBranch({ repo: fx.repo, branch: 'feat/blobtip-del', ctx: ctxFor(emptyProc(fx.base)) });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.ok(res.reasons.includes('commit_unreadable_in_main_repo'), JSON.stringify(res));
  assert.equal(git(fx.repo, ['rev-parse', '--verify', 'refs/heads/feat/blobtip-del']), blobSha);
});

// ---- 01MB8ZEW5W0N2PQ6699VC4N3CH: root-query waiver for idle remote-backed trees ----

// The root query command is retired, so `needs_root_query` as the only
// reason would keep every tree forever. A tree whose newest write is older
// than 24 hours is waived instead.

// Age every entry in a tree — the directory itself included — so the newest
// mtime in it is `hours` old. Bottom-up: utimes on a child never touches the
// parent's mtime, and the directory is aged last so no fresher parent is
// left behind by the walk.
function ageTree(dir, hours) {
  const when = new Date(Date.now() - hours * 60 * 60 * 1000);
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      fs.utimesSync(p, when, when);
    }
    fs.utimesSync(d, when, when);
  };
  walk(dir);
}

// One unreadable root-account process — the shape that used to keep every
// tree forever once the query command was retired.
function unreadableRoot(pid) {
  return {
    pid, stat: { flags: 0 }, status: { real: 0, eff: 0 }, errs: { cwd: 'EACCES' },
    mountinfo: DEFAULT_SELF_MOUNTINFO,
  };
}

test('01MB8ZEW5W must-delete: an idle remote-backed tree deletes with no root query installed', (t) => {
  const fx = fixture(t, 'rqw-idle');
  const wt = addWorktree(fx, 'rqw-idle', 'feat/rqw-idle');
  const proc = fakeProc(fx.base, 'rqw-idle', [unreadableRoot(8101)]);
  ageTree(wt, 25);

  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, true, JSON.stringify(j));
  assert.deepEqual(j.reasons, [], JSON.stringify(j));
  assert.equal(j.root_query_waived, true, JSON.stringify(j));
  assert.equal(j.needs_root_query, undefined, JSON.stringify(j));

  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), false);
});

test('01MB8ZEW5W must-keep: a tree written an hour ago still reports needs_root_query', (t) => {
  // No new commit: a worktree branched from develop already sits on the
  // remote mainline, so the only thing that differs from the must-delete
  // case is the age of the write inside it.
  const fx = fixture(t, 'rqw-fresh');
  const wt = addWorktree(fx, 'rqw-fresh', 'feat/rqw-fresh');
  const proc = fakeProc(fx.base, 'rqw-fresh', [unreadableRoot(8102)]);
  ageTree(wt, 1);

  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.deepEqual(j.reasons, ['needs_root_query'], JSON.stringify(j));
  assert.equal(j.root_query_waived, undefined, JSON.stringify(j));
  assert.ok(Array.isArray(j.needs_root_query), JSON.stringify(j));
  assert.equal(fs.existsSync(wt), true, 'judge never deletes');
});

test('01MB8ZEW5W must-keep: an untracked file keeps the idle tree', (t) => {
  const fx = fixture(t, 'rqw-untracked');
  const wt = addWorktree(fx, 'rqw-untracked', 'feat/rqw-untracked');
  fs.writeFileSync(path.join(wt, 'untracked.txt'), 'untracked\n');
  const proc = fakeProc(fx.base, 'rqw-untracked', [unreadableRoot(8103)]);
  ageTree(wt, 25);

  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('dirty'), JSON.stringify(j));
  assert.equal(j.root_query_waived, undefined, JSON.stringify(j));
  assert.equal(fs.existsSync(wt), true);
});

test('01MB8ZEW5W must-keep: a commit that is not on the remote mainline keeps the idle tree', (t) => {
  const fx = fixture(t, 'rqw-unmerged');
  const wt = addWorktree(fx, 'rqw-unmerged', 'feat/rqw-unmerged');
  commitFile(wt, 'local-only.txt', 'local only\n');
  const proc = fakeProc(fx.base, 'rqw-unmerged', [unreadableRoot(8104)]);
  ageTree(wt, 25);

  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('not_merged'), JSON.stringify(j));
  assert.equal(j.root_query_waived, undefined, JSON.stringify(j));
  assert.equal(fs.existsSync(wt), true);
});

test('01MB8ZEW5W must-keep: an own-account process in use keeps the idle tree as in_use', (t) => {
  const fx = fixture(t, 'rqw-ownuse');
  const wt = addWorktree(fx, 'rqw-ownuse', 'feat/rqw-ownuse');
  const proc = fakeProc(fx.base, 'rqw-ownuse', [
    { pid: 8105, cwd: wt, stat: { flags: 0 }, status: { real: MY_UID, eff: MY_UID } },
  ]);
  ageTree(wt, 25);

  const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(j.deletable, false, JSON.stringify(j));
  assert.ok(j.reasons.includes('in_use'), JSON.stringify(j));
  assert.ok(!j.reasons.includes('needs_root_query'), JSON.stringify(j));
  assert.equal(j.root_query_waived, undefined, JSON.stringify(j));
  assert.equal(fs.existsSync(wt), true);
});

test('01MB8ZEW5W must-keep: a file written after the first judgment and before the removal keeps the tree', (t) => {
  // (a) A real write during the gap makes the tree dirty: the pre-delete
  // re-check keeps it on the cleanliness leg.
  const fxA = fixture(t, 'rqw-late');
  const wtA = addWorktree(fxA, 'rqw-late', 'feat/rqw-late');
  const procA = fakeProc(fxA.base, 'rqw-late', [unreadableRoot(8106)]);
  ageTree(wtA, 25);
  const ctxA = ctxWith(procA);
  ctxA.recheckDelay = () => { fs.writeFileSync(path.join(wtA, 'late.txt'), 'late\n'); };
  const firstA = SD.judgeWorktree({ path: wtA, repo: fxA.repo, ctx: ctxWith(procA) });
  assert.equal(firstA.deletable, true, JSON.stringify(firstA));
  const resA = SD.deleteWorktree({ path: wtA, repo: fxA.repo, ctx: ctxA });
  assert.equal(resA.removed, false, JSON.stringify(resA));
  assert.ok(resA.reasons.includes('dirty'), JSON.stringify(resA));
  assert.equal(fs.existsSync(wtA), true);

  // (b) A write that changes only the mtime leaves the tree clean, so the
  // cleanliness leg cannot catch it: the waived judgment must re-run the
  // idle test in the pre-delete re-check and keep on that instead.
  const fxB = fixture(t, 'rqw-late-touch');
  const wtB = addWorktree(fxB, 'rqw-late-touch', 'feat/rqw-late-touch');
  const procB = fakeProc(fxB.base, 'rqw-late-touch', [unreadableRoot(8107)]);
  ageTree(wtB, 25);
  const ctxB = ctxWith(procB);
  ctxB.recheckDelay = () => {
    const now = new Date();
    fs.utimesSync(path.join(wtB, 'base.txt'), now, now);
  };
  const firstB = SD.judgeWorktree({ path: wtB, repo: fxB.repo, ctx: ctxWith(procB) });
  assert.equal(firstB.deletable, true, JSON.stringify(firstB));
  assert.equal(firstB.root_query_waived, true, JSON.stringify(firstB));
  const resB = SD.deleteWorktree({ path: wtB, repo: fxB.repo, ctx: ctxB });
  assert.equal(resB.removed, false, JSON.stringify(resB));
  assert.ok(resB.reasons.includes('use_unknown'), JSON.stringify(resB));
  assert.equal(fs.existsSync(wtB), true);
});

test('01MB8ZEW5W must-keep: the root process writes and exits before the re-check', (t) => {
  const fx = fixture(t, 'rqw-gone');
  const wt = addWorktree(fx, 'rqw-gone', 'feat/rqw-gone');
  const proc = fakeProc(fx.base, 'rqw-gone', [unreadableRoot(8112)]);
  ageTree(wt, 25);
  const ctx = ctxWith(proc);
  ctx.recheckDelay = () => {
    const now = new Date();
    fs.utimesSync(path.join(wt, 'base.txt'), now, now);
    fs.rmSync(path.join(proc, '8112'), { recursive: true, force: true });
  };
  const res = SD.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(res.removed, false, JSON.stringify(res));
  assert.equal(fs.existsSync(wt), true);
});

test('01MB8ZEW5W must-keep: a fresh lifecycle entry other than the lock file counts as a write', (t) => {
  const plant = {
    marker: (wt) => fs.writeFileSync(path.join(wt, '.autopilot-worktree'), '{}\n'),
    lockdir: (wt) => fs.mkdirSync(path.join(wt, '.autopilot-worktree.lock')),
  };
  for (const [name, put] of Object.entries(plant)) {
    const fx = fixture(t, `rqw-${name}`);
    const wt = addWorktree(fx, `rqw-${name}`, `feat/rqw-${name}`);
    const proc = fakeProc(fx.base, `rqw-${name}`, [unreadableRoot(8113)]);
    ageTree(wt, 25);
    put(wt);
    const j = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
    assert.equal(j.deletable, false, `${name}: ${JSON.stringify(j)}`);
  }
});

test('01MB8ZEW5W: a missing directory whose only use reason is an unreadable root process is pruned', (t) => {
  const fx = fixture(t, 'rqw-missing');
  const { wt, admin } = addMissingDir(fx, 'rqw-missing');
  const proc = fakeProc(fx.base, 'rqw-missing', [unreadableRoot(8108)]);
  const res = SD.pruneMissingWorktree({ repo: fx.repo, path: wt, ctx: ctxFor(proc) });
  assert.equal(res.removed, true, JSON.stringify(res));
  assert.deepEqual(res.reasons, []);
  assert.equal(fs.existsSync(admin), false);
  assert.ok(!git(fx.repo, ['worktree', 'list', '--porcelain']).includes(wt));
});

// 01MB8ZEW5W negative control: the idle test is what keeps a freshly
// written tree. Making idleRemoteBacked answer true unconditionally turns
// the 1-hour-old case above deletable, so that case must go red.
test('01MB8ZEW5W negative control: an always-idle waiver deletes the freshly written tree', (t) => {
  const fx = fixture(t, 'rqw-mutant');
  const wt = addWorktree(fx, 'rqw-mutant', 'feat/rqw-mutant');
  const proc = fakeProc(fx.base, 'rqw-mutant', [unreadableRoot(8109)]);
  ageTree(wt, 1);

  const real = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: ctxWith(proc) });
  assert.equal(real.deletable, false, 'control: the real rule keeps a freshly written tree');
  assert.deepEqual(real.reasons, ['needs_root_query'], JSON.stringify(real));

  const mutant = mutantSafeDelete(t, 'rqw-always-idle',
    '    if (!exempt && st.mtimeMs > deadline) return false;',
    '    if (false) return false;');
  const jm = mutant.judgeWorktree({
    path: wt, repo: fx.repo,
    ctx: mutant.createContext({ procRoot: proc, configFile: path.join(SANDBOX, 'no-such-config.json') }),
  });
  assert.equal(jm.deletable, true, 'mutant: with the idle test defeated the waiver fires');
  assert.equal(jm.root_query_waived, true, JSON.stringify(jm));
  assert.equal(fs.existsSync(wt), true, 'judge never deletes');
});

// 01MB8ZEW5W negative control #2: the pre-delete re-check must re-run the
// idle test. Dropping that call lets a write that lands between the first
// judgment and the removal slip through, so sub-case (b) above must go red.
test('01MB8ZEW5W negative control: dropping the recheck idle test lets a late write through', (t) => {
  const mutant = mutantSafeDelete(t, 'rqw-recheck-no-idle',
    '  if (judgment.root_query_waived === true && !idleRemoteBacked(wt)) {',
    '  if (false) {');
  const mctx = (procRoot) => mutant.createContext({
    procRoot, configFile: path.join(SANDBOX, 'no-such-config.json'),
  });

  // Sanity: the mutant is on the waiver path at all — an idle tree goes.
  const fxClean = fixture(t, 'rqw-rc-idle');
  const wtClean = addWorktree(fxClean, 'rqw-rc-idle', 'feat/rqw-rc-idle');
  ageTree(wtClean, 25);
  const clean = mutant.deleteWorktree({
    path: wtClean, repo: fxClean.repo,
    ctx: mctx(fakeProc(fxClean.base, 'rqw-rc-idle', [unreadableRoot(8110)])),
  });
  assert.equal(clean.removed, true, `control: the mutant removes an idle tree\n${JSON.stringify(clean)}`);

  // The point: a write during the gap is no longer caught.
  const fx = fixture(t, 'rqw-recheck-mut');
  const wt = addWorktree(fx, 'rqw-recheck-mut', 'feat/rqw-recheck-mut');
  ageTree(wt, 25);
  const ctx = mctx(fakeProc(fx.base, 'rqw-recheck-mut', [unreadableRoot(8111)]));
  ctx.recheckDelay = () => {
    const now = new Date();
    fs.utimesSync(path.join(wt, 'base.txt'), now, now);
  };
  const res = mutant.deleteWorktree({ path: wt, repo: fx.repo, ctx });
  assert.equal(res.removed, true,
    `mutant: without the recheck idle test the late write is not caught\n${JSON.stringify(res)}`);
  assert.equal(fs.existsSync(wt), false);
});
