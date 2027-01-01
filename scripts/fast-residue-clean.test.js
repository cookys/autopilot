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
// Unit-level seams of the script (see the require.main guard at its bottom).
const { acquireLock, checkInUse, isProcVisibilityOk, procVisibilityRestricted, fastBytes, procEntry, procCache, clearLiveCaches } = require(SCRIPT);

function tmpRoot() {
  const scratch = path.join(__dirname, '..', '.scratch');
  // A checkout that itself sits in a protected directory (a dispatch lane) would make
  // every fixture protected; such a run uses the system temp directory instead.
  if (!/\/tmp\/(ap-lane|lanewt)\//.test(scratch)) try {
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

// Hermetic default for runClean/runCleanDelete: an empty fake /proc (zero pid
// entries), so the in-use check never scans the host /proc. On a shared host,
// other-user processes have unreadable fd/maps and fix2's fail-closed turn
// keeps every candidate (deletion tests go red); tests that need visible
// processes pass their own FRC_PROC_ROOT via envExtra (makeProcFixture).
function emptyProcRoot(t) {
  const dir = fs.mkdtempSync(path.join(tmpRoot(), 'frc-empty-proc-'));
  if (t) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  else process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function runClean(base, extra = [], envExtra = {}, t = null) {
  const env = { ...process.env, ...envExtra };
  if (env.FRC_PROC_ROOT === undefined) env.FRC_PROC_ROOT = emptyProcRoot(t);
  if (env.FRC_PROC_UIDS === undefined) env.FRC_PROC_UIDS = '{}';
  const r = spawnSync(process.execPath, [
    SCRIPT, '--root', base.scanRoot, '--remote-dir', base.remoteDir, '--min-idle-min', '0', ...extra,
  ], { encoding: 'utf8', timeout: 120000, env });
  if (process.env.FRC_DEBUG && r.stderr) process.stderr.write(r.stderr);
  assert.equal(r.status, 0, `fast-residue-clean failed: ${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  return { summary: JSON.parse(lines[lines.length - 1]), raw: r.stdout };
}

function runCleanDelete(base, extra = [], envExtra = {}, t = null) {
  const audit = path.join(base.base, 'audit.jsonl');
  const listOut = path.join(base.base, 'list.jsonl');
  const { summary, raw } = runClean(base, ['--delete', '--audit', audit, '--list-out', listOut, ...extra], envExtra, t);
  const list = fs.existsSync(listOut) ? fs.readFileSync(listOut, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { summary, raw, audit, list };
}

function commitFile(dir, name, content, msg) {
  fs.writeFileSync(path.join(dir, name), content);
  git(['add', name], dir);
  git(['commit', '-m', msg], dir);
}

// --- proc fixture (test seam FRC_PROC_ROOT / FRC_PROC_UIDS) ---
// Builds a fake /proc tree so the in-use check never touches the real host.
// Each pid dir has the minimal files checkInUse reads.
function makeProcFixture(t, { uids = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot(), 'frc-proc-'));
  const restored = [];
  t.after(() => {
    for (const d of restored) { try { fs.chmodSync(d, 0o755); } catch { /* ignore */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Create one fake pid entry.
  const pid = (n, {
    name = 'proc', state = 'S', ppid = 0,
    cmdline = '',                       // raw bytes; real cmdline is NUL-separated
    cwd = null, root = null, exe = null, // symlink targets; null = omit
    fds = {},                           // fd-number -> symlink target
    maps = '',                          // maps file content
    fdMode = null,                      // chmod the fd dir to this (e.g. 0o000)
  } = {}) => {
    const p = path.join(dir, String(n));
    fs.mkdirSync(path.join(p, 'fd'), { recursive: true });
    // stat: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt ...
    // After the last ')' the code reads: f[0]=state f[1]=ppid f[6]=flags.
    fs.writeFileSync(path.join(p, 'stat'),
      `${n} (${name}) ${state} ${ppid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`);
    fs.writeFileSync(path.join(p, 'comm'), name + '\n');
    fs.writeFileSync(path.join(p, 'cmdline'), cmdline);
    if (cwd !== null) fs.symlinkSync(cwd, path.join(p, 'cwd'));
    if (root !== null) fs.symlinkSync(root, path.join(p, 'root'));
    if (exe !== null) fs.symlinkSync(exe, path.join(p, 'exe'));
    for (const [fd, target] of Object.entries(fds)) fs.symlinkSync(target, path.join(p, 'fd', fd));
    if (maps) fs.writeFileSync(path.join(p, 'maps'), maps);
    if (fdMode !== null) { fs.chmodSync(path.join(p, 'fd'), fdMode); restored.push(path.join(p, 'fd')); }
    return p;
  };
  // Env for a clean run against this fixture (and a HOME with no systemd units).
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { FRC_PROC_ROOT: dir, FRC_PROC_UIDS: JSON.stringify(uids), HOME: home };
  return { dir, pid, env, home };
}

// --- positive cases ---

test('clean pushed clone is deleted with --delete', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const { summary, list } = runCleanDelete(base, [], {}, t);
  assert.equal(summary.deleted, 1);
  assert.equal(summary.eligible, 1);
  assert.equal(fs.existsSync(c), false);
  assert.equal(list[0].verdict, 'delete');
  assert.ok(summary.freedBytes > 0);
});

test('one borrower re-scan covers a batch instead of one per item', (t) => {
  const base = makeBase(t);
  const cs = ['c1', 'c2', 'c3'].map((n) => clone(base, n));
  const { summary } = runCleanDelete(base, [], {}, t);
  assert.equal(summary.deleted, 3);
  assert.equal(summary.borrowRescans, 1);
  for (const c of cs) assert.equal(fs.existsSync(c), false);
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
  const { summary } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(wt), false, 'worktree should be removed');
  assert.equal(fs.existsSync(main), true, 'main clone with worktrees entry is kept');
  assert.ok(summary.deleted >= 1);
});

test('default mode deletes nothing', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const { summary } = runClean(base, [], {}, t);
  assert.equal(summary.deleted, 0);
  assert.equal(summary.eligible, 1);
  assert.equal(fs.existsSync(c), true);
});

// --- keep cases (all run with --delete and must survive) ---

function keepTest(name, setup, extraArgs = []) {
  test(name, (t) => {
    const base = makeBase(t);
    const c = setup(base);
    const { summary, list } = runCleanDelete(base, extraArgs, {}, t);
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
  // Fixture process instead of a real sleep: a real /proc scan is not
  // hermetic on a shared host (other users' unreadable processes fail the
  // run closed), and the seam exercises the identical code path.
  const fix = makeProcFixture(t, { uids: { 4242: process.getuid() } });
  fix.pid(4242, { name: 'sleep', ppid: 0, cmdline: '/bin/sleep' + '\x00' + '30' + '\x00', cwd: c, root: '/', exe: '/bin/sleep' });
  const { list } = runCleanDelete(base, [], fix.env, t);
  const entry = list.find((e) => e.path === c);
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'in-use');
  assert.equal(fs.existsSync(c), true);
});

keepTest('nested repo is kept', (base) => {
  const c = clone(base, 'outer');
  const nested = path.join(c, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  git(['init', '-b', 'main', nested], nested);
  return c;
});

// Ignored build dirs pass the cleanliness check, so only the nested-repo check can keep the clone.
for (const [what, linked] of [['objects', 'objects'], ['refs', 'refs'], ['dangling objects', 'objects']]) {
  test(`nested bare repo with symlinked ${what} is kept`, (t) => {
    const base = makeBase(t);
    const c = clone(base, 'outer');
    const inner = path.join(c, 'target', 'salvage.git');
    fs.mkdirSync(path.dirname(inner));
    git(['init', '--bare', '-b', 'main', inner], c);
    const store = path.join(base.base, `store-${linked}`);
    fs.renameSync(path.join(inner, linked), store);
    fs.symlinkSync(what.startsWith('dangling') ? `${store}-gone` : store, path.join(inner, linked));
    fs.appendFileSync(path.join(c, '.git', 'info', 'exclude'), 'target/\n');
    const { list } = runCleanDelete(base, [], {}, t);
    assert.equal(fs.existsSync(inner), true, 'inner repo must survive --delete');
    assert.equal(list.find((e) => e.path === c)?.reason, 'nested-repo');
  });
}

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
  const { list } = runCleanDelete(base, [], {}, t);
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
  const { list } = runCleanDelete(base, [], {}, t);
  assert.equal(list.find((e) => e.path === c).reason, 'unpushed');
  assert.equal(fs.existsSync(c), true);
});

test('--only limits deletion to the listed paths', (t) => {
  const base = makeBase(t);
  const a = clone(base, 'listed');
  const b = clone(base, 'unlisted');
  const only = path.join(base.base, 'only.txt');
  fs.writeFileSync(only, a + '\n');
  const { summary } = runCleanDelete(base, ['--only', only], {}, t);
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
  const { summary } = runCleanDelete(base, [], {}, t);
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
  const { summary, list } = runCleanDelete(base, [], {}, t);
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
  const { list } = runCleanDelete(base, [], {}, t);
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
  const { list } = runCleanDelete(base, [], { HOME: home }, t);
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
  const { list } = runCleanDelete(base, [], { HOME: home }, t);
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
    const { list } = runCleanDelete(base, [], {}, t);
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
  runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(c), false);
});

// --- re-review MUST-FIX regressions (01MB2KGMFGYM697YT6RDBG1SCQ) ---

// 1. borrow-scan-stale: a borrower that appears after the first pass must be
// caught by the unconditional pre-delete re-scan.
//
// Timing note: the fresh borrow scan snapshots scanRoot's entries with a
// single readdirSync right after list-out, while the watcher's clone only
// starts after it polls list-out. So the walk cannot see a directory that
// the clone creates from scratch. The test therefore pre-creates the
// (empty) borrower dir so the snapshot includes it, and pads the root's own
// alternates file with harmless lines so the walk reaches the borrower's
// .git only well after the watcher's clone+write has finished. The watcher
// still does the real work (git clone base.remote + write alternates) at
// list-out time, i.e. after the first pass.
test('borrower appearing after the first pass is re-scanned before delete', (t) => {
  const base = makeBase(t);
  const victim = clone(base, 'victim');
  const borrower = path.join(base.scanRoot, 'late-borrower');
  fs.mkdirSync(borrower); // empty dir: in the scan snapshot, repo appears later
  // Pad the root's alternates so the walk's descent is delayed (the entries
  // loop only runs after the root's own alternates are fully processed).
  // Every line resolves to base.base: outside every candidate, harmless.
  const altDir = path.join(base.scanRoot, 'objects', 'info');
  fs.mkdirSync(altDir, { recursive: true });
  fs.writeFileSync(path.join(altDir, 'alternates'),
    Array(40000).fill(path.resolve(base.base)).join('\n') + '\n');
  const listOut = path.join(base.base, 'list.jsonl');
  // The victim path is handed to the watcher via an env var, NOT argv: the
  // clean script's checkInUse reads every /proc/*/cmdline, so a victim path
  // in the watcher's argv would be flagged in-use and mask the borrow re-scan.
  const watcher = spawn(process.execPath, ['-e', `
    const fs = require('fs'); const path = require('path'); const { spawnSync } = require('child_process');
    const listOut = process.argv[1]; const borrower = process.argv[2]; const remote = process.argv[3];
    const victim = process.env.FRC_TEST_VICTIM;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (fs.existsSync(listOut)) {
        const r = spawnSync('git', ['clone', remote, borrower], { encoding: 'utf8' });
        if (r.status !== 0) process.exit(2);
        fs.writeFileSync(path.join(borrower, '.git', 'objects', 'info', 'alternates'), path.join(victim, '.git', 'objects') + '\\n');
        process.exit(0);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
    process.exit(1);
  `, listOut, borrower, base.remote], { stdio: 'ignore', env: { ...process.env, FRC_TEST_VICTIM: victim } });
  try {
    const { summary } = runCleanDelete(base, [], {}, t);
    assert.equal(fs.existsSync(victim), true, 'victim must survive a borrower that appeared after the first pass');
    assert.equal(summary.deleted, 0, `nothing may be deleted, got ${JSON.stringify(summary)}`);
    assert.equal(summary.failed, 1, 'the pre-delete re-check must be what kept the victim');
  } finally { watcher.kill('SIGKILL'); }
});

// 2. symlinked alternates must be followed; unreadable ones fail closed.

test('symlinked alternates pointing at a real file keeps the victim', (t) => {
  const base = makeBase(t);
  const victim = clone(base, 'victim');
  const borrower = clone(base, 'borrower');
  fs.writeFileSync(path.join(borrower, 'local.txt'), 'keep borrower around\n'); // untracked -> borrower kept
  const altTarget = path.join(base.base, 'alt-content.txt');
  fs.writeFileSync(altTarget, path.join(victim, '.git', 'objects') + '\n');
  fs.symlinkSync(altTarget, path.join(borrower, '.git', 'objects', 'info', 'alternates'));
  const { summary, list } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(victim), true, 'victim borrowed via symlinked alternates must survive');
  assert.equal(list.find((e) => e.path === victim).reason, 'borrowed');
  assert.equal(summary.deleted, 0);
});

test('dangling symlinked alternates fails the run closed', (t) => {
  const base = makeBase(t);
  const victim = clone(base, 'victim');
  const borrower = clone(base, 'borrower');
  fs.writeFileSync(path.join(borrower, 'local.txt'), 'keep borrower around\n');
  fs.symlinkSync(path.join(base.base, 'no-such-target'),
    path.join(borrower, '.git', 'objects', 'info', 'alternates'));
  const { summary } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(victim), true, 'victim must survive when an unreadable alternates fails the scan closed');
  assert.equal(summary.deleted, 0);
  assert.ok(summary.scanErrors.length > 0, `scanErrors must be non-empty, got ${JSON.stringify(summary.scanErrors)}`);
});

// 3. other-user in-use: fixtures behind FRC_PROC_ROOT / FRC_PROC_UIDS.
// The fixture dirs' real uid is the test user, so FRC_PROC_UIDS marks the
// pids as another user; FRC_PROC_ROOT keeps the run away from the host /proc.

test('other-user process with cwd inside the candidate is kept (in-use)', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const fix = makeProcFixture(t, { uids: { 4242: 999 } });
  fix.pid(4242, { name: 'sleep', ppid: 0, cmdline: '/bin/sleep' + '\x00' + '30' + '\x00', cwd: c, root: '/', exe: '/bin/sleep' });
  const { list } = runCleanDelete(base, [], fix.env, t);
  const entry = list.find((e) => e.path === c);
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'in-use');
  assert.equal(fs.existsSync(c), true);
});

test('other-user process supervised by init (ppid 1) is probed, not exempt', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const fix = makeProcFixture(t, { uids: { 4242: 999 } });
  fix.pid(4242, { name: 'svc', ppid: 1, cmdline: '/usr/bin/svc' + '\x00', cwd: c, root: '/', exe: '/usr/bin/svc' });
  const { list } = runCleanDelete(base, [], fix.env, t);
  const entry = list.find((e) => e.path === c);
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'in-use');
  assert.equal(fs.existsSync(c), true);
});

test('other-user process with an unreadable fd dir fails the run closed', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const fix = makeProcFixture(t, { uids: { 4242: 999 } });
  fix.pid(4242, {
    name: 'svc', ppid: 3, cmdline: '/usr/bin/svc' + '\x00',
    cwd: base.base, root: '/', exe: '/usr/bin/svc', fdMode: 0o000,
  });
  const { list } = runCleanDelete(base, [], fix.env, t);
  const entry = list.find((e) => e.path === c);
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'unknown:in-use-proc');
  assert.equal(fs.existsSync(c), true);
});

test('other-user process holding an fd inside the candidate is kept (in-use)', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const fix = makeProcFixture(t, { uids: { 4242: 999 } });
  fix.pid(4242, {
    name: 'svc', ppid: 3, cmdline: '/usr/bin/svc' + '\x00',
    cwd: base.base, root: '/', exe: '/usr/bin/svc', fds: { 3: path.join(c, 'a.txt') },
  });
  const { list } = runCleanDelete(base, [], fix.env, t);
  const entry = list.find((e) => e.path === c);
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'in-use');
  assert.equal(fs.existsSync(c), true);
});

test('own-user clean fixture process does not block deletion', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const fix = makeProcFixture(t, { uids: { 4242: process.getuid() } });
  fix.pid(4242, {
    name: 'sleep', ppid: 0, cmdline: '/bin/sleep' + '\x00' + '30' + '\x00',
    cwd: fix.home, root: '/', exe: '/bin/sleep', fds: { 0: '/dev/null', 1: '/dev/null', 2: '/dev/null' },
  });
  const { summary } = runCleanDelete(base, [], fix.env, t);
  assert.equal(fs.existsSync(c), false, 'fixture mode must not blanket-block: clean clone is deleted');
  assert.equal(summary.deleted, 1);
});

// 4. lock race: a lock without a parseable pid is held, never unlinked.

test('lock file with no pid written is treated as held (non-zero exit, no unlink)', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const audit = path.join(base.base, 'audit.jsonl');
  fs.writeFileSync(audit + '.lock', ''); // competitor opened 'wx' but has not written its pid
  const r = spawnSync(process.execPath, [
    SCRIPT, '--root', base.scanRoot, '--remote-dir', base.remoteDir, '--min-idle-min', '0',
    '--delete', '--audit', audit,
  ], { encoding: 'utf8', timeout: 120000, env: { ...process.env } });
  assert.notEqual(r.status, 0, `expected non-zero exit, got ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.ok(fs.existsSync(audit + '.lock'), 'lock must not be unlinked');
  assert.equal(fs.readFileSync(audit + '.lock', 'utf8'), '', 'lock content must be untouched');
  assert.equal(fs.existsSync(c), true, 'clone must survive');
});

test('stale lock with a dead pid is reclaimed and deletion proceeds', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const audit = path.join(base.base, 'audit.jsonl');
  fs.writeFileSync(audit + '.lock', '2147483647\n'); // dead pid: kill(pid, 0) -> ESRCH
  const { summary } = runCleanDelete(base, [], {}, t);
  assert.equal(summary.deleted, 1, `stale lock must be reclaimable, got ${JSON.stringify(summary)}`);
  assert.equal(fs.existsSync(c), false, 'clone should be deleted after reclaiming the stale lock');
  assert.equal(fs.existsSync(audit + '.lock'), false, 'own lock is released at the end');
});

// 5. hidepid fail-open: a real /proc that hides pid 1 cannot be probed.
// hidepid=2/invisible can hide every other user's pid, so a pid list without
// pid 1 is not a complete list and must not be read as "nothing is using it".
// FRC_PROC_ROOT fixtures never contain pid 1 and are exempt by construction.

test('isProcVisibilityOk: real /proc missing pid 1 is not visible, fixture is', () => {
  assert.equal(isProcVisibilityOk([2, 4242], true), false, 'hidepid hid pid 1: the pid list cannot be trusted');
  assert.equal(isProcVisibilityOk([], true), false, 'an empty real /proc listing is also not trustworthy');
  assert.equal(isProcVisibilityOk([1, 2, 4242], true), true, 'pid 1 present: the listing is whole');
  assert.equal(isProcVisibilityOk([4242], false), true, 'FRC_PROC_ROOT fixture has no pid 1 by construction');
});

test('proc visibility checks mount options and requires mount information', () => {
  const mount = (options) => `42 1 0:1 / /proc rw - proc proc ${options}\n`;
  assert.equal(procVisibilityRestricted(mount('rw,hidepid=2'), [1]), true);
  assert.equal(procVisibilityRestricted(mount('rw,hidepid=invisible'), [1]), true);
  assert.equal(procVisibilityRestricted(mount('rw,hidepid=1'), [1]), false);
  assert.equal(procVisibilityRestricted(mount('rw'), [2]), true);
  assert.equal(procVisibilityRestricted(mount('rw'), [1]), false);
  assert.equal(procVisibilityRestricted('', [1]), true);
  assert.equal(procVisibilityRestricted(null, [1]), true);
});

test('checkInUse fails closed when the real /proc listing has no pid 1', (t) => {
  // No FRC_PROC_ROOT: checkInUse reads the real /proc. Stub the listing to the
  // shape hidepid=2 leaves behind (no pid 1) and require a fail-closed verdict.
  const savedProcRoot = process.env.FRC_PROC_ROOT;
  delete process.env.FRC_PROC_ROOT;
  t.after(() => {
    if (savedProcRoot === undefined) delete process.env.FRC_PROC_ROOT;
    else process.env.FRC_PROC_ROOT = savedProcRoot;
  });
  const realReaddir = fs.readdirSync;
  fs.readdirSync = (p, ...rest) => (String(p) === '/proc' ? ['2', '4242', 'self'] : realReaddir(p, ...rest));
  let res;
  try { res = checkInUse({ path: path.join(os.tmpdir(), 'frc-not-here') }); }
  finally { fs.readdirSync = realReaddir; }
  assert.equal(res.ok, false, 'a pid list without pid 1 must not be read as "nothing is using it"');
  assert.equal(res.reason, 'unknown:proc');
});

test('fixture pid list without pid 1 does not fail the run closed', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const fix = makeProcFixture(t, { uids: { 4242: process.getuid() } });
  assert.ok(!fs.existsSync(path.join(fix.dir, '1')), 'the fixture must not contain pid 1');
  fix.pid(4242, {
    name: 'sleep', ppid: 0, cmdline: '/bin/sleep' + '\x00' + '30' + '\x00',
    cwd: fix.home, root: '/', exe: '/bin/sleep', fds: { 0: '/dev/null', 1: '/dev/null', 2: '/dev/null' },
  });
  const { summary } = runCleanDelete(base, [], fix.env, t);
  assert.equal(summary.deleted, 1, `a pid-1-less fixture must still delete: ${JSON.stringify(summary)}`);
  assert.equal(fs.existsSync(c), false, 'clean clone is deleted');
});

// 6. lock reclaim race: two racers that see the same dead pid must not both
// end up holding the lock, and a lock that changed hands to a live holder
// must never be deleted.

// 01MB2KGM: one unreadable directory used to keep every candidate.
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
// Call before makeBase: hooks run in order, and makeBase's cleanup needs the modes back.
function lockDirs(t) {
  const dirs = [];
  t.after(() => { for (const d of dirs) { try { fs.chmodSync(d, 0o755); } catch { /* gone */ } } });
  return (dir) => { fs.mkdirSync(dir, { recursive: true }); dirs.push(dir); fs.chmodSync(dir, 0o000); };
}

// --- test-local bare repos (01MB2KGMFGYM697YT6RDBG1SCQ) ---
// A bare repo (HEAD + objects/ + refs/, no work tree) is a leaf test remote.
// It is judged by the same gate chain as a clone, except the checks that have
// no referent for it: clean work tree (it has none) and remote containment
// (it IS the remote). Age and reference rules still keep it.
function makeStaleBare(base, name) {
  const bare = path.join(base.scanRoot, name);
  git(['init', '--bare', '-b', 'main', bare], base.base);
  // Give it real content. The seed lives outside the scan root, so only the
  // bare is a candidate.
  git(['remote', 'add', 'testorigin', bare], base.seed);
  git(['push', 'testorigin', 'main'], base.seed);
  // A bare repo is deletable only when every ref is proven present elsewhere,
  // so the fixture points back at the remote that already holds its commit.
  git(['--git-dir', bare, 'remote', 'add', 'origin', base.remote], base.base);
  return bare;
}

test('stale test-local bare repo is deleted with --delete', (t) => {
  const base = makeBase(t);
  const bare = makeStaleBare(base, 'test-origin.git');
  const { summary, list } = runCleanDelete(base, [], {}, t);
  const entry = list.find((e) => e.path === bare);
  assert.ok(entry, 'the bare repo must be discovered');
  assert.equal(entry.type, 'bare');
  assert.equal(entry.verdict, 'delete', JSON.stringify(entry));
  assert.equal(fs.existsSync(bare), false, 'the stale bare repo must be removed');
  assert.equal(summary.deleted, 1);
});

test('bare repo with a registered worktree is kept', (t) => {
  const base = makeBase(t);
  const bare = makeStaleBare(base, 'test-origin.git');
  const wt = path.join(base.scanRoot, 'test-wt');
  git(['--git-dir', bare, 'worktree', 'add', '-q', wt, 'main'], base.base);
  // Without an origin the linked worktree itself stays ineligible, as this case assumes.
  git(['--git-dir', bare, 'remote', 'remove', 'origin'], base.base);
  const { list } = runCleanDelete(base, [], {}, t);
  const entry = list.find((e) => e.path === bare);
  assert.equal(entry.verdict, 'keep', JSON.stringify(entry));
  assert.equal(entry.reason, 'has-worktrees');
  assert.equal(fs.existsSync(bare), true, 'a worktree-registered bare must survive');
  assert.equal(fs.existsSync(wt), true);
});

test('bare repo that is too new is kept (not-idle)', (t) => {
  const base = makeBase(t);
  const bare = makeStaleBare(base, 'test-origin.git');
  const { list } = runCleanDelete(base, ['--min-idle-min', '120'], {}, t);
  const entry = list.find((e) => e.path === bare);
  assert.equal(entry.verdict, 'keep', JSON.stringify(entry));
  assert.equal(entry.reason, 'not-idle');
  assert.equal(fs.existsSync(bare), true);
});

test('bare repo borrowed via alternates is kept', (t) => {
  const base = makeBase(t);
  const bare = makeStaleBare(base, 'test-origin.git');
  const borrower = path.join(base.scanRoot, 'borrower');
  git(['clone', base.remote, borrower], base.base);
  fs.writeFileSync(path.join(borrower, 'local.txt'), 'keep the borrower alive\n');
  fs.writeFileSync(path.join(borrower, '.git', 'objects', 'info', 'alternates'), path.join(bare, 'objects') + '\n');
  const { list } = runCleanDelete(base, [], {}, t);
  const entry = list.find((e) => e.path === bare);
  assert.equal(entry.verdict, 'keep', JSON.stringify(entry));
  assert.equal(entry.reason, 'borrowed');
  assert.equal(fs.existsSync(bare), true, 'a borrowed bare must survive');
});

test('an unreadable directory inside a bare repo keeps the bare (scan-error)', { skip: asRoot }, (t) => {
  const lockDir = lockDirs(t);
  const base = makeBase(t);
  const bare = makeStaleBare(base, 'test-origin.git');
  const locked = path.join(bare, 'objects', 'locked');
  lockDir(locked);
  const { list } = runCleanDelete(base, [], {}, t);
  const entry = list.find((e) => e.path === bare);
  assert.equal(entry.verdict, 'keep', JSON.stringify(entry));
  assert.equal(entry.reason, 'scan-error');
  assert.equal(fs.existsSync(bare), true);
});

test('an unreadable directory keeps only what it overlaps; the rest is still deleted', { skip: asRoot }, (t) => {
  const lockDir = lockDirs(t);
  const base = makeBase(t);
  const good = clone(base, 'good');
  const outer = clone(base, 'outer');
  fs.writeFileSync(path.join(outer, '.git', 'info', 'exclude'), 'locked/\n');
  const inner = path.join(outer, 'locked');
  lockDir(inner);
  const beside = path.join(base.scanRoot, 'beside-locked');
  lockDir(beside);
  const { summary, list } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(good), false, 'a readable clean clone is deleted');
  assert.equal(fs.existsSync(outer), true, 'the clone holding the unreadable dir stays');
  const kept = list.find((e) => e.path === outer);
  assert.equal(kept.reason, 'scan-error');
  assert.equal(kept.blockedBy, inner, 'the list names the directory that blocked it');
  assert.equal(summary.deleted, 1);
  assert.ok(summary.scanErrors.some((e) => e.path === beside && e.error === 'EACCES'));
});

test('a missing or unreadable borrow root still keeps everything', { skip: asRoot }, (t) => {
  const lockDir = lockDirs(t);
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const locked = path.join(base.base, 'borrow-locked');
  lockDir(locked);
  for (const dir of [path.join(base.base, 'no-such-dir'), locked]) {
    const { summary, list } = runCleanDelete(base, ['--borrow-root', dir], {}, t);
    assert.equal(summary.deleted, 0);
    assert.equal(list.find((e) => e.path === c).reason, 'scan-error');
    assert.equal(fs.existsSync(c), true);
  }
});

test('an unreadable alternates file still keeps everything (unknown victim)', { skip: asRoot }, (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const other = clone(base, 'other');
  const alt = path.join(other, '.git', 'objects', 'info', 'alternates');
  fs.writeFileSync(alt, path.join(c, '.git', 'objects') + '\n');
  fs.chmodSync(alt, 0o000);
  const { summary } = runCleanDelete(base, [], {}, t);
  assert.equal(summary.deleted, 0);
  assert.equal(fs.existsSync(c), true);
});

function ageTree(dir, hours) {
  const at = new Date(Date.now() - hours * 3600000);
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) ageTree(p, hours); else fs.lutimesSync(p, at, at);
  }
  fs.utimesSync(dir, at, at);
}

