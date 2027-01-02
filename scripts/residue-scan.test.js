'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
require('./lib/test-tmp').isolateTmp('residue-scan-');
const { scanWorktrees, scanTmpRoot, liveProcessUse, evaluateGitCandidate, buildLiveIndex } = require('./residue-scan.js');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-scan-test-'));
const HOME = path.join(SANDBOX, 'home'); fs.mkdirSync(HOME, { recursive: true });
const GITCFG = path.join(SANDBOX, 'gitconfig');
fs.writeFileSync(GITCFG, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = develop\n');
function env() {
  const e = { ...process.env, HOME, GIT_CONFIG_GLOBAL: GITCFG, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  delete e.GIT_DIR; delete e.GIT_WORK_TREE; return e;
}
function git(cwd, args) { const r = spawnSync('git', args, { cwd, env: env(), encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); }
function setupRepo() {
  const repo = path.join(SANDBOX, 'repo-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(repo); git(repo, ['init', '-q']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
  git(repo, ['add', '.gitignore']); git(repo, ['commit', '-qm', 'ignore']);
  return repo;
}
const scan = (repo) => scanWorktrees({ repo, integrationRef: 'HEAD', fetch: false, procRoot: '/proc' });

test('merged clean worktree is deletable_candidate with three readings', () => {
  const repo = setupRepo();
  const wt = path.join(SANDBOX, 'wt-merged'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const emptyProc = path.join(SANDBOX, 'empty-proc'); fs.mkdirSync(emptyProc, { recursive: true });
  const e = scanWorktrees({ repo, integrationRef: 'HEAD', fetch: false, procRoot: emptyProc }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'deletable_candidate', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, true); assert.equal(e.readings.clean.value, true); assert.equal(e.readings.live.value, false);
});

test('ignored file keeps worktree (clean reading covers ignored)', () => {
  const repo = setupRepo();
  const wt = path.join(SANDBOX, 'wt-ignored'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  fs.writeFileSync(path.join(wt, 'ignored.txt'), 'x\n');
  const e = scan(repo).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept'); assert.equal(e.readings.clean.value, false); assert.ok(e.blockers.includes('not_clean'));
});

test('unmerged commit keeps worktree; moving branch after verdict flips ancestor reading', () => {
  const repo = setupRepo();
  const wt = path.join(SANDBOX, 'wt-unmerged'); git(repo, ['worktree', 'add', '-q', wt, '-b', 'feature']);
  fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n'); git(wt, ['add', '.']); git(wt, ['commit', '-qm', 'unmerged']);
  let e = scan(repo).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept'); assert.equal(e.readings.ancestor.value, false);
  // Branch moves: merge feature into HEAD, rescan -> ancestor true again.
  git(repo, ['merge', '-q', '--no-ff', 'feature', '-m', 'merge']);
  e = scan(repo).entries.find((x) => x.path === wt);
  assert.equal(e.readings.ancestor.value, true, JSON.stringify(e));
});

test('live process cwd in worktree keeps it (actual use, not pid marker)', () => {
  const repo = setupRepo();
  const wt = path.join(SANDBOX, 'wt-live'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const child = spawn('sleep', ['30'], { cwd: wt, stdio: 'ignore', detached: true });
  try {
    const e = scan(repo).entries.find((x) => x.path === wt);
    assert.equal(e.verdict, 'kept'); assert.equal(e.readings.live.value, true); assert.ok(e.blockers.includes('in_use'));
  } finally { try { process.kill(-child.pid); } catch {} }
});

test('build-path / suffix changes are still dirty (no allowlist)', () => {
  const repo = setupRepo();
  const wt = path.join(SANDBOX, 'wt-builddirty'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  fs.mkdirSync(path.join(wt, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'node_modules', 'x.js'), 'x\n');
  fs.writeFileSync(path.join(wt, 'notes.bak'), 'x\n');
  const e = scan(repo).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept'); assert.equal(e.readings.clean.value, false); assert.ok(e.blockers.includes('not_clean'), JSON.stringify(e));
});

test('liveProcessUse: unreadable fd / over-cap fd list is unknown, not unused', () => {
  const target = path.join(SANDBOX, 'proc-target'); fs.mkdirSync(target, { recursive: true });
  const fake = path.join(SANDBOX, 'fake-proc-' + Math.random().toString(36).slice(2)); fs.mkdirSync(path.join(fake, '999'), { recursive: true });
  fs.symlinkSync(os.tmpdir(), path.join(fake, '999', 'cwd'));
  const fdDir = path.join(fake, '999', 'fd'); fs.mkdirSync(fdDir);
  for (let i = 0; i < 257; i++) fs.symlinkSync(os.tmpdir(), path.join(fdDir, String(i)));
  assert.equal(liveProcessUse(target, fake).value, null);
  fs.rmSync(fake, { recursive: true, force: true });
  const fake2 = path.join(SANDBOX, 'fake-proc2-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(path.join(fake2, '998', 'fd'), { recursive: true });
  const origReaddir = fs.readdirSync;
  fs.readdirSync = function (p, o) { if (String(p) === path.join(fake2, '998', 'fd')) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return origReaddir.call(this, p, o); };
  try { assert.equal(liveProcessUse(target, fake2).value, null); } finally { fs.readdirSync = origReaddir; fs.rmSync(fake2, { recursive: true, force: true }); }
});

function oldDir(root, name, now) {
  const p = path.join(root, name); fs.mkdirSync(p, { recursive: true });
  const old = new Date(now - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(p, old, old); return p;
}
test('--root: recent descendant keeps dir idle-false; live/unknown proc keeps stale_candidate out', () => {
  const now = Date.now();
  const root = path.join(SANDBOX, 'root-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const p1 = oldDir(root, 'old-desc', now);
  fs.writeFileSync(path.join(p1, 'out.txt'), 'recent\n'); // descendant mtime = now
  const oldDate = new Date(now - 3 * 24 * 60 * 60 * 1000); fs.utimesSync(p1, oldDate, oldDate); // parent old again: descendant must decide
  const p2 = oldDir(root, 'old-live', now);
  const child = spawn('sleep', ['30'], { cwd: p2, stdio: 'ignore', detached: true });
  try {
    const byPath = Object.fromEntries(scanTmpRoot({ root, now }).entries.map((e) => [e.path, e]));
    assert.equal(byPath[p1].verdict, 'kept'); assert.ok(byPath[p1].blockers.includes('not_idle'), JSON.stringify(byPath[p1]));
    assert.equal(byPath[p2].verdict, 'kept'); assert.equal(byPath[p2].readings.live.value, true); assert.ok(byPath[p2].blockers.includes('in_use'), JSON.stringify(byPath[p2]));
    const unknown = scanTmpRoot({ root, now, procRoot: path.join(SANDBOX, 'nope-proc') }).entries.find((e) => e.path === p2);
    assert.equal(unknown.verdict, 'kept'); assert.equal(unknown.readings.live.value, null); assert.ok(unknown.blockers.includes('use_unknown'));
  } finally { try { process.kill(-child.pid); } catch {} }
  // Fully old + no live use -> stale_candidate.
  const root2 = path.join(SANDBOX, 'root2-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root2, { recursive: true });
  const p3 = oldDir(root2, 'old-idle', now);
  const emptyProc = path.join(SANDBOX, 'empty-proc2'); fs.mkdirSync(emptyProc, { recursive: true });
  assert.equal(scanTmpRoot({ root: root2, now, procRoot: emptyProc }).entries.find((e) => e.path === p3).verdict, 'stale_candidate');
  // Unreadable subtree -> age unknown, kept (not stale_candidate).
  const root3 = path.join(SANDBOX, 'root3-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root3, { recursive: true });
  const p4 = oldDir(root3, 'old-hidden', now);
  const sub = path.join(p4, 'sub'); fs.mkdirSync(sub); fs.writeFileSync(path.join(sub, 'fresh.txt'), 'x\n');
  fs.utimesSync(p4, oldDate, oldDate);
  const origReaddir2 = fs.readdirSync;
  fs.readdirSync = function (p, o) { if (String(p) === sub) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return origReaddir2.call(this, p, o); };
  try {
    const e4 = scanTmpRoot({ root: root3, now, procRoot: emptyProc }).entries.find((e) => e.path === p4);
    assert.equal(e4.verdict, 'kept'); assert.equal(e4.readings.age.value, null); assert.ok(e4.blockers.includes('age_unknown'), JSON.stringify(e4));
  } finally { fs.readdirSync = origReaddir2; }
  // Non-UTF-8 descendant filename -> age unknown, kept.
  const root4 = path.join(SANDBOX, 'root4-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root4, { recursive: true });
  const p5 = oldDir(root4, 'old-nonutf8', now);
  fs.writeFileSync(Buffer.concat([Buffer.from(p5), Buffer.from(path.sep), Buffer.from([0xff, 0xfe])]), 'recent\n');
  fs.utimesSync(p5, oldDate, oldDate);
  const e5 = scanTmpRoot({ root: root4, now, procRoot: emptyProc }).entries.find((e) => e.path === p5);
  assert.equal(e5.verdict, 'kept'); assert.equal(e5.readings.age.value, null); assert.ok(e5.blockers.includes('age_unknown'), JSON.stringify(e5));
});
function makeStaleOriginDevelop(repo) {
  // Local remote-tracking ref only, plus a dead origin so fetch fails fast
  // without any network. The ref points at HEAD, so a stale read would
  // wrongly report ancestor=true.
  git(repo, ['remote', 'add', 'origin', path.join(SANDBOX, 'no-such-origin-' + Math.random().toString(36).slice(2))]);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
}
const emptyProc = () => { const p = path.join(SANDBOX, 'empty-proc-' + Math.random().toString(36).slice(2)); fs.mkdirSync(p, { recursive: true }); return p; };

test('fetch failure keeps worktree: ancestor unknown, fetch_failed blocker', () => {
  const repo = setupRepo(); makeStaleOriginDevelop(repo);
  const wt = path.join(SANDBOX, 'wt-fetchfail'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const e = scanWorktrees({ repo, integrationRef: 'origin/develop', fetch: true, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.ok(e.blockers.includes('fetch_failed'), JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
});

test('--no-fetch with remote-tracking ref: ancestor unknown, kept', () => {
  const repo = setupRepo(); makeStaleOriginDevelop(repo);
  const wt = path.join(SANDBOX, 'wt-nofetch-remote'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const e = scanWorktrees({ repo, integrationRef: 'origin/develop', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
  assert.match(e.readings.ancestor.evidence, /fetch skipped/);
  assert.ok(e.blockers.includes('not_ancestor'), JSON.stringify(e));
});

test('--no-fetch default resolution to stale origin/develop: ancestor unknown, kept', () => {
  const repo = setupRepo(); makeStaleOriginDevelop(repo);
  const wt = path.join(SANDBOX, 'wt-nofetch-default'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const r = scanWorktrees({ repo, fetch: false, procRoot: emptyProc() });
  assert.equal(r.integration_ref, 'origin/develop');
  const e = r.entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
});

test('--no-fetch with remotes/ prefix or bare remote name: ancestor unknown, kept', () => {
  const repo = setupRepo(); makeStaleOriginDevelop(repo);
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']);
  const wt = path.join(SANDBOX, 'wt-nofetch-remotes-prefix'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  let e = scanWorktrees({ repo, integrationRef: 'remotes/origin/develop', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
  e = scanWorktrees({ repo, integrationRef: 'origin', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
});

test('--no-fetch with rev-expression or unfetched remote ref: ancestor unknown, kept', () => {
  const repo = setupRepo(); makeStaleOriginDevelop(repo); // only refs/remotes/origin/develop exists
  const wt = path.join(SANDBOX, 'wt-nofetch-revexpr'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  let e = scanWorktrees({ repo, integrationRef: 'origin/develop~1', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
  e = scanWorktrees({ repo, integrationRef: 'origin/main', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
});

test('--no-fetch with slash-containing remote name (rev-expression / unfetched): ancestor unknown, kept', () => {
  const repo = setupRepo();
  git(repo, ['remote', 'add', 'corp/origin', path.join(SANDBOX, 'no-such-origin-slash-' + Math.random().toString(36).slice(2))]);
  git(repo, ['update-ref', 'refs/remotes/corp/origin/develop', 'HEAD']);
  const wt = path.join(SANDBOX, 'wt-nofetch-slash-remote'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  let e = scanWorktrees({ repo, integrationRef: 'corp/origin/develop~1', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
  e = scanWorktrees({ repo, integrationRef: 'corp/origin/main', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.verdict, 'kept', JSON.stringify(e));
  assert.equal(e.readings.ancestor.value, null); assert.equal(e.readings.ancestor.error, true);
});

test('--no-fetch with local branch ref still judges ancestor', () => {
  const repo = setupRepo();
  const wt = path.join(SANDBOX, 'wt-nofetch-local'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const e = scanWorktrees({ repo, integrationRef: 'develop', fetch: false, procRoot: emptyProc() }).entries.find((x) => x.path === wt);
  assert.equal(e.readings.ancestor.value, true, JSON.stringify(e));
  assert.equal(e.verdict, 'deletable_candidate', JSON.stringify(e));
});
test('main checkout always kept; unreadable proc root is fail-closed unknown', () => {
  const repo = setupRepo();
  const e = scan(repo).entries[0];
  assert.equal(e.kind, 'main_checkout'); assert.equal(e.verdict, 'kept'); assert.equal(e.route_to, null);
  const wt = path.join(SANDBOX, 'wt-noproc'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const e2 = scanWorktrees({ repo, integrationRef: 'HEAD', fetch: false, procRoot: path.join(SANDBOX, 'nope') }).entries.find((x) => x.path === wt);
  assert.equal(e2.readings.live.value, null); // unreadable proc root -> unknown, not false
  assert.ok(e2.readings.live.error);
  assert.ok(e2.blockers.includes('use_unknown'), JSON.stringify(e2));
});

// -- pid 1 host-systemd EACCES exception (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K) --
// The exception fires only when pid 1 under procRoot is the host's own systemd
// seen from the host's initial namespaces; every red case below stays null.

// Fresh fake procRoot under SANDBOX per call. pidNs/userNs: self/ns/{pid,user}
// symlink target or null (not created). comm: 1/comm content or null (not
// created). pids: { '<pid>': { cwd: <path> } } — <pid>/fd/ is always created as
// a dir; cwd is a real symlink only when cwd is given (null = absent, so a real
// read would ENOENT; denials below override per path).
function makeFakeProc({ pidNs, userNs, comm, pids = {} }) {
  const fake = path.join(SANDBOX, 'fakehost-proc-' + Math.random().toString(36).slice(2));
  fs.mkdirSync(fake, { recursive: true });
  if (pidNs !== null) { fs.mkdirSync(path.join(fake, 'self', 'ns'), { recursive: true }); fs.symlinkSync(pidNs, path.join(fake, 'self', 'ns', 'pid')); }
  if (userNs !== null) { fs.mkdirSync(path.join(fake, 'self', 'ns'), { recursive: true }); fs.symlinkSync(userNs, path.join(fake, 'self', 'ns', 'user')); }
  if (comm !== null) { fs.mkdirSync(path.join(fake, '1'), { recursive: true }); fs.writeFileSync(path.join(fake, '1', 'comm'), comm); }
  for (const [pid, spec] of Object.entries(pids)) {
    const base = path.join(fake, pid);
    fs.mkdirSync(path.join(base, 'fd'), { recursive: true });
    if (spec.cwd) fs.symlinkSync(spec.cwd, path.join(base, 'cwd'));
  }
  return fake;
}
const HOST_PID_NS = 'pid:[4026531836]';
const HOST_USER_NS = 'user:[4026531837]';
const hostOpts = (over = {}) => ({ pidNs: HOST_PID_NS, userNs: HOST_USER_NS, comm: 'systemd\n', ...over });
// Swap fs.readlinkSync (<fake>/<pid>/cwd) / fs.readdirSync (<fake>/<pid>/fd) to
// throw Error{code} for the named pids; every other call passes through to the
// original; both are restored in finally.
function withProcDenials(fake, cwdCodes, fdCodes, fn) {
  const origReadlink = fs.readlinkSync;
  const origReaddir = fs.readdirSync;
  fs.readlinkSync = function (p, ...rest) {
    for (const [pid, code] of Object.entries(cwdCodes || {})) {
      if (String(p) === path.join(fake, pid, 'cwd')) { const e = new Error('denied'); e.code = code; throw e; }
    }
    return origReadlink.call(this, p, ...rest);
  };
  fs.readdirSync = function (p, ...rest) {
    for (const [pid, code] of Object.entries(fdCodes || {})) {
      if (String(p) === path.join(fake, pid, 'fd')) { const e = new Error('denied'); e.code = code; throw e; }
    }
    return origReaddir.call(this, p, ...rest);
  };
  try { return fn(); }
  finally { fs.readlinkSync = origReadlink; fs.readdirSync = origReaddir; }
}
const freshTarget = (name) => { const t = path.join(SANDBOX, name); fs.mkdirSync(t, { recursive: true }); return t; };

test('liveProcessUse: host systemd pid 1 EACCES on cwd+fd is expected, not unknown', () => {
  const target = freshTarget('case1-target');
  const fake = makeFakeProc(hostOpts({ pids: { '1': { cwd: null } } }));
  withProcDenials(fake, { '1': 'EACCES' }, { '1': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, false);
  });
});

test('liveProcessUse: non-initial pid namespace (bwrap --unshare-pid) keeps pid 1 EACCES unknown', () => {
  const target = freshTarget('case2-target');
  const fake = makeFakeProc(hostOpts({ pidNs: 'pid:[4026539797]', pids: { '1': { cwd: null } } }));
  withProcDenials(fake, { '1': 'EACCES' }, { '1': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: non-initial user namespace (bwrap sandbox) keeps pid 1 EACCES unknown', () => {
  const target = freshTarget('case3-target');
  const fake = makeFakeProc(hostOpts({ userNs: 'user:[4026539797]', pids: { '1': { cwd: null } } }));
  withProcDenials(fake, { '1': 'EACCES' }, { '1': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: pid 1 comm is not systemd keeps EACCES unknown', () => {
  const target = freshTarget('case4-target');
  const fake = makeFakeProc(hostOpts({ comm: 'bwrap\n', pids: { '1': { cwd: null } } }));
  withProcDenials(fake, { '1': 'EACCES' }, { '1': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: a missing host marker (pid ns / user ns / 1 comm) keeps EACCES unknown', () => {
  const target = freshTarget('case5-target');
  for (const over of [{ pidNs: null }, { userNs: null }, { comm: null }]) {
    const fake = makeFakeProc(hostOpts({ ...over, pids: { '1': { cwd: null } } }));
    withProcDenials(fake, { '1': 'EACCES' }, { '1': 'EACCES' }, () => {
      assert.equal(liveProcessUse(target, fake).value, null, JSON.stringify(over));
    });
  }
});

test('liveProcessUse: EACCES on a non-1 pid stays unknown even under host conditions', () => {
  const target = freshTarget('case6-target');
  const fake = makeFakeProc(hostOpts({ pids: { '1': { cwd: os.tmpdir() }, '2': { cwd: null } } }));
  withProcDenials(fake, { '2': 'EACCES' }, { '2': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: non-EACCES code on pid 1 (EIO) stays unknown under host conditions', () => {
  const target = freshTarget('case7-target');
  const fake = makeFakeProc(hostOpts({ pids: { '1': { cwd: null } } }));
  withProcDenials(fake, { '1': 'EIO' }, { '1': 'EIO' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: only pid 1 fd EACCES (cwd readable, outside target) is false under host conditions', () => {
  const target = freshTarget('case8-target');
  const fake = makeFakeProc(hostOpts({ pids: { '1': { cwd: os.tmpdir() } } }));
  withProcDenials(fake, {}, { '1': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, false);
  });
});

test('liveProcessUse: host pid 1 EACCES ignored while another pid cwd inside target is true', () => {
  const target = freshTarget('case9-target');
  const fake = makeFakeProc(hostOpts({ pids: { '1': { cwd: null }, '77': { cwd: target } } }));
  withProcDenials(fake, { '1': 'EACCES' }, { '1': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, true);
  });
});

// -- v2 narrow EACCES exceptions (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K) --
// Two new exceptions join the host-systemd one, both gated on the host's
// initial namespaces: kernel threads by the PF_KTHREAD flag in stat, and
// another account's processes only for a worktree under
// skipForeignUnder that is 24h idle and unmentioned by everything readable.

// Write the meta files read by isKernelThread / isForeignProc / foreignProbe
// under <fake>/<pid>/; null = not created.
function writeProcMeta(fake, pid, { stat = null, status = null, cmdline = null }) {
  const base = path.join(fake, pid);
  fs.mkdirSync(base, { recursive: true });
  if (stat !== null) fs.writeFileSync(path.join(base, 'stat'), stat);
  if (status !== null) fs.writeFileSync(path.join(base, 'status'), status);
  if (cmdline !== null) fs.writeFileSync(path.join(base, 'cmdline'), cmdline);
}
const KTHREAD_STAT = '2 (kthreadd) S 0 0 0 0 -1 2129984 0 0\n';
const PROC_STAT = '500 (x) S 1 1 1 0 -1 4194304 0 0\n';
// Must differ from the runner's own uid, including when the suite runs as root.
const OTHER = process.getuid() + 1;
const FOREIGN_UID = `Uid:\t${OTHER}\t${OTHER}\t${OTHER}\t${OTHER}\n`;
const OWN_UID = `Uid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`;

// Scope dir with a tree (plus one file) strictly under it, and a separate
// gitDir dir. Content first, then tree/file/gitDir mtimes set to hoursAgo.
function oldForeignTree(name, { fileAgeHours = null } = {}) {
  const scope = path.join(SANDBOX, 'scope-' + name);
  fs.mkdirSync(scope, { recursive: true });
  const tree = path.join(scope, 'tree-' + name);
  fs.mkdirSync(tree, { recursive: true });
  const f = path.join(tree, 'w.txt');
  fs.writeFileSync(f, 'old\n');
  const gitDir = path.join(SANDBOX, 'gitdir-' + name);
  fs.mkdirSync(gitDir, { recursive: true });
  const old = new Date(Date.now() - 25 * 3600000);
  for (const p of [tree, f, gitDir]) fs.utimesSync(p, old, old);
  if (fileAgeHours !== null) {
    const fAge = new Date(Date.now() - fileAgeHours * 3600000);
    fs.utimesSync(f, fAge, fAge);
  }
  return { scope, tree, gitDir };
}

test('liveProcessUse: kernel thread (PF_KTHREAD in stat) with EACCES cwd/fd is expected, not unknown', () => {
  const target = freshTarget('kth-flag-target');
  const fake = makeFakeProc(hostOpts({ pids: { '2': { cwd: null } } }));
  writeProcMeta(fake, '2', { stat: KTHREAD_STAT });
  withProcDenials(fake, { '2': 'EACCES' }, { '2': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, false);
  });
});

test('liveProcessUse: empty cmdline without PF_KTHREAD flag is not a kernel thread (null)', () => {
  const target = freshTarget('kth-noflag-target');
  const fake = makeFakeProc(hostOpts({ pids: { '500': { cwd: null } } }));
  writeProcMeta(fake, '500', { stat: PROC_STAT, cmdline: '' });
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: kernel thread seen from a non-initial user or pid namespace stays null', () => {
  for (const over of [{ userNs: 'user:[4026539797]' }, { pidNs: 'pid:[4026539797]' }]) {
    const target = freshTarget(`kth-ns-${over.userNs ? 'user' : 'pid'}-target`);
    const fake = makeFakeProc(hostOpts({ ...over, pids: { '2': { cwd: null } } }));
    writeProcMeta(fake, '2', { stat: KTHREAD_STAT });
    withProcDenials(fake, { '2': 'EACCES' }, { '2': 'EACCES' }, () => {
      assert.equal(liveProcessUse(target, fake).value, null, JSON.stringify(over));
    });
  }
});

test('liveProcessUse: unreadable kthread stat is not a kernel thread (null)', () => {
  const target = freshTarget('kth-nostat-target');
  const fake = makeFakeProc(hostOpts({ pids: { '2': { cwd: null } } }));
  // No <pid>/stat file: isKernelThread's read throws, the flag is unknown.
  withProcDenials(fake, { '2': 'EACCES' }, { '2': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: foreign proc (EACCES cwd/fd) in scope, 25h idle, unrelated cmdline is false', () => {
  const { scope, tree, gitDir } = oldForeignTree('f1');
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, false);
  });
});

test('liveProcessUse: foreign proc cmdline mentioning the tree is inuse (true)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f2');
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: `${tree} --flag` });
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    const r = liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] });
    assert.equal(r.value, true, JSON.stringify(r));
    assert.equal(r.pid, 500);
  });
});

test('liveProcessUse: foreign proc exe link pointing into the tree is inuse (true)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f3');
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
  fs.symlinkSync(path.join(tree, 'w.txt'), path.join(fake, '500', 'exe'));
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    const r = liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] });
    assert.equal(r.value, true, JSON.stringify(r));
    assert.equal(r.pid, 500);
  });
});

test('liveProcessUse: foreign proc maps content mentioning the tree is inuse (true)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f4');
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
  fs.writeFileSync(path.join(fake, '500', 'maps'), `${tree}/w.txt r--p 00000000 00:00 0\n`);
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    const r = liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] });
    assert.equal(r.value, true, JSON.stringify(r));
    assert.equal(r.pid, 500);
  });
});

test('liveProcessUse: tree file written 23h ago is not 24h idle (null)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f5', { fileAgeHours: 23 });
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null);
  });
});

test('liveProcessUse: foreign exemption needs strict under-scope and the flag (three nulls)', () => {
  // Tree NOT under the scope dir, 25h idle: out of scope -> null.
  const scope = path.join(SANDBOX, 'scope-f6'); fs.mkdirSync(scope, { recursive: true });
  const tree = path.join(SANDBOX, 'tree-f6-out'); fs.mkdirSync(tree);
  const f = path.join(tree, 'w.txt'); fs.writeFileSync(f, 'old\n');
  const gitDir = path.join(SANDBOX, 'gitdir-f6'); fs.mkdirSync(gitDir);
  const old = new Date(Date.now() - 25 * 3600000);
  for (const p of [tree, f, gitDir]) fs.utimesSync(p, old, old);
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
  withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
    assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null, 'tree outside every scope dir');
    assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [tree] }).value, null, 'scope equals the tree itself (not strictly under)');
    assert.equal(liveProcessUse(tree, fake, { gitDir }).value, null, 'no skipForeignUnder given');
  });
});

test('liveProcessUse: a process of our own account (any Uid column ours) is not foreign (null)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f7');
  const u = process.getuid();
  for (const status of [
    `Uid:\t${u}\t0\t0\t0\n`,
    `Uid:\t0\t${u}\t0\t0\n`,
    `Uid:\t0\t0\t${u}\t0\n`,
    `Uid:\t0\t0\t0\t${u}\n`,
  ]) {
    const fake = makeFakeProc(hostOpts());
    writeProcMeta(fake, '500', { stat: PROC_STAT, status, cmdline: '/bin/irrelevant' });
    withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
      assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null, status);
    });
  }
  assert.notEqual(OWN_UID, FOREIGN_UID); // sanity: the fixtures actually differ
});

test('liveProcessUse: the foreign exemption never fires outside the host initial namespaces (null)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f8');
  for (const over of [{ userNs: 'user:[4026539797]' }, { pidNs: 'pid:[4026539797]' }]) {
    const fake = makeFakeProc(hostOpts({ ...over }));
    writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
    withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
      assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null, JSON.stringify(over));
    });
  }
});

