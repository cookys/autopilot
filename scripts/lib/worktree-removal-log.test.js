'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { classifyProc, removalHold, logWorktreeRemoval, logWorktreeRemovalDurable, readHeadProvenance } = require('./worktree-removal-log');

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

// --- rmlog1-1225: head + head_on_remote_trunk on every removal row -------------------------
// Sandbox HOME, self-built fake repo (no network, no real remote): the remote trunk is a LOCAL
// refs/remotes/origin/* ref created with update-ref. The writer must add head (40-hex HEAD at
// row-build time) and head_on_remote_trunk (true|false|null) to every row, centrally, without
// touching the removal decision, outcome or exit codes.
const { execFileSync } = require('node:child_process');

// Every git call carries the fixture's sandbox env (2nd argument): without it git would read
// the real HOME's global config (aliases, insteadOf, …) and the fixture would not be hermetic.
function gitIn(cwd, env, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
}

function makeHeadProvFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-headprov-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  // Hermetic writer env: only PATH (to find git), the sandbox HOME, and identities. No ambient
  // GIT_* can steer the reads at another repo (cleanGitEnv would strip them anyway).
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_RUNTIME_DIR: '',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  const logFile = path.join(home, '.autopilot', 'autopilot', 'worktree-removals.jsonl');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  gitIn(repo, env, 'init', '-q', '-b', 'develop');
  gitIn(repo, env, 'config', 'user.name', 'Test');
  gitIn(repo, env, 'config', 'user.email', 't@t');
  gitIn(repo, env, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = gitIn(repo, env, 'rev-parse', 'HEAD');
  const addWorktree = (name, startSha) => {
    const wt = path.join(root, `wt-${name}`);
    gitIn(repo, env, 'worktree', 'add', '-q', '-b', `lane/${name}`, wt, startSha);
    return wt;
  };
  return {
    root, home, env, logFile, repo, base, addWorktree,
    rows: () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('rmlog1-1225: head on trunk -> head is the 40-hex HEAD, head_on_remote_trunk true', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    const wt = fx.addWorktree('ontrunk', fx.base);
    const headBefore = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    assert.equal(logWorktreeRemoval({ remover: 't', path: wt, branch: 'lane/ontrunk', reason: 'ontrunk', lock: 'free', live_pids: [], outcome: 'removed' }, fx.env), true);
    const rows = fx.rows();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.head, headBefore, 'head must be the worktree HEAD read before the row');
    assert.match(row.head, /^[0-9a-f]{40}$/, 'head must be the full 40-hex commit');
    assert.equal(row.head_on_remote_trunk, true, 'HEAD is the tip of origin/develop: on trunk');
  } finally { fx.cleanup(); }
});

test('rmlog1-1225: head not on trunk -> head recorded, head_on_remote_trunk exactly false (red if the judgement is removed)', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/main', fx.base);
    const wt = fx.addWorktree('offtrunk', fx.base);
    gitIn(wt, fx.env, 'commit', '-q', '--allow-empty', '-m', 'unlanded');
    const headBefore = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    assert.notEqual(headBefore, fx.base, 'fixture sanity: the worktree is ahead of both trunks');
    logWorktreeRemoval({ remover: 't', path: wt, branch: 'lane/offtrunk', reason: 'offtrunk', lock: 'free', live_pids: [], outcome: 'removed' }, fx.env);
    const row = fx.rows()[0];
    assert.equal(row.head, headBefore);
    // The negative control the ticket demands: with the trunk judgement removed the verdict
    // would be null (or the field missing), and THIS assertion goes red.
    assert.equal(row.head_on_remote_trunk, false, 'trunk refs exist locally but carry no such commit: false, not null');
  } finally { fx.cleanup(); }
});

test('rmlog1-1225: no remote trunk refs -> head recorded, head_on_remote_trunk null (never false)', () => {
  const fx = makeHeadProvFixture();
  try {
    // No refs/remotes/origin/* at all.
    const wt = fx.addWorktree('noref', fx.base);
    const headBefore = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    logWorktreeRemoval({ remover: 't', path: wt, branch: 'lane/noref', reason: 'noref', lock: 'free', live_pids: [], outcome: 'removed' }, fx.env);
    const row = fx.rows()[0];
    assert.equal(row.head, headBefore);
    assert.equal(row.head_on_remote_trunk, null, 'no local remote trunk ref is null, never false');
  } finally { fx.cleanup(); }
});