test('--skip-unreadable-foreign-procs-under: only under that dir, idle 24h, and never when the path is mentioned', { skip: asRoot }, (t) => {
  const uid = process.getuid() + 1;
  const cases = [
    { name: 'old and under', deleted: 1 },
    { name: 'written recently', hours: 2, deleted: 0 },
    { name: 'outside the dir', under: 'elsewhere', deleted: 0 },
    { name: 'command line names it', cmd: true, deleted: 0 },
    { name: 'cwd inside it', cwd: true, deleted: 0 },
    { name: 'flag absent', flag: false, deleted: 0 },
  ];
  for (const k of cases) {
    const base = makeBase(t);
    const c = clone(base, 'clone1');
    ageTree(c, k.hours ?? 30);
    const fix = makeProcFixture(t, { uids: { 4300: uid } });
    fix.pid(4300, { name: 'job', ppid: 7, cmdline: '/bin/job\x00' + (k.cmd ? c + '\x00' : ''), cwd: k.cwd ? c : '/', root: '/', exe: '/bin/job', fdMode: 0o000 });
    const flag = k.flag === false ? [] : ['--skip-unreadable-foreign-procs-under', k.under ? path.join(base.base, k.under) : base.scanRoot];
    const { summary } = runCleanDelete(base, flag, fix.env, t);
    assert.equal(summary.deleted, k.deleted, k.name);
    assert.equal(fs.existsSync(c), k.deleted === 0, k.name);
    if (k.deleted) assert.equal(summary.foreignProcsSkipped, 1);
  }
});

