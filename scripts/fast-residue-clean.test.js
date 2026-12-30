'use strict';
// scripts/fast-residue-clean.test.js — real-git fixtures in a writable temp dir.
// Run: node --test scripts/fast-residue-clean.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'fast-residue-clean.js');

function tmpRoot() {
  const scratch = path.join(__dirname, '..', '.scratch');
  try {
    fs.mkdirSync(scratch, { recursive: true });
    const probe = fs.mkdtempSync(path.join(scratch, 'frc-probe-'));
    fs.rmSync(probe, { recursive: true, force: true });
    return scratch;
  } catch { /* fall through */ }
  return os.tmpdir();
}

function git(args, cwd) {
  const r = spawnSync('git', [
    '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`);
  return r.stdout.trim();
}

function makeBase(t) {
  const base = fs.mkdtempSync(path.join(tmpRoot(), 'fast-residue-clean-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const remoteDir = path.join(base, 'remotes');
  const scanRoot = path.join(base, 'scan');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(scanRoot, { recursive: true });
  const remote = path.join(remoteDir, 'origin.git');
  git(['init', '--bare', '-b', 'main', remote], base);
  const seed = path.join(base, 'seed');
  git(['clone', remote, seed], base);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'hello\n');
  git(['add', '.'], seed);
  git(['commit', '-m', 'initial'], seed);
  git(['push', 'origin', 'main'], seed);
  return { base, remoteDir, scanRoot, remote, seed };
}

function clone(base, name) {
  const dest = path.join(base.scanRoot, name);
  git(['clone', base.remote, dest], base.base);
  return dest;
}

function runClean(base, extra = [], envExtra = {}) {
  const r = spawnSync(process.execPath, [
    SCRIPT, '--root', base.scanRoot, '--remote-dir', base.remoteDir, '--min-idle-min', '0', ...extra,
  ], { encoding: 'utf8', timeout: 120000, env: { ...process.env, ...envExtra } });
  if (process.env.FRC_DEBUG && r.stderr) process.stderr.write(r.stderr);
  assert.equal(r.status, 0, `fast-residue-clean failed: ${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  return { summary: JSON.parse(lines[lines.length - 1]), raw: r.stdout };
}

function runCleanDelete(base, extra = [], envExtra = {}) {
  const audit = path.join(base.base, 'audit.jsonl');
  const listOut = path.join(base.base, 'list.jsonl');
  const { summary, raw } = runClean(base, ['--delete', '--audit', audit, '--list-out', listOut, ...extra], envExtra);
  const list = fs.existsSync(listOut) ? fs.readFileSync(listOut, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { summary, raw, audit, list };
}

function commitFile(dir, name, content, msg) {
  fs.writeFileSync(path.join(dir, name), content);
  git(['add', name], dir);
  git(['commit', '-m', msg], dir);
}

// --- positive cases ---

test('clean pushed clone is deleted with --delete', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const { summary, list } = runCleanDelete(base);
  assert.equal(summary.deleted, 1);
  assert.equal(summary.eligible, 1);
  assert.equal(fs.existsSync(c), false);
  assert.equal(list[0].verdict, 'delete');
  assert.ok(summary.freedBytes > 0);
});

test('clean pushed worktree is deleted with --delete', (t) => {
  const base = makeBase(t);
  const main = clone(base, 'main1');
  git(['checkout', '-b', 'feature'], main);
  commitFile(main, 'f.txt', 'feat\n', 'feature commit');
  git(['push', 'origin', 'feature'], main);
  git(['checkout', 'main'], main);
  const wt = path.join(base.scanRoot, 'wt1');
  git(['worktree', 'add', wt, 'feature'], main);
  const { summary } = runCleanDelete(base);
  assert.equal(fs.existsSync(wt), false, 'worktree should be removed');
  assert.equal(fs.existsSync(main), true, 'main clone with worktrees entry is kept');
  assert.ok(summary.deleted >= 1);
});

test('default mode deletes nothing', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const { summary } = runClean(base);
  assert.equal(summary.deleted, 0);
  assert.equal(summary.eligible, 1);
  assert.equal(fs.existsSync(c), true);
});

// --- keep cases (all run with --delete and must survive) ---

function keepTest(name, setup, extraArgs = []) {
  test(name, (t) => {
    const base = makeBase(t);
    const c = setup(base);
    const { summary, list } = runCleanDelete(base, extraArgs);
    assert.equal(fs.existsSync(c), true, `${name}: directory must survive`);
    const entry = list.find((e) => e.path === c);
    assert.ok(entry, `${name}: list-out entry for ${c}`);
    assert.equal(entry.verdict, 'keep', `${name}: verdict keep, got ${JSON.stringify(entry)}`);
    assert.equal(summary.deleted, 0, `${name}: nothing should be deleted`);
    return entry;
  });
}

keepTest('modified file is kept', (base) => {
  const c = clone(base, 'clone1');
  fs.writeFileSync(path.join(c, 'a.txt'), 'dirty\n');
  return c;
});

keepTest('untracked file is kept', (base) => {
  const c = clone(base, 'clone1');
  fs.writeFileSync(path.join(c, 'untracked.txt'), 'new\n');
  return c;
});

keepTest('ignored credential-named file is kept', (base) => {
  const c = clone(base, 'clone1');
  fs.writeFileSync(path.join(c, '.gitignore'), '*.pem\n');
  git(['add', '.gitignore'], c);
  git(['commit', '-m', 'ignore pem'], c);
  fs.writeFileSync(path.join(c, 'secret.pem'), 'fake\n');
  return c;
});

keepTest('credential-named file inside node_modules is kept', (base) => {
  const c = clone(base, 'clone1');
  fs.writeFileSync(path.join(c, '.gitignore'), 'node_modules/\n');
  git(['add', '.gitignore'], c);
  git(['commit', '-m', 'ignore node_modules'], c);
  fs.mkdirSync(path.join(c, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(c, 'node_modules', 'pkg', 'id_rsa'), 'fake\n');
  return c;
});

keepTest('unpushed commit is kept', (base) => {
  const c = clone(base, 'clone1');
  commitFile(c, 'b.txt', 'local only\n', 'unpushed');
  return c;
});

keepTest('unpushed branch is kept', (base) => {
  const c = clone(base, 'clone1');
  git(['checkout', '-b', 'local-branch'], c);
  commitFile(c, 'b.txt', 'local only\n', 'unpushed branch commit');
  return c;
});

keepTest('stash is kept', (base) => {
  const c = clone(base, 'clone1');
  fs.writeFileSync(path.join(c, 'a.txt'), 'stashed\n');
  git(['stash', 'push', '-m', 'keep me'], c);
  return c;
});

keepTest('clone borrowed via alternates is kept', (base) => {
  const c = clone(base, 'victim');
  const borrower = clone(base, 'borrower');
  fs.writeFileSync(path.join(borrower, 'local.txt'), 'keep borrower around\n');
  fs.writeFileSync(path.join(borrower, '.git', 'objects', 'info', 'alternates'), path.join(c, '.git', 'objects') + '\n');
  return c;
});

test('process with cwd inside is kept', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const sleeper = spawn('sleep', ['30'], { cwd: c, stdio: 'ignore' });
  try {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      try { if (fs.readlinkSync(`/proc/${sleeper.pid}/cwd`) === c) break; } catch { /* not yet */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    const { list } = runCleanDelete(base);
    const entry = list.find((e) => e.path === c);
    assert.equal(entry.verdict, 'keep');
    assert.equal(entry.reason, 'in-use');
    assert.equal(fs.existsSync(c), true);
  } finally { sleeper.kill('SIGKILL'); }
});

keepTest('nested repo is kept', (base) => {
  const c = clone(base, 'outer');
  const nested = path.join(c, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  git(['init', '-b', 'main', nested], nested);
  return c;
});

keepTest('unreadable remote is kept as unknown', (base) => {
  const c = clone(base, 'clone1');
  git(['remote', 'set-url', 'origin', path.join(base.remoteDir, 'missing.git')], c);
  return c;
});

keepTest('no origin is kept', (base) => {
  const c = clone(base, 'clone1');
  git(['remote', 'remove', 'origin'], c);
  return c;
});

keepTest('denylisted name is kept', (base) => {
  return clone(base, 'alfred-repo');
});

keepTest('idle-insufficient is kept', (base) => {
  const c = clone(base, 'clone1');
  return c;
}, ['--min-idle-min', '120']);

test('worktree HEAD unpushed is kept', (t) => {
  const base = makeBase(t);
  const main = clone(base, 'main1');
  const wt = path.join(base.scanRoot, 'wt1');
  git(['worktree', 'add', '-b', 'wt-branch', wt], main);
  commitFile(wt, 'w.txt', 'unpushed\n', 'worktree unpushed');
  const { list } = runCleanDelete(base);
  const entry = list.find((e) => e.path === wt);
  assert.ok(entry, 'worktree entry present');
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'unpushed');
  assert.equal(fs.existsSync(wt), true);
});

test('unpushed annotated tag on a pushed commit is kept', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  git(['tag', '-a', '-m', 'local note', 'v-local'], c);
  const { list } = runCleanDelete(base);
  assert.equal(list.find((e) => e.path === c).reason, 'unpushed');
  assert.equal(fs.existsSync(c), true);
});

test('--only limits deletion to the listed paths', (t) => {
  const base = makeBase(t);
  const a = clone(base, 'listed');
  const b = clone(base, 'unlisted');
  const only = path.join(base.base, 'only.txt');
  fs.writeFileSync(only, a + '\n');
  const { summary } = runCleanDelete(base, ['--only', only]);
  assert.equal(summary.deleted, 1);
  assert.equal(fs.existsSync(a), false);
  assert.equal(fs.existsSync(b), true);
});

// --- review FIX-THEN-SHIP regressions (codex terra review-1798618993-1139535-3cf9) ---

test('audit append failure before delete keeps the clone (audit to /dev/full)', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const audit = path.join(base.base, 'audit.jsonl');
  fs.symlinkSync('/dev/full', audit); // open('a') succeeds, append fails with ENOSPC
  const { summary } = runCleanDelete(base);
  assert.equal(fs.existsSync(c), true, 'clone must survive when its audit record cannot be written');
  assert.equal(summary.deleted, 0);
});

test('borrower inside node_modules keeps the victim (skipped-dir borrow scan)', (t) => {
  const base = makeBase(t);
  const victim = clone(base, 'victim');
  const borrower = path.join(base.scanRoot, 'node_modules', 'pkgrepo');
  fs.mkdirSync(path.dirname(borrower), { recursive: true });
  git(['clone', base.remote, borrower], base.base);
  fs.writeFileSync(path.join(borrower, '.git', 'objects', 'info', 'alternates'), path.join(victim, '.git', 'objects') + '\n');
  const { summary, list } = runCleanDelete(base);
  assert.equal(fs.existsSync(victim), true, 'victim borrowed by a node_modules repo must survive');
  assert.equal(list.find((e) => e.path === victim).reason, 'borrowed');
  assert.equal(summary.deleted, 0);
});

test('remote-tracking tip missing from live remote keeps the clone', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1'); // HEAD = initial commit
  git(['config', 'core.logAllRefUpdates', 'false'], c);
  commitFile(base.seed, 'b.txt', 'second\n', 'second commit');
  git(['push', 'origin', 'main'], base.seed);
  git(['fetch', 'origin'], c); // origin/main now at second commit, HEAD stays initial
  fs.rmSync(path.join(c, '.git', 'logs'), { recursive: true, force: true }); // isolate from reflog catch
  git(['reset', '--hard', 'HEAD~1'], base.seed);
  git(['push', '--force', 'origin', 'main'], base.seed); // live remote no longer has second commit
  const { list } = runCleanDelete(base);
  assert.equal(fs.existsSync(c), true, 'clone with a remote-tracking tip absent from the live remote must survive');
  assert.equal(list.find((e) => e.path === c).reason, 'unpushed');
});

test('systemd unit symlink pointing at a file referencing the path keeps the clone', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const home = path.join(base.base, 'fake-home');
  const sysDir = path.join(home, '.config', 'systemd', 'user');
  fs.mkdirSync(sysDir, { recursive: true });
  const target = path.join(base.base, 'real-unit.service');
  fs.writeFileSync(target, `[Service]\nExecStart=/bin/true ${c}\n`);
  fs.symlinkSync(target, path.join(sysDir, 'victim.service'));
  const { list } = runCleanDelete(base, [], { HOME: home });
  assert.equal(fs.existsSync(c), true, 'clone referenced via a systemd unit symlink target must survive');
  assert.equal(list.find((e) => e.path === c).reason, 'in-use');
});

test('systemd unit symlink with unreadable target keeps the clone as unknown', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const home = path.join(base.base, 'fake-home');
  const sysDir = path.join(home, '.config', 'systemd', 'user');
  fs.mkdirSync(sysDir, { recursive: true });
  fs.symlinkSync(path.join(base.base, 'gone.service'), path.join(sysDir, 'broken.service'));
  const { list } = runCleanDelete(base, [], { HOME: home });
  assert.equal(fs.existsSync(c), true);
  assert.equal(list.find((e) => e.path === c).reason, 'unknown:systemd');
});

test('remote state changed after first pass is re-checked live before delete', (t) => {
  const base = makeBase(t);
  commitFile(base.seed, 'b.txt', 'second\n', 'second commit');
  git(['push', 'origin', 'main'], base.seed);
  const c = clone(base, 'clone1'); // HEAD = second commit, on the live remote
  // Watcher: as soon as list-out appears (first pass done), move the live
  // remote back so the clone's HEAD is no longer on the remote.
  const watcher = spawn(process.execPath, ['-e', `
    const fs = require('fs'); const { spawnSync } = require('child_process');
    const listOut = process.argv[1]; const seed = process.argv[2]; const remote = process.argv[3];
    const git = (args, cwd) => spawnSync('git', ['-c','user.email=test@example.invalid','-c','user.name=Test', ...args], { cwd, encoding: 'utf8' });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (fs.existsSync(listOut)) {
        const initial = git(['rev-parse', 'HEAD~1'], seed).stdout.trim();
        git(['--git-dir', remote, 'update-ref', 'refs/heads/main', initial], seed);
        process.exit(0);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
    process.exit(1);
  `, path.join(base.base, 'list.jsonl'), base.seed, base.remote], { stdio: 'ignore' });
  try {
    const { list } = runCleanDelete(base);
    const entry = list.find((e) => e.path === c);
    // First-pass list may still say delete; the pre-delete re-check must keep it.
    assert.equal(fs.existsSync(c), true, 'clone must survive when the live remote moved after the first pass');
    assert.ok(entry, 'list entry present');
  } finally { watcher.kill('SIGKILL'); }
});

test('broken alternates elsewhere do not block the run', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const other = clone(base, 'broken-borrower');
  fs.writeFileSync(path.join(other, 'keep.txt'), 'x\n');
  fs.writeFileSync(path.join(other, '.git', 'objects', 'info', 'alternates'), path.join(base.base, 'gone', 'objects') + '\n');
  runCleanDelete(base);
  assert.equal(fs.existsSync(c), false);
});
