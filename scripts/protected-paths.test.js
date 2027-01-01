// Run: node --test scripts/protected-paths.test.js
// The do-not-touch list shared by fast-residue-clean and repo-residue-sweep
// (01MB8ZEW5W0N2PQ6699VC4N3CH).
'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env');
process.env.GIT_ALLOW_PROTOCOL = 'file';
delete process.env.XDG_RUNTIME_DIR;

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const LIB = path.join(__dirname, 'lib', 'protected-paths.js');

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return (r.stdout || '').trim();
}
function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protected-paths-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, rel) {
  const root = tmp(t);
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  git(root, ['init', '-q', '--bare', '-b', 'develop', origin]);
  git(root, ['clone', '-q', origin, repo]);
  git(repo, ['checkout', '-q', '-B', 'develop']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'base']);
  git(repo, ['push', '-q', 'origin', 'develop']);
  const wt = path.join(root, rel);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, ['worktree', 'add', '-q', '-b', 'side', wt, 'HEAD']);
  return { root, repo, wt };
}
// named: `reap --worktree <path>` (the caller collecting its own tree); otherwise a plain reap.
function reap(sweep, f, { named = false } = {}) {
  const env = { ...process.env, HOME: path.join(f.root, 'home') };
  fs.mkdirSync(env.HOME, { recursive: true });
  const r = spawnSync(process.execPath, [sweep, 'reap', '--repo', f.repo, '--yes', ...(named ? ['--worktree', f.wt] : []), '--json'], { encoding: 'utf8', env, cwd: f.root, timeout: 120000 });
  const report = JSON.parse(r.stdout.trim().split('\n').pop());
  return { r, actions: report.actions };
}
const SWEEP = path.join(__dirname, 'repo-residue-sweep.js');

test('protectedHit matches whole segments at any depth, and only those', () => {
  const { loadProtectedList, protectedHit } = require(LIB);
  const list = loadProtectedList();
  assert.equal(list.ok, true);
  for (const p of ['/x/tmp/ap-lane', '/x/tmp/ap-lane/a/b/c', '/x/tmp/lanewt/w', '/x/residue-preserve-9/r', '/x/footgun-drop-osRlIS',
    '/x/tmp/hg-syncgc-1224/e2e/src.git', '/x/tmp-dh/a', '/x/pm-clean-1230/salvage.git', '/x/seat-tmp/s/claude-1002/a',
    '/x/seat-tmp/autopilot--claude/tpfix11/a', '/x/seat-tmp/autopilot--claude/z2kh', '/x/seat-tmp/autopilot--claude/pm4/c',
    '/x/revival3d/w', '/x/llm-playground-wt', '/x/seats-olddisk/w']) {
    assert.ok(protectedHit(p, list), p);
  }
  for (const p of ['/x/tmp/ap-lane-old', '/x/ap-lane', '/x/tmp/lanewtx', '/x/seat-tmp/s/other', '/x/plain/repo']) {
    assert.equal(protectedHit(p, list), null, p);
  }
});

test('sweep reap keeps a merged clean worktree inside a protected directory', (t) => {
  const control = fixture(t, 'plain/wt');
  const c = reap(SWEEP, control);
  assert.equal(fs.existsSync(control.wt), false, `control must be removed: ${c.r.stdout}`);
  const f = fixture(t, 'residue-preserve-7/deep/er/wt');
  const res = reap(SWEEP, f);
  assert.equal(fs.existsSync(f.wt), true, res.r.stdout);
  const row = res.actions.worktrees_kept.find((k) => k.path === f.wt);
  assert.match(JSON.stringify(row), /protected/);
});

test('sweep reap with an unreadable protected list removes nothing', (t) => {
  const copy = tmp(t);
  for (const d of ['scripts', 'src']) fs.cpSync(path.join(__dirname, '..', d), path.join(copy, d), { recursive: true });
  fs.rmSync(path.join(copy, 'scripts', 'lib', 'protected-paths.json'), { force: true });
  const f = fixture(t, 'plain/wt');
  const res = reap(path.join(copy, 'scripts', 'repo-residue-sweep.js'), f);
  assert.equal(fs.existsSync(f.wt), true, res.r.stdout);
  assert.match(JSON.stringify(res.actions.worktrees_kept), /protected_list_unreadable/);
  const named = reap(path.join(copy, 'scripts', 'repo-residue-sweep.js'), f, { named: true });
  assert.equal(fs.existsSync(f.wt), true, named.r.stdout);
  assert.match(JSON.stringify(named.actions.worktrees_kept), /protected_list_unreadable/);
});