// Parallel shards must receive --skip-unreadable-foreign-procs-under via the
// envelope: without it every shard fails closed on the foreign process and
// nothing is eligible (the exact regression seen on the real tmp tree).
test('parallel --jobs shards keep --skip-unreadable-foreign-procs-under', { skip: asRoot }, (t) => {
  const uid = process.getuid() + 1;
  const base = makeBase(t);
  for (let i = 0; i < 21; i++) ageTree(clone(base, `clone-${i}`), 30);
  const fix = makeProcFixture(t, { uids: { 4300: uid } });
  fix.pid(4300, { name: 'job', ppid: 7, cmdline: '/bin/job\x00', cwd: '/', root: '/', exe: '/bin/job', fdMode: 0o000 });
  const { summary } = runCleanDelete(base, ['--jobs', '4', '--skip-unreadable-foreign-procs-under', base.scanRoot], fix.env, t);
  assert.equal(summary.deleted, 21, 'all shards must apply the skip-under flag');
  assert.equal(summary.foreignProcsSkipped, 1, 'one foreign pid skipped by every shard counts once');
});


const DEAD_PID = '2147483647'; // kill(pid, 0) -> ESRCH

// acquireLock signals "held" with process.exit, which must not end the test
// process: run fn with exit stubbed and stderr captured.
function captureLockExit(fn) {
  const realExit = process.exit;
  const realWrite = process.stderr.write;
  const sentinel = { exitCalled: true };
  const msgs = [];
  let code = null;
  let result;
  process.exit = (c) => { code = c; throw sentinel; };
  process.stderr.write = (s) => { msgs.push(String(s)); return true; };
  try { result = fn(); } catch (e) { if (e !== sentinel) throw e; }
  finally { process.exit = realExit; process.stderr.write = realWrite; }
  return { code, stderr: msgs.join(''), result };
}