test('rmlog1-1225: worktree already gone, no earlier read of the path in the process -> both fields null, row still written', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    const wt = fx.addWorktree('gone', fx.base);
    // No readHeadProvenance here ON PURPOSE: with nothing remembered, the gone path stays null
    // (rmlog2-1225). A path read earlier in the process is covered by the decision/result test.
    gitIn(fx.repo, fx.env, 'worktree', 'remove', '--force', wt);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(logWorktreeRemoval({ remover: 't', path: wt, branch: 'lane/gone', reason: 'gone', lock: 'free', live_pids: [], outcome: 'removed' }, fx.env), true);
    const row = fx.rows()[0];
    assert.equal(row.head, null, 'nothing remembered and the path gone: null, and the row is still written');
    assert.equal(row.head_on_remote_trunk, null);
    assert.equal(row.outcome, 'removed', 'the removal outcome is unchanged by the provenance read');
  } finally { fx.cleanup(); }
});

test('rmlog2-1225: the post-delete result row carries the SAME non-null head as the decision row (red without the in-process memory)', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    const wt = fx.addWorktree('decision', fx.base);
    const headBefore = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    const baseEntry = { remover: 't', path: wt, branch: 'lane/decision', reason: 'decision', lock: 'held_by_us', pids: [] };
    assert.equal(logWorktreeRemovalDurable({ ...baseEntry, phase: 'decision', outcome: 'pending', decision: 'remove' }, fx.env), true);
    assert.equal(fs.existsSync(wt), true, 'the tree still exists when the decision row is fsynced');
    gitIn(fx.repo, fx.env, 'worktree', 'remove', '--force', wt);
    assert.equal(logWorktreeRemovalDurable({ ...baseEntry, phase: 'result', outcome: 'removed', decision: 'remove' }, fx.env), true);
    const [dec, res] = fx.rows();
    assert.equal(dec.phase, 'decision');
    assert.equal(dec.head, headBefore, 'the pre-delete decision row carries the real head');
    assert.equal(dec.head_on_remote_trunk, true);
    assert.equal(res.phase, 'result');
    // Negative control (rmlog2-1225): remove the in-process Map and this same-path read after
    // the delete finds nothing, both fields fall back to null and the next two assertions red.
    assert.equal(res.head, headBefore, 'the result row reuses the decision row pre-delete read: same head, not null');
    assert.match(res.head, /^[0-9a-f]{40}$/, 'the remembered head is non-null');
    assert.equal(res.head_on_remote_trunk, dec.head_on_remote_trunk, 'the trunk verdict is remembered with the head');
  } finally { fx.cleanup(); }
});

test('rmlog2-1225: same path deleted and recreated at a different commit -> the new rows carry the NEW head, not the remembered one', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    const wt = fx.addWorktree('recreate', fx.base);
    const head1 = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    const first = { remover: 't', path: wt, branch: 'lane/recreate', reason: 'recreate', lock: 'held_by_us', pids: [] };
    assert.equal(logWorktreeRemovalDurable({ ...first, phase: 'decision', outcome: 'pending', decision: 'remove' }, fx.env), true);
    gitIn(fx.repo, fx.env, 'worktree', 'remove', '--force', wt);
    assert.equal(logWorktreeRemovalDurable({ ...first, phase: 'result', outcome: 'removed', decision: 'remove' }, fx.env), true);
    // Recreate the SAME path at a DIFFERENT commit: the remembered head must not leak into the
    // new rows — a path that still exists is always re-read, and the fresh read is remembered.
    gitIn(fx.repo, fx.env, 'commit', '-q', '--allow-empty', '-m', 'second');
    const nextSha = gitIn(fx.repo, fx.env, 'rev-parse', 'HEAD');
    gitIn(fx.repo, fx.env, 'worktree', 'add', '-q', '-b', 'lane/recreate2', wt, nextSha);
    const head2 = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    assert.notEqual(head2, head1, 'fixture sanity: the recreated tree points at a different commit');
    assert.equal(readHeadProvenance(wt, fx.env).head, head2, 'a path that still exists is re-read, never answered from memory');
    const second = { ...first, branch: 'lane/recreate2' };
    assert.equal(logWorktreeRemovalDurable({ ...second, phase: 'decision', outcome: 'pending', decision: 'remove' }, fx.env), true);
    gitIn(fx.repo, fx.env, 'worktree', 'remove', '--force', wt);
    assert.equal(logWorktreeRemovalDurable({ ...second, phase: 'result', outcome: 'removed', decision: 'remove' }, fx.env), true);
    const [, , dec2, res2] = fx.rows();
    assert.equal(dec2.head, head2, 'the recreated path rows carry the new commit');
    assert.equal(dec2.head_on_remote_trunk, false, 'the new commit is ahead of both trunk refs: false, not the old true');
    assert.equal(res2.head, head2, 'the second cycle remembers the NEW head, not the deleted one');
    assert.notEqual(res2.head, head1);
    assert.equal(res2.head_on_remote_trunk, false);
  } finally { fx.cleanup(); }
});

