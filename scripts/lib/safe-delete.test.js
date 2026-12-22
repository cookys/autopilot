'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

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
  'GIT_ALLOW_PROTOCOL',
]) delete ENV[k];
for (const k of Object.keys(ENV)) {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete ENV[k];
}
Object.assign(process.env, {
  HOME,
  GIT_CONFIG_GLOBAL: GITCONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_ALLOW_PROTOCOL']) delete process.env[k];
for (const k of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete process.env[k];
}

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
  const dir = path.join(base, 'proc-empty');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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
  ], {
    encoding: 'utf8',
    env: { ...ENV, AUTOPILOT_SAFE_DELETE_PROC_ROOT: proc },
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