test('liveProcessUse: foreign probe cmdline read EIO is unknown, so EACCES is not excused (null)', () => {
  const { scope, tree, gitDir } = oldForeignTree('f9');
  const fake = makeFakeProc(hostOpts());
  writeProcMeta(fake, '500', { stat: PROC_STAT, status: FOREIGN_UID, cmdline: '/bin/irrelevant' });
  const cmdlinePath = path.join(fake, '500', 'cmdline');
  const origRead = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === cmdlinePath) { const e = new Error('io error'); e.code = 'EIO'; throw e; }
    return origRead.call(this, p, ...rest);
  };
  try {
    withProcDenials(fake, { '500': 'EACCES' }, { '500': 'EACCES' }, () => {
      assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null);
    });
  } finally { fs.readFileSync = origRead; }
});

test('scanWorktrees: skipForeignUnder adds foreign_skip_scope in/out; a dirty tree stays kept with not_clean', () => {
  const repo = setupRepo();
  const scope = path.join(SANDBOX, 'scope-s1'); fs.mkdirSync(scope, { recursive: true });
  const wtIn = path.join(scope, 'wt-s1-in'); git(repo, ['worktree', 'add', '-q', wtIn, 'HEAD']);
  const wtOut = path.join(SANDBOX, 'wt-s1-out'); git(repo, ['worktree', 'add', '-q', wtOut, 'HEAD']);
  fs.writeFileSync(path.join(wtIn, 'stray.txt'), 'x\n'); // untracked -> not clean
  const r = scanWorktrees({ repo, integrationRef: 'HEAD', fetch: false, procRoot: emptyProc(), skipForeignUnder: [scope] });
  const eIn = r.entries.find((x) => x.path === wtIn);
  assert.equal(eIn.foreign_skip_scope, 'in_scope', JSON.stringify(eIn));
  assert.equal(eIn.verdict, 'kept', JSON.stringify(eIn));
  assert.equal(eIn.readings.clean.value, false);
  assert.ok(eIn.blockers.includes('not_clean'), JSON.stringify(eIn));
  const eOut = r.entries.find((x) => x.path === wtOut);
  assert.equal(eOut.foreign_skip_scope, 'out_of_scope', JSON.stringify(eOut));
  const r2 = scanWorktrees({ repo, integrationRef: 'HEAD', fetch: false, procRoot: emptyProc() });
  assert.equal(r2.entries.find((x) => x.path === wtIn).foreign_skip_scope, undefined, 'field absent without the flag');
});

