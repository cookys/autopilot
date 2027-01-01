'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
require('./lib/test-tmp').isolateTmp('residue-scan-');
const { scanWorktrees, scanTmpRoot, liveProcessUse } = require('./residue-scan.js');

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
