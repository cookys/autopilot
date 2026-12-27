'use strict';
require('../../hooks/tests/isolate-self.js');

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
  // Identity-verified remote (weak-merge-proof fix): the release condition pins ONE develop_sha
  // from a remote whose URL the repo's own config confirms (autopilot.identityRemote +
  // autopilot.identityRemoteUrl must equal remote.<name>.url). The fixture uses the repo ITSELF
  // as the remote path: a local path remote is identity-verifiable exactly like a real one, and
  // `git ls-remote <path> refs/heads/develop` reads the authoritative tip. Without this wiring
  // no pin can be drawn and every merge evidence check reads "no verdict = skip".
  git(root, ['remote', 'add', 'origin', root]);
  git(root, ['config', 'autopilot.identityRemote', 'origin']);
  git(root, ['config', 'autopilot.identityRemoteUrl', root]);
  return root;
}

function addWorktree(repo, branch) {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-wt-'));
  git(repo, ['worktree', 'add', '-q', '-b', branch, wt]);
  return wt;
}

// The lifetime lock file: a registered worktree ALWAYS carries .autopilot-worktree.lock (the rail
// creates it at worktree creation and holds it across the run). The release condition treats a
// MISSING lock as "registration gone" (finding 4: unregistered-cwd-idle), so every fixture that
// stands for a registered run creates the lock exactly as the rail does. The file is whitelisted
// by the release-condition status --ignored check, so it never reads as dirty content.
function createLifetimeLock(wt) {
  fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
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

// The closeout CLI spawns its subprocesses (flock, git) as children of its own process family, so
// the ids it registers on the record are the RUNNER's pgid/sid — alive while the suite runs. The
// reclaim group leg (PM ruling g2 (a)) therefore reads those live ids as "in use" before the
// merge/dirty verdict can be reached. A completed run's closeout is long dead, so the two tests
// that must exercise the release/dirty verdict run closeout DETACHED (setsid: a new session whose
// group dies with the CLI), leaving dead registered ids — exactly what a finished rail run leaves.
function closeoutDetached(repo, fields, env = process.env) {
  const args = ['closeout', '--repo', repo];
  for (const [key, value] of Object.entries(fields)) {
    args.push(`--${key}`, String(value));
  }
  const result = spawnSync('setsid', [process.execPath, script, ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function recordOf(repo, runId) {
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  const abs = path.isAbsolute(common) ? common : path.resolve(repo, common);
  return JSON.parse(fs.readFileSync(path.join(abs, 'autopilot', 'residue', `${runId}.json`), 'utf8'));
}

test('committed KEEPS the worktree until merge / lane end (fleet 01MA5P31X7ZBGZS5WVABSE8FGR)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/committed');
  const tip = commitFile(wt, 'ok.txt');
  const summary = closeout(repo, {
    run: 'run-committed', branch: 'fix/committed', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', size: 'M',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.worktree.path, wt);
  assert.equal(summary.zero_residue, false);
  assert.equal(fs.existsSync(wt), true);
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/committed']), tip);
  const row = recordOf(repo, 'run-committed');
  assert.equal(row.size, 'M');
  assert.equal(row.integration_ref, 'develop');
  assert.equal(row.recorded_tip, tip);
  assert.ok(row.reasons.includes('committed_tip'));
});

test('committed worktree is kept by the lane-end phase, branch left kept', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/laneend');
  const tip = commitFile(wt, 'ok.txt');
  closeout(repo, { run: 'run-le', branch: 'fix/laneend', tip, worktree: wt, outcome: 'committed', 'integration-ref': 'develop' });
  assert.equal(fs.existsSync(wt), true);
  const end = closeout(repo, { run: 'run-le', branch: 'fix/laneend', tip, worktree: wt, outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end' });
  assert.equal(end.worktree.kept, true);
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'ok.txt'), 'utf8'), 'ok.txt\n');
  assert.equal(end.branch.state, 'kept');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/laneend']), tip);
  assert.ok(end.reasons.includes('closeout_record_only'));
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

test('sealed no_op on an ancestor tip keeps the worktree and the branch', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/noop');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  const summary = closeout(repo, {
    run: 'run-noop', branch: 'fix/noop', tip, worktree: wt,
    outcome: 'sealed_no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(summary.zero_residue, false);
  assert.equal(fs.existsSync(wt), true);
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/noop']), tip);
  assert.ok(summary.reasons.includes('closeout_record_only'));
});

test('ordinary no_op matches the sealed no_op keep', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/plain-noop');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  const summary = closeout(repo, {
    run: 'run-plain-noop', branch: 'fix/plain-noop', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(summary.zero_residue, false);
  assert.equal(fs.existsSync(wt), true);
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/plain-noop']), tip);
  assert.ok(summary.reasons.includes('closeout_record_only'));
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
      outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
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
    outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
  });
  const again = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-wt-'));
  git(repo, ['worktree', 'remove', wt]); // closeout keeps the tree; the fixture rebuilds it elsewhere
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
    outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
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
    outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
  }, { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, RESIDUE_GIT_LOG: log, RESIDUE_REAL_GIT: realGit });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('unregistered_worktree'));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'keep\n');
  // No judgement git inside the unregistered dir: the closeout must not run
  // status/worktree-remove against it. The removal-audit log's read-only head
  // provenance (-C <wt> rev-parse) is the only permitted touch.
  const gitArgs = fs.readFileSync(log, 'utf8').split('\n');
  assert.ok(!gitArgs.includes('status'));
  assert.ok(!gitArgs.includes('remove'));
});

