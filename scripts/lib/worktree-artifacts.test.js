#!/usr/bin/env node
'use strict';

// worktree-artifacts.test.js — the re-creatable build-output cleaner for a kept dispatch
// worktree. A throwaway git repo stands in for the worktree; the closed directory list, the
// keep-legs (symlink / owner / filesystem / mountpoint / git-ignored / no tracked file /
// build marker / process in use), the dry-run no-op and the untouched non-artifacts are all
// pinned here. The process-in-use leg reuses safe-delete's own /proc check; tests never read
// the host /proc (a transient unreadable process there fails closed to "keep" and would make
// a deletion expectation flaky) — every cleanArtifacts call passes a fake proc root: a
// process whose cwd sits inside the target for the in-use case, an empty root everywhere a
// removal is expected. The CLI is pointed at the fake root through the module's test seam
// (AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 + AUTOPILOT_TEST_PROC_ROOT).

const test = require('node:test');
const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const A = require('./worktree-artifacts.js');

function mkrepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-repo-'));
  const git = (args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git(['init', '-q', '-b', 'develop']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'root\n');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'base']);
  return repo;
}

function write(p, s) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); }

// A build-output target dir. marker: drop CACHEDIR.TAG; tracked: force-add + commit a file
// inside it; ignored: add `target/` to .gitignore (the marker/tracked legs are independent).
function makeTarget(repo, { marker = true, tracked = false, ignored = true } = {}) {
  const t = path.join(repo, 'target');
  fs.mkdirSync(t, { recursive: true });
  if (marker) fs.writeFileSync(path.join(t, 'CACHEDIR.TAG'), '# see https://cachedir.org\n');
  write(path.join(t, 'deps', 'big.o'), 'x'.repeat(5000));
  if (tracked) {
    write(path.join(t, 'f.o'), 'obj\n');
    spawnSync('git', ['-C', repo, 'add', '-f', path.join(t, 'f.o')], { encoding: 'utf8' });
    spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'tracked build file'], { encoding: 'utf8' });
  }
  if (ignored) {
    const gi = path.join(repo, '.gitignore');
    const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    fs.writeFileSync(gi, `${cur}target/\n`);
  }
  return t;
}

function reasonFor(result, pathSuffix) {
  const e = result.kept.find((k) => k.path.endsWith(pathSuffix));
  assert.ok(e, `expected a kept entry ending in ${pathSuffix}, got kept=${JSON.stringify(result.kept)}`);
  return e.reason;
}
function removedPath(result) {
  assert.strictEqual(result.removed.length, 1, `expected exactly one removal, got ${JSON.stringify(result.removed)}`);
  return result.removed[0];
}

// A benign fake proc root: one readable, harmless process (the same shape safe-delete's
// own suite uses), so the in-use leg is deterministically clean without ever reading the
// host /proc. An EMPTY root is not quiet: safe-delete reports it unknown (EMPTY_PROC) and
// fails closed to "keep".
function emptyProc() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-proc-'));
  const pid = path.join(dir, '1');
  fs.mkdirSync(pid, { recursive: true });
  fs.mkdirSync(path.join(dir, 'self'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'self', 'mountinfo'), '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n');
  fs.writeFileSync(path.join(pid, 'cmdline'), 'node\x00benign\x00');
  fs.symlinkSync('/', path.join(pid, 'cwd'));
  return dir;
}

// A fake proc root holding a single readable process whose cwd is inside `targetDir`.
function fakeProcUsing(targetDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-proc-'));
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const pid = '4242';
  const pd = path.join(root, pid);
  fs.mkdirSync(pd, { recursive: true });
  fs.writeFileSync(path.join(pd, 'stat'),
    `${pid} (holder) S 1 ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 123456 1000 10 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`);
  fs.writeFileSync(path.join(pd, 'status'), `Uid:\t${uid}\t${uid}\t0\t0\nGid:\t0\t0\t0\t0\n`);
  fs.symlinkSync(targetDir, path.join(pd, 'cwd'));
  return root;
}

test('a CACHEDIR.TAG-marked ignored target is removed and its size reported', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const proc = emptyProc();
  const r = A.cleanArtifacts(repo, { procRoot: proc });
  const rm = removedPath(r);
  assert.ok(rm.path.endsWith('/target'), `removed ${rm.path}`);
  assert.strictEqual(fs.existsSync(t), false, 'target directory is gone');
  assert.ok(rm.bytes > 0, `reported a positive size (${rm.bytes})`);
  assert.strictEqual(r.freed_bytes, rm.bytes, 'freed_bytes equals the removed size');
  assert.strictEqual(r.kept.length, 0, 'nothing kept');
  assert.strictEqual(typeof r.ms, 'number');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(proc, { recursive: true, force: true });
});

