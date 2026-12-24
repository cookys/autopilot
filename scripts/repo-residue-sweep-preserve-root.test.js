'use strict';

// Fixture coverage for `repo-residue-sweep.js preserve --root <dir> --out <dir>`: the orphan-dir
// backup flow over scripts/lib/orphan-backup.js. Filesystem-only fixtures; no git repo is needed
// (an orphan dir is exactly one whose `.git` file points at a gitdir that does not exist).
//
// preserve --root never deletes: every case re-asserts the source tree is unchanged.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SWEEP = path.join(__dirname, 'repo-residue-sweep.js');
const SAFE_DELETE = path.join(__dirname, 'lib', 'safe-delete.js');

const tmpRoots = [];
process.on('exit', () => {
  for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ } }
});

function tmpdir(label) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `preserve-root-${label}-`));
  tmpRoots.push(d);
  return d;
}

function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// A minimal complete fake proc table (the same shape the sweep tests build):
// one readable pid whose cwd is outside every fixture dir, plus a self/ mirror
// with a mountinfo copy. The judge then runs without the host's real /proc,
// whose transiently unreadable processes turned the verdict into use_unknown
// about one run in seven — the flake this fixture removes.
function fakeProcRoot(dir) {
  const proc = path.join(dir, 'proc');
  const self = path.join(proc, 'self');
  fs.mkdirSync(self, { recursive: true });
  fs.writeFileSync(path.join(self, 'mountinfo'), fs.readFileSync('/proc/self/mountinfo'));
  fs.mkdirSync(path.join(self, 'ns'), { recursive: true });
  const pid = path.join(proc, '1');
  fs.mkdirSync(pid, { recursive: true });
  fs.writeFileSync(path.join(pid, 'stat'), '123 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n');
  fs.writeFileSync(path.join(pid, 'cmdline'), 'node\0fake\0');
  fs.writeFileSync(path.join(pid, 'maps'), '');
  fs.writeFileSync(path.join(pid, 'mountinfo'), fs.readFileSync('/proc/self/mountinfo'));
  fs.mkdirSync(path.join(pid, 'fd'), { recursive: true });
  fs.symlinkSync(path.join(self, 'ns'), path.join(pid, 'ns'));
  fs.symlinkSync('/bin/true', path.join(pid, 'exe'));
  fs.symlinkSync('/', path.join(pid, 'cwd'));
  fs.writeFileSync(path.join(pid, 'status'), `Name:\tfake\nState:\tS (sleeping)\nUid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`);
  return proc;
}