for (const damage of ['missing', 'dangling symlink']) {
  test(`registered worktree with ${damage} .git remains identifiable and is kept as tampered`, () => {
    const repo = initRepo();
    const wt = addWorktree(repo, `fix/${damage.replace(' ', '-')}`);
    const tip = git(wt, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(wt, 'payload.txt'), 'payload\n');
    const gitfile = path.join(wt, '.git');
    const gitdir = path.resolve(wt, fs.readFileSync(gitfile, 'utf8').trim().slice('gitdir: '.length));
    fs.unlinkSync(gitfile);
    if (damage === 'dangling symlink') fs.symlinkSync('missing-target', gitfile);
    assert.equal(expectedGitdir(path.join(repo, '.git'), wt), gitdir);
    const summary = closeout(repo, {
      run: `run-${damage.replace(' ', '-')}`, branch: `fix/${damage.replace(' ', '-')}`, tip, worktree: wt,
      outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
    });
    assert.ok(summary.reasons.includes('tampered'));
    assert.equal(summary.worktree.kept, true);
    assert.equal(fs.existsSync(wt), true);
    assert.equal(fs.readFileSync(path.join(wt, 'payload.txt'), 'utf8'), 'payload\n');
    assert.equal(summary.branch.state, 'kept');
    assert.equal(git(repo, ['rev-parse', `refs/heads/fix/${damage.replace(' ', '-')}`]), tip);
  });
}

test('closeout phase keeps a tampered worktree and its untracked file untouched', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/tampered-closeout');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(wt, 'untracked-payload.txt'), 'do not delete\n');
  fs.unlinkSync(path.join(wt, '.git')); // tamper: the .git pointer no longer matches the registration
  const summary = closeout(repo, {
    run: 'run-tampered-closeout', branch: 'fix/tampered-closeout', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop', phase: 'dispatch',
  });
  assert.ok(summary.reasons.includes('tampered'));
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'untracked-payload.txt'), 'utf8'), 'do not delete\n');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/tampered-closeout']), tip);
});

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

test('a same-named remote ref is left in place when the local branch is kept', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/remote');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  git(repo, ['update-ref', 'refs/remotes/origin/fix/remote', tip]);
  const summary = closeout(repo, {
    run: 'run-remote', branch: 'fix/remote', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop',
  });
  assert.equal(summary.branch.state, 'kept');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/remote']), tip);
  assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/fix/remote']), tip);
  assert.ok(summary.reasons.includes('closeout_record_only'));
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
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'new.txt');
  git(repo, ['worktree', 'remove', '--force', wt]); // the fixture's lifetime lock file is untracked: plain remove refuses on it
  git(repo, ['merge', '--ff-only', 'fix/unmerged']);
  const summary = closeout(repo, {
    run: 'run-unmerged', branch: 'fix/unmerged', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'integ', phase: 'post-merge',
  });
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/unmerged']), tip);
  assert.ok(summary.reasons.includes('not_ancestor'));
  assert.notEqual(summary.branch.state, 'deleted');
});