test('rmlog3-1225: a worktree reached through a symlink still carries head (real-path compare on both sides)', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    const real = fx.addWorktree('linked', fx.base);
    const link = path.join(fx.root, 'wt-link');
    fs.symlinkSync(real, link);
    const headBefore = gitIn(real, fx.env, 'rev-parse', 'HEAD');
    assert.equal(logWorktreeRemoval({ remover: 't', path: link, branch: 'lane/linked', reason: 'link', lock: 'free', live_pids: [], outcome: 'removed' }, fx.env), true);
    const row = fx.rows()[0];
    assert.equal(row.head, headBefore, 'the symlinked path resolves to the same worktree: head is read, not nulled');
    assert.equal(row.head_on_remote_trunk, true);
  } finally { fx.cleanup(); }
});

test('rmlog3-1225: worktree inside the repo removed and rebuilt as an empty dir -> both null, memory keeps the last real read (red without the root check)', () => {
  const fx = makeHeadProvFixture();
  try {
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    // The worktree lives INSIDE the outer repo's working tree: once the path stops being a
    // worktree, git walks UP and would answer with the OUTER repo's root and HEAD.
    const wt = path.join(fx.repo, 'inside');
    gitIn(fx.repo, fx.env, 'worktree', 'add', '-q', '-b', 'lane/inside', wt, fx.base);
    const wtHead = gitIn(wt, fx.env, 'rev-parse', 'HEAD');
    gitIn(fx.repo, fx.env, 'commit', '-q', '--allow-empty', '-m', 'outer moves on');
    const outerHead = gitIn(fx.repo, fx.env, 'rev-parse', 'HEAD');
    assert.notEqual(outerHead, wtHead, 'fixture sanity: the outer repo HEAD differs from the worktree head');
    const entry = { remover: 't', path: wt, branch: 'lane/inside', reason: 'rm', lock: 'held_by_us', pids: [] };
    assert.equal(logWorktreeRemovalDurable({ ...entry, phase: 'decision', outcome: 'pending', decision: 'remove' }, fx.env), true);
    gitIn(fx.repo, fx.env, 'worktree', 'remove', '--force', wt);
    // Rebuild the SAME path as an empty directory: it exists, so it is re-read — but it is no
    // longer a worktree, so both fields are null and the memory must NOT be overwritten with
    // the outer repo's HEAD.
    fs.mkdirSync(wt);
    assert.equal(logWorktreeRemovalDurable({ ...entry, phase: 'result', outcome: 'removed', decision: 'remove' }, fx.env), true);
    // Now delete the empty dir too: the remembered provenance is the last CORRECT read (the
    // real worktree head), never the outer repo's HEAD picked up through the empty directory.
    fs.rmSync(wt, { recursive: true, force: true });
    assert.equal(logWorktreeRemoval({ ...entry, outcome: 'removed' }, fx.env), true);
    const [dec, resEmpty, resGone] = fx.rows();
    assert.equal(dec.phase, 'decision');
    assert.equal(dec.head, wtHead, 'the pre-delete decision row carries the real worktree head');
    assert.equal(resEmpty.phase, 'result');
    assert.equal(resEmpty.head, null, 'an existing path that is no longer a worktree reads as null, not the outer repo head');
    assert.equal(resEmpty.head_on_remote_trunk, null);
    assert.notEqual(resEmpty.head, outerHead);
    assert.equal(resGone.phase, undefined, 'the last row is the legacy shape (no phase)');
    assert.equal(resGone.head, wtHead, 'the post-delete read remembers the last correct read, not the outer repo head');
    assert.equal(resGone.head_on_remote_trunk, true, 'the trunk verdict is remembered with the head');
    assert.notEqual(resGone.head, outerHead);
  } finally { fx.cleanup(); }
});

