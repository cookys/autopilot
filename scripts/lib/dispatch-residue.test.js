'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { expectedGitdir } = require('./gitfile-intact');

const script = path.join(__dirname, 'dispatch-residue.js');

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return (result.stdout || '').trim();
}

function initRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-'));
  git(root, ['init', '-q', '-b', 'develop']);
  git(root, ['config', 'user.email', 't@t']);
  git(root, ['config', 'user.name', 't']);
  git(root, ['commit', '-q', '--allow-empty', '-m', 'base']);
  return root;
}

function addWorktree(repo, branch) {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-wt-'));
  git(repo, ['worktree', 'add', '-q', '-b', branch, wt]);
  return wt;
}

function commitFile(wt, name) {
  fs.writeFileSync(path.join(wt, name), `${name}\n`);
  git(wt, ['add', name]);
  git(wt, ['commit', '-q', '-m', name]);
  return git(wt, ['rev-parse', 'HEAD']);
}

function closeout(repo, fields, env = process.env) {
  const args = ['closeout', '--repo', repo];
  for (const [key, value] of Object.entries(fields)) {
    args.push(`--${key}`, String(value));
  }
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function recordOf(repo, runId) {
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  const abs = path.isAbsolute(common) ? common : path.resolve(repo, common);
  return JSON.parse(fs.readFileSync(path.join(abs, 'autopilot', 'residue', `${runId}.json`), 'utf8'));
}

test('committed removes a clean worktree and leaves the branch awaiting merge', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/committed');
  const tip = commitFile(wt, 'ok.txt');
  const summary = closeout(repo, {
    run: 'run-committed', branch: 'fix/committed', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', size: 'M',
  });
  assert.equal(summary.worktree.kept, false);
  assert.equal(summary.branch.state, 'awaiting_merge');
  assert.equal(summary.zero_residue, false);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/committed']), tip);
  const row = recordOf(repo, 'run-committed');
  assert.equal(row.size, 'M');
  assert.equal(row.integration_ref, 'develop');
  assert.equal(row.recorded_tip, tip);
});

for (const outcome of ['verify_failed', 'question_suspected', 'engine_unavailable', 'failure', 'boundary_rejected', 'target_precommit_failed']) {
  test(`${outcome} keeps the worktree and the branch`, () => {
    const repo = initRepo();
    const wt = addWorktree(repo, `fix/${outcome}`);
    const tip = commitFile(wt, 'keep.txt');
    const summary = closeout(repo, {
      run: `run-${outcome}`, branch: `fix/${outcome}`, tip, worktree: wt,
      outcome, 'integration-ref': 'develop',
    });
    assert.equal(summary.worktree.kept, true);
    assert.equal(fs.existsSync(path.join(wt, 'keep.txt')), true);
    assert.ok(summary.reasons.includes(outcome));
  });
}

test('sealed no_op on an ancestor tip removes the worktree and the branch', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/noop');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  const summary = closeout(repo, {
    run: 'run-noop', branch: 'fix/noop', tip, worktree: wt,
    outcome: 'sealed_no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.worktree.kept, false);
  assert.equal(summary.branch.state, 'deleted');
  assert.equal(summary.zero_residue, true);
  assert.throws(() => git(repo, ['rev-parse', 'refs/heads/fix/noop']));
});

test('ordinary no_op matches the sealed no_op removal', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/plain-noop');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  const summary = closeout(repo, {
    run: 'run-plain-noop', branch: 'fix/plain-noop', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.zero_residue, true);
});

test('detach, lease, reuse, and resume keep the worktree', () => {
  const repo = initRepo();
  const cases = [
    ['detach', { 'detach-keep': 1, outcome: 'committed' }],
    ['lease', { keep: 1, 'lease-until': Math.floor(Date.now() / 1000) + 3600, outcome: 'committed' }],
    ['reuse', { reuse: 1, outcome: 'committed' }],
    ['resume', { resume: 1, outcome: 'committed' }],
  ];
  for (const [name, extra] of cases) {
    const wt = addWorktree(repo, `fix/${name}`);
    const tip = commitFile(wt, `${name}.txt`);
    const summary = closeout(repo, {
      run: `run-${name}`, branch: `fix/${name}`, tip, worktree: wt,
      'integration-ref': 'develop', ...extra,
    });
    assert.equal(summary.worktree.kept, true, name);
    assert.equal(fs.existsSync(wt), true, name);
  }
});