test('post-merge keeps the recorded worktree and branch, marking it reapable once an ancestor', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/land');
  const tip = commitFile(wt, 'land.txt');
  closeout(repo, {
    run: 'run-land', branch: 'fix/land', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
  });
  assert.equal(fs.existsSync(wt), true);
  git(repo, ['merge', '--ff-only', 'fix/land']);
  const result = spawnSync(process.execPath, [script, 'post-merge', '--repo', repo], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const row = recordOf(repo, 'run-land');
  assert.equal(row.zero_residue, false);
  assert.equal(row.branch_state, 'kept');
  assert.equal(row.reapable_after_merge, true); // the lane-end closeout now leaves the worktree
  assert.equal(row.worktree_kept, true);
  assert.ok(row.reasons.includes('reapable_after_merge'));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'land.txt'), 'utf8'), 'land.txt\n');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/land']), tip);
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
      outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end', ...extra,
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
    // detach-keep no longer blocks the post-merge re-judgement; explicit keep/lease/reuse/resume do.
    assert.equal(after.reapable_after_merge, name === 'detach', name);
    if (name === 'detach') assert.ok(!after.reasons.includes('detach_keep'), name);
  }
});

test('post-merge re-judges a clean committed tree as reapable; detach-keep is no longer a reason', () => {
  for (const [name, extra, expectReapable] of [
    ['plain', {}, true],
    ['detach', { 'detach-keep': 1 }, true],
    ['keep', { keep: 1 }, false],
  ]) {
    const repo = initRepo();
    const wt = addWorktree(repo, `fix/pm-reap-${name}`);
    const tip = commitFile(wt, 'reap.txt');
    const summary = closeout(repo, {
      run: `pm-reap-${name}`, branch: `fix/pm-reap-${name}`, tip, worktree: wt,
      outcome: 'committed', 'integration-ref': 'develop', phase: 'post-merge', ...extra,
    });
    assert.equal(summary.worktree.kept, true, name);
    assert.equal(summary.branch.state, 'kept', name);
    assert.equal(fs.existsSync(wt), true, name);
    assert.equal(fs.existsSync(path.join(wt, 'reap.txt')), true, name);
    assert.equal(git(repo, ['rev-parse', `refs/heads/fix/pm-reap-${name}`]), tip, name);
    const row = recordOf(repo, `pm-reap-${name}`);
    assert.equal(row.reapable_after_merge, expectReapable, name);
    if (name === 'detach') assert.ok(!row.reasons.includes('detach_keep'), name);
    if (expectReapable) assert.ok(row.reasons.includes('reapable_after_merge'), name);
    if (!expectReapable) assert.ok(!row.reasons.includes('reapable_after_merge'), name);
  }
});

test('post-merge keeps an untracked file, reports dirty, and is not reapable', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/pm-dirty');
  const tip = commitFile(wt, 'dirty.txt');
  fs.writeFileSync(path.join(wt, 'untracked.txt'), 'leftover\n');
  const summary = closeout(repo, {
    run: 'pm-dirty', branch: 'fix/pm-dirty', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'post-merge',
  });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('dirty'));
  assert.equal(fs.existsSync(path.join(wt, 'untracked.txt')), true);
  assert.equal(recordOf(repo, 'pm-dirty').reapable_after_merge, false);
});

test('post-merge never deletes a tampered worktree', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/pm-tampered');
  const tip = commitFile(wt, 'tampered.txt');
  fs.unlinkSync(path.join(wt, '.git'));
  const summary = closeout(repo, {
    run: 'pm-tampered', branch: 'fix/pm-tampered', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'post-merge',
  });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('tampered'));
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(path.join(wt, 'tampered.txt')), true);
  assert.equal(recordOf(repo, 'pm-tampered').reapable_after_merge, false);
});