// -- v2 own-account zombies and residents (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K) --
// Two more EACCES exceptions, host view only: an own-account zombie holding
// nothing (stat state Z and no other thread left under task/) is excused even
// without skipForeignUnder; an own-account resident (systemd --user, (sd-pam),
// ssh-agent, each matched by full argv[0] plus parent under our own
// `systemd --user`) needs the same scope rules as foreign procs.

const ZOMBIE_STAT = '60 (bash) Z 1 1 1 0 -1 4228364 0 0\n';
// Our own `systemd --user` under the host's pid 1; itself readable (cwd points
// outside any target, empty fd) so it can serve as the residents' parent.
const SYSTEMD_USER = { ppid: '1', comm: 'systemd', cmdline: '/usr/lib/systemd/systemd\0--user\0', cwd: os.tmpdir() };
const RESIDENTS = [
  ['50', SYSTEMD_USER],
  ['51', { ppid: '50', comm: '(sd-pam)', cmdline: '(sd-pam)\0' }],
  ['52', { ppid: '50', comm: 'ssh-agent', cmdline: '/usr/bin/ssh-agent\0' }],
];
// Write a full own-account process entry: status (Name + PPid line + four-column
// Uid), comm, NUL-separated and NUL-terminated cmdline, and optionally stat,
// task/<tid> dirs, a cwd symlink (null = absent), and an empty fd dir.
function writeOwnProc(fake, pid, { ppid, comm, cmdline, stat = null, taskTids = null, cwd = null }) {
  const base = path.join(fake, pid);
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'status'), `Name:\t${comm}\nPPid:\t${ppid}\n${OWN_UID}`);
  fs.writeFileSync(path.join(base, 'comm'), `${comm}\n`);
  fs.writeFileSync(path.join(base, 'cmdline'), cmdline);
  if (stat !== null) fs.writeFileSync(path.join(base, 'stat'), stat);
  if (taskTids !== null) for (const tid of taskTids) fs.mkdirSync(path.join(base, 'task', tid), { recursive: true });
  if (cwd !== null) fs.symlinkSync(cwd, path.join(base, 'cwd'));
  fs.mkdirSync(path.join(base, 'fd'), { recursive: true });
}
// Fake with the host markers (pid 1 comm 'systemd\n'), the readable 50 parent,
// and the resident under test; pid === '50' tests the parent itself.
function residentFake(pid) {
  const fake = makeFakeProc(hostOpts());
  writeOwnProc(fake, '50', SYSTEMD_USER);
  const spec = RESIDENTS.find(([p]) => p === pid);
  if (spec && pid !== '50') writeOwnProc(fake, pid, spec[1]);
  return fake;
}
const zombieSpec = (taskTids) => ({ ppid: '1', comm: 'bash', cmdline: '', stat: ZOMBIE_STAT, taskTids });

