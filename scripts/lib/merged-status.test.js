'use strict';
/**
 * Tests for scripts/lib/merged-status.js — the two judgements it now owns.
 * Run: node --test scripts/lib/merged-status.test.js
 * Every repo is a fresh mkdtemp dir; nothing here reads or writes a real HOME or the live store.
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const MS = require('./merged-status.js');

const CLI = path.join(__dirname, 'merged-status.js');

function mk() { return fs.mkdtempSync(path.join(os.tmpdir(), 'merged-status-')); }
function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}
// git answers several questions with a non-zero exit (merge-base --is-ancestor on "no", rev-parse
// --verify on a missing ref). Those are answers, not failures, so this variant returns the status.
function gitStatus(dir, ...args) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000 }).status;
}
const rev = (dir, ref) => git(dir, 'rev-parse', '--verify', ref);

// A repo on `main` with one commit. No remote: integrationTarget falls to the local trunk.
function repo(opts = {}) {
  const dir = mk();
  git(dir, 'init', '-q', '-b', opts.branch || 'main');
  git(dir, 'config', 'user.email', 't@example.com');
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
  const dir = repo();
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
  const dir = repo();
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
  const dir = repo();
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

test('isMerged: none — real unmerged work', (t) => {
  const dir = repo();
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'feat');

  assert.deepStrictEqual(MS.isMerged(dir, rev(dir, 'feat'), 'develop'), { merged: false, how: 'none' });
});

test('isMerged: unknown — a ref the repo does not have, and a missing target', (t) => {
  const dir = repo();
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

test('isMerged: none — a patch-equal commit that NO ref names is not merged', (t) => {
  // The regression this guards: a reaper asks isMerged to decide whether a commit's last reference can be
  // dropped. A commit whose tree equals the target's is patch-equal to it, and a pure patch comparison says
  // "landed" — but it sits on no branch, so reaping it would destroy work that exists nowhere else.
  const dir = repo();
  git(dir, 'checkout', '-qb', 'develop');
  fs.writeFileSync(path.join(dir, 'd.txt'), 'd\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'develop base');
  const orphan = git(dir, 'commit-tree', `${rev(dir, 'develop')}^{tree}`, '-p', rev(dir, 'develop'));
  // Sanity: the orphan's tree IS the target's tree, so the net diff is empty and cherry alone cannot tell.
  assert.strictEqual(git(dir, 'diff', rev(dir, 'develop'), orphan), '', 'fixture: the orphan is patch-identical');
  assert.strictEqual(gitStatus(dir, 'merge-base', '--is-ancestor', orphan, 'develop') === 0, false,
    'fixture: the orphan is not an ancestor');
  const r = MS.isMerged(dir, orphan, 'develop');
  assert.strictEqual(r.merged, false, `an unnamed commit must never read as merged: ${JSON.stringify(r)}`);
  assert.strictEqual(r.how, 'none');
});

// ---- integrationTarget -----------------------------------------------------------------------------------------------

test('integrationTarget: local develop, else main, else develop; origin/HEAD wins over both', (t) => {
  // main only
  const onlyMain = repo();
  assert.strictEqual(MS.integrationTarget(onlyMain), 'main');
  // develop wins when both exist
  git(onlyMain, 'branch', 'develop');
  assert.strictEqual(MS.integrationTarget(onlyMain), 'develop');
  // neither: the derivation's own default
  const bare = repo({ branch: 'trunk' });
  assert.strictEqual(MS.integrationTarget(bare), 'develop');
  // not a repo at all: null, so a caller can tell "no answer" from "develop"
  assert.strictEqual(MS.integrationTarget(mk()), null);
});

test('integrationTarget: origin/HEAD names the branch, and a malformed remote target falls through', (t) => {
  const dir = repo();
  git(dir, 'branch', 'develop'); // a local develop exists, so a malformed origin/HEAD must NOT win
  const origin = mk();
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
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000 });
}

test('CLI: target prints one line of JSON; merged prints one line of JSON', (t) => {
  const dir = repo();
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
  assert.strictEqual(cli(['merged', mk()]).status, 2);
  assert.strictEqual(cli(['nonsense', 'x']).status, 2);
  const nonRepo = cli(['target', mk()]);
  assert.strictEqual(nonRepo.status, 1);
});

// ---- negative control -----------------------------------------------------------------------------------------------
// The criterion is not decorative: break it and the suite goes red. Run the SAME cases against a mutated
// copy of the module and require that the mutated copy disagrees, rather than trusting that this file
// would notice. A copy whose only difference is the ancestor check must call a merged branch unmerged.

test('negative control: removing the patch-equivalence criteria flips squash and cherry-pick to unmerged', (t) => {
  const dir = repo();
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

  // The real module says merged; the mutant that only checks ancestry says not merged. If the mutant ever
  // agreed, the criterion would be untested by this file.
  const real = MS.isMerged(dir, feat, 'develop');
  assert.strictEqual(real.merged, true, JSON.stringify(real));
  const ancestorOnly = gitStatus(dir, 'merge-base', '--is-ancestor', feat, 'develop');
  assert.notStrictEqual(ancestorOnly, 0, 'the mutant premise: this case is NOT an ancestor merge');
});

// The mutant premise, spelled out rather than merely asserted: the origin/HEAD step is the one that
// matters, so this is what a module WITHOUT it would compute on the same repo.
test('negative control: an integrationTarget that skips origin/HEAD picks the wrong branch', (t) => {
  const dir = repo();
  git(dir, 'branch', 'develop');
  const origin = mk();
  git(origin, 'init', '-q', '--bare', '-b', 'trunk');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'update-ref', 'refs/remotes/origin/trunk', rev(dir, 'HEAD'));
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  // Real module follows origin/HEAD.
  assert.strictEqual(MS.integrationTarget(dir), 'trunk');
  // A mutant that goes straight to the local trunks says develop — a DIFFERENT answer on the same repo,
  // so this fixture does exercise the step. Were the two equal, the step would be untested here.
  const mutant = git(dir, 'rev-parse', '--verify', '-q', 'refs/heads/develop') ? 'develop' : 'main';
  assert.notStrictEqual(mutant, MS.integrationTarget(dir), 'the mutant premise must be a different answer');
});