function makeOrphan(root, name, files = { 'a.txt': 'x\n' }) {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  // A gitdir target that does not exist: the parent repo is gone.
  fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.join(root, '..', 'gone', '.git', 'worktrees', name)}\n`);
  for (const [k, v] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, k)), { recursive: true });
    fs.writeFileSync(path.join(d, k), v);
  }
  return d;
}

function preserve(root, out, args = []) {
  const r = spawnSync(process.execPath, [SWEEP, 'preserve', '--root', root, '--out', out, ...args],
    { encoding: 'utf8' });
  let report = null;
  if (r.stdout.trim()) report = JSON.parse(r.stdout.trim().split('\n')[0]);
  return { ...r, report };
}

function readManifest(out) {
  const f = path.join(out, 'orphan-dirs.jsonl');
  if (!fs.existsSync(f)) return { file: f, lines: [] };
  return {
    file: f,
    lines: fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  };
}

function treeSnapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `link|${fs.readlinkSync(abs)}`;
      else if (st.isDirectory()) { out[r] = 'dir'; walk(abs, r); }
      // Never read a non-regular entry: a fifo blocks readFileSync until a writer appears.
      else if (st.isFile()) out[r] = `file|${sha256hex(fs.readFileSync(abs))}`;
      else out[r] = 'other';
    }
  };
  walk(dir, '');
  return out;
}

test('preserve --root backs up every orphan and the manifest sha256 matches each archive', () => {
  const base = tmpdir('manifest');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  const one = makeOrphan(root, 'lane-one', { 'a.txt': 'one\n', 'sub/b.txt': 'two\n' });
  const two = makeOrphan(root, 'lane-two', { 'c.txt': 'three\n' });
  fs.mkdirSync(path.join(root, 'not-orphan'));
  fs.writeFileSync(path.join(root, 'not-orphan', 'keep.txt'), 'not an orphan\n');

  const r = preserve(root, out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.command, 'preserve');
  assert.equal(r.report.backed_up, 2, JSON.stringify(r.report));
  assert.equal(r.report.foreign_listed, 0);
  assert.equal(r.report.failed, 0);

  const { file, lines } = readManifest(out);
  assert.equal(lines.length, 2, 'one JSONL line per backed-up orphan');
  const byPath = new Map(lines.map((l) => [l.path, l]));
  for (const dir of [one, two]) {
    const line = byPath.get(dir);
    assert.ok(line, `the manifest names ${dir}`);
    assert.equal(line.kind, 'orphan-dir', 'the kind is orphan-dir');
    assert.equal(line.owner_uid, process.getuid(), 'the line carries the owner uid');
    assert.ok(line.restore.includes('tar -xzf'), 'the line carries a restore command');
    assert.equal(fs.existsSync(line.backup.archive), true, 'the archive exists');
    assert.equal(line.backup.sha256, sha256hex(fs.readFileSync(line.backup.archive)),
      'the manifest sha256 equals the archive digest');
    assert.equal(path.dirname(line.backup.archive), out, 'the archive lands in --out');
  }
  const oneLine = byPath.get(one);
  assert.equal(oneLine.backup.archive, path.join(out, 'lane-one.tar.gz'),
    'the archive is named after the dir');
  assert.equal(fs.existsSync(path.join(out, 'lane-one.tar.gz')), true, 'the archive is named after the dir');
});

test('preserve --root never deletes: the source tree is byte-identical after the run', () => {
  const base = tmpdir('untouched');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  const dir = makeOrphan(root, 'lane-keep', { 'a.txt': 'keep\n', 'sub/b.txt': 'me\n' });
  fs.symlinkSync('/etc/hostname', path.join(dir, 'link'));
  const before = treeSnapshot(root);

  const r = preserve(root, out);

  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(treeSnapshot(root), before, 'preserve --root changed nothing under --root');
  assert.equal(fs.existsSync(path.join(dir, '.autopilot-worktree.lock')), false,
    'no lock file was created inside the orphan');
});

test('the preserve --root manifest is directly consumable by safe-delete judge --list', () => {
  const base = tmpdir('safe-delete');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  makeOrphan(root, 'lane-sd', { 'a.txt': 'payload\n' });

  const r = preserve(root, out);
  assert.equal(r.status, 0, r.stderr);
  const { file, lines } = readManifest(out);
  assert.equal(lines.length, 1);

  const judge = spawnSync(process.execPath,
    [SAFE_DELETE, 'judge', '--repo', root, '--list', file, '--json', '--test-proc-root', fakeProcRoot(base)],
    { encoding: 'utf8' });
  assert.equal(judge.status, 0, judge.stderr);
  const rows = judge.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows.length, 1, judge.stdout);
  assert.equal(rows[0].kind, 'orphan-dir');
  // The fake proc root makes the use verdict deterministic: the orphan is
  // accepted on every host (a real /proc with transiently unreadable
  // processes used to flip this between deletable and needs_root_query /
  // use_unknown, which red about one run in seven).
  assert.equal(rows[0].deletable, true, `safe-delete accepts the manifest row (reasons: ${JSON.stringify(rows[0].reasons)})`);
  assert.equal(fs.existsSync(path.join(root, 'lane-sd')), true, 'judge mode deletes nothing');
});

test("preserve --root lists another account's dirs without backing them up", (t) => {
  if (typeof process.geteuid !== 'function' || process.geteuid() !== 0) {
    t.skip('chown to another uid needs root');
    return;
  }
  const base = tmpdir('foreign');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  const mine = makeOrphan(root, 'lane-mine', { 'a.txt': 'mine\n' });
  const theirs = makeOrphan(root, 'lane-theirs', { 'a.txt': 'theirs\n' });
  fs.chownSync(theirs, 1, 1); // uid 1 is not the uid this test runs as under root (0)
  const before = treeSnapshot(root);

  const r = preserve(root, out);

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.backed_up, 1, JSON.stringify(r.report));
  assert.equal(r.report.foreign_listed, 1, JSON.stringify(r.report));
  assert.equal(r.report.foreign[0].path, theirs);
  assert.equal(r.report.foreign[0].owner_uid, 1);
  const { lines } = readManifest(out);
  assert.deepEqual(lines.map((l) => l.path), [mine], 'only the same-uid orphan is in the delete list');
  assert.equal(fs.existsSync(path.join(out, 'lane-theirs.tar.gz')), false, 'no archive for the foreign dir');
  assert.deepEqual(treeSnapshot(root), before, 'the foreign dir is untouched');
});

test('preserve --root reports a failed backup, keeps the directory and writes no manifest line for it', () => {
  const base = tmpdir('failed');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  const good = makeOrphan(root, 'lane-good', { 'a.txt': 'good\n' });
  const fifoDir = makeOrphan(root, 'lane-fifo', { 'a.txt': 'fifo inside\n' });
  const mk = spawnSync('mkfifo', [path.join(fifoDir, 'pipe')]);
  assert.equal(mk.status, 0, `mkfifo worked: ${mk.stderr}`);
  const before = treeSnapshot(root);

  const r = preserve(root, out);

  assert.equal(r.status, 1, `a failed backup is reported (stderr: ${r.stderr})`);
  assert.equal(r.report.backed_up, 1, JSON.stringify(r.report));
  assert.equal(r.report.failed, 1, JSON.stringify(r.report));
  assert.equal(r.report.failures[0].path, fifoDir);
  assert.equal(r.report.failures[0].why, 'unsupported_entry', 'the reason names the backup failure');
  const { lines } = readManifest(out);
  assert.deepEqual(lines.map((l) => l.path), [good], 'only the successful backup is in the delete list');
  assert.deepEqual(treeSnapshot(root), before, 'the failed directory is kept, content unchanged');
  assert.equal(fs.lstatSync(path.join(fifoDir, 'pipe')).isFIFO(), true, 'the fifo survived');
});

test('preserve --root with no orphans writes an empty manifest and exits 0', () => {
  const base = tmpdir('empty');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  fs.mkdirSync(path.join(root, 'plain-dir'), { recursive: true });

  const r = preserve(root, out);

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.backed_up, 0, JSON.stringify(r.report));
  const { file, lines } = readManifest(out);
  assert.equal(fs.existsSync(file), true, 'the manifest exists');
  assert.deepEqual(lines, [], 'the manifest is empty');
});

test("preserve --root usage: --out is required and only --out combines with --root", () => {
  const base = tmpdir('usage');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  makeOrphan(root, 'lane-u', { 'a.txt': 'x\n' });

  const noOut = spawnSync(process.execPath, [SWEEP, 'preserve', '--root', root], { encoding: 'utf8' });
  assert.equal(noOut.status, 2, noOut.stderr);
  assert.match(noOut.stderr, /--out/);

  const extra = spawnSync(process.execPath, [SWEEP, 'preserve', '--root', root, '--out', out, '--yes'], { encoding: 'utf8' });
  assert.equal(extra.status, 2, extra.stderr);
  assert.match(extra.stderr, /preserve --root takes only --out and --json/);

  const withRepo = spawnSync(process.execPath, [SWEEP, 'preserve', '--root', root, '--out', out, '--repo', root], { encoding: 'utf8' });
  assert.equal(withRepo.status, 2, withRepo.stderr);
  assert.match(withRepo.stderr, /do not take --repo/);
});

// ── residued7-1224 #7: the preserve output never lands under a scanned root �

test('preserve --root refuses an --out under the scan root: directly, through a symlink and via a missing subdir', () => {
  const base = tmpdir('under-root');
  const root = path.join(base, 'scratch');
  fs.mkdirSync(root, { recursive: true });
  makeOrphan(root, 'lane-under', { 'a.txt': 'x\n' });
  const before = treeSnapshot(root);

  // (a) directly under the root
  const direct = path.join(root, 'out');
  const r = preserve(root, direct);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /refusing to write output there/);
  assert.equal(fs.existsSync(direct), false, 'nothing was created');
  assert.deepEqual(treeSnapshot(root), before, 'the scanned tree is untouched');

  // (b) the path reaches the root through a symlink alias
  fs.symlinkSync(root, path.join(base, 'rootlink'), 'dir');
  const viaLink = path.join(base, 'rootlink', 'sub-out');
  const r2 = preserve(root, viaLink);
  assert.equal(r2.status, 1, r2.stderr);
  assert.match(r2.stderr, /refusing to write output there/);
  assert.equal(fs.existsSync(path.join(root, 'sub-out')), false, 'the symlinked path is resolved before anything is created');

  // (c) a not-yet-existing tail under the root is resolved through its ancestor
  const future = path.join(root, 'future', 'out');
  const r3 = preserve(root, future);
  assert.equal(r3.status, 1, r3.stderr);
  assert.match(r3.stderr, /refusing to write output there/);
  assert.equal(fs.existsSync(path.join(root, 'future')), false, 'the missing tail is not created');
});

test('preserve --root refuses to overwrite an existing manifest and leaves its content unchanged', () => {
  const base = tmpdir('manifest-exists');
  const root = path.join(base, 'scratch');
  const out = path.join(base, 'out');
  fs.mkdirSync(out, { recursive: true });
  makeOrphan(root, 'lane-m', { 'a.txt': 'x\n' });
  const manifest = path.join(out, 'orphan-dirs.jsonl');
  fs.writeFileSync(manifest, '{"sentinel":true}\n');

  const r = preserve(root, out);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /already exists; refusing to overwrite it/);
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"sentinel":true}\n', 'the manifest is untouched');
});

test('residued7 #7 negative control: without the under-root refusal the output is written inside the scanned tree', () => {
  const base = tmpdir('under-root-nc');
  const root = path.join(base, 'scratch');
  fs.mkdirSync(root, { recursive: true });
  makeOrphan(root, 'lane-nc', { 'a.txt': 'x\n' });
  // The mutant copy lives in this test's own tmp dir under a name unique to this file — the two
  // sweep-mutant negative controls run concurrently under node --test and must not share a path
  // in the source tree (residued9-1224). Siblings of scripts/ are symlinked in so the copy's
  // ./lib requires and __dirname spawns keep resolving; cleanup removes only this dir.
  const mutantDir = path.join(base, 'mutant');
  fs.mkdirSync(mutantDir, { recursive: true });
  const mutantFile = path.join(mutantDir, 'repo-residue-sweep.under-root-mutant.js');
  try {
    const source = fs.readFileSync(SWEEP, 'utf8');
    const anchor = '  if (underRealPath(outResolved.real, rootReal)) {';
    assert.ok(source.includes(anchor), 'mutant anchor not found');
    fs.writeFileSync(mutantFile, source.replace(anchor, '  if (false) {'));
    for (const entry of fs.readdirSync(__dirname, { withFileTypes: true })) {
      if (entry.name === path.basename(mutantFile)) continue;
      fs.symlinkSync(path.join(__dirname, entry.name), path.join(mutantDir, entry.name), entry.isDirectory() ? 'dir' : 'file');
    }
    // The copy's parent-relative requires (../src/engine/*) resolve through a src symlink
    // at the tmp root — the same layout the real scripts/ dir sits in.
    fs.symlinkSync(path.join(__dirname, '..', 'src'), path.join(base, 'src'), 'dir');
    const out = path.join(root, 'out');
    const r = spawnSync(process.execPath, [mutantFile, 'preserve', '--root', root, '--out', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(out), true, 'without the check the output lands under the scanned root');
    assert.equal(fs.existsSync(path.join(out, 'orphan-dirs.jsonl')), true);
  } finally {
    fs.rmSync(mutantDir, { recursive: true, force: true });
  }
});
