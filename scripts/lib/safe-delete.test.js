'use strict';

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
  fs.writeFileSync(path.join(pid, 'cmdline'), 'node\0benign\0');
  fs.symlinkSync('/', path.join(pid, 'cwd'));
  return dir;
}

function trulyEmptyProc(base) {
  return fs.mkdtempSync(path.join(base, 'proc-truly-empty-'));
}

function fakeProc(base, label, specs) {
  const dir = path.join(base, `proc-${label}`);
  fs.mkdirSync(dir, { recursive: true });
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
    for (const [kind, code] of Object.entries(spec.errs || {})) {
      fs.writeFileSync(path.join(pidDir, `${kind}.err`), `${code}\n`);
    }
  }
  return dir;
}

function ctxFor(procRoot) {
  return SD.createContext({ procRoot });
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
  const baseSource = source.replace(
    "require('../../src/status/git-env')",
    `require(${JSON.stringify(gitEnvPath)})`,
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
    'reasons.push(...checkUse(wt, c).reasons);',
    '',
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
  const real = SD.judgeWorktree({ path: wt, repo: fx.repo, ctx: SD.createContext({ procRoot: '/proc' }) });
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
  const baseSource = source.replace(
    "require('../../src/status/git-env')",
    `require(${JSON.stringify(gitEnvPath)})`,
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
  let mutated = source.replace(
    "require('../../src/status/git-env')",
    `require(${JSON.stringify(gitEnvPath)})`,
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
  const mutant = mutantSafeDelete(t, 'r3-stale', '  getRemoteTrunk(structure.owner, freshCtx);', '');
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