test('acquireLock reclaims a stale lock and takes it with our own pid', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpRoot(), 'fast-residue-clean-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audit = path.join(dir, 'audit.jsonl');
  const lockPath = audit + '.lock';
  fs.writeFileSync(lockPath, DEAD_PID + '\n');
  const r = captureLockExit(() => acquireLock(audit));
  assert.equal(r.code, null, `a stale lock must be reclaimable: exit=${r.code} stderr=${r.stderr}`);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), String(process.pid), 'the lock must carry our pid');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.reclaim.')), [], 'the stale lock file must be gone after reclaim');
  r.result();
  assert.equal(fs.existsSync(lockPath), false, 'release drops our own lock');
});

test('acquireLock preserves a replacement lock at its original path', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpRoot(), 'fast-residue-clean-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audit = path.join(dir, 'audit.jsonl');
  const lockPath = audit + '.lock';
  const replacement = path.join(dir, 'replacement');
  fs.writeFileSync(lockPath, DEAD_PID + '\n');
  fs.writeFileSync(replacement, String(process.pid));
  const realStat = fs.statSync;
  let replaced = false;
  fs.statSync = (p, ...args) => {
    if (p === lockPath && !replaced) {
      replaced = true;
      fs.renameSync(replacement, lockPath);
    }
    return realStat(p, ...args);
  };
  try {
    const r = captureLockExit(() => acquireLock(audit));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /lock held|could not acquire/);
  } finally { fs.statSync = realStat; }
  assert.equal(fs.readFileSync(lockPath, 'utf8'), String(process.pid));
});