test('liveProcessUse: own-account zombie left with only its own tid, EACCES cwd/fd, no skipForeignUnder is expected (false)', () => {
  const target = freshTarget('zom-1-target');
  const fake = makeFakeProc(hostOpts());
  writeOwnProc(fake, '60', zombieSpec(['60']));
  withProcDenials(fake, { '60': 'EACCES' }, { '60': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, false);
  });
});

test('liveProcessUse: zombie with a surviving thread (second tid under task) stays unknown (null)', () => {
  const target = freshTarget('zom-2-target');
  const fake = makeFakeProc(hostOpts());
  writeOwnProc(fake, '60', zombieSpec(['60', '61']));
  withProcDenials(fake, { '60': 'EACCES' }, { '60': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: zombie without a task dir cannot be proven empty (null)', () => {
  const target = freshTarget('zom-3-target');
  const fake = makeFakeProc(hostOpts());
  writeOwnProc(fake, '60', zombieSpec(null));
  withProcDenials(fake, { '60': 'EACCES' }, { '60': 'EACCES' }, () => {
    assert.equal(liveProcessUse(target, fake).value, null);
  });
});

test('liveProcessUse: own-account residents (systemd --user, (sd-pam), ssh-agent) EACCES cwd/fd are expected, not unknown (false)', () => {
  const { scope, tree, gitDir } = oldForeignTree('res-1');
  for (const [pid] of RESIDENTS) {
    const fake = residentFake(pid);
    withProcDenials(fake, { [pid]: 'EACCES' }, { [pid]: 'EACCES' }, () => {
      assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, false, pid);
    });
  }
});

test('liveProcessUse: resident with the wrong parent is not known (three nulls)', () => {
  const { scope, tree, gitDir } = oldForeignTree('res-2');
  const cases = [
    ['51', { ppid: '1', comm: '(sd-pam)', cmdline: '(sd-pam)\0' }],
    ['52', { ppid: '1', comm: 'ssh-agent', cmdline: '/usr/bin/ssh-agent\0' }],
    ['50', { ppid: '2', comm: 'systemd', cmdline: '/usr/lib/systemd/systemd\0--user\0', cwd: os.tmpdir() }],
  ];
  for (const [pid, spec] of cases) {
    const fake = makeFakeProc(hostOpts());
    if (pid !== '50') writeOwnProc(fake, '50', SYSTEMD_USER);
    writeOwnProc(fake, pid, spec);
    withProcDenials(fake, { [pid]: 'EACCES' }, { [pid]: 'EACCES' }, () => {
      assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null, pid);
    });
  }
});