test('sweep reap --worktree collects a named tree of its own inside a protected directory', (t) => {
  const clean = fixture(t, 'tmp/ap-lane/own/wt');
  const c = reap(SWEEP, clean, { named: true });
  assert.equal(fs.existsSync(clean.wt), false, c.r.stdout);
  const dirty = fixture(t, 'tmp/ap-lane/own/wt');
  fs.writeFileSync(path.join(dirty.wt, 'uncommitted.txt'), 'x\n');
  const d = reap(SWEEP, dirty, { named: true });
  assert.equal(fs.existsSync(path.join(dirty.wt, 'uncommitted.txt')), true, d.r.stdout);
});

test('name patterns ignore case', () => {
  const { loadProtectedList, protectedHit } = require(LIB);
  const list = loadProtectedList();
  for (const p of ['/x/Revival3D/w', '/x/ALFRED.git', '/x/Nexus-Rift-wt/a']) assert.equal(protectedHit(p, list), 'name', p);
});

test('a protected directory whose name also matches a name pattern still counts inside a candidate', (t) => {
  const { loadProtectedList, containsProtected } = require(LIB);
  const list = loadProtectedList();
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'a', 'residue-preserve-peace', 'x.git'), { recursive: true });
  assert.ok(containsProtected(root, list));
});

test('containsProtected sees name-matching directories and looks inside node_modules', (t) => {
  const { loadProtectedList, containsProtected } = require(LIB);
  const list = loadProtectedList();
  for (const rel of ['a/mnemos.git', 'node_modules/residue-preserve-1', 'node_modules/p/Alfred']) {
    const root = tmp(t);
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    assert.ok(containsProtected(root, list), rel);
  }
});

test('a list that is not valid UTF-8 is an error', (t) => {
  const { loadProtectedList } = require(LIB);
  const file = path.join(tmp(t), 'list.json');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('{"schema":"protected-paths/1","name_patterns":["x"],"paths":["a'), Buffer.from([0xff]), Buffer.from('"]}')]));
  assert.equal(loadProtectedList(file).ok, false);
});

test('a malformed list is an error, never an empty list', (t) => {
  const { loadProtectedList } = require(LIB);
  const file = path.join(tmp(t), 'list.json');
  const good = { schema: 'protected-paths/1', name_patterns: ['x'], paths: ['a/b'] };
  for (const content of ['', '{', 'null', '[]', JSON.stringify({ ...good, schema: 'protected-paths/2' }),
    JSON.stringify({ ...good, paths: [] }), JSON.stringify({ ...good, paths: 'a/b' }), JSON.stringify({ ...good, paths: [1] }),
    JSON.stringify({ ...good, paths: ['a//b'] }), JSON.stringify({ ...good, name_patterns: [] }), JSON.stringify({ ...good, name_patterns: ['('] })]) {
    fs.writeFileSync(file, content);
    assert.equal(loadProtectedList(file).ok, false, content);
  }
});

test('guardSafeDelete refuses every deletion when the list cannot be read', (t) => {
  const { guardSafeDelete } = require(LIB);
  const calls = [];
  const fake = {};
  for (const n of ['deleteWorktree', 'pruneMissingWorktree', 'removeDispatchClone', 'deleteBranch']) fake[n] = () => { calls.push(n); return { removed: true, reasons: [] }; };
  const g = guardSafeDelete(fake, { file: path.join(tmp(t), 'missing.json') });
  for (const r of [g.deleteWorktree({ path: '/x/a', repo: '/x/r' }), g.pruneMissingWorktree({ path: '/x/a', repo: '/x/r' }),
    g.removeDispatchClone('/x/a', {}), g.deleteBranch({ repo: '/x/r', branch: 'b' })]) {
    assert.equal(r.removed, false);
    assert.deepEqual(r.reasons, ['protected_list_unreadable']);
  }
  assert.deepEqual(calls, []);
  const ok = guardSafeDelete(fake);
  assert.equal(ok.deleteWorktree({ path: '/x/a', repo: '/x/r' }).removed, true);
  assert.deepEqual(ok.removeDispatchClone('/x/tmp/ap-lane/c', {}).reasons, ['protected_path']);
  assert.deepEqual(ok.deleteWorktree({ path: '/x/plain', repo: '/x/tmp/ap-lane/main' }).reasons, ['protected_path']);
});

test('containsProtected finds a protected directory below the target', (t) => {
  const { loadProtectedList, containsProtected } = require(LIB);
  const list = loadProtectedList();
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  assert.equal(containsProtected(root, list), null);
  fs.mkdirSync(path.join(root, 'a', 'b', 'residue-preserve-1'));
  assert.ok(containsProtected(root, list));
});