// --- incremental mode (--since-stamp / --max-depth) ---

function runRawClean(base, extra = [], envExtra = {}, t = null) {
  const env = { ...process.env, ...envExtra };
  if (env.FRC_PROC_ROOT === undefined) env.FRC_PROC_ROOT = emptyProcRoot(t);
  if (env.FRC_PROC_UIDS === undefined) env.FRC_PROC_UIDS = '{}';
  return spawnSync(process.execPath, [
    SCRIPT, '--root', base.scanRoot, '--remote-dir', base.remoteDir, '--min-idle-min', '0', ...extra,
  ], { encoding: 'utf8', timeout: 120000, env });
}

function readList(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('--since-stamp: fresh clone not listed until now moves 24h past its birth', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const stamp = path.join(base.base, 'stamp.txt');
  const listOut = path.join(base.base, 'list.jsonl');
  const first = runClean(base, ['--since-stamp', stamp, '--list-out', listOut], {}, t);
  assert.equal(first.summary.incremental, true);
  assert.equal(typeof first.summary.elapsedMs, 'number');
  assert.equal(first.summary.scanned, 0);
  assert.equal(readList(listOut).length, 0);
  assert.equal(fs.existsSync(c), true);

  const future = Date.now() + 24.5 * 3600000;
  const second = runClean(base, ['--since-stamp', stamp, '--list-out', listOut], { FRC_NOW_MS: String(future) }, t);
  assert.equal(second.summary.scanned, 1);
  const entry = readList(listOut).find((e) => e.path === c);
  assert.ok(entry, 'clone must be listed in the window');
  assert.equal(entry.verdict, 'keep');
  assert.equal(entry.reason, 'borrow-unchecked');
  assert.equal(fs.existsSync(c), true, 'incremental mode never deletes');
  assert.equal(fs.readFileSync(stamp, 'utf8').trim(), String(future));

  // Same stamp again, now +1h: the window has slid past the birth.
  const third = runClean(base, ['--since-stamp', stamp, '--list-out', listOut], { FRC_NOW_MS: String(future + 3600000) }, t);
  assert.equal(third.summary.scanned, 0);
  assert.equal(readList(listOut).length, 0);
  assert.equal(fs.existsSync(c), true);
});

test('--since-stamp with --delete is a usage error and deletes nothing', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const r = runRawClean(base, ['--since-stamp', path.join(base.base, 'stamp.txt'), '--delete', '--audit', path.join(base.base, 'audit.jsonl')], {}, t);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(c), true);
});

test('--max-depth 1 hides a depth-2 clone, --max-depth 2 sees it', (t) => {
  const base = makeBase(t);
  const sub = path.join(base.scanRoot, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const c = path.join(sub, 'clone1');
  git(['clone', base.remote, c], base.base);
  const future = Date.now() + 24.5 * 3600000;
  const shallow = runClean(base, ['--since-stamp', path.join(base.base, 'stamp1.txt'), '--max-depth', '1', '--list-out', path.join(base.base, 'list1.jsonl')], { FRC_NOW_MS: String(future) }, t);
  assert.equal(shallow.summary.scanned, 0);
  const deep = runClean(base, ['--since-stamp', path.join(base.base, 'stamp2.txt'), '--max-depth', '2', '--list-out', path.join(base.base, 'list2.jsonl')], { FRC_NOW_MS: String(future) }, t);
  assert.equal(deep.summary.scanned, 1);
  assert.equal(readList(path.join(base.base, 'list2.jsonl'))[0].path, c);
});

test('--max-depth without --since-stamp is a usage error', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const r = runRawClean(base, ['--max-depth', '2'], {}, t);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(c), true);
});

