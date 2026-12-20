/**
 * outcome_mismatch: cross-read run terminal status against whether a commit exists.
 * Fixtures: ended_no_commit, commit_marked_failed, commit_unverified, and a normal run.
 * Negative control: a failed run with no commit must stay unclassified; dropping the
 * commit check would mark it commit_marked_failed and this file would go red.
 * Run: node --test scripts/dispatch-status-outcome-mismatch.test.js
 */
'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cleanGitEnv } = require('../src/status/git-env');

const SCRIPT = path.join(__dirname, 'dispatch-status.js');
const ROOT = path.join(__dirname, '..');

function scratchDir() {
  const base = path.join(ROOT, '.scratch');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'outcome-mismatch-'));
}

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: cleanGitEnv({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }),
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'develop']);
  git(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base']);
  return git(dir, ['rev-parse', 'HEAD']);
}

function writeManifest(runsDir, id, fields) {
  const body = {
    schema: 1,
    run_id: id,
    role: 'implementer',
    runner: 'kimi',
    model: 'm',
    started_at: '2026-12-20T00:00:00Z',
    ended_at: '2026-12-20T00:10:00Z',
    worktree: null,
    lock_path: null,
    log_path: null,
    pid: null,
    scope_unit: null,
    ledger: null,
    stage: null,
    commit: null,
    ...fields,
  };
  fs.writeFileSync(path.join(runsDir, `${id}.manifest.json`), `${JSON.stringify(body)}\n`);
}

function runStatus(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: cleanGitEnv({ ...process.env, ...env }) });
}

