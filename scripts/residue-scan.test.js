'use strict';
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
require('./lib/test-tmp').isolateTmp('residue-scan-');
const { scanWorktrees } = require('./residue-scan.js');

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
  const e = scan(repo).entries.find((x) => x.path === wt);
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

test('main checkout always kept; unreadable proc root is fail-closed unknown', () => {
  const repo = setupRepo();
  const e = scan(repo).entries[0];
  assert.equal(e.kind, 'main_checkout'); assert.equal(e.verdict, 'kept');
  const wt = path.join(SANDBOX, 'wt-noproc'); git(repo, ['worktree', 'add', '-q', wt, 'HEAD']);
  const e2 = scanWorktrees({ repo, integrationRef: 'HEAD', fetch: false, procRoot: path.join(SANDBOX, 'nope') }).entries.find((x) => x.path === wt);
  assert.equal(e2.readings.live.value, false); // liveProcessUse returns error->value null mapped below
  assert.ok(e2.blockers.includes('use_unknown'), JSON.stringify(e2));
});