test('closeout phase still treats detach-keep as a keep reason', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/pm-closeout-detach');
  const tip = commitFile(wt, 'detach.txt');
  const summary = closeout(repo, {
    run: 'pm-closeout-detach', branch: 'fix/pm-closeout-detach', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', 'detach-keep': 1,
  });
  assert.equal(summary.worktree.kept, true);
  assert.ok(summary.reasons.includes('detach_keep'));
  assert.equal(fs.existsSync(wt), true);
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

for (const outcome of ['verify_failed', 'verify_timeout']) {
  test(`${outcome} with a real tip keeps the worktree under the committed-tip guard`, () => {
    const repo = initRepo();
    const base = git(repo, ['rev-parse', 'HEAD']);
    const wt = addWorktree(repo, `fix/tipguard-${outcome}`);
    const tip = commitFile(wt, 'keep.txt');
    const summary = closeout(repo, {
      run: `run-tipguard-${outcome}`, branch: `fix/tipguard-${outcome}`, tip, worktree: wt,
      outcome, 'integration-ref': 'develop', 'base-sha': base,
    });
    assert.equal(summary.worktree.kept, true);
    assert.equal(fs.existsSync(path.join(wt, 'keep.txt')), true);
    assert.ok(summary.reasons.includes('committed_tip'));
  });
}

test('verify_failed with no tip and no new commits is kept as closeout_record_only', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-notip');
  const summary = closeout(repo, {
    run: 'run-vf-notip', branch: 'fix/vf-notip', worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base,
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.ok(!summary.reasons.includes('committed_tip'));
  assert.ok(summary.reasons.includes('closeout_record_only'));
});

test('verify_failed with no new commits and a clean tree is kept as no_commits', () => {
  const repo = initRepo();
  const base = git(repo, ['rev-parse', 'HEAD']);
  const wt = addWorktree(repo, 'fix/vf-clean');
  const summary = closeout(repo, {
    run: 'run-vf-clean', branch: 'fix/vf-clean', tip: base, worktree: wt,
    outcome: 'verify_failed', 'integration-ref': 'develop', 'base-sha': base,
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.ok(summary.reasons.includes('no_commits'));
  assert.ok(summary.reasons.includes('closeout_record_only'));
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

// Closeout always keeps the worktree (record-only): each phase below leaves the
// directory and its file contents untouched and keeps the branch.
test('closeout record-only: lane-end committed clean tree stays intact', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/keep-lane-end');
  const tip = commitFile(wt, 'keep.txt');
  const summary = closeout(repo, {
    run: 'run-keep-lane-end', branch: 'fix/keep-lane-end', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'keep.txt'), 'utf8'), 'keep.txt\n');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/keep-lane-end']), tip);
  assert.ok(summary.reasons.includes('closeout_record_only'));
});

test('closeout record-only: post-merge tip already in the integration branch stays intact', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/keep-post-merge');
  const tip = commitFile(wt, 'landed.txt');
  git(repo, ['merge', '--ff-only', 'fix/keep-post-merge']);
  const summary = closeout(repo, {
    run: 'run-keep-post-merge', branch: 'fix/keep-post-merge', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'post-merge',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'landed.txt'), 'utf8'), 'landed.txt\n');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/fix/keep-post-merge']), tip);
  assert.ok(summary.reasons.includes('reapable_after_merge'));
});

test('closeout record-only: post-merge with .git pointer removed stays intact', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/keep-no-gitfile');
  const tip = commitFile(wt, 'still.txt');
  fs.unlinkSync(path.join(wt, '.git'));
  const summary = closeout(repo, {
    run: 'run-keep-no-gitfile', branch: 'fix/keep-no-gitfile', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'post-merge',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'still.txt'), 'utf8'), 'still.txt\n');
  assert.ok(summary.reasons.includes('tampered'));
});

test('closeout record-only: lane-end with an ignored file stays intact', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/keep-ignored');
  fs.writeFileSync(path.join(wt, '.gitignore'), 'ignored.txt\n');
  git(wt, ['add', '.gitignore']);
  git(wt, ['commit', '-q', '-m', 'ignore']);
  const tip = git(wt, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(wt, 'ignored.txt'), 'secret-ish\n');
  const summary = closeout(repo, {
    run: 'run-keep-ignored', branch: 'fix/keep-ignored', tip, worktree: wt,
    outcome: 'committed', 'integration-ref': 'develop', phase: 'lane-end',
  });
  assert.equal(summary.worktree.kept, true);
  assert.equal(summary.branch.state, 'kept');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.readFileSync(path.join(wt, 'ignored.txt'), 'utf8'), 'secret-ish\n');
  assert.equal(fs.readFileSync(path.join(wt, '.gitignore'), 'utf8'), 'ignored.txt\n');
});

test('closeout record-only: a kept removal decision appends exactly one skipped log row', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/keep-logged');
  const tip = git(wt, ['rev-parse', 'HEAD']);
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-xdg-'));
  const logFile = path.join(xdg, 'autopilot', 'worktree-removals.jsonl');
  const before = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length : 0;
  const summary = closeout(repo, {
    run: 'run-keep-logged', branch: 'fix/keep-logged', tip, worktree: wt,
    outcome: 'no_op', 'integration-ref': 'develop',
  }, { ...process.env, XDG_RUNTIME_DIR: xdg });
  assert.equal(summary.worktree.kept, true);
  const rows = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows.length, before + 1);
  assert.equal(rows[rows.length - 1].outcome, 'skipped');
  assert.equal(rows[rows.length - 1].path, wt);
  assert.equal(rows[rows.length - 1].remover, 'dispatch-residue');
});

