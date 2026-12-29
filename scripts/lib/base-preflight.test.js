#!/usr/bin/env node
'use strict';
// Base-preflight + node_modules mount decision tests. Fixture git repos are
// built under os.tmpdir() with HOME/TMPDIR pointed there; every fixture and
// detached worktree is removed in t.after().
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SELF = path.join(__dirname, 'base-preflight.js');
const EXAM = path.join(__dirname, 'exam-sandbox.js');

function git(cwd, args, env = {}) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', ...env },
  });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function fixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, ['add', '-A']); git(dir, ['commit', '-qm', 'one']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git(dir, ['add', '-A']); git(dir, ['commit', '-qm', 'two']);
  return { dir, base };
}

function worktreeList(dir) {
  return git(dir, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length;
}

function runPreflight(dir, base, cmd) {
  const cmdFile = path.join(dir, 'cmds.txt');
  fs.writeFileSync(cmdFile, cmd);
  const r = spawnSync('node', [SELF, '--repo', dir, '--base', base, '--cmd-file', cmdFile, '--timeout', '30'], { encoding: 'utf8' });
  return { rc: r.status, out: JSON.parse(r.stdout) };
}

test('base green', (t) => {
  const { dir, base } = fixtureRepo(t);
  const before = worktreeList(dir);
  const { rc, out } = runPreflight(dir, base, 'node -e "process.exit(0)"\n');
  assert.strictEqual(rc, 0);
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.base, base);
  assert.strictEqual(out.commands[0].rc, 0);
  assert.strictEqual(worktreeList(dir), before);
});

test('base red', (t) => {
  const { dir, base } = fixtureRepo(t);
  const before = worktreeList(dir);
  const { rc, out } = runPreflight(dir, base, 'node -e "process.exit(3)"\n');
  assert.strictEqual(rc, 1);
  assert.strictEqual(out.status, 'base_red');
  assert.strictEqual(out.commands[0].rc, 3);
  assert.strictEqual(worktreeList(dir), before);
});

test('missing base is preflight_error', (t) => {
  const { dir } = fixtureRepo(t);
  const cmdFile = path.join(dir, 'cmds.txt');
  fs.writeFileSync(cmdFile, 'true\n');
  const r = spawnSync('node', [SELF, '--repo', dir, '--base', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '--cmd-file', cmdFile], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.strictEqual(JSON.parse(r.stdout).status, 'preflight_error');
});

test('missing cmd-file is preflight_error', (t) => {
  const { dir, base } = fixtureRepo(t);
  const r = spawnSync('node', [SELF, '--repo', dir, '--base', base, '--cmd-file', path.join(dir, 'nope.txt')], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.strictEqual(JSON.parse(r.stdout).status, 'preflight_error');
});

function nodeModulesArgs(dir, base, dest) {
  const r = spawnSync('node', [EXAM, 'node-modules-args', '--repo', dir, '--base', base, '--dest', dest], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.split('\0').filter(Boolean);
}

test('node_modules: same lockfile hash mounts read-only', (t) => {
  const { dir, base } = fixtureRepo(t);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  const dest = path.join(dir, 'wt', 'node_modules');
  assert.deepStrictEqual(nodeModulesArgs(dir, base, dest), ['--ro-bind', path.join(dir, 'node_modules'), dest]);
});

test('node_modules: differing lockfile hash mounts nothing', (t) => {
  const { dir, base } = fixtureRepo(t);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
  assert.deepStrictEqual(nodeModulesArgs(dir, base, path.join(dir, 'wt', 'node_modules')), []);
});

test('node_modules: lockfile missing on one side mounts nothing', (t) => {
  const { dir, base } = fixtureRepo(t);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.rmSync(path.join(dir, 'package-lock.json'));
  assert.deepStrictEqual(nodeModulesArgs(dir, base, path.join(dir, 'wt', 'node_modules')), []);
});

test('node_modules: existing dest mounts nothing', (t) => {
  const { dir, base } = fixtureRepo(t);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  const dest = path.join(dir, 'wt', 'node_modules');
  fs.mkdirSync(dest, { recursive: true });
  assert.deepStrictEqual(nodeModulesArgs(dir, base, dest), []);
});

function makeNodeModules(dir) {
  const pkg = path.join(dir, 'node_modules', 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"pkg","main":"index.js"}\n');
  fs.writeFileSync(path.join(pkg, 'index.js'), 'module.exports = 42;\n');
}

test('preflight mounts node_modules when lockfile matches base', (t) => {
  const { dir, base } = fixtureRepo(t);
  makeNodeModules(dir);
  const { rc, out } = runPreflight(dir, base, "node -e \"require('./node_modules/pkg')\"\n");
  assert.strictEqual(rc, 0, JSON.stringify(out));
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.node_modules_mounted, true);
});

test('preflight mounts node_modules with relative --repo .', (t) => {
  const { dir, base } = fixtureRepo(t);
  makeNodeModules(dir);
  const cmdFile = path.join(dir, 'cmds.txt');
  fs.writeFileSync(cmdFile, "node -e \"require('./node_modules/pkg')\"\n");
  const r = spawnSync('node', [SELF, '--repo', '.', '--base', base, '--cmd-file', cmdFile, '--timeout', '30'], { cwd: dir, encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(r.status, 0, JSON.stringify(out));
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.node_modules_mounted, true);
});

test('preflight does not mount node_modules when lockfile differs', (t) => {
  const { dir, base } = fixtureRepo(t);
  makeNodeModules(dir);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n');
  const { rc, out } = runPreflight(dir, base, 'test ! -e node_modules\n');
  assert.strictEqual(rc, 0, JSON.stringify(out));
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.node_modules_mounted, false);
});

test('cmd-file: multi-line loop is one command', (t) => {
  const { dir, base } = fixtureRepo(t);
  const { rc, out } = runPreflight(dir, base, 'for i in 1 2; do\n  test "$i" = "$i"\ndone\n');
  assert.strictEqual(rc, 0, JSON.stringify(out));
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.commands.length, 1);
  assert.strictEqual(out.commands[0].rc, 0);
});

test('cmd-file: && joined across lines is one command', (t) => {
  const { dir, base } = fixtureRepo(t);
  const { rc, out } = runPreflight(dir, base, 'test 1 = 1 &&\ntest 2 = 2\n');
  assert.strictEqual(rc, 0, JSON.stringify(out));
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.commands.length, 1);
  assert.strictEqual(out.commands[0].rc, 0);
});

test('cmd-file: blank-line-separated single lines stay separate', (t) => {
  const { dir, base } = fixtureRepo(t);
  const { rc, out } = runPreflight(dir, base, 'true\n\ntrue\n');
  assert.strictEqual(rc, 0, JSON.stringify(out));
  assert.strictEqual(out.status, 'base_green');
  assert.strictEqual(out.commands.length, 2);
  assert.strictEqual(out.commands[0].rc, 0);
  assert.strictEqual(out.commands[1].rc, 0);
});