// --- perf round: borrow gating, caches, fastBytes, --test-temp-out (01MB2KGMFGYM697YT6RDBG1SCQ) ---
// Behavior pins: none of the performance changes may change a verdict, a
// reason, or the fail-closed turn of any gate.

// (a) The alternates probe is gated on the visited dir actually holding an
// `objects` (bare) or `.git` (clone) entry. A plain non-git dir that carries
// its own objects/info/alternates must still be seen as a borrower.
test('plain dir with objects/info/alternates still borrows (gated probe)', (t) => {
  const base = makeBase(t);
  const victim = clone(base, 'victim');
  const borrower = path.join(base.scanRoot, 'plain-borrower');
  fs.mkdirSync(path.join(borrower, 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(borrower, 'objects', 'info', 'alternates'), path.join(victim, '.git', 'objects') + '\n');
  const { summary, list } = runCleanDelete(base, [], {}, t);
  assert.equal(list.find((e) => e.path === victim).reason, 'borrowed');
  assert.equal(fs.existsSync(victim), true, 'borrowed victim must survive');
  assert.equal(summary.deleted, 0);
});

// A dir whose `objects` entry is a plain file cannot hold
// objects/info/alternates: same skip the old unconditional lstat produced,
// but without the lstat. Pinned so the gate never starts reading through a
// non-directory `objects`.
test('dir with a regular-file objects entry is not probed for alternates', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const junk = path.join(base.scanRoot, 'junk-objects');
  fs.mkdirSync(junk, { recursive: true });
  fs.writeFileSync(path.join(junk, 'objects'), 'not a dir\n');
  const { summary } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(c), false, 'clean clone is deleted; junk dir has no alternates to honor');
  assert.equal(summary.deleted, 1);
  assert.equal(summary.scanErrorCount, 0);
});