// ---------------------------------------------------------------- ticket-aware reclaim
// Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ: the release condition is "the fleet task already has a
// merge record AND no process uses the worktree" — judged by the ticket id on the record, never by
// commit containment or branch name. Negative controls: an UNMERGED ticket keeps the worktree, and
// a merged ticket with a live process cwd / dirty tree / same-PGID child keeps it too (PM ruling
// g2 (a)).
const TASK = '01MA1SX5R37CNEKBH2T86BMMTQ';

function reclaim(repo, task, env = process.env) {
  const result = spawnSync(process.execPath, [script, 'reclaim', '--repo', repo, '--fleet-task', task], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function removalLogLines(env) {
  const base = (env && env.XDG_RUNTIME_DIR) || path.join((env && env.HOME) || os.homedir(), '.autopilot');
  const file = path.join(base, 'autopilot', 'worktree-removals.jsonl');
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

// The process-group leg (PM ruling g2 (a)) counts the test runner's own process family, so every
// case that must reach the merge/dirty/path judgement runs the reclaim CLI detached: a new
// session, no shared PGID/SID with the runner. The worktree is created in the runner's family,
// so its cwd is never seen by the detached reclaim anyway.
function reclaimDetached(repo, task, env = process.env) {
  const result = spawnSync('setsid', [process.execPath, script, 'reclaim', '--repo', repo, '--fleet-task', task], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// Squash re-land the worktree branch on develop with the ticket trailer: the trailer commit
// exists, the worktree's own branch is not an ancestor (commit containment would miss it).
function squashLandWithTrailer(repo, branch, task) {
  git(repo, ['checkout', '-q', 'develop']);
  git(repo, ['merge', '-q', '--squash', branch]);
  git(repo, ['commit', '-q', '-m', `squash re-land\n\nFleet-Task: ${task}`]);
  git(repo, ['checkout', '-q', '-']);
}

// The registered run family (PM ruling g2 (a)): closeout registers the pgid/sid of the process
// that ran it. A fixture that must simulate a DEAD rail parent with a live same-group child
// registers a fabricated group and spawns the child inside it via setsid — the real registration
// would be the test runner's own family, which every test shares, so the child could never be
// told apart from the runner. The fabricated ids point at a group the runner is NOT in.
function registerRunFamily(repo, runId, pgid, sid) {
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  const abs = path.isAbsolute(common) ? common : path.resolve(repo, common);
  const file = path.join(abs, 'autopilot', 'residue', `${runId}.json`);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.run_pgid = pgid;
  rec.run_sid = sid;
  fs.writeFileSync(file, JSON.stringify(rec, null, 2));
}

// The fixture for PM ruling g2 (a) — "the registered parent process is dead, a child of the same
// group is still alive" — must produce a group with a DEAD leader and an ALIVE member. Spawning
// `sleep 600` directly and killing it would leave only a zombie (state Z, still in /proc), which
// the group leg counts as live — the test would pass on timing, not on the shape it claims. So a
// bash leader is spawned in its own session (setsid); it forks `sleep 600` as a same-group member
// and then exits BY ITSELF. The sleep stays in the group with the leader's pgid/sid; the leader
// leaves no entry at all (double-fork orphan, reparented and reaped). No kill needed: the dead
// parent is the fixture, not a side effect.
function spawnDeadLeaderGroup(cwd, pidFile) {
  const child = spawn('setsid', ['bash', '-c', `echo $$ > "${pidFile}"; sleep 600 & echo $! >> "${pidFile}.member"; exit 0`], { cwd, stdio: 'ignore' });
  let leaderPid = 0;
  let memberPid = 0;
  for (let i = 0; i < 200; i += 1) {
    try {
      leaderPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      memberPid = Number(fs.readFileSync(`${pidFile}.member`, 'utf8').trim());
    } catch { leaderPid = 0; memberPid = 0; }
    if (leaderPid > 0 && memberPid > 0) break;
    spawnSync('sleep', ['0.05']);
  }
  assert.ok(leaderPid > 0 && memberPid > 0, 'the fixture never wrote its leader/member pids');
  return { leaderPid, memberPid, wrapper: child };
}

function groupIsDeadMemberAlive(leaderPid, memberPid) {
  // Dead leader: gone from /proc (or a zombie — a zombie is dead, it runs nothing).
  // Alive member: in /proc, not a zombie, still carrying the leader's pgid AND sid.
  const statOf = (pid) => {
    try {
      const statText = fs.readFileSync(path.join('/proc', String(pid), 'stat'), 'utf8');
      const close = statText.lastIndexOf(')');
      if (close < 0) return null;
      const fields = statText.slice(close + 2).trim().split(/\s+/);
      return { state: fields[0], pgid: Number(fields[2]), sid: Number(fields[3]) };
    } catch { return null; }
  };
  const leader = statOf(leaderPid);
  const member = statOf(memberPid);
  assert.ok(!leader || leader.state === 'Z', `fixture: the group leader must be dead, got ${JSON.stringify(leader)}`);
  assert.ok(member && member.state !== 'Z', `fixture: the member must be alive, got ${JSON.stringify(member)}`);
  assert.equal(member.pgid, leaderPid, 'fixture: the member must carry the dead leader pgid');
  assert.equal(member.sid, leaderPid, 'fixture: the member must carry the dead leader sid');
  return member;
}

test('closeout persists the resolved fleet task id on the record', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/task-field');
  commitFile(wt, 'f.txt');
  closeout(repo, {
    run: 'run-task-field', branch: 'fix/task-field', tip: git(wt, ['rev-parse', 'HEAD']), worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  assert.equal(recordOf(repo, 'run-task-field').fleet_task, TASK);
});

test('closeout refuses a non-ULID fleet task as the release key', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/task-bad');
  closeout(repo, {
    run: 'run-task-bad', branch: 'fix/task-bad', tip: '', worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': 'prose 01MA1SX5R37CNEKBH2T86BMMTQ',
  });
  assert.equal(recordOf(repo, 'run-task-bad').fleet_task, null);
});

test('reclaim leaves a worktree whose ticket has a merge record for the sweep (renamed branch)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fx/renamed-branch');
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'work.txt');
  closeoutDetached(repo, {
    run: 'run-reclaim-merge', branch: 'fx/renamed-branch', tip, worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  squashLandWithTrailer(repo, 'fx/renamed-branch', TASK);
  const env = { ...process.env, XDG_RUNTIME_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'residue-log-')) };
  const result = reclaimDetached(repo, TASK, env);
  assert.equal(result.ok, true);
  // reclaim never deletes: the tree is still there, released is empty, and the record is
  // kept with left_for_sweep for repo-residue-sweep.js to judge and reap.
  assert.equal(result.released.length, 0);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].why, 'left_for_sweep');
  assert.equal(fs.existsSync(wt), true);
  const log = removalLogLines(env);
  assert.equal(log.filter((l) => l.reason === 'left_for_sweep' && l.outcome === 'kept').length, 1);
});