test('a nested target at depth is found and removed', () => {
  const repo = mkrepo();
  const nested = path.join(repo, 'crate', 'src', 'target');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'CACHEDIR.TAG'), '# tag\n');
  write(path.join(nested, 'd', 'a.o'), 'y'.repeat(1000));
  fs.writeFileSync(path.join(repo, '.gitignore'), 'crate/src/target/\n');
  const proc = emptyProc();
  const r = A.cleanArtifacts(repo, { procRoot: proc });
  const rm = removedPath(r);
  assert.ok(rm.path === nested, `removed ${rm.path} (want ${nested})`);
  assert.strictEqual(fs.existsSync(nested), false);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(proc, { recursive: true, force: true });
});

test('target not ignored is kept (not_ignored)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo, { ignored: false }); // marker present, but not in .gitignore
  const r = A.cleanArtifacts(repo);
  assert.strictEqual(reasonFor(r, '/target'), 'not_ignored');
  assert.strictEqual(fs.existsSync(t), true, 'target is left in place');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('target containing a tracked file is kept (has_tracked_files)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo, { tracked: true, ignored: true });
  const r = A.cleanArtifacts(repo);
  assert.strictEqual(reasonFor(r, '/target'), 'has_tracked_files');
  assert.strictEqual(fs.existsSync(path.join(t, 'f.o')), true);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('an ignored target with no marker file is kept (no_marker)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo, { marker: false, ignored: true });
  const r = A.cleanArtifacts(repo);
  assert.strictEqual(reasonFor(r, '/target'), 'no_marker');
  assert.strictEqual(fs.existsSync(t), true);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('a node_modules symlink is kept (symlink) and its external target is untouched', () => {
  const repo = mkrepo();
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-shared-'));
  const realFile = path.join(shared, 'realfile.txt');
  fs.writeFileSync(realFile, 'keep-me\n');
  fs.symlinkSync(shared, path.join(repo, 'node_modules'));
  const r = A.cleanArtifacts(repo);
  assert.strictEqual(reasonFor(r, '/node_modules'), 'symlink');
  assert.ok(fs.lstatSync(path.join(repo, 'node_modules')).isSymbolicLink(), 'the link itself is not removed');
  assert.strictEqual(fs.readFileSync(realFile, 'utf8'), 'keep-me\n', 'the external directory is unchanged');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(shared, { recursive: true, force: true });
});

test('a directory a process is using is kept (in_use) via the reused safe-delete check', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const procRoot = fakeProcUsing(t);
  try {
    const r = A.cleanArtifacts(repo, { procRoot });
    assert.strictEqual(reasonFor(r, '/target'), 'in_use');
    assert.strictEqual(fs.existsSync(t), true, 'the in-use target is not removed');
    assert.strictEqual(r.removed.length, 0);
  } finally {
    fs.rmSync(procRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('non-artifacts are untouched: out-of-list dist, an ignored note file, and uncommitted changes', () => {
  const repo = mkrepo();
  // uncommitted modification to a tracked file
  const tracked = path.join(repo, 'README.md');
  fs.writeFileSync(tracked, 'root edited\n');
  // out-of-list build output (dist)
  write(path.join(repo, 'dist', 'app.js'), 'module.exports=1\n');
  // an ignored note file (a file, not a listed directory)
  write(path.join(repo, 'notes.md'), 'scratch\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'target/\nnotes.md\n');
  makeTarget(repo); // a cleanly removable target proves the clean ran

  const proc = emptyProc();
  const r = A.cleanArtifacts(repo, { procRoot: proc });
  assert.strictEqual(r.removed.length, 1, 'the target was removed');
  assert.ok(r.removed[0].path.endsWith('/target'));
  assert.strictEqual(fs.readFileSync(tracked, 'utf8'), 'root edited\n', 'the uncommitted change is preserved');
  assert.strictEqual(fs.readFileSync(path.join(repo, 'dist', 'app.js'), 'utf8'), 'module.exports=1\n', 'out-of-list dist is untouched');
  assert.strictEqual(fs.readFileSync(path.join(repo, 'notes.md'), 'utf8'), 'scratch\n', 'the ignored note file is untouched');
  assert.strictEqual(r.kept.length, 0, 'the untouched non-artifacts are not reported as kept');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(proc, { recursive: true, force: true });
});

test('--dry-run evaluates the gates but removes nothing', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const proc = emptyProc();
  const r = A.cleanArtifacts(repo, { dryRun: true, procRoot: proc });
  assert.strictEqual(fs.existsSync(t), true, 'the target still exists after a dry-run');
  assert.ok(r.removed.length === 1 && r.removed[0].path.endsWith('/target'), 'the would-be removal is reported');
  assert.ok(r.freed_bytes > 0, 'the potential freed bytes are reported');
  // and the same dir is really removed on the non-dry-run pass
  const r2 = A.cleanArtifacts(repo, { procRoot: proc });
  assert.strictEqual(fs.existsSync(t), false, 'a real clean then removes it');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(proc, { recursive: true, force: true });
});

test('a worktree with no artifact directories is a no-op with an empty report', () => {
  const repo = mkrepo();
  const r = A.cleanArtifacts(repo);
  assert.deepStrictEqual(r.removed, []);
  assert.deepStrictEqual(r.kept, []);
  assert.strictEqual(r.freed_bytes, 0);
  assert.strictEqual(typeof r.ms, 'number');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('the CLI `clean <worktree>` prints one line of JSON', () => {
  const repo = mkrepo();
  makeTarget(repo);
  const proc = emptyProc();
  const out = spawnSync(process.execPath, [path.join(__dirname, 'worktree-artifacts.js'), 'clean', repo], {
    encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1', AUTOPILOT_TEST_PROC_ROOT: proc },
  });
  assert.strictEqual(out.status, 0, `cli rc=${out.status} stderr=${out.stderr}`);
  const lines = out.stdout.trim().split('\n');
  assert.strictEqual(lines.length, 1, 'the CLI prints exactly one line');
  const j = JSON.parse(lines[0]);
  assert.ok(Array.isArray(j.removed) && Array.isArray(j.kept), 'one-line JSON carries removed[] and kept[]');
  assert.ok(j.removed.length === 1 && j.removed[0].path.endsWith('/target'));
  assert.strictEqual(typeof j.freed_bytes, 'number');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(proc, { recursive: true, force: true });
});

test('the CLI `clean <worktree> --dry-run` removes nothing and still prints JSON', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const proc = emptyProc();
  const out = spawnSync(process.execPath, [path.join(__dirname, 'worktree-artifacts.js'), 'clean', repo, '--dry-run'], {
    encoding: 'utf8',
    env: { ...process.env, AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1', AUTOPILOT_TEST_PROC_ROOT: proc },
  });
  assert.strictEqual(out.status, 0, `cli rc=${out.status} stderr=${out.stderr}`);
  const j = JSON.parse(out.stdout.trim());
  assert.strictEqual(fs.existsSync(t), true, '--dry-run left the target in place');
  assert.ok(Array.isArray(j.removed) && Array.isArray(j.kept) && typeof j.freed_bytes === 'number');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(proc, { recursive: true, force: true });
});

test('the CLI proc-root seam moves the scan off the host /proc (allow flag set)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const using = fakeProcUsing(t);
  const quiet = emptyProc();
  try {
    const base = [path.join(__dirname, 'worktree-artifacts.js'), 'clean', repo];
    const withHolder = spawnSync(process.execPath, base, {
      encoding: 'utf8',
      env: { ...process.env, AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1', AUTOPILOT_TEST_PROC_ROOT: using },
    });
    assert.strictEqual(withHolder.status, 0, `cli rc=${withHolder.status} stderr=${withHolder.stderr}`);
    let j = JSON.parse(withHolder.stdout.trim());
    assert.strictEqual(j.kept.length, 1, 'the holder from the fake root keeps the target');
    assert.strictEqual(j.kept[0].reason, 'in_use');
    assert.strictEqual(fs.existsSync(t), true, 'a kept target is not removed');
    const quietRun = spawnSync(process.execPath, base, {
      encoding: 'utf8',
      env: { ...process.env, AUTOPILOT_TEST_ALLOW_HETERO_SEAMS: '1', AUTOPILOT_TEST_PROC_ROOT: quiet },
    });
    assert.strictEqual(quietRun.status, 0, `cli rc=${quietRun.status} stderr=${quietRun.stderr}`);
    j = JSON.parse(quietRun.stdout.trim());
    assert.strictEqual(j.removed.length, 1, 'a benign fake root removes it — the scan really left the host /proc');
    assert.strictEqual(fs.existsSync(t), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(using, { recursive: true, force: true });
    fs.rmSync(quiet, { recursive: true, force: true });
  }
});