test('liveProcessUse: own-account residents outside the skipForeignUnder scope stay unknown (three nulls)', () => {
  // 25h idle tree NOT under the scope dir: scope rules fail, names do not count.
  const scope = path.join(SANDBOX, 'scope-res-3'); fs.mkdirSync(scope, { recursive: true });
  const tree = path.join(SANDBOX, 'tree-res-3-out'); fs.mkdirSync(tree);
  const f = path.join(tree, 'w.txt'); fs.writeFileSync(f, 'old\n');
  const gitDir = path.join(SANDBOX, 'gitdir-res-3'); fs.mkdirSync(gitDir);
  const old = new Date(Date.now() - 25 * 3600000);
  for (const p of [tree, f, gitDir]) fs.utimesSync(p, old, old);
  for (const [pid] of RESIDENTS) {
    const fake = residentFake(pid);
    withProcDenials(fake, { [pid]: 'EACCES' }, { [pid]: 'EACCES' }, () => {
      assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null, pid);
    });
  }
});

test('liveProcessUse: ssh-agent whose cmdline mentions the tree is inuse (true)', () => {
  const { scope, tree, gitDir } = oldForeignTree('res-4');
  const fake = residentFake('52');
  fs.writeFileSync(path.join(fake, '52', 'cmdline'), `/usr/bin/ssh-agent\0${tree}\0`);
  withProcDenials(fake, { '52': 'EACCES' }, { '52': 'EACCES' }, () => {
    const r = liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] });
    assert.equal(r.value, true, JSON.stringify(r));
    assert.equal(r.pid, 52);
  });
});

// ---------- list subcommand ----------
function listRootRepo(root, name = 'repo') {
  const repo = path.join(root, name); fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base']);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  return repo;
}
function runList(root, extra = [], envOverride) {
  const out = path.join(SANDBOX, 'list-out-' + Math.random().toString(36).slice(2), 'latest.tsv');
  const proc = emptyProc();
  const r = spawnSync('node', ['scripts/residue-scan.js', 'list', '--root', root, '--out', out, '--proc-root', proc, ...extra],
    { encoding: 'utf8', env: envOverride || process.env });
  assert.equal(r.status, 0, r.stderr);
  const lines = fs.readFileSync(out, 'utf8').trimEnd().split('\n');
  const rows = lines.slice(0, -1).map((l) => { const f = l.split('\t'); return { fields: f, path: f[0], kind: f[1], verdict: f[2], reason: f[3], head: f[4], ticket: f[5], size_mb: f[6] }; });
  return { r, out, lines, rows };
}
function snapshot(root) {
  const out = [];
  const rec = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); out.push(p); if (e.isDirectory() && !e.isSymbolicLink()) rec(p); } };
  rec(root); return out.sort();
}