test('reclaim keeps a worktree whose ticket has no merge record (negative control)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/unmerged');
  createLifetimeLock(wt);
  commitFile(wt, 'work.txt');
  closeoutDetached(repo, {
    run: 'run-reclaim-unmerged', branch: 'fix/unmerged', tip: '', worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  const result = reclaimDetached(repo, TASK);
  assert.equal(result.ok, true);
  assert.equal(result.released.length, 0);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].why, 'ticket_not_merged');
  assert.equal(fs.existsSync(wt), true);
});

test('reclaim keeps a merged-ticket worktree when a process holds its cwd (negative control)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/busy-reclaim');
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'work.txt');
  // Detached: the registered family must be DEAD so the cwd leg (not the group leg) is the reason.
  closeoutDetached(repo, {
    run: 'run-reclaim-busy', branch: 'fix/busy-reclaim', tip, worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  squashLandWithTrailer(repo, 'fix/busy-reclaim', TASK);
  // A child of the runner's family holds the cwd: the pid leg sees it from the detached reclaim.
  const holder = spawn('sleep', ['600'], { cwd: wt });
  try {
    const result = reclaimDetached(repo, TASK);
    assert.equal(result.released.length, 0);
    assert.equal(result.kept.length, 1);
    assert.equal(result.kept[0].why, 'live_pid');
    assert.equal(fs.existsSync(wt), true);
  } finally {
    holder.kill('SIGKILL');
  }
});