test('parent transferred does not remove a live child worktree', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/parent');
  const tip = commitFile(wt, 'child.txt');
  const child = spawn('sleep', ['30'], { cwd: wt, detached: true, stdio: 'ignore' });
  child.unref();
  try {
    const summary = closeout(repo, {
      run: 'run-parent', branch: 'fix/parent', tip, worktree: wt,
      outcome: 'committed', 'integration-ref': 'develop', 'parent-transferred': 1,
    });
    assert.equal(summary.worktree.kept, true);
    assert.ok(summary.reasons.includes('parent_transferred'));
    assert.equal(fs.existsSync(path.join(wt, 'child.txt')), true);
  } finally {
    process.kill(child.pid);
  }
});

test('a live pid keeps the worktree', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/live');
  const tip = commitFile(wt, 'live.txt');
  const child = spawn('sleep', ['30'], { cwd: wt, detached: true, stdio: 'ignore' });
  child.unref();
  try {
    const summary = closeout(repo, {
      run: 'run-live', branch: 'fix/live', tip, worktree: wt,
      outcome: 'committed', 'integration-ref': 'develop',
    });
    assert.equal(summary.worktree.kept, true);
    assert.ok(summary.reasons.includes('live_pid'));
  } finally {
    process.kill(child.pid);
  }
});

test('a moved tip is not deleted', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/moved');
  const recorded = commitFile(wt, 'a.txt');
  closeout(repo, {
    run: 'run-moved', branch: 'fix/moved', tip: recorded, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop',
  });
  const again = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-wt-'));
  git(repo, ['worktree', 'add', '-q', again, 'fix/moved']);
  const moved = commitFile(again, 'b.txt');
  assert.notEqual(moved, recorded);
  git(repo, ['checkout', '-q', 'develop']);
  git(repo, ['merge', '--no-ff', '-m', 'merge moved', 'fix/moved']);
  const result = spawnSync(process.execPath, [script, 'post-merge', '--repo', repo], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/moved']), moved);
  assert.ok(recordOf(repo, 'run-moved').reasons.includes('tip_moved'));
});

test('a reused worktree path is not removed', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/path-a');
  const tip = commitFile(wt, 'a.txt');
  git(repo, ['worktree', 'remove', wt]);
  git(repo, ['worktree', 'add', '-q', '-b', 'fix/path-b', wt]);
  const summary = closeout(repo, {
    run: 'run-path', branch: 'fix/path-a', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop',
  });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('path_reused'));
  assert.equal(fs.existsSync(path.join(wt, 'a.txt')) || fs.existsSync(wt), true);
});

test('an unregistered directory is kept without running git inside it', () => {
  const repo = initRepo();
  const tip = git(repo, ['rev-parse', 'HEAD']);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-unregistered-'));
  const marker = path.join(wt, 'keep.txt');
  fs.writeFileSync(marker, 'keep\n');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-bin-'));
  const log = path.join(bin, 'git-args');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$RESIDUE_GIT_LOG"\nexec "$RESIDUE_REAL_GIT" "$@"\n', { mode: 0o755 });
  const summary = closeout(repo, {
    run: 'run-unregistered', branch: 'fix/unregistered', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop',
  }, { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, RESIDUE_GIT_LOG: log, RESIDUE_REAL_GIT: realGit });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('unregistered_worktree'));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'keep\n');
  assert.ok(!fs.readFileSync(log, 'utf8').split('\n').includes(wt));
});

for (const damage of ['missing', 'dangling symlink']) {
  test(`registered worktree with ${damage} .git remains identifiable and is removed as tampered`, () => {
    const repo = initRepo();
    const wt = addWorktree(repo, `fix/${damage.replace(' ', '-')}`);
    const tip = git(wt, ['rev-parse', 'HEAD']);
    const gitfile = path.join(wt, '.git');
    const gitdir = path.resolve(wt, fs.readFileSync(gitfile, 'utf8').trim().slice('gitdir: '.length));
    fs.unlinkSync(gitfile);
    if (damage === 'dangling symlink') fs.symlinkSync('missing-target', gitfile);
    assert.equal(expectedGitdir(path.join(repo, '.git'), wt), gitdir);
    const summary = closeout(repo, {
      run: `run-${damage.replace(' ', '-')}`, branch: `fix/${damage.replace(' ', '-')}`, tip, worktree: wt,
      outcome: 'committed', 'integration-ref': 'develop',
    });
    assert.ok(summary.reasons.includes('tampered'));
    assert.equal(summary.worktree.kept, false);
    assert.equal(fs.existsSync(wt), false);
  });
}