test('list a: run leaves every scanned file in place', () => {
  const root = path.join(SANDBOX, 'list-a-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  git(repo, ['worktree', 'add', '-q', path.join(root, 'wt'), 'HEAD']);
  const before = snapshot(root);
  runList(root);
  assert.deepEqual(snapshot(root), before);
});

test('list b: 7 TAB fields, #end count matches, no temp file left', () => {
  const root = path.join(SANDBOX, 'list-b-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  listRootRepo(root);
  const { out, lines, rows } = runList(root);
  for (const l of lines.slice(0, -1)) assert.equal(l.split('\t').length, 7, l);
  assert.match(lines[lines.length - 1], /^#end \d+ \d{4}-\d{2}-\d{2}T/);
  assert.equal(Number(lines[lines.length - 1].split(' ')[1]), rows.length);
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['latest.tsv']);
});

test('list c: clone borrowed via alternates is keep with borrowed=yes', () => {
  const root = path.join(SANDBOX, 'list-c-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const victim = listRootRepo(root, 'victim');
  const borrower = path.join(root, 'borrower'); fs.mkdirSync(borrower);
  git(borrower, ['init', '-q', '-b', 'develop']);
  fs.writeFileSync(path.join(borrower, 'b.txt'), 'b\n'); git(borrower, ['add', '.']); git(borrower, ['commit', '-qm', 'borrower']);
  fs.writeFileSync(path.join(borrower, '.git', 'objects', 'info', 'alternates'), path.join(victim, '.git', 'objects') + '\n');
  const row = runList(root).rows.find((x) => x.path === victim);
  assert.equal(row.verdict, 'keep', JSON.stringify(row)); assert.match(row.reason, /borrowed/);
});

test('list d: clone with a registered worktree is keep', () => {
  const root = path.join(SANDBOX, 'list-d-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  git(repo, ['worktree', 'add', '-q', path.join(root, 'wt'), 'HEAD']);
  const row = runList(root).rows.find((x) => x.path === repo);
  assert.equal(row.verdict, 'keep', JSON.stringify(row));
});

test('list e: newline path is omitted and counted on stderr', () => {
  const root = path.join(SANDBOX, 'list-e-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(root, 'bad\nname')); fs.writeFileSync(path.join(root, 'bad\nname', 'x.txt'), 'x\n');
  const { r, rows } = runList(root);
  assert.equal(rows.some((x) => x.path.includes('\n')), false);
  assert.match(r.stderr, /skipped_unprintable_paths=1/);
});

test('list f: clean merged worktree delete; unmerged ask; .log only delete; .js ask', () => {
  const root = path.join(SANDBOX, 'list-f-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const clean = path.join(root, 'wt-clean'); git(repo, ['worktree', 'add', '-q', clean, 'HEAD']);
  const unmerged = path.join(root, 'wt-unmerged'); git(repo, ['worktree', 'add', '-q', unmerged, '-b', 'feat-x']);
  fs.writeFileSync(path.join(unmerged, 'b.txt'), 'b\n'); git(unmerged, ['add', '.']); git(unmerged, ['commit', '-qm', 'unmerged']);
  const logOnly = path.join(root, 'wt-log'); git(repo, ['worktree', 'add', '-q', logOnly, 'HEAD']);
  fs.writeFileSync(path.join(logOnly, 'run.log'), 'log\n');
  const jsOnly = path.join(root, 'wt-js'); git(repo, ['worktree', 'add', '-q', jsOnly, 'HEAD']);
  fs.writeFileSync(path.join(jsOnly, 'new.js'), 'x\n');
  const byPath = Object.fromEntries(runList(root).rows.map((x) => [x.path, x]));
  assert.equal(byPath[clean].verdict, 'delete', JSON.stringify(byPath[clean]));
  assert.equal(byPath[unmerged].verdict, 'ask', JSON.stringify(byPath[unmerged]));
  assert.match(byPath[unmerged].reason, /1 unique commits/);
  assert.equal(byPath[logOnly].verdict, 'delete', JSON.stringify(byPath[logOnly]));
  assert.equal(byPath[jsOnly].verdict, 'ask', JSON.stringify(byPath[jsOnly]));
});

// ---------- list v2: 7-column contract and fail-closed fixes ----------

test('list g: 7 TAB fields; size_mb = ceil(du KiB / 1024); du failure is 0 and never delete', () => {
  const root = path.join(SANDBOX, 'list-g-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const wt = path.join(root, 'wt-g'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  fs.writeFileSync(path.join(wt, 'big.bin'), Buffer.alloc(3 * 1024 * 1024)); // 3MiB record-size file
  const { out, rows } = runList(root);
  for (const l of fs.readFileSync(out, 'utf8').trimEnd().split('\n').slice(0, -1)) assert.equal(l.split('\t').length, 7, l);
  for (const row of rows) { assert.equal(row.fields.length, 7, JSON.stringify(row)); assert.equal(row.size_mb, String(Number(row.size_mb)), JSON.stringify(row)); }
  const duSk = (p) => parseInt(spawnSync('du', ['-sk', '--', p], { encoding: 'utf8' }).stdout.split(/\s+/)[0], 10);
  const wtRow = rows.find((x) => x.path === wt);
  assert.equal(wtRow.size_mb, String(Math.ceil(duSk(wt) / 1024)), JSON.stringify(wtRow));
  // A du that always fails: size_mb 0, and the delete candidate must not stay delete.
  const bin = path.join(SANDBOX, 'dufail-' + Math.random().toString(36).slice(2)); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'du'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const out2 = path.join(SANDBOX, 'list-g2-' + Math.random().toString(36).slice(2) + '.tsv');
  const proc = emptyProc();
  const r2 = spawnSync('node', ['scripts/residue-scan.js', 'list', '--root', root, '--out', out2, '--proc-root', proc],
    { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(r2.status, 0, r2.stderr);
  const row2 = fs.readFileSync(out2, 'utf8').trimEnd().split('\n').slice(0, -1).map((l) => l.split('\t')).find((f) => f[0] === wt);
  assert.equal(row2[6], '0', JSON.stringify(row2));
  assert.notEqual(row2[2], 'delete', JSON.stringify(row2));
  assert.match(row2[3], /du failed/);
});

test('list h: untracked/ignored directory records are expanded; a nested .git anywhere keeps the row', () => {
  const root = path.join(SANDBOX, 'list-h-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'igdir/\n');
  git(repo, ['add', '.gitignore']); git(repo, ['commit', '-qm', 'ignore igdir']);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  const wt = path.join(root, 'wt-h'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  fs.mkdirSync(path.join(wt, 'work'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'work', 'prog.js'), 'x\n'); // untracked dir: ?? work/
  fs.mkdirSync(path.join(wt, 'igdir'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'igdir', 'secret.py'), 'y\n'); // ignored dir: !! igdir/
  // A nested repo buried deeper than the 6-level discovery limit under another
  // worktree: only the status expansion can see its .git.
  const wt2 = path.join(root, 'wt-h2'); git(repo, ['worktree', 'add', '-q', wt2, 'HEAD']);
  const buried = path.join(wt2, 'd1', 'd2', 'd3', 'd4', 'd5', 'nested'); fs.mkdirSync(buried, { recursive: true });
  git(buried, ['init', '-q']);
  const rows = runList(root).rows;
  const w = rows.find((x) => x.path === wt);
  assert.equal(w.verdict, 'ask', JSON.stringify(w));
  assert.match(w.reason, /2 unique code files/, JSON.stringify(w));
  const w2 = rows.find((x) => x.path === wt2);
  assert.equal(w2.verdict, 'keep', JSON.stringify(w2));
  assert.match(w2.reason, /nested git/);
});

test('list i: index-only content (staged then deleted / reverted in the worktree) is counted', () => {
  const root = path.join(SANDBOX, 'list-i-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const wtA = path.join(root, 'wt-iA'); git(repo, ['worktree', 'add', '-q', wtA, 'HEAD']);
  fs.writeFileSync(path.join(wtA, 'x.js'), 'unique staged code\n');
  git(wtA, ['add', 'x.js']); fs.rmSync(path.join(wtA, 'x.js')); // staged add, worktree file gone
  const wtB = path.join(root, 'wt-iB'); git(repo, ['worktree', 'add', '-q', wtB, 'HEAD']);
  fs.writeFileSync(path.join(wtB, 'a.txt'), 'staged record change\n');
  git(wtB, ['add', 'a.txt']);
  fs.writeFileSync(path.join(wtB, 'a.txt'), 'a\n'); // worktree file back to HEAD content
  const byPath = Object.fromEntries(runList(root).rows.map((x) => [x.path, x]));
  assert.equal(byPath[wtA].verdict, 'ask', JSON.stringify(byPath[wtA]));
  assert.match(byPath[wtA].reason, /1 unique code files/, JSON.stringify(byPath[wtA]));
  assert.equal(byPath[wtB].verdict, 'delete', JSON.stringify(byPath[wtB]));
  assert.match(byPath[wtB].reason, /only records remain/);
});

test('list j: lstat failures - only ENOENT is skippable, anything else keeps', () => {
  const root = path.join(SANDBOX, 'list-j-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const wt = path.join(root, 'wt-j'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  fs.writeFileSync(path.join(wt, 'note.txt'), 'x\n'); // untracked record
  const cand = { path: wt, kind: 'worktree' };
  const ctx = () => ({ live: () => ({ value: false }), holdsCand: new Set(), borrowed: new Map([[cand.path, 'no']]), reachableCache: new Map() });
  const baseLstat = fs.lstatSync;
  const denyFor = (p, code) => function (q, ...rest) {
    if (String(q) === p) { const e = new Error('denied'); e.code = code; throw e; }
    return baseLstat.call(this, q, ...rest);
  };
  fs.lstatSync = denyFor(path.join(wt, 'note.txt'), 'EACCES');
  try {
    const ev = evaluateGitCandidate(cand, ctx());
    assert.equal(ev.verdict, 'keep', JSON.stringify(ev));
    assert.equal(ev.error, true, JSON.stringify(ev));
  } finally { fs.lstatSync = baseLstat; }
  fs.lstatSync = denyFor(path.join(wt, 'note.txt'), 'ENOENT');
  try {
    const ev = evaluateGitCandidate(cand, ctx());
    assert.equal(ev.verdict, 'delete', JSON.stringify(ev));
  } finally { fs.lstatSync = baseLstat; }
});

test('list k: rev-list --objects over the old 1MiB maxBuffer (big repo) is still judged', () => {
  const root = path.join(SANDBOX, 'list-k-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = path.join(root, 'big'); fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  for (let i = 0; i < 25000; i++) fs.writeFileSync(path.join(repo, `f${String(i).padStart(5, '0')}.txt`), `c${i}\n`);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'bulk']);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  const wt = path.join(root, 'wt-k'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const row = runList(root).rows.find((x) => x.path === wt);
  assert.equal(row.verdict, 'delete', JSON.stringify(row));
  // prove the reachable set really exceeds the old default 1MiB maxBuffer
  const raw = spawnSync('git', ['-C', repo, 'rev-list', '--objects', 'HEAD'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.ok(raw.stdout.length > 1024 * 1024, `rev-list is ${raw.stdout.length} bytes`);
});

test('list l: untracked dir files are hashed in one batch; newline path hashed separately; no objects written', () => {
  const root = path.join(SANDBOX, 'list-l-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const wt = path.join(root, 'wt-l'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const d = path.join(wt, 'batch'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'a.js'), '1\n');
  fs.writeFileSync(path.join(d, 'b.js'), '2\n');
  fs.writeFileSync(path.join(d, 'c.log'), '3\n');
  fs.writeFileSync(path.join(d, 'd.txt'), '4\n');
  fs.writeFileSync(path.join(d, 'e\nf.js'), '5\n'); // newline in the name: hashed individually
  const loose = () => parseInt(git(repo, ['count-objects', '-v']).split('\n').find((l) => l.startsWith('count:')).split(':')[1], 10);
  const before = loose();
  const row = runList(root).rows.find((x) => x.path === wt);
  assert.equal(row.verdict, 'ask', JSON.stringify(row));
  assert.match(row.reason, /3 unique code files/, JSON.stringify(row));
  assert.equal(loose(), before, 'hash-object must not write objects');
});

test('list m: every stash reflog entry (plus each ^2/^3) is checked, not only the tip', () => {
  const root = path.join(SANDBOX, 'list-m-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = path.join(root, 'repo-m'); fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  fs.writeFileSync(path.join(repo, 't.txt'), 'old content\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'c1']);
  fs.writeFileSync(path.join(repo, 't.txt'), 'middle\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'c2']);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  // Older stash: its untracked file is unique content, visible only via the reflog.
  fs.writeFileSync(path.join(repo, 't.txt'), 'unique1\n');
  fs.writeFileSync(path.join(repo, 'secret.js'), 'secret\n');
  git(repo, ['stash', 'push', '-u', '-m', 'one', '-q']);
  // Tip stash: its only blob change ('old content') is already in mainline c1.
  fs.writeFileSync(path.join(repo, 't.txt'), 'old content\n');
  git(repo, ['stash', 'push', '-m', 'two', '-q']);
  const row = runList(root).rows.find((x) => x.path === repo);
  assert.equal(row.verdict, 'ask', JSON.stringify(row));
  assert.match(row.reason, /unique commits/, JSON.stringify(row));
});

test('list n: a .git deeper than the 6-level discovery limit under a dir keeps it', () => {
  const root = path.join(SANDBOX, 'list-n-' + Math.random().toString(36).slice(2));
  const d = path.join(root, 'plain'); fs.mkdirSync(d, { recursive: true });
  // One level at a time, keeping the chain so every level gets an old mtime.
  const chain = [d];
  let buried = d;
  for (const n of ['s1', 's2', 's3', 's4', 's5', 'buried']) { buried = path.join(buried, n); fs.mkdirSync(buried); chain.push(buried); }
  git(buried, ['init', '-q']); // .git at depth 7 below the root: discovery cannot see it
  const notes = path.join(d, 'notes.txt'); fs.writeFileSync(notes, 'old\n');
  const old = new Date(Date.now() - 3 * 24 * 3600000);
  for (const p of [...chain, notes]) fs.utimesSync(p, old, old);
  const row = runList(root).rows.find((x) => x.path === d);
  assert.equal(row.verdict, 'keep', JSON.stringify(row));
  assert.match(row.reason, /nested git/, JSON.stringify(row));
});

test('list o: a worktree containing another git directory is keep', () => {
  const root = path.join(SANDBOX, 'list-o-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const wt = path.join(root, 'wt-o'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const inner = path.join(wt, 'inner-repo'); fs.mkdirSync(inner, { recursive: true }); git(inner, ['init', '-q', '-b', 'develop']);
  fs.writeFileSync(path.join(inner, 'r.txt'), 'r\n'); git(inner, ['add', '.']); git(inner, ['commit', '-qm', 'inner']);
  const w = runList(root).rows.find((x) => x.path === wt);
  assert.equal(w.verdict, 'keep', JSON.stringify(w));
  assert.equal(w.reason, 'contains another git directory', JSON.stringify(w));
});

test('list p: content hidden from status (quoted staged path, tag-only commit, assume-unchanged, deep bare repo) is never delete', () => {
  const root = path.join(SANDBOX, 'list-p-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const staged = listRootRepo(root, 'staged');
  fs.writeFileSync(path.join(staged, '中文.js'), 'staged only\n'); git(staged, ['add', '.']); fs.rmSync(path.join(staged, '中文.js'));
  const tagged = listRootRepo(root, 'tagged');
  fs.writeFileSync(path.join(tagged, 't.js'), 'tag only\n'); git(tagged, ['add', '.']); git(tagged, ['commit', '-qm', 't']);
  git(tagged, ['tag', 'keepme']); git(tagged, ['reset', '-q', '--hard', 'HEAD~1']);
  const hidden = listRootRepo(root, 'hidden');
  git(hidden, ['update-index', '--assume-unchanged', 'a.txt']); fs.writeFileSync(path.join(hidden, 'a.txt'), 'hidden edit\n');
  const deep = path.join(root, 'plain', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'bare.git'); fs.mkdirSync(deep, { recursive: true });
  git(deep, ['init', '-q', '--bare']);
  const by = Object.fromEntries(runList(root).rows.map((x) => [x.path, x]));
  assert.equal(by[staged].verdict, 'ask', JSON.stringify(by[staged]));
  assert.equal(by[tagged].verdict, 'ask', JSON.stringify(by[tagged]));
  assert.notEqual(by[hidden].reason, 'contents already in integration ref', JSON.stringify(by[hidden]));
  assert.equal(by[path.join(root, 'plain')].verdict, 'keep', JSON.stringify(by[path.join(root, 'plain')]));
});

test('buildLiveIndex: agrees with liveProcessUse for an idle tree and a used one', () => {
  const { scope, tree, gitDir } = oldForeignTree('res-6');
  const fake = residentFake('54');
  writeOwnProc(fake, '54', { ppid: '50', comm: 'sleep', cmdline: '/bin/sleep\0' + '30\0' });
  const both = (skip) => [liveProcessUse(tree, fake, { gitDir, skipForeignUnder: skip }).value, buildLiveIndex(fake, skip, { retryMs: 5 })(tree, gitDir).value];
  withProcDenials(fake, { '54': 'EACCES' }, { '54': 'EACCES' }, () => assert.deepEqual(both([scope]), [null, null]));
  assert.deepEqual(both([scope]), [false, false]);
  fs.rmSync(path.join(fake, '54', 'cwd'), { force: true });
  fs.symlinkSync(tree, path.join(fake, '54', 'cwd'));
  assert.deepEqual(both([scope]), [true, true]);
});

// Index tests (PM ruling 2027-01-02). `priv` makes the scope a 0700 parent.
function indexValue(name, setup, { mode = 0o755, deny = true, mention = false } = {}) {
  const { scope, tree } = oldForeignTree(name);
  fs.chmodSync(scope, mode);
  const fake = makeFakeProc(hostOpts());
  setup(fake, mention ? tree : '');
  const denied = deny ? { '70': 'EACCES' } : {};
  let out;
  // The sandbox and TMPDIR are 0700 themselves: show every parent but `scope` as 0755.
  const orig = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) {
    const st = orig.call(this, p, ...rest);
    if (String(p) !== scope && st.isDirectory()) st.mode |= 0o055;
    return st;
  };
  try { withProcDenials(fake, denied, denied, () => { out = buildLiveIndex(fake, [], { retryMs: 5 })(tree).value; }); }
  finally { fs.lstatSync = orig; }
  return out;
}
const ownProc = (comm, argv) => (fake, tree) => writeOwnProc(fake, '70', { ppid: '1', comm, cmdline: [...argv, ...(tree ? [tree] : [])].join('\0') + '\0' });

test('index: the four own unreadable residents are not in use; a path on the command line is', () => {
  const four = [['sshd-session', ['sshd-session: someone@notty']], ['systemd', ['/usr/lib/systemd/systemd', '--user']],
    ['(sd-pam)', ['(sd-pam)']], ['ssh-agent', ['/usr/bin/ssh-agent', '-D']]];
  four.forEach(([comm, argv], i) => assert.equal(indexValue('own-' + i, ownProc(comm, argv)), false, comm));
  assert.equal(indexValue('own-mention', ownProc('ssh-agent', ['/usr/bin/ssh-agent', '-a']), { mention: true }), true);
  assert.equal(indexValue('own-argv', ownProc('ssh-agent', ['/tmp/ssh-agent'])), null);
});

test('index: bash that stays unreadable keeps; one that clears on retry is read', () => {
  assert.equal(indexValue('bash-1', ownProc('bash', ['bash'])), null);
  const { tree } = oldForeignTree('bash-2');
  const fake = makeFakeProc(hostOpts());
  ownProc('bash', ['bash'])(fake, '');
  const orig = fs.readdirSync; let n = 0;
  fs.readdirSync = function (p, ...rest) {
    if (String(p) === path.join(fake, '70', 'fd') && n++ === 0) { const e = new Error('denied'); e.code = 'EACCES'; throw e; }
    return orig.call(this, p, ...rest);
  };
  try { assert.equal(buildLiveIndex(fake, [], { retryMs: 5 })(tree).value, false); } finally { fs.readdirSync = orig; }
});

test('index: an unreadable process is revisited: ended = not in use, readable = judged, else keep', () => {
  const run = (name, after) => {
    const { tree } = oldForeignTree(name);
    const fake = makeFakeProc(hostOpts());
    ownProc('bash', ['bash'])(fake, '');
    const orig = fs.readdirSync; let n = 0;
    fs.readdirSync = function (p, ...rest) {
      if (String(p) === path.join(fake, '70', 'fd') && after(n++, fake, tree)) { const e = new Error('denied'); e.code = 'EACCES'; throw e; }
      return orig.call(this, p, ...rest);
    };
    try { const live = buildLiveIndex(fake, [], { retryMs: 1 }); return [live(tree).value, live.blocked]; }
    finally { fs.readdirSync = orig; }
  };
  assert.deepEqual(run('rv-end', (i, fake) => { fs.rmSync(path.join(fake, '70'), { recursive: true, force: true }); return true; })[0], false);
  assert.deepEqual(run('rv-read', (i, fake, tree) => {
    if (i < 5) return true;
    if (i === 5) fs.symlinkSync(tree, path.join(fake, '70', 'fd', '3'));
    return false;
  })[0], true);
  const [value, blocked] = run('rv-stuck', () => true);
  assert.equal(value, null);
  assert.match(blocked.join(), /^70 bash alive /);
});

test('index: another account is ignored only under our 0700 parent; root is not', () => {
  const other = (uid) => (fake) => writeProcMeta(fake, '70', { stat: PROC_STAT, status: `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`, cmdline: 'x\0' });
  assert.equal(indexValue('oth-1', other(OTHER), { mode: 0o700 }), false);
  assert.equal(indexValue('oth-2', other(OTHER), { mode: 0o755 }), null);
  assert.equal(indexValue('oth-3', other(0), { mode: 0o700 }), null);
});

test('liveProcessUse: a plain own-account process (sleep) is not a resident (null)', () => {
  const { scope, tree, gitDir } = oldForeignTree('res-5');
  const fake = residentFake('53');
  writeOwnProc(fake, '53', { ppid: '50', comm: 'sleep', cmdline: '/bin/sleep\0' + '30\0' });
  withProcDenials(fake, { '53': 'EACCES' }, { '53': 'EACCES' }, () => {
    assert.equal(liveProcessUse(tree, fake, { gitDir, skipForeignUnder: [scope] }).value, null);
  });
});

test('list: parallel jobs give the same rows, in the same order, as one job', () => {
  const root = path.join(SANDBOX, 'list-par-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 6; i++) {
    const repo = listRootRepo(root, `repo-${i}`);
    if (i % 2) fs.writeFileSync(path.join(repo, 'only-here.js'), `x${i}\n`);
  }
  fs.mkdirSync(path.join(root, 'plain', 'sub'), { recursive: true });
  const one = runList(root, ['--jobs', '1']);
  const four = runList(root, ['--jobs', '4']);
  assert.deepEqual(four.lines.slice(0, -1), one.lines.slice(0, -1));
  assert.equal(one.rows.filter((r) => r.verdict === 'ask').length, 3);
});

test('list: an idle bare repository is listed as a clone, never as a plain dir', () => {
  const root = path.join(SANDBOX, 'list-bare-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const bare = path.join(root, 'kept.git'); fs.mkdirSync(bare);
  git(bare, ['init', '-q', '--bare', '-b', 'develop']);
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  const age = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) age(p); else fs.utimesSync(p, old, old); } fs.utimesSync(d, old, old); };
  age(bare);
  const row = runList(root).rows.find((r) => r.path === fs.realpathSync(bare));
  assert.equal(row.kind, 'clone');
  assert.notEqual(row.verdict, 'delete');
});

test('list: a side commit whose content a merge discarded is still unique', () => {
  const root = path.join(SANDBOX, 'list-ours-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  git(repo, ['checkout', '-qb', 'side']);
  fs.writeFileSync(path.join(repo, 'only.js'), 'only here\n'); git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'side']);
  git(repo, ['checkout', '-q', 'develop']);
  git(repo, ['merge', '-q', '--no-ff', '-s', 'ours', '-m', 'discard', 'side']);
  git(repo, ['branch', '-qD', 'side']);
  assert.equal(runList(root).rows.find((r) => r.path === fs.realpathSync(repo)).verdict, 'ask');
});

test('list: a clean initialized submodule below the discovery depth keeps the tree', () => {
  const root = path.join(SANDBOX, 'list-subm-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const lib = listRootRepo(path.join(SANDBOX, 'subm-lib-' + Math.random().toString(36).slice(2)));
  const repo = listRootRepo(root);
  git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'a/b/c/d/e/f/g/lib']);
  git(repo, ['commit', '-qm', 'submodule']);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  const row = runList(root).rows.find((r) => r.path === fs.realpathSync(repo));
  assert.equal(row.verdict, 'keep', row.reason);
});

test('list: ls-files -s failure keeps the row (index unreadable)', () => {
  const root = path.join(SANDBOX, 'list-indexfail-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'real git not found');
  const bin = path.join(SANDBOX, 'fakegit-index-' + Math.random().toString(36).slice(2)); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ls-files -s "*) exit 1;; esac\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const row = runList(root, [], { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }).rows.find((x) => x.path === fs.realpathSync(repo));
  assert.equal(row.verdict, 'keep', JSON.stringify(row));
  assert.match(row.reason, /index unreadable/);
});

test('list: short rename source does not swallow the next untracked code file', () => {
  const root = path.join(SANDBOX, 'list-shortrename-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  fs.writeFileSync(path.join(repo, 'a.c'), 'int a;\n'); git(repo, ['add', 'a.c']); git(repo, ['commit', '-qm', 'a.c']);
  git(repo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
  git(repo, ['mv', 'a.c', 'renamed.c']);
  fs.writeFileSync(path.join(repo, 'secret.js'), 'secret\n');
  const row = runList(root).rows.find((x) => x.path === fs.realpathSync(repo));
  assert.notEqual(row.verdict, 'delete', JSON.stringify(row));
  assert.equal(row.verdict, 'ask', JSON.stringify(row));
});

test('list: untracked bare repo below the discovery depth keeps the row', () => {
  const root = path.join(SANDBOX, 'list-deepbare-' + Math.random().toString(36).slice(2)); fs.mkdirSync(root, { recursive: true });
  const repo = listRootRepo(root);
  const deep = path.join(repo, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'bare.git'); fs.mkdirSync(deep, { recursive: true });
  git(deep, ['init', '-q', '--bare']);
  const row = runList(root).rows.find((x) => x.path === fs.realpathSync(repo));
  assert.equal(row.verdict, 'keep', JSON.stringify(row));
});