test('rectrunc1: half-written line + ENOSPC truncates both writers back byte-identically', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-trunc-'));
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: xdg };
  const logFile = path.join(xdg, 'autopilot', 'worktree-removals.jsonl');
  const gone = path.join(root, 'gone-wt');
  const legacy = { remover: 't', path: gone, branch: 'b', reason: 'seed', lock: 'free', live_pids: [], outcome: 'removed' };
  const durable = { remover: 't', path: gone, branch: 'b', reason: 'seed', lock: 'held_by_us', pids: [], phase: 'decision', outcome: 'pending', decision: 'remove' };
  try {
    assert.equal(logWorktreeRemoval(legacy, env), true);
    const before = fs.readFileSync(logFile);
    const origWrite = fs.writeSync;
    let calls = 0;
    fs.writeSync = function (fd, buf, offset, length) {
      calls += 1;
      if (calls === 1) return origWrite.call(this, fd, buf, offset, Math.floor(length / 2));
      const err = new Error('ENOSPC: no space left on device');
      err.code = 'ENOSPC';
      throw err;
    };
    try {
      assert.equal(logWorktreeRemoval({ ...legacy, reason: 'half' }, env), false);
      assert.deepEqual(fs.readFileSync(logFile), before, 'legacy half-write must be truncated back');
    } finally { fs.writeSync = origWrite; }
    calls = 0;
    fs.writeSync = function (fd, buf, offset, length) {
      calls += 1;
      if (calls === 1) return origWrite.call(this, fd, buf, offset, Math.floor(length / 2));
      const err = new Error('ENOSPC: no space left on device');
      err.code = 'ENOSPC';
      throw err;
    };
    try {
      assert.equal(logWorktreeRemovalDurable({ ...durable, reason: 'half' }, env), false);
      assert.deepEqual(fs.readFileSync(logFile), before, 'durable half-write must be truncated back');
    } finally { fs.writeSync = origWrite; }
    // writeSync returning 0 is also a failure, truncated the same way.
    fs.writeSync = function () { return 0; };
    try {
      assert.equal(logWorktreeRemoval({ ...legacy, reason: 'zero' }, env), false);
      assert.deepEqual(fs.readFileSync(logFile), before);
    } finally { fs.writeSync = origWrite; }
    assert.equal(logWorktreeRemoval({ ...legacy, reason: 'after' }, env), true);
    for (const line of fs.readFileSync(logFile, 'utf8').trim().split('\n')) JSON.parse(line);
    assert.equal(fs.existsSync(`${logFile}.lock`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rectrunc1: short writes of 7 bytes still complete the whole line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-short-'));
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: xdg };
  const logFile = path.join(xdg, 'autopilot', 'worktree-removals.jsonl');
  const gone = path.join(root, 'gone-wt');
  try {
    const origWrite = fs.writeSync;
    fs.writeSync = function (fd, buf, offset, length) {
      return origWrite.call(this, fd, buf, offset, Math.min(7, length));
    };
    try {
      assert.equal(logWorktreeRemoval({ remover: 't', path: gone, branch: 'b', reason: 'short', lock: 'free', live_pids: [], outcome: 'removed' }, env), true);
      assert.equal(logWorktreeRemovalDurable({ remover: 't', path: gone, branch: 'b', reason: 'short', lock: 'held_by_us', pids: [], phase: 'decision', outcome: 'pending', decision: 'remove' }, env), true);
    } finally { fs.writeSync = origWrite; }
    const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].reason, 'short');
    assert.equal(rows[1].phase, 'decision');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rectrunc1: fsync failure makes durable return false and truncates the file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-fsync-'));
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: xdg };
  const logFile = path.join(xdg, 'autopilot', 'worktree-removals.jsonl');
  const gone = path.join(root, 'gone-wt');
  try {
    assert.equal(logWorktreeRemoval({ remover: 't', path: gone, branch: 'b', reason: 'seed', lock: 'free', live_pids: [], outcome: 'removed' }, env), true);
    const before = fs.readFileSync(logFile);
    const origFsync = fs.fsyncSync;
    fs.fsyncSync = function () { const e = new Error('EIO'); e.code = 'EIO'; throw e; };
    try {
      assert.equal(logWorktreeRemovalDurable({ remover: 't', path: gone, branch: 'b', reason: 'x', lock: 'held_by_us', pids: [], phase: 'decision', outcome: 'pending', decision: 'remove' }, env), false);
    } finally { fs.fsyncSync = origFsync; }
    assert.deepEqual(fs.readFileSync(logFile), before);
    assert.equal(fs.existsSync(`${logFile}.lock`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rectrunc1: a fresh foreign lock refuses the write; a stale lock is reclaimed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-lock-'));
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: xdg };
  const logFile = path.join(xdg, 'autopilot', 'worktree-removals.jsonl');
  const gone = path.join(root, 'gone-wt');
  const legacy = { remover: 't', path: gone, branch: 'b', reason: 'r', lock: 'free', live_pids: [], outcome: 'removed' };
  try {
    assert.equal(logWorktreeRemoval(legacy, env), true);
    const before = fs.readFileSync(logFile);
    fs.writeFileSync(`${logFile}.lock`, 'other\n', { mode: 0o600 });
    assert.equal(logWorktreeRemoval({ ...legacy, reason: 'blocked' }, env), false);
    assert.deepEqual(fs.readFileSync(logFile), before, 'held lock: file unchanged');
    assert.equal(logWorktreeRemovalDurable({ ...legacy, reason: 'blocked', phase: 'decision', outcome: 'pending', decision: 'remove', pids: [] }, env), false);
    assert.deepEqual(fs.readFileSync(logFile), before);
    const stale = new Date(Date.now() - 11000);
    fs.utimesSync(`${logFile}.lock`, stale, stale);
    assert.equal(logWorktreeRemoval({ ...legacy, reason: 'stale' }, env), true);
    assert.equal(fs.existsSync(`${logFile}.lock`), false, 'our lock is released after the write');
    assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop()).reason, 'stale');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rectrunc1: two child processes writing 200 lines each leave 400 parseable lines and no lock', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-parallel-'));
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const logFile = path.join(xdg, 'autopilot', 'worktree-removals.jsonl');
  const writer = path.join(root, 'writer.js');
  fs.writeFileSync(writer, `'use strict';
const { logWorktreeRemoval } = require(${JSON.stringify(path.join(__dirname, 'worktree-removal-log.js'))});
const env = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
const gone = ${JSON.stringify(path.join(root, 'gone-wt'))};
for (let i = 0; i < 200; i += 1) {
  if (!logWorktreeRemoval({ remover: 'w', path: gone, branch: 'b', reason: process.argv[2], lock: 'free', live_pids: [], outcome: 'removed' }, env)) process.exit(1);
}
`);
  const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: xdg };
  const { spawn } = require('node:child_process');
  const run = (tag) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [writer, tag], { env, stdio: 'pipe' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${tag} exit ${code}`))));
  });
  try {
    await Promise.all([run('a'), run('b')]);
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 400);
    for (const line of lines) JSON.parse(line);
    assert.equal(fs.existsSync(`${logFile}.lock`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('rmlog1-1225: rows written before the change (without the two fields) stay readable alongside new rows', () => {
  const fx = makeHeadProvFixture();
  try {
    fs.mkdirSync(path.dirname(fx.logFile), { recursive: true });
    const oldRow = JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', host: 'h', remover: 'old', path: '/gone', branch: 'b', reason: 'r', lock: 'free', live_pids: [], outcome: 'removed' });
    fs.writeFileSync(fx.logFile, `${oldRow}\n`);
    gitIn(fx.repo, fx.env, 'update-ref', 'refs/remotes/origin/develop', fx.base);
    const wt = fx.addWorktree('mixed', fx.base);
    logWorktreeRemoval({ remover: 't', path: wt, branch: 'lane/mixed', reason: 'mixed', lock: 'free', live_pids: [], outcome: 'removed' }, fx.env);
    const rows = fx.rows();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].head, undefined, 'the pre-existing row has no head field and still parses');
    assert.equal(rows[1].head, gitIn(wt, fx.env, 'rev-parse', 'HEAD'));
    assert.equal(rows[1].head_on_remote_trunk, true);
  } finally { fx.cleanup(); }
});

// --- diskrec2-1227: torn tails and live lock owners -----------------------------
const { spawn } = require('node:child_process');

function procStart(pid) {
  const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = text.lastIndexOf(')');
  return text.slice(close + 1).trim().split(/\s+/)[19];
}

function diskrecEnv(root) {
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  return { env: { PATH: process.env.PATH, HOME: path.join(root, 'home'), XDG_RUNTIME_DIR: xdg },
    logFile: path.join(xdg, 'autopilot', 'worktree-removals.jsonl'), xdg };
}
const diskrecEntry = (reason) => ({ remover: 't', path: '/gone-wt', branch: 'b', reason, lock: 'free', live_pids: [], outcome: 'removed' });

test('diskrec2: SIGKILLed writer leaves half line + lock; next write repairs, complete rows survive', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-diskrec2-kill-'));
  const { env, logFile } = diskrecEnv(root);
  const killer = path.join(root, 'killer.js');
  fs.writeFileSync(killer, `'use strict';
const fs = require('node:fs');
const { logWorktreeRemoval } = require(${JSON.stringify(path.join(__dirname, 'worktree-removal-log.js'))});
const env = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
const logFile = ${JSON.stringify(logFile)};
if (!logWorktreeRemoval({ remover: 't', path: '/gone-wt', branch: 'b', reason: 'complete-before-kill', lock: 'free', live_pids: [], outcome: 'removed' }, env)) process.exit(2);
fs.appendFileSync(logFile, '{"ts":"torn","reason":"half');
fs.writeFileSync(logFile + '.lock', 'other\\n', { mode: 0o600 });
process.kill(process.pid, 'SIGKILL');
`);
  try {
    const sig = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [killer], { env, stdio: 'pipe' });
      child.on('error', reject);
      child.on('exit', (_code, signal) => resolve(signal));
    });
    assert.equal(sig, 'SIGKILL');
    assert.equal(fs.existsSync(`${logFile}.lock`), true, 'killed writer leaves its lock behind');
    const stale = new Date(Date.now() - 11000);
    fs.utimesSync(`${logFile}.lock`, stale, stale);
    assert.equal(logWorktreeRemoval(diskrecEntry('after-kill'), env), true);
    const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.reason), ['complete-before-kill', 'after-kill']);
    assert.equal(fs.existsSync(`${logFile}.lock`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('diskrec2: complete JSON tail missing only its newline is kept, plus the new row', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-diskrec2-nl-'));
  const { env, logFile } = diskrecEnv(root);
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, JSON.stringify({ reason: 'complete-no-newline' }));
    assert.equal(logWorktreeRemoval(diskrecEntry('next'), env), true);
    const rows = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.reason), ['complete-no-newline', 'next']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('diskrec2: lock owned by a live process is never stolen, however old', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-diskrec2-live-'));
  const { env, logFile } = diskrecEnv(root);
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    assert.equal(logWorktreeRemoval(diskrecEntry('seed'), env), true);
    const before = fs.readFileSync(logFile);
    fs.writeFileSync(`${logFile}.lock`, `${JSON.stringify({ pid: sleeper.pid, start: procStart(sleeper.pid) })}\n`, { mode: 0o600 });
    const stale = new Date(Date.now() - 11000);
    fs.utimesSync(`${logFile}.lock`, stale, stale);
    assert.equal(logWorktreeRemoval(diskrecEntry('blocked'), env), false);
    assert.deepEqual(fs.readFileSync(logFile), before, 'live owner: file unchanged');
    assert.equal(fs.existsSync(`${logFile}.lock`), true, 'live owner: lock still there');
  } finally { sleeper.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('diskrec2: same pid with a different starttime is a recycled pid and is stolen at once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrl-diskrec2-recycle-'));
  const { env, logFile } = diskrecEnv(root);
  const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    assert.equal(logWorktreeRemoval(diskrecEntry('seed'), env), true);
    fs.writeFileSync(`${logFile}.lock`, `${JSON.stringify({ pid: sleeper.pid, start: '999999999' })}\n`, { mode: 0o600 });
    const t0 = Date.now();
    assert.equal(logWorktreeRemoval(diskrecEntry('stolen'), env), true);
    assert.ok(Date.now() - t0 < 1000, 'recycled pid must not wait out the 1s timeout');
    assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop()).reason, 'stolen');
  } finally { sleeper.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});