test('protected branch names are not deleted', () => {
  const repo = initRepo();
  const tip = git(repo, ['rev-parse', 'HEAD']);
  const summary = closeout(repo, {
    run: 'run-protected', branch: 'develop', tip, worktree: '',
    outcome: 'committed', 'integration-ref': 'develop', phase: 'post-merge',
  });
  assert.equal(summary.branch.state, 'kept');
  assert.ok(summary.reasons.includes('protected'));
  assert.equal(git(repo, ['rev-parse', 'refs/heads/develop']), tip);
});

test('a same-named remote ref is left in place when the local branch is deleted', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/remote');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  git(repo, ['update-ref', 'refs/remotes/origin/fix/remote', tip]);
  const summary = closeout(repo, {
    run: 'run-remote', branch: 'fix/remote', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.branch.state, 'deleted');
  assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/fix/remote']), tip);
});

test('an upstream that is not the integration ref keeps the branch', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/up');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  git(repo, ['branch', 'other']);
  git(repo, ['branch', '--set-upstream-to', 'other', 'fix/up']);
  git(repo, ['worktree', 'remove', wt]);
  const summary = closeout(repo, {
    run: 'run-up', branch: 'fix/up', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.branch.state, 'kept');
  assert.ok(summary.reasons.includes('upstream_other'));
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/up']), tip);
});

test('negative: a tip that is not an ancestor is not deleted', () => {
  // The commit is merged into HEAD, so `git branch -d` would succeed.
  // integration_ref does not contain it, so closeout must still refuse.
  const repo = initRepo();
  const integ = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['branch', 'integ', integ]);
  const wt = addWorktree(repo, 'fix/unmerged');
  const tip = commitFile(wt, 'new.txt');
  git(repo, ['worktree', 'remove', wt]);
  git(repo, ['merge', '--ff-only', 'fix/unmerged']);
  const summary = closeout(repo, {
    run: 'run-unmerged', branch: 'fix/unmerged', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'integ', phase: 'post-merge',
  });
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/unmerged']), tip);
  assert.ok(summary.reasons.includes('not_ancestor'));
  assert.notEqual(summary.branch.state, 'deleted');
});

test('post-merge deletes the recorded branch once it is an ancestor and ignores fast-forward shape', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/land');
  const tip = commitFile(wt, 'land.txt');
  closeout(repo, {
    run: 'run-land', branch: 'fix/land', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop',
  });
  assert.equal(fs.existsSync(wt), false);
  git(repo, ['merge', '--ff-only', 'fix/land']);
  const result = spawnSync(process.execPath, [script, 'post-merge', '--repo', repo], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const row = recordOf(repo, 'run-land');
  assert.equal(row.zero_residue, true);
  assert.equal(row.branch_state, 'deleted');
  assert.throws(() => git(repo, ['rev-parse', '--verify', 'refs/heads/fix/land']));
});

test('post-merge honors persisted keep, lease, reuse, resume, and detach-keep', () => {
  const repo = initRepo();
  const soon = Math.floor(Date.now() / 1000) + 3600;
  const cases = [
    ['keep', { keep: 1, 'lease-until': soon }, 'keep'],
    ['reuse', { reuse: 1 }, 'reuse'],
    ['resume', { resume: 1 }, 'resume'],
    ['detach', { 'detach-keep': 1 }, 'detach_keep'],
  ];
  for (const [name, extra, field] of cases) {
    const wt = addWorktree(repo, `fix/pm-${name}`);
    const tip = commitFile(wt, `${name}.txt`);
    closeout(repo, {
      run: `pm-${name}`, branch: `fix/pm-${name}`, tip, worktree: wt,
      outcome: 'committed', 'integration-ref': 'develop', ...extra,
    });
    const before = recordOf(repo, `pm-${name}`);
    assert.equal(before[field], true, name);
    if (name === 'keep') assert.equal(before.lease_until, soon);
    git(repo, ['merge', '--ff-only', `fix/pm-${name}`]);
    const result = spawnSync(process.execPath, [script, 'post-merge', '--repo', repo], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(wt, `${name}.txt`)), true, name);
    const after = recordOf(repo, `pm-${name}`);
    assert.equal(after.worktree_kept, true, name);
    assert.equal(after[field], true, name);
  }
});