test('classifies ended_no_commit, commit_marked_failed, and a normal run', () => {
  const tmp = scratchDir();
  try {
    const repo = path.join(tmp, 'repo');
    const sha = initRepo(repo);
    const runs = path.join(tmp, 'runs');
    fs.mkdirSync(runs);

    writeManifest(runs, 'ended-ok', {
      final_status: 'done',
      commit: null,
      worktree: repo,
    });
    writeManifest(runs, 'failed-with-commit', {
      final_status: 'failed',
      commit: sha,
      worktree: repo,
    });
    writeManifest(runs, 'normal-committed', {
      final_status: 'committed',
      commit: sha,
      worktree: repo,
    });
    writeManifest(runs, 'failed-no-commit', {
      final_status: 'failed',
      commit: null,
      worktree: repo,
    });
    writeManifest(runs, 'failed-unverified', {
      final_status: 'failed',
      commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      worktree: repo,
    });

    const env = { AUTOPILOT_DISPATCH_RUNS_DIR: runs };

    const ended = runStatus(['--run', 'ended-ok', '--dir', runs], env);
    assert.equal(ended.status, 0, ended.stderr);
    assert.equal(JSON.parse(ended.stdout).outcome_mismatch, 'ended_no_commit');

    const failedCommit = runStatus(['--run', 'failed-with-commit', '--dir', runs], env);
    assert.equal(failedCommit.status, 0, failedCommit.stderr);
    assert.equal(JSON.parse(failedCommit.stdout).outcome_mismatch, 'commit_marked_failed');

    const normal = runStatus(['--run', 'normal-committed', '--dir', runs], env);
    assert.equal(normal.status, 0, normal.stderr);
    assert.equal(JSON.parse(normal.stdout).outcome_mismatch, null);

    // Negative control: commit determination is required. A failed run with no commit
    // is not commit_marked_failed. Removing the commit check would make this red.
    const failedNone = runStatus(['--run', 'failed-no-commit', '--dir', runs], env);
    assert.equal(failedNone.status, 0, failedNone.stderr);
    assert.equal(JSON.parse(failedNone.stdout).outcome_mismatch, null);

    const unverified = runStatus(['--run', 'failed-unverified', '--dir', runs], env);
    assert.equal(unverified.status, 0, unverified.stderr);
    assert.equal(JSON.parse(unverified.stdout).outcome_mismatch, 'commit_unverified');

    const listed = runStatus(['--mismatches', '--dir', runs, '--json'], env);
    assert.equal(listed.status, 0, listed.stderr);
    const rows = JSON.parse(listed.stdout);
    assert.ok(Array.isArray(rows));
    const byId = Object.fromEntries(rows.map((r) => [r.run_id, r.outcome_mismatch]));
    assert.equal(byId['ended-ok'], 'ended_no_commit');
    assert.equal(byId['failed-with-commit'], 'commit_marked_failed');
    assert.equal(byId['failed-unverified'], 'commit_unverified');
    assert.equal(byId['normal-committed'], undefined);
    assert.equal(byId['failed-no-commit'], undefined);
    assert.equal(rows.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reads commit from result JSON when the manifest commit is missing', () => {
  const tmp = scratchDir();
  try {
    const repo = path.join(tmp, 'repo');
    const sha = initRepo(repo);
    const runs = path.join(tmp, 'runs');
    fs.mkdirSync(runs);
    const ledger = path.join(tmp, 'ledger');
    fs.mkdirSync(`${ledger}.results`, { recursive: true });
    fs.writeFileSync(
      path.join(`${ledger}.results`, 'from-result.implement.result.json'),
      `${JSON.stringify({ status: 'failed', commit: sha })}\n`,
    );
    writeManifest(runs, 'from-result', {
      final_status: 'timeout',
      commit: null,
      worktree: repo,
      ledger,
      stage: 'implement',
    });
    const out = runStatus(['--run', 'from-result', '--dir', runs], { AUTOPILOT_DISPATCH_RUNS_DIR: runs });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).outcome_mismatch, 'commit_marked_failed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inherited GIT_DIR cannot override the manifest worktree lookup', () => {
  const tmp = scratchDir();
  try {
    const fixture = path.join(tmp, 'fixture');
    const decoy = path.join(tmp, 'decoy');
    const fixtureSha = initRepo(fixture);
    initRepo(decoy);
    git(decoy, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'decoy-only']);
    const decoySha = git(decoy, ['rev-parse', 'HEAD']);
    assert.notEqual(fixtureSha, decoySha);
    const runs = path.join(tmp, 'runs');
    fs.mkdirSync(runs);
    writeManifest(runs, 'failed-fixture-sha', {
      final_status: 'failed',
      commit: fixtureSha,
      worktree: fixture,
    });
    writeManifest(runs, 'failed-decoy-sha', {
      final_status: 'failed',
      commit: decoySha,
      worktree: fixture,
    });
    // Pass GIT_DIR through to dispatch-status so this asserts the production scrub,
    // not the test helper. Negative control: without cleanGitEnv, fixtureSha is
    // commit_unverified and decoySha is commit_marked_failed.
    const poisoned = {
      AUTOPILOT_DISPATCH_RUNS_DIR: runs,
      GIT_DIR: path.join(decoy, '.git'),
      GIT_WORK_TREE: decoy,
    };
    const fixtureHit = spawnSync(process.execPath, [SCRIPT, '--run', 'failed-fixture-sha', '--dir', runs], {
      encoding: 'utf8',
      env: { ...process.env, ...poisoned },
    });
    assert.equal(fixtureHit.status, 0, fixtureHit.stderr);
    assert.equal(JSON.parse(fixtureHit.stdout).outcome_mismatch, 'commit_marked_failed');

    const decoyHit = spawnSync(process.execPath, [SCRIPT, '--run', 'failed-decoy-sha', '--dir', runs], {
      encoding: 'utf8',
      env: { ...process.env, ...poisoned },
    });
    assert.equal(decoyHit.status, 0, decoyHit.stderr);
    assert.equal(JSON.parse(decoyHit.stdout).outcome_mismatch, 'commit_unverified');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a blob or tree hash is commit_unverified, not commit_marked_failed', () => {
  const tmp = scratchDir();
  try {
    const repo = path.join(tmp, 'repo');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'blob.txt'), 'hello\n');
    git(repo, ['add', 'blob.txt']);
    const blob = git(repo, ['hash-object', 'blob.txt']);
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
    const runs = path.join(tmp, 'runs');
    fs.mkdirSync(runs);
    writeManifest(runs, 'failed-blob', {
      final_status: 'failed',
      commit: blob,
      worktree: repo,
    });
    writeManifest(runs, 'failed-tree', {
      final_status: 'failed',
      commit: tree,
      worktree: repo,
    });
    // Negative control: cat-file -e <blob|tree> succeeds, so dropping ^{commit}
    // would mark these commit_marked_failed and this test would go red.
    const blobOut = runStatus(['--run', 'failed-blob', '--dir', runs], { AUTOPILOT_DISPATCH_RUNS_DIR: runs });
    assert.equal(blobOut.status, 0, blobOut.stderr);
    assert.equal(JSON.parse(blobOut.stdout).outcome_mismatch, 'commit_unverified');
    const treeOut = runStatus(['--run', 'failed-tree', '--dir', runs], { AUTOPILOT_DISPATCH_RUNS_DIR: runs });
    assert.equal(treeOut.status, 0, treeOut.stderr);
    assert.equal(JSON.parse(treeOut.stdout).outcome_mismatch, 'commit_unverified');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
