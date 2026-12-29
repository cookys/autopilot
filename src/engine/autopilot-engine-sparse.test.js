'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const { _defaultGitWorktreeAdd } = require('./autopilot-engine');

function git(cwd, args) {
  const r = childProcess.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout || '';
}

function makeRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sparse-test-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  for (const dir of ['keep', 'big1', 'big2']) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
    fs.writeFileSync(path.join(repo, dir, 'file.txt'), `${dir}\n`);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });
  return { repo, head };
}

function writeConfig(repo, content) {
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'dispatch-config.md'), content);
}

function addWorktree(t, repo, head) {
  const result = _defaultGitWorktreeAdd({ commit: head, cwd: repo });
  assert.strictEqual(result.error, null, JSON.stringify(result));
  assert.strictEqual(result.status, 0, JSON.stringify(result));
  assert.ok(result.worktree, 'worktree expected');
  t.after(() => {
    if (result.worktree) {
      childProcess.spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', result.worktree], {
        encoding: 'utf8',
      });
      if (result.parent) fs.rmSync(result.parent, { recursive: true, force: true });
    }
  });
  return result;
}

test('sparse_exclude_dirs applies sparse-checkout excluding listed dirs', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: ["big1", "big2"]\n');
  const result = addWorktree(t, repo, head);
  const list = git(result.worktree, ['sparse-checkout', 'list']);
  assert.ok(list.includes('/*'), list);
  assert.ok(list.includes('!/big1/'), list);
  assert.ok(list.includes('!/big2/'), list);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), false);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big2', 'file.txt')), false);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'keep', 'file.txt')), true);
});

test('no dispatch-config.md leaves full checkout', (t) => {
  const { repo, head } = makeRepo(t);
  const result = addWorktree(t, repo, head);
  const active = childProcess.spawnSync('git', ['sparse-checkout', 'is-active'], {
    cwd: result.worktree,
    encoding: 'utf8',
  });
  assert.notStrictEqual(active.status, 0);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), true);
});

test('invalid sparse_exclude_dirs JSON warns and leaves full checkout', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: [not-json\n');
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let result;
  try {
    result = addWorktree(t, repo, head);
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.some((line) => line.includes('warning') && line.includes('sparse_exclude_dirs')), errors.join('\n'));
  const active = childProcess.spawnSync('git', ['sparse-checkout', 'is-active'], {
    cwd: result.worktree,
    encoding: 'utf8',
  });
  assert.notStrictEqual(active.status, 0);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), true);
});

test('sparse-checkout set failure falls back to disable via monkey-patched spawnSync', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: ["big1"]\n');
  const originalSpawnSync = childProcess.spawnSync;
  const calls = [];
  childProcess.spawnSync = (cmd, args, opts) => {
    if (cmd === 'git' && args[0] === 'sparse-checkout' && args[1] === 'set') {
      calls.push(['set', ...args]);
      return { status: 1, error: null, signal: null, stdout: '', stderr: 'injected failure' };
    }
    if (cmd === 'git' && args[0] === 'sparse-checkout' && args[1] === 'disable') {
      calls.push(['disable', ...args]);
    }
    return originalSpawnSync(cmd, args, opts);
  };
  let result;
  try {
    result = addWorktree(t, repo, head);
  } finally {
    childProcess.spawnSync = originalSpawnSync;
  }
  assert.deepStrictEqual(calls.map((c) => c[0]), ['set', 'disable']);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(fs.existsSync(result.worktree), true);
});

test('glob characters in excluded dir are matched literally', (t) => {
  const { repo } = makeRepo(t);
  fs.mkdirSync(path.join(repo, 'big[1]'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'big[1]', 'file.txt'), 'big[1]\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'add bracket dir']);
  const head = git(repo, ['rev-parse', 'HEAD']).trim();
  writeConfig(repo, 'sparse_exclude_dirs: ["big[1]"]\n');
  const result = addWorktree(t, repo, head);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big[1]', 'file.txt')), false);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), true);
});

test('leading-slash excluded dir warns and leaves full checkout', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: ["/big1"]\n');
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let result;
  try {
    result = addWorktree(t, repo, head);
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.some((line) => line.includes('warning') && line.includes('sparse_exclude_dirs')), errors.join('\n'));
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), true);
});

test('NUL in excluded dir warns and leaves full checkout', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: ["big1\\u0000x"]\n');
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let result;
  try {
    result = addWorktree(t, repo, head);
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.some((line) => line.includes('warning') && line.includes('sparse_exclude_dirs')), errors.join('\n'));
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), true);
});

test('newline in excluded dir warns and leaves full checkout', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: ["big1\\u000ax"]\n');
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let result;
  try {
    result = addWorktree(t, repo, head);
  } finally {
    console.error = originalError;
  }
  assert.ok(errors.some((line) => line.includes('warning') && line.includes('sparse_exclude_dirs')), errors.join('\n'));
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), true);
});

test('config is resolved from repo root when cwd is a subdirectory', (t) => {
  const { repo, head } = makeRepo(t);
  writeConfig(repo, 'sparse_exclude_dirs: ["big1"]\n');
  const sub = path.join(repo, 'keep');
  const result = _defaultGitWorktreeAdd({ commit: head, cwd: sub });
  assert.strictEqual(result.error, null, JSON.stringify(result));
  t.after(() => {
    childProcess.spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', result.worktree], { encoding: 'utf8' });
    if (result.parent) fs.rmSync(result.parent, { recursive: true, force: true });
  });
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'big1', 'file.txt')), false);
  assert.strictEqual(fs.existsSync(path.join(result.worktree, 'keep', 'file.txt')), true);
});