test('invalid run id fail-opens and stays inside the residue directory', () => {
  const repo = initRepo();
  const tip = git(repo, ['rev-parse', 'HEAD']);
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  const abs = path.isAbsolute(common) ? common : path.resolve(repo, common);
  const residue = path.join(abs, 'autopilot', 'residue');
  const outside = path.join(abs, 'autopilot', 'escaped.json');
  for (const run of ['', '.', '..', '../escaped', 'a/b', 'id with space']) {
    const result = spawnSync(process.execPath, [
      script, 'closeout', '--repo', repo, '--run', run, '--branch', 'develop',
      '--tip', tip, '--worktree', '', '--outcome', 'committed', '--integration-ref', 'develop',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, false, run || '(empty)');
    assert.equal(summary.fail_open, true, run || '(empty)');
  }
  assert.equal(fs.existsSync(outside), false);
  assert.equal(fs.existsSync(path.join(residue, '.json')), false);
  if (fs.existsSync(residue)) {
    const leaked = fs.readdirSync(residue).filter((name) => name !== '.lock');
    assert.deepEqual(leaked, []);
  }
});

test('verify_failed with no new commits and a clean tree is removed as no_commits', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-clean');
  const summary = closeout(repo, {
    run: 'run-vf-clean', branch: 'fix/vf-clean', tip: base, worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base,
  });
  assert.equal(summary.worktree.kept, false);
  assert.equal(fs.existsSync(wt), false);
  assert.ok(summary.reasons.includes('no_commits'));
});

test('verify_failed with new commits keeps the worktree', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-commit');
  const tip = commitFile(wt, 'keep.txt');
  const summary = closeout(repo, {
    run: 'run-vf-commit', branch: 'fix/vf-commit', tip, worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base,
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(fs.existsSync(path.join(wt, 'keep.txt')), true);
  assert.ok(summary.reasons.includes('verify_failed'));
});

test('verify_failed with no new commits but a dirty tree keeps the worktree', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-dirty');
  const summary = closeout(repo, {
    run: 'run-vf-dirty', branch: 'fix/vf-dirty', tip: base, worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base, dirty: 1,
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(fs.existsSync(wt), true);
  assert.ok(summary.reasons.includes('verify_failed'));
});

test('verify_failed with no new commits and no --base-sha keeps the worktree', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-nobase');
  const summary = closeout(repo, {
    run: 'run-vf-nobase', branch: 'fix/vf-nobase', tip: base, worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(fs.existsSync(wt), true);
  assert.ok(summary.reasons.includes('verify_failed'));
});

test('verify_failed with an empty tip keeps a worktree whose HEAD has new commits', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-empty-tip');
  commitFile(wt, 'keep.txt');
  const summary = closeout(repo, {
    run: 'run-vf-empty-tip', branch: 'fix/vf-empty-tip', tip: '', worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base,
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(fs.existsSync(path.join(wt, 'keep.txt')), true);
  assert.ok(summary.reasons.includes('verify_failed'));
});

test('verify_failed with a stale recorded_tip equal to base keeps a worktree whose HEAD has new commits', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-stale-tip');
  closeout(repo, {
    run: 'run-vf-stale-tip', branch: 'fix/vf-stale-tip', tip: base, worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop',
  });
  commitFile(wt, 'keep.txt');
  const summary = closeout(repo, {
    run: 'run-vf-stale-tip', branch: 'fix/vf-stale-tip', tip: '', worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base,
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(fs.existsSync(path.join(wt, 'keep.txt')), true);
  assert.ok(summary.reasons.includes('verify_failed'));
});

test('verify_failed with an invalid base-sha does not remove the worktree', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/vf-badbase');
  const summary = closeout(repo, {
    run: 'run-vf-badbase', branch: 'fix/vf-badbase', tip: '', worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': 'not-a-sha',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(fs.existsSync(wt), true);
  assert.ok(summary.reasons.includes('verify_failed'));
});

test('dirty tree is kept', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/dirty');
  const tip = commitFile(wt, 'clean.txt');
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x\n');
  const summary = closeout(repo, {
    run: 'run-dirty', branch: 'fix/dirty', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', dirty: 1,
  });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('dirty'));
});