// (b) fastBytes must agree with `du -s -B1` on a small fixture. Both count
// inode usage, not apparent size; the only expected difference is how the
// single symlink and the directory inodes round to whole blocks on the local
// filesystem, so the tolerance is 2 directory blocks (2 * 4096), stated here
// rather than hidden.
test('fastBytes matches du -s -B1 on a small fixture (±1 dir block)', (t) => {
  assert.equal(typeof fastBytes, 'function', 'fastBytes must be exported for verification');
  const dir = fs.mkdtempSync(path.join(tmpRoot(), 'frc-bytes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'one.txt'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(dir, 'a', 'two.txt'), 'y'.repeat(50000));
  fs.writeFileSync(path.join(dir, 'a', 'b', 'three.txt'), 'z\n');
  fs.symlinkSync('one.txt', path.join(dir, 'link.txt'));
  const du = spawnSync('du', ['-s', '-B1', dir], { encoding: 'utf8' });
  assert.equal(du.status, 0, `du failed: ${du.stderr}`);
  const duVal = Number(du.stdout.trim().split(/\s+/)[0]);
  const fast = fastBytes(dir);
  assert.ok(Number.isFinite(fast) && fast > 0, `fastBytes must be a positive number, got ${fast}`);
  assert.ok(Math.abs(fast - duVal) <= 4096,
    `fastBytes ${fast} vs du -s -B1 ${duVal}: difference exceeds 1 dir block (4096 bytes)`);
  // A read error falls back to the du spawn (which fails for a missing path).
  assert.equal(fastBytes(path.join(dir, 'no-such-subdir')), null);
});

// (c) --test-temp-out: list-only JSONL of test scratch dirs. It lists the
// name-matching, depth-<=2, non-candidate dirs; it never lists git
// candidates, plain dirs, dirs inside a candidate, or depth-3 dirs; and
// --delete never removes what it lists.
test('--test-temp-out lists scratch dirs, excludes candidates, and --delete keeps them', (t) => {
  const base = makeBase(t);
  // A git candidate whose name matches the test-temp pattern: exclusion
  // must come from candidacy, not from the name.
  const c = clone(base, 'tmp.clone1');
  const scratchA = fs.mkdtempSync(path.join(base.scanRoot, 'tmp.')); // tmp.XXXXXXXX
  const scratchB = path.join(base.scanRoot, 'bats-run-20260101-102030');
  fs.mkdirSync(scratchB, { recursive: true });
  const plain = path.join(base.scanRoot, 'plain-dir');
  fs.mkdirSync(plain, { recursive: true });
  const insideCand = path.join(c, 'tmp.inside'); // inside a candidate: excluded
  fs.mkdirSync(insideCand, { recursive: true });
  const deep = path.join(scratchB, 'deeper', 'tmp.deep'); // depth 3: excluded
  fs.mkdirSync(deep, { recursive: true });
  const out = path.join(base.base, 'test-temp.jsonl');
  runCleanDelete(base, ['--test-temp-out', out], {}, t);
  const entries = readList(out);
  const paths = entries.map((e) => e.path);
  assert.ok(paths.includes(scratchA), `tmp.* scratch dir must be listed, got ${JSON.stringify(paths)}`);
  assert.ok(paths.includes(scratchB), `bats-run-* scratch dir must be listed, got ${JSON.stringify(paths)}`);
  assert.ok(!paths.includes(c), 'a git candidate must never be listed');
  assert.ok(!paths.includes(plain), 'a plain dir must never be listed');
  assert.ok(!paths.includes(insideCand), 'a scratch dir inside a candidate must not be listed');
  assert.ok(!paths.includes(deep), 'a depth-3 dir must not be listed');
  assert.equal(entries.length, 2, `exactly the two scratch dirs, got ${JSON.stringify(paths)}`);
  for (const e of entries) {
    assert.equal(typeof e.mtimeMs, 'number', 'mtimeMs field');
    assert.equal(typeof e.idleMin, 'number', 'idleMin field');
    assert.ok(e.idleMin >= 0 && e.idleMin < 1, `fresh dir idleMin ~0, got ${e.idleMin}`);
    assert.equal(typeof e.bytes, 'number', 'bytes field');
    assert.ok(e.bytes >= 0, 'bytes non-negative');
  }
  assert.equal(fs.existsSync(scratchA), true, 'listed test-temp dirs are never deleted');
  assert.equal(fs.existsSync(scratchB), true, 'listed test-temp dirs are never deleted');
  assert.equal(fs.existsSync(c), false, 'the clean clone is still deleted normally');
});

test('--test-temp-out excludes residue-preserve-, ap-lane and lanewt path segments', (t) => {
  const base = makeBase(t);
  const mk = (parent) => {
    const dir = path.join(base.scanRoot, parent);
    fs.mkdirSync(dir, { recursive: true });
    const child = path.join(dir, 'tmp.excluded123');
    fs.mkdirSync(child, { recursive: true });
    return child;
  };
  const preserved = mk('residue-preserve-1797715555');
  const apLane = mk('ap-lane-abc');
  const laneWt = mk('lanewt');
  const controlDir = path.join(base.scanRoot, 'plain-parent');
  fs.mkdirSync(controlDir, { recursive: true });
  const control = path.join(controlDir, 'tmp.control123');
  fs.mkdirSync(control, { recursive: true });
  const out = path.join(base.base, 'test-temp.jsonl');
  runClean(base, ['--test-temp-out', out], {}, t);
  const paths = readList(out).map((e) => e.path);
  assert.ok(!paths.includes(preserved), `residue-preserve- dir must not be listed, got ${JSON.stringify(paths)}`);
  assert.ok(!paths.includes(apLane), `ap-lane dir must not be listed, got ${JSON.stringify(paths)}`);
  assert.ok(!paths.includes(laneWt), `lanewt dir must not be listed, got ${JSON.stringify(paths)}`);
  assert.ok(paths.includes(control), `control tmp. dir must be listed, got ${JSON.stringify(paths)}`);
});

test('without --test-temp-out nothing is written and the summary reports testTemp 0', (t) => {
  const base = makeBase(t);
  const scratchA = fs.mkdtempSync(path.join(base.scanRoot, 'tmp.'));
  const { summary } = runClean(base, [], {}, t);
  assert.equal(summary.testTemp, 0, 'testTemp is 0 when the flag is absent');
  assert.equal(fs.existsSync(path.join(base.scanRoot, 'tmp.test-temp.jsonl')), false);
  assert.equal(fs.existsSync(scratchA), true, 'scratch dirs are never touched without the flag');
});

// (d) The new caches must not change verdicts: two clones of the same origin
// get identical results, and a same-origin clone with an unpushed commit
// keeps its own distinct verdict (the cache is keyed per candidate, not per
// origin).
test('origin/remote/head caches keep same-origin candidates consistent', (t) => {
  const base = makeBase(t);
  const a = clone(base, 'clone-a');
  const b = clone(base, 'clone-b');
  const dirty = clone(base, 'clone-dirty');
  commitFile(dirty, 'b.txt', 'local only\n', 'unpushed');
  const out = path.join(base.base, 'list.jsonl');
  runClean(base, ['--list-out', out], {}, t);
  const list = readList(out);
  const ea = list.find((e) => e.path === a);
  const eb = list.find((e) => e.path === b);
  const ed = list.find((e) => e.path === dirty);
  assert.deepEqual([ea.verdict, ea.reason], ['delete', 'eligible']);
  assert.deepEqual([eb.verdict, eb.reason], ['delete', 'eligible'], 'same origin: identical verdicts');
  assert.equal(ea.head, eb.head, 'same origin: identical head');
  assert.equal(ea.remote, eb.remote, 'same origin: identical resolved remote');
  assert.match(ea.head, /^[0-9a-f]{40}$/);
  assert.deepEqual([ed.verdict, ed.reason], ['keep', 'unpushed'], 'per-candidate state must not leak across the cache');
  assert.equal(fs.existsSync(a), true, 'list-only deletes nothing');
});

// procCache: a vanished pid is invalidated immediately on the next
// procEntry call (no blind-trust TTL — a recycled pid must never be judged
// from its predecessor's cached reads); clearLiveCaches() rebuilds too.
test('procEntry invalidates a vanished pid immediately and rebuilds after clearLiveCaches', (t) => {
  const root = fs.mkdtempSync(path.join(tmpRoot(), 'frc-proc-ttl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pidDir = path.join(root, '4242');
  fs.mkdirSync(pidDir);
  const prev = process.env.FRC_PROC_ROOT;
  process.env.FRC_PROC_ROOT = root;
  clearLiveCaches();
  try {
    const first = procEntry(4242);
    assert.equal(first.valid, true);
    fs.renameSync(pidDir, pidDir + '.gone');
    const second = procEntry(4242);
    assert.notEqual(second, first, 'a vanished pid dir is invalidated on the next call, not trusted from cache');
    assert.equal(second.valid, false, 'vanished pid dir is not trusted');
    clearLiveCaches();
    const third = procEntry(4242);
    assert.notEqual(third, second, 'after clearLiveCaches the entry is rebuilt fresh');
  } finally {
    if (prev === undefined) delete process.env.FRC_PROC_ROOT; else process.env.FRC_PROC_ROOT = prev;
    clearLiveCaches();
  }
});

// --- protected paths and bare containment (01MB8ZEW5W0N2PQ6699VC4N3CH) ---

function auditRows(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.path);
}

function cloneAt(base, rel) {
  const dest = path.join(base.scanRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  git(['clone', base.remote, dest], base.base);
  return dest;
}

test('protected: a fully eligible clone inside a protected directory survives --delete', (t) => {
  const base = makeBase(t);
  const kept = cloneAt(base, 'residue-preserve-1/clone');
  const control = cloneAt(base, 'plain/clone');
  const { list } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(control), false, 'control outside the protected dir is deleted');
  assert.equal(fs.existsSync(kept), true);
  assert.match(list.find((e) => e.path === kept).reason, /^protected:/);
});

test('protected: every depth below a protected directory is blocked (clone and bare)', (t) => {
  const base = makeBase(t);
  const a = cloneAt(base, 'tmp/ap-lane/x/clone');
  const b = cloneAt(base, 'tmp/lanewt/x/y/z/clone');
  const c = makeStaleBare(base, 'hg-syncgc-1224-origin.git');
  const d = path.join(base.scanRoot, 'seat-tmp', 'some-seat', 'claude-1002', 'p', 'q', 'origin.git');
  fs.mkdirSync(path.dirname(d), { recursive: true });
  git(['clone', '--bare', base.remote, d], base.base);
  const { list } = runCleanDelete(base, [], {}, t);
  for (const p of [a, b, c, d]) {
    assert.equal(fs.existsSync(p), true, `${p} must survive`);
    assert.match(list.find((e) => e.path === p).reason, /^protected:/, p);
  }
});

// The accident itself: otherwise-deletable bare repositories at any depth under a protected directory.
test('protected: bare repositories at any depth under a protected directory survive --delete', (t) => {
  const base = makeBase(t);
  const rels = ['tmp/ap-lane/one.git', 'tmp/lanewt/a/two.git', 'residue-preserve-9/a/b/c/d/e/deep.git',
    'footgun-drop-x/a/b/three.git', 'pm-clean-1230/salvage.git', 'tmp-dh/a/b/c/four.git'];
  const bares = rels.map((rel) => {
    const dest = path.join(base.scanRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    git(['clone', '--bare', base.remote, dest], base.base);
    return dest;
  });
  const control = bareClone(base, 'plain-control.git');
  runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(control), false, 'control outside the protected dirs is deleted');
  assert.deepEqual(rels.filter((rel, i) => !fs.existsSync(bares[i])), [], 'deleted although protected');
});

test('protected: reaching a protected directory through a symlink is blocked', (t) => {
  const base = makeBase(t);
  const real = cloneAt(base, 'residue-preserve-2/clone');
  // A harmless-looking root that resolves into the protected directory.
  const link = path.join(base.base, 'harmless');
  fs.symlinkSync(path.dirname(real), link);
  const via = runCleanDelete({ ...base, scanRoot: link }, [], {}, t);
  assert.equal(fs.existsSync(real), true);
  assert.match(via.list[0].reason, /^protected:/);
  // A protected-looking name that is only a symlink to somewhere else.
  const other = path.join(base.base, 'elsewhere');
  fs.mkdirSync(other);
  git(['clone', base.remote, path.join(other, 'clone')], base.base);
  const named = path.join(base.base, 'residue-preserve-link');
  fs.symlinkSync(other, named);
  const through = runCleanDelete({ ...base, scanRoot: named }, [], {}, t);
  assert.equal(fs.existsSync(path.join(other, 'clone')), true);
  assert.match(through.list[0].reason, /^protected:/);
});

test('protected: a candidate that contains a protected directory is kept', (t) => {
  const base = makeBase(t);
  fs.mkdirSync(path.join(base.seed, 'sub', 'residue-preserve-3'), { recursive: true });
  commitFile(base.seed, path.join('sub', 'residue-preserve-3', 'f.txt'), 'x\n', 'holds protected');
  git(['push', 'origin', 'main'], base.seed);
  const c = clone(base, 'holder');
  const { list } = runCleanDelete(base, [], {}, t);
  assert.equal(fs.existsSync(c), true);
  assert.match(list.find((e) => e.path === c).reason, /^protected-inside:/);
});

test('protected list unreadable: nothing is deleted and the run fails', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'clone1');
  const bare = makeStaleBare(base, 'test-origin.git');
  for (const content of [null, 'not json', '{"schema":"protected-paths/1","name_patterns":[],"paths":[]}']) {
    const copy = fs.mkdtempSync(path.join(base.base, 'copy-'));
    fs.copyFileSync(SCRIPT, path.join(copy, 'fast-residue-clean.js'));
    fs.cpSync(path.join(__dirname, 'lib'), path.join(copy, 'lib'), { recursive: true });
    const listFile = path.join(copy, 'lib', 'protected-paths.json');
    fs.rmSync(listFile, { force: true });
    if (content !== null) fs.writeFileSync(listFile, content);
    const r = spawnSync(process.execPath, [path.join(copy, 'fast-residue-clean.js'), '--root', base.scanRoot,
      '--remote-dir', base.remoteDir, '--min-idle-min', '0', '--delete', '--audit', path.join(copy, 'audit.jsonl')],
    { encoding: 'utf8', timeout: 120000, env: { ...process.env, FRC_PROC_ROOT: emptyProcRoot(t), FRC_PROC_UIDS: '{}' } });
    assert.notEqual(r.status, 0, `run must fail for ${content}: ${r.stdout}`);
    assert.match(r.stderr, /protected list/i);
    assert.equal(fs.existsSync(c), true);
    assert.equal(fs.existsSync(bare), true);
  }
});

function bareClone(base, name) {
  const bare = path.join(base.scanRoot, name);
  git(['clone', '--bare', base.remote, bare], base.base);
  return bare;
}

// Put one commit into the bare that no other repository has.
function addUniqueCommit(base, bare, ref) {
  const tree = git(['--git-dir', bare, 'rev-parse', 'main^{tree}'], base.base);
  const sha = git(['--git-dir', bare, 'commit-tree', tree, '-p', 'main', '-m', `only here ${ref}`], base.base);
  git(['--git-dir', bare, 'update-ref', ref, sha], base.base);
  return sha;
}

test('bare: one ref with a commit nowhere else keeps the bare', (t) => {
  const base = makeBase(t);
  const branch = bareClone(base, 'with-branch.git');
  addUniqueCommit(base, branch, 'refs/heads/side');
  const stash = bareClone(base, 'with-odd-ref.git');
  addUniqueCommit(base, stash, 'refs/keep/x');
  const tag = bareClone(base, 'with-tag.git');
  git(['--git-dir', tag, 'tag', '-a', '-m', 'only here', 'v-only', 'main'], base.base);
  const fetched = bareClone(base, 'with-fetch-head.git');
  const sha = addUniqueCommit(base, fetched, 'refs/tmp/x');
  git(['--git-dir', fetched, 'update-ref', '-d', 'refs/tmp/x'], base.base);
  fs.writeFileSync(path.join(fetched, 'FETCH_HEAD'), `${sha}\t\tbranch 'x' of somewhere\n`);
  const { list, summary } = runCleanDelete(base, [], {}, t);
  for (const p of [branch, stash, tag, fetched]) {
    assert.equal(fs.existsSync(p), true, `${p} must survive`);
    assert.equal(list.find((e) => e.path === p).reason, 'unpushed', p);
  }
  assert.equal(summary.deleted, 0);
});

test('bare: no origin, no HEAD commit, or broken refs keeps the bare', (t) => {
  const base = makeBase(t);
  const noOrigin = bareClone(base, 'no-origin.git');
  git(['--git-dir', noOrigin, 'remote', 'remove', 'origin'], base.base);
  const empty = path.join(base.scanRoot, 'empty.git');
  git(['init', '--bare', '-b', 'main', empty], base.base);
  git(['--git-dir', empty, 'remote', 'add', 'origin', base.remote], base.base);
  const broken = bareClone(base, 'broken.git');
  fs.mkdirSync(path.join(broken, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'refs', 'heads', 'junk'), 'not a sha\n');
  const gone = bareClone(base, 'gone-origin.git');
  git(['--git-dir', gone, 'remote', 'set-url', 'origin', path.join(base.base, 'no-such.git')], base.base);
  const { list, summary } = runCleanDelete(base, [], {}, t);
  const reason = (p) => list.find((e) => e.path === p).reason;
  assert.equal(reason(noOrigin), 'no-origin');
  assert.equal(reason(empty), 'unknown:head');
  assert.equal(reason(broken), 'unknown:refs');
  assert.match(reason(gone), /^unknown:/);
  for (const p of [noOrigin, empty, broken, gone]) assert.equal(fs.existsSync(p), true);
  assert.equal(summary.deleted, 0);
});

test('bare: a tag object only FETCH_HEAD or ORIG_HEAD names keeps the bare', (t) => {
  const base = makeBase(t);
  const bares = ['FETCH_HEAD', 'ORIG_HEAD'].map((name) => {
    const bare = bareClone(base, `tag-in-${name.toLowerCase()}.git`);
    git(['--git-dir', bare, 'tag', '-a', '-m', `only here ${name}`, 'tmp-tag', 'main'], base.base);
    const sha = git(['--git-dir', bare, 'rev-parse', 'refs/tags/tmp-tag'], base.base);
    git(['--git-dir', bare, 'update-ref', '-d', 'refs/tags/tmp-tag'], base.base);
    fs.writeFileSync(path.join(bare, name), `${sha}\n`);
    return bare;
  });
  runCleanDelete(base, [], {}, t);
  for (const bare of bares) assert.equal(fs.existsSync(bare), true, `${bare} must survive`);
});

test('audit: url credentials never reach the audit file', (t) => {
  const base = makeBase(t);
  const c = clone(base, 'cred-clone');
  const url = 'https://someone:not-a-real-pw@h.invalid/r.git';
  git(['remote', 'set-url', 'origin', url], c);
  // Resolve the made-up url to the local remote, so the run stays offline.
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${base.remote}.insteadOf`, GIT_CONFIG_VALUE_0: url };
  const { audit } = runCleanDelete(base, [], env, t);
  const text = fs.readFileSync(audit, 'utf8');
  assert.ok(auditRows(audit).some((r) => r.path === c), 'the clone must be deleted and audited');
  assert.equal(text.includes('not-a-real-pw'), false, text);
});

test('audit: a deletion records every ref, the reason, and where the commits were found', (t) => {
  const base = makeBase(t);
  git(['push', 'origin', 'main:refs/heads/second'], base.seed);
  const bare = bareClone(base, 'covered.git');
  const c = clone(base, 'covered-clone');
  const { audit } = runCleanDelete(base, [], {}, t);
  const rows = auditRows(audit);
  const b = rows.find((r) => r.path === bare);
  assert.ok(b, 'bare audit row');
  const refs = b.refs.map((r) => r.ref).sort();
  assert.deepEqual(refs, ['HEAD', 'refs/heads/main', 'refs/heads/second']);
  assert.ok(b.refs.every((r) => /^[0-9a-f]{40}$/.test(r.sha)));
  assert.equal(b.found_in, `main:${base.remote}`);
  assert.equal(typeof b.why, 'string');
  assert.ok(b.why.length > 0);
  const k = rows.find((r) => r.path === c);
  assert.ok(k.refs.some((r) => r.ref === 'refs/heads/main'));
  assert.equal(k.found_in, `remote:${base.remote}`);
  assert.ok(k.why.length > 0);
});
