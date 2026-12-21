'use strict';
/**
 * Tests for scripts/lib/merged-status.js — the two judgements it now owns.
 * Run: node --test scripts/lib/merged-status.test.js
 * Every repo is a fresh mkdtemp dir under the sandbox root, removed when its test ends (test.after);
 * every git/CLI subprocess runs with a sandbox HOME, GIT_CONFIG_NOSYSTEM and the fixed test identity,
 * so nothing here reads or writes a real HOME, the live store, or the account's global git config.
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'merged-status.js');

// One sandbox root per run: every fixture dir and the sandbox HOME live under it, and the whole
// root is removed once (test.after). Nothing leaks into the host tmpdir between runs.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-status-run-'));
test.after(() => { fs.rmSync(SANDBOX, { recursive: true, force: true }); });
const SANDBOX_HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(SANDBOX_HOME, { recursive: true });
const ENV = {
  ...process.env,
  HOME: SANDBOX_HOME,
  GIT_CONFIG_GLOBAL: path.join(__dirname, 'test-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
};
// The module snapshots process.env at load (GIT_ENV), so the sandbox goes into process.env first;
// the mutant copies required later see the same sandbox.
Object.assign(process.env, { HOME: ENV.HOME, GIT_CONFIG_GLOBAL: ENV.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1' });
// A fixture must never be redirected into the launching repo: drop GIT_DIR before the snapshot.
delete ENV.GIT_DIR;
delete process.env.GIT_DIR;
const MS = require('./merged-status.js');

// Dirs handed to mk() are registered for removal when their test ends: a failed assertion inside
// the test body must not leave the fixture behind.
function mk(t) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'repo-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000, env: ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}
// git answers several questions with a non-zero exit (merge-base --is-ancestor on "no", rev-parse
// --verify on a missing ref). Those are answers, not failures, so this variant returns the status.
function gitStatus(dir, ...args) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000, env: ENV }).status;
}
const rev = (dir, ref) => git(dir, 'rev-parse', '--verify', ref);

// A repo on `main` with one commit. No remote: integrationTarget falls to the local trunk.
function repo(t, opts = {}) {
  const dir = mk(t);
  git(dir, 'init', '-q', '-b', opts.branch || 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}
function commit(dir, name, content = name) {
  git(dir, 'checkout', '-q', '-b', name);
  fs.writeFileSync(path.join(dir, `${name}.txt`), content);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', name);
  return rev(dir, 'HEAD');
}

// ---- isMerged: the three answers --------------------------------------------------------------------------------------

test('isMerged: ancestor — a merged branch and a branch that never left the target', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  const feat = rev(dir, 'HEAD');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge feat', 'feat');

  assert.deepStrictEqual(MS.isMerged(dir, feat, 'develop'), { merged: true, how: 'ancestor' });
  // A ref that IS the target is its own ancestor.
  assert.strictEqual(MS.isMerged(dir, rev(dir, 'develop'), 'develop').how, 'ancestor');
});

test('isMerged: patch-equivalent — cherry-pick re-land', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  const feat = rev(dir, 'HEAD');
  // develop moves on its own first, so feat stays a NON-ancestor: without this commit the cherry-pick
  // would leave develop exactly at feat's tip and the case would settle on 'ancestor' instead.
  git(dir, 'checkout', '-q', 'develop');
  fs.writeFileSync(path.join(dir, 'more.txt'), 'more\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop moves on');
  // Land the same change on develop WITHOUT merging feat.
  git(dir, 'cherry-pick', '--quiet', feat);

  assert.notStrictEqual(gitStatus(dir, 'merge-base', '--is-ancestor', feat, 'develop'), 0,
    'the fixture must keep feat a non-ancestor, or this case proves nothing');
  const r = MS.isMerged(dir, feat, 'develop');
  assert.strictEqual(r.merged, true, JSON.stringify(r));
  assert.strictEqual(r.how, 'patch-equivalent');
});

test('isMerged: patch-equivalent — squash re-land (N commits become one)', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'one.txt'), '1\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one');
  fs.writeFileSync(path.join(dir, 'two.txt'), '2\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'two');
  const feat = rev(dir, 'HEAD');
  // Squash: one commit on develop carrying the whole net change. Neither criterion alone sees this
  // (cherry prints '+' for both branch commits; the net patch is what matches).
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--squash', 'feat');
  git(dir, 'commit', '-qm', 'squash feat');

  const r = MS.isMerged(dir, feat, 'develop');
  assert.strictEqual(r.merged, true, JSON.stringify(r));
  assert.strictEqual(r.how, 'patch-equivalent');
});

test('isMerged: patch-equivalent — re-land whose temporary branch was deleted (squash AND cherry-pick)', (t) => {
  // The regression this guards: a branch squash-merged or cherry-picked onto the target and then deleted
  // leaves no ref naming its commits, and a "named by some ref" gate read that as unmerged — false
  // unmerged alerts in check-unmerged-ship and kept detached worktrees in repo-residue-sweep. The patch
  // criteria compare against the TARGET, so the deleted branch must still read merged.
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  // squash case: two commits become one on develop, then feat is deleted.
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'one.txt'), '1\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one');
  fs.writeFileSync(path.join(dir, 'two.txt'), '2\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'two');
  const squashTip = rev(dir, 'HEAD');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--squash', 'feat');
  git(dir, 'commit', '-qm', 'squash feat');
  git(dir, 'branch', '-D', 'feat');
  assert.strictEqual(gitStatus(dir, 'rev-parse', '--verify', '-q', 'refs/heads/feat'), 1, 'fixture: feat is gone');
  const sq = MS.isMerged(dir, squashTip, 'develop');
  assert.strictEqual(sq.merged, true, `squash-merged then deleted must read merged: ${JSON.stringify(sq)}`);
  assert.strictEqual(sq.how, 'patch-equivalent');
  // cherry-pick case: develop moves on, the change is cherry-picked, feat2 is deleted.
  git(dir, 'checkout', '-q', '-b', 'feat2');
  fs.writeFileSync(path.join(dir, 'cp.txt'), 'cp\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'cp');
  const cpTip = rev(dir, 'HEAD');
  git(dir, 'checkout', '-q', 'develop');
  fs.writeFileSync(path.join(dir, 'more.txt'), 'more\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop moves on');
  git(dir, 'cherry-pick', '--quiet', cpTip);
  git(dir, 'branch', '-D', 'feat2');
  assert.strictEqual(gitStatus(dir, 'rev-parse', '--verify', '-q', 'refs/heads/feat2'), 1, 'fixture: feat2 is gone');
  assert.notStrictEqual(gitStatus(dir, 'merge-base', '--is-ancestor', cpTip, 'develop'), 0,
    'fixture: the cherry-picked tip must stay a non-ancestor');
  const cp = MS.isMerged(dir, cpTip, 'develop');
  assert.strictEqual(cp.merged, true, `cherry-picked then deleted must read merged: ${JSON.stringify(cp)}`);
  assert.strictEqual(cp.how, 'patch-equivalent');
});

test('isMerged: none — real unmerged work', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');

  assert.deepStrictEqual(MS.isMerged(dir, rev(dir, 'feat'), 'develop'), { merged: false, how: 'none' });
});

test('isMerged: unknown — a ref the repo does not have, and a missing target', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  const feat = rev(dir, 'feat');
  const unknown = '0123456789abcdef0123456789abcdef01234567';
  assert.deepStrictEqual(MS.isMerged(dir, unknown, 'develop'), { merged: false, how: 'unknown' });
  assert.strictEqual(MS.isMerged(dir, feat, 'no-such-branch').how, 'unknown');
  // never merged, never "unknown": a definite false for a branch that really is behind.
  assert.strictEqual(MS.isMerged(dir, feat, 'develop').how, 'none');
});

test('isMerged: none — an orphan commit-tree whose tree equals the target is not merged', (t) => {
  // The orphan case the old ref-containment gate existed for is rejected by the criteria themselves:
  // an empty-tree `commit-tree` has an EMPTY net diff (squash criterion) and an EMPTY cherry range
  // (cherry criterion), so it never reaches patch-equivalent. A reaper asking whether this commit's
  // last reference can be dropped must get "no" — there is nothing landed to point at.
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  const orphan = git(dir, 'commit-tree', `${rev(dir, 'develop')}^{tree}`, '-p', rev(dir, 'develop'));
  // Sanity: the orphan's tree IS the target's tree, so the net diff is empty and cherry alone cannot tell.
  assert.strictEqual(git(dir, 'diff', rev(dir, 'develop'), orphan), '', 'fixture: the orphan is patch-identical');
  assert.strictEqual(gitStatus(dir, 'merge-base', '--is-ancestor', orphan, 'develop') === 0, false,
    'fixture: the orphan is not an ancestor');
  const r = MS.isMerged(dir, orphan, 'develop');
  assert.strictEqual(r.merged, false, `an orphan commit with nothing landed must never read as merged: ${JSON.stringify(r)}`);
  assert.strictEqual(r.how, 'none');
});

test('squash window: squashed ref, unmerged ref, and a squash older than the 500-commit cap', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');

  git(dir, 'checkout', '-q', '-b', 'oldfeat');
  fs.writeFileSync(path.join(dir, 'old1.txt'), 'old1\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'old1');
  fs.writeFileSync(path.join(dir, 'old2.txt'), 'old2\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'old2');
  const oldTip = rev(dir, 'HEAD');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--squash', 'oldfeat');
  git(dir, 'commit', '-qm', 'squash oldfeat');

  for (let i = 1; i <= 500; i++) {
    if (i === 250) {
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'empty pad');
    } else {
      fs.writeFileSync(path.join(dir, 'pad.txt'), `pad ${i}\n`);
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', `pad ${i}`);
    }
  }
  git(dir, 'checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(dir, 'side.txt'), 'side\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'side');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');

  git(dir, 'checkout', '-q', '-b', 'newfeat');
  fs.writeFileSync(path.join(dir, 'new1.txt'), 'new1\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'new1');
  fs.writeFileSync(path.join(dir, 'new2.txt'), 'new2\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'new2');
  const newTip = rev(dir, 'HEAD');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--squash', 'newfeat');
  git(dir, 'commit', '-qm', 'squash newfeat');

  git(dir, 'checkout', '-q', '-b', 'openfeat');
  fs.writeFileSync(path.join(dir, 'open.txt'), 'open\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'open');
  const openTip = rev(dir, 'HEAD');

  const landed = MS.isMerged(dir, newTip, 'develop');
  const outside = MS.isMerged(dir, oldTip, 'develop');
  const open = MS.isMerged(dir, openTip, 'develop');
  assert.deepStrictEqual(landed, { merged: true, how: 'patch-equivalent' });
  assert.deepStrictEqual(outside, { merged: false, how: 'none' });
  assert.deepStrictEqual(open, { merged: false, how: 'none' });
  // A second pass must keep the same answers after the patch-id cache is warm.
  assert.deepStrictEqual(MS.isMerged(dir, newTip, 'develop'), landed);
  assert.deepStrictEqual(MS.isMerged(dir, oldTip, 'develop'), outside);
});

test('squash patch-id log -p does not grow with the number of refs', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  const tips = [];
  for (let i = 1; i <= 4; i++) {
    git(dir, 'checkout', '-q', 'develop');
    git(dir, 'checkout', '-q', '-b', `feat${i}`);
    fs.writeFileSync(path.join(dir, `f${i}a.txt`), `a${i}\n`);
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', `a${i}`);
    fs.writeFileSync(path.join(dir, `f${i}b.txt`), `b${i}\n`);
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', `b${i}`);
    tips.push(rev(dir, 'HEAD'));
  }
  git(dir, 'checkout', '-q', 'develop');
  for (let i = 1; i <= 4; i++) {
    fs.writeFileSync(path.join(dir, 't.txt'), `t ${i}\n`);
    git(dir, 'add', '.'); git(dir, 'commit', '-qm', `target ${i}`);
  }

  const which = spawnSync('which', ['git'], { encoding: 'utf8', env: ENV });
  assert.strictEqual(which.status, 0, which.stderr);
  const realGit = which.stdout.trim();
  const bin = path.join(SANDBOX, `gitbin-${process.pid}`);
  fs.mkdirSync(bin, { recursive: true });
  const callLog = path.join(SANDBOX, `git-calls-${process.pid}.log`);
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env node
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
fs.appendFileSync(process.env.GIT_CALL_LOG, process.argv.slice(2).join('\\n') === '' ? '' : process.argv.slice(2).join(' ') + '\\n');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const r = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), {
    input: Buffer.concat(chunks),
    encoding: 'buffer',
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  process.exit(r.status === null ? 1 : r.status);
});
`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prevPath}`;
  process.env.GIT_CALL_LOG = callLog;
  const resolved = require.resolve('./merged-status.js');
  delete require.cache[resolved];
  const Fresh = require('./merged-status.js');
  process.env.PATH = prevPath;
  try {
    for (const tip of tips) {
      const r = Fresh.isMerged(dir, tip, 'develop');
      assert.deepStrictEqual(r, { merged: false, how: 'none' });
    }
  } finally {
    delete require.cache[resolved];
    delete process.env.GIT_CALL_LOG;
  }
  const lines = fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean);
  const patchLogs = lines.filter((l) => /(^|\s)-p(\s|$)/.test(l));
  assert.ok(tips.length >= 3, 'the fixture needs several refs');
  assert.strictEqual(patchLogs.length, 1, `log -p calls must not track ref count:\\n${lines.join('\\n')}`);
});

// ---- integrationTarget -----------------------------------------------------------------------------------------------

test('integrationTarget: local develop, else main, else develop; origin/HEAD wins over both', (t) => {
  // main only
  const onlyMain = repo(t);
  assert.strictEqual(MS.integrationTarget(onlyMain), 'main');
  // develop wins when both exist
  git(onlyMain, 'branch', 'develop');
  assert.strictEqual(MS.integrationTarget(onlyMain), 'develop');
  // neither: the derivation's own default
  const bare = repo(t, { branch: 'trunk' });
  assert.strictEqual(MS.integrationTarget(bare), 'develop');
  // not a repo at all: null, so a caller can tell "no answer" from "develop"
  assert.strictEqual(MS.integrationTarget(mk(t)), null);
});

test('integrationTarget: origin/HEAD names the branch, and a malformed remote target falls through', (t) => {
  const dir = repo(t);
  git(dir, 'branch', 'develop'); // a local develop exists, so a malformed origin/HEAD must NOT win
  const origin = mk(t);
  git(origin, 'init', '-q', '--bare', '-b', 'trunk');
  git(dir, 'remote', 'add', 'origin', origin);
  // Set the remote-tracking ref directly: `git push` over the file transport is refused on these hosts,
  // and integrationTarget reads the ref, never the transport.
  git(dir, 'update-ref', 'refs/remotes/origin/trunk', rev(dir, 'HEAD'));
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.strictEqual(MS.integrationTarget(dir), 'trunk');

  // A nested/malformed remote target is unusable: fall through to the local trunk.
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/weird');
  assert.strictEqual(MS.integrationTarget(dir), 'develop');
});

// ---- CLI --------------------------------------------------------------------------------------------------------------

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, env: ENV });
}

test('CLI: target prints one line of JSON; merged prints one line of JSON', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  const feat = rev(dir, 'HEAD');

  const tgt = cli(['target', dir]);
  assert.strictEqual(tgt.status, 0, tgt.stderr);
  assert.deepStrictEqual(JSON.parse(tgt.stdout), { target: 'develop' });
  assert.strictEqual(tgt.stdout.split('\n').filter(Boolean).length, 1, 'exactly one line');

  const un = cli(['merged', dir, feat]);
  assert.strictEqual(un.status, 0, un.stderr);
  assert.deepStrictEqual(JSON.parse(un.stdout), { merged: false, how: 'none', ref: feat, target: 'develop' });
  assert.strictEqual(un.stdout.split('\n').filter(Boolean).length, 1, 'exactly one line');

  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge feat', 'feat');
  const me = cli(['merged', dir, feat]);
  assert.deepStrictEqual(JSON.parse(me.stdout).how, 'ancestor');

  // an explicit target is reported back, not silently swapped for the derived one
  const explicit = cli(['merged', dir, feat, 'develop']);
  assert.deepStrictEqual(JSON.parse(explicit.stdout), { merged: true, how: 'ancestor', ref: feat, target: 'develop' });
});

test('CLI: usage is exit 2, a non-repo target is exit 1', (t) => {
  assert.strictEqual(cli([]).status, 2);
  assert.strictEqual(cli(['target']).status, 2);
  assert.strictEqual(cli(['merged', mk(t)]).status, 2);
  assert.strictEqual(cli(['nonsense', 'x']).status, 2);
  const nonRepo = cli(['target', mk(t)]);
  assert.strictEqual(nonRepo.status, 1);
});

// ---- negative control -----------------------------------------------------------------------------------------------
// The criteria are not decorative: break them and the verdicts go wrong. Each control writes a MUTATED
// temp copy of merged-status.js, require()s it, and asserts the mutant returns the WRONG verdict on the
// same fixture the real module answers correctly — so a future edit that silently disables a criterion
// turns these tests red instead of passing unnoticed.

// Write a mutated copy of the module under the sandbox and load it. `edits` is an array of
// [find, replace] pairs applied to the source; every pair must match exactly once, so a refactor that
// moves the mutated line makes the control fail loudly instead of testing nothing.
function mutant(t, edits) {
  let src = fs.readFileSync(CLI, 'utf8');
  for (const [find, replace] of edits) {
    const i = src.indexOf(find);
    assert.ok(i >= 0, `mutant fixture: source line not found: ${find}`);
    assert.strictEqual(src.indexOf(find, i + find.length), -1, `mutant fixture: line not unique: ${find}`);
    src = src.slice(0, i) + replace + src.slice(i + find.length);
  }
  const file = path.join(SANDBOX, `mutant-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(file, src);
  t.after(() => { fs.rmSync(file, { force: true }); });
  return require(file);
}

test('negative control: disabling the patch-equivalence criteria flips squash and cherry-pick to unmerged', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');
  const feat = rev(dir, 'HEAD');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--squash', 'feat');
  git(dir, 'commit', '-qm', 'squash feat');

  // The real module says merged.
  const real = MS.isMerged(dir, feat, 'develop');
  assert.strictEqual(real.merged, true, JSON.stringify(real));
  assert.notStrictEqual(gitStatus(dir, 'merge-base', '--is-ancestor', feat, 'develop'), 0,
    'the mutant premise: this case is NOT an ancestor merge');
  // The mutant: both patch criteria forced to a definite false, so isMerged can only ever say none.
  const M = mutant(t, [
    ['  if (lines.length === 0) return false;', '  if (lines.length === 0) return false;\n  return false; // MUTANT'],
    ['  if (net.out === \'\') return false;', '  if (net.out === \'\') return false;\n  return false; // MUTANT'],
  ]);
  const broken = M.isMerged(dir, feat, 'develop');
  assert.strictEqual(broken.merged, false, `the mutant must read the squash re-land as unmerged: ${JSON.stringify(broken)}`);
  assert.strictEqual(broken.how, 'none');
});

// The origin/HEAD step is the one that matters for integrationTarget, so this is what a module WITHOUT
// it would compute on the same repo: a mutated copy whose origin/HEAD branch is disabled.
test('negative control: an integrationTarget mutant that skips origin/HEAD picks the wrong branch', (t) => {
  const dir = repo(t);
  git(dir, 'branch', 'develop');
  const origin = mk(t);
  git(origin, 'init', '-q', '--bare', '-b', 'trunk');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'update-ref', 'refs/remotes/origin/trunk', rev(dir, 'HEAD'));
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  // Real module follows origin/HEAD.
  assert.strictEqual(MS.integrationTarget(dir), 'trunk');
  // The mutant: the origin/HEAD match is disabled, so it falls through to the local trunks and says
  // develop — a DIFFERENT answer on the same repo, so this fixture does exercise the step.
  const M = mutant(t, [
    ['  if (mm) return mm[1];', '  // MUTANT: origin/HEAD disabled\n  void mm;'],
  ]);
  assert.strictEqual(M.integrationTarget(dir), 'develop',
    'the mutant must pick the local trunk, proving the origin/HEAD step is what changes the answer');
});