test('reclaim keeps a merged-ticket worktree when its tree is dirty (negative control)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/dirty-reclaim');
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'work.txt');
  closeoutDetached(repo, {
    run: 'run-reclaim-dirty', branch: 'fix/dirty-reclaim', tip, worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  squashLandWithTrailer(repo, 'fix/dirty-reclaim', TASK);
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'x\n');
  const result = reclaimDetached(repo, TASK);
  assert.equal(result.released.length, 0);
  assert.equal(result.kept.length, 1);
  // The dirty tree is content outside the release whitelist: status --ignored reads it as
  // unmerged_content (finding 2: the release condition is "status --ignored has no non-whitelist
  // line", which subsumes the old plain-dirty check).
  assert.equal(result.kept[0].why, 'unmerged_content');
  assert.equal(fs.existsSync(wt), true);
});

test('reclaim keeps a merged-ticket worktree when a same-PGID child outlives the rail parent (negative control, PM ruling g2 (a))', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/group-reclaim');
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'work.txt');
  closeout(repo, {
    run: 'run-reclaim-group', branch: 'fix/group-reclaim', tip, worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  squashLandWithTrailer(repo, 'fix/group-reclaim', TASK);
  // Simulate the rail: the record registers the run's process group. A bash group leader is spawned
  // in its own session (setsid), forks `sleep 600` as a same-group member, and exits BY ITSELF —
  // the registered parent is dead, the member lives (PM ruling g2 (a)). The record's registered ids
  // are rewritten to that group: the real closeout registration would be the test runner's own
  // family that every test shares, so the member could never be told apart from the runner. The
  // member's cwd stands OUTSIDE the worktree — the pid-cwd leg cannot see it, only the recorded-
  // group leg can. The pid files live OUTSIDE the worktree so the tree stays clean and `dirty`
  // cannot be the reason.
  const pidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-group-'));
  const pidFile = path.join(pidDir, 'child-pid');
  const { leaderPid, memberPid } = spawnDeadLeaderGroup(pidDir, pidFile);
  registerRunFamily(repo, 'run-reclaim-group', leaderPid, leaderPid);
  const member = groupIsDeadMemberAlive(leaderPid, memberPid); // fixture proof: dead leader, alive same-group member
  try {
    const result = reclaimDetached(repo, TASK);
    assert.equal(result.released.length, 0);
    assert.equal(result.kept.length, 1);
    assert.equal(result.kept[0].why, 'live_process_group');
    assert.equal(fs.existsSync(wt), true);
  } finally {
    spawnSync('bash', ['-c', `kill -9 ${memberPid} 2>/dev/null || true`], { stdio: 'ignore' });
  }
});

test('reclaim ignores prose mentions of the ticket id (trailer judgement)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/prose-only');
  createLifetimeLock(wt);
  commitFile(wt, 'work.txt');
  // Detached: the registered family must be DEAD so the verdict is the trailer judgement.
  closeoutDetached(repo, {
    run: 'run-reclaim-prose', branch: 'fix/prose-only', tip: '', worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  git(repo, ['checkout', '-q', 'develop']);
  fs.writeFileSync(path.join(repo, 'prose.txt'), `mentions ${TASK} in the body only\n`);
  git(repo, ['add', 'prose.txt']);
  git(repo, ['commit', '-q', '-m', 'a commit that mentions the ticket in prose, not as a trailer']);
  const result = reclaimDetached(repo, TASK);
  assert.equal(result.released.length, 0);
  assert.equal(result.kept[0].why, 'ticket_not_merged');
});

test('reclaim with an invalid ticket id refuses', () => {
  const repo = initRepo();
  const result = reclaim(repo, 'not-a-task-id');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'invalid fleet task id');
});

// unbound-squash-tip fix: the merge binding must not release a tip whose TREE differs from the
// landing commit's tree. The old judgement let a single-parent trailer already ON develop_sha
// patch-match its own patch-id, so mergeRecorded was true for EVERY candidate tip of that ticket
// and headOutsideVerdict short-circuited to 'none' — force-removing a clean idle worktree whose
// tip carried a later same-ticket commit that never landed.
test('reclaim keeps a merged-ticket worktree whose tip carries a later unlanded commit (unbound-squash-tip)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/later-commit');
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'work.txt');
  closeoutDetached(repo, {
    run: 'run-reclaim-later', branch: 'fix/later-commit', tip: '', worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  // The ticket lands as a squash re-land of the worktree branch's content...
  squashLandWithTrailer(repo, 'fix/later-commit', TASK);
  // ...and the worktree tip then carries a LATER commit on the same ticket that never landed.
  commitFile(wt, 'later.txt');
  const result = reclaimDetached(repo, TASK);
  assert.equal(result.released.length, 0);
  assert.equal(result.kept.length, 1);
  // The candidate tip's tree (work.txt + later.txt) differs from the trailer commit's tree
  // (work.txt): the patch binding does NOT bind this tip, so there is no merge record and the
  // short-circuit never fires — the worktree is kept, later.txt survives.
  assert.equal(result.kept[0].why, 'ticket_not_merged');
  assert.equal(fs.existsSync(wt), true);
  assert.equal(fs.existsSync(path.join(wt, 'later.txt')), true);
});

// lock-missing-created fix: an absent lifetime lock file is no registration evidence. The reclaim
// keeps the tree with 'lock_missing' and must NOT create the file — creating it would register
// the tree the judgement then removes (or leaves it re-apable by a later sweep).
test('reclaim keeps a worktree with no lock file and never creates one (lock-missing-created)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/no-lock');
  // Deliberately NO createLifetimeLock: the tree carries no registration.
  const tip = commitFile(wt, 'work.txt');
  closeoutDetached(repo, {
    run: 'run-reclaim-nolock', branch: 'fix/no-lock', tip: '', worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  squashLandWithTrailer(repo, 'fix/no-lock', TASK);
  const result = reclaimDetached(repo, TASK);
  assert.equal(result.released.length, 0);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0].why, 'lock_missing');
  assert.equal(fs.existsSync(wt), true);
  // The judgement must never have opened the lock file with O_CREAT: it stays absent.
  assert.equal(fs.existsSync(path.join(wt, '.autopilot-worktree.lock')), false);
});

// cwd-realpath-miss fix: /proc/<pid>/cwd is kernel symlink-resolved, so a recorded path that still
// contains a symlink component hides a live process standing in the canonical directory when the
// two sides are compared lexically. Both sides must be realpath'd before the prefix test.
test('reclaim keeps a worktree registered via a symlink path when a process stands inside (cwd-realpath-miss)', () => {
  const repo = initRepo();
  const wt = addWorktree(repo, 'fix/symlink-reclaim');
  createLifetimeLock(wt);
  const tip = commitFile(wt, 'work.txt');
  closeoutDetached(repo, {
    run: 'run-reclaim-symlink', branch: 'fix/symlink-reclaim', tip, worktree: wt,
    outcome: 'keep', 'integration-ref': 'develop', 'fleet-task': TASK,
  });
  squashLandWithTrailer(repo, 'fix/symlink-reclaim', TASK);
  // The residue record names the worktree through a SYMLINK path: a different string than the
  // canonical directory, so path.resolve alone never matches the kernel-resolved cwd.
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-link-'));
  const linkPath = path.join(linkDir, 'wt-link');
  fs.symlinkSync(wt, linkPath);
  const common = git(repo, ['rev-parse', '--git-common-dir']);
  const absCommon = path.isAbsolute(common) ? common : path.resolve(repo, common);
  const recFile = path.join(absCommon, 'autopilot', 'residue', 'run-reclaim-symlink.json');
  const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
  rec.worktree = linkPath;
  fs.writeFileSync(recFile, JSON.stringify(rec, null, 2));
  // A child of the runner's family holds the cwd of the CANONICAL worktree dir; the detached
  // reclaim sees it only if both sides of the comparison are realpath'd.
  const holder = spawn('sleep', ['600'], { cwd: wt });
  try {
    const result = reclaimDetached(repo, TASK);
    assert.equal(result.released.length, 0);
    assert.equal(result.kept.length, 1);
    assert.equal(result.kept[0].why, 'live_pid');
    assert.equal(fs.existsSync(wt), true);
  } finally {
    holder.kill('SIGKILL');
  }
});

test('reclaimTicket source never removes a worktree (noautorm1 reverse check)', () => {
  const src = fs.readFileSync(script, 'utf8');
  const fn = src.slice(src.indexOf('function reclaimTicket'), src.indexOf('function loadCloseoutRecords'));
  assert.ok(fn.length > 0, 'reclaimTicket source not found');
  assert.equal(fn.includes("'worktree', 'remove'"), false);
});
