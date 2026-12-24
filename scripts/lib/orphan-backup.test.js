'use strict';

// Fixture coverage for scripts/lib/orphan-backup.js — the pack / read-back / publish half of the
// former one-shot archive CLI, now called as backupDir(dir, archiveDir).
//
// Every case runs in a temp dir under os.tmpdir(); nothing here reads or writes a real repo, a
// real worktree or a real archive. backupDir never deletes: every failing case below also asserts
// the original directory survives.
//
// Negative controls mutate a COPY of the lib written next to it (so its relative requires still
// resolve) and delete it on exit. The shipped file is never mutated.

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { spawnSync } = require('child_process');

const LIB = path.join(__dirname, 'orphan-backup.js');
const { backupDir, sha256File } = require(LIB);

const tmpRoots = [];
const mutants = new Set();

process.on('exit', () => {
  for (const f of mutants) { try { fs.rmSync(f, { force: true }); } catch { /* already gone */ } }
  for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ } }
});

function tmpdir(label) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `orphan-backup-${label}-`));
  tmpRoots.push(d);
  return d;
}

/** A fixture base with the backed-up directory `d` and the archive directory `out`. */
function fixture(label) {
  const base = tmpdir(label);
  const out = path.join(base, 'archive');
  const d = path.join(base, 'wt-orphan');
  fs.mkdirSync(d, { recursive: true });
  return { base, out, d };
}

function listing(dir) {
  if (!fs.existsSync(dir)) return null;
  const out = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      out.push(`${r}|${st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file'}|${st.size}`);
      if (st.isDirectory()) walk(abs, r);
    }
  };
  walk(dir, '');
  return out.join('\n');
}

function sha(p) {
  return require('crypto').createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// Full listing including content digests and exact mtimes for every file and directory (the
// root itself included), so a single write anywhere in the tree makes the comparison red.
function treeSnapshot(dir) {
  const out = {};
  const rootSt = fs.lstatSync(dir);
  out['.'] = `dir|${rootSt.mtimeMs}`;
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        out[r] = `link|${st.size}|${st.mtimeMs}|${fs.readlinkSync(abs)}`;
      } else if (st.isDirectory()) {
        out[r] = `dir|${st.mtimeMs}`;
        walk(abs, r);
      } else {
        out[r] = `file|${st.size}|${st.mtimeMs}|${sha(abs)}`;
      }
    }
  };
  walk(dir, '');
  return out;
}

// Per-file kind/content/link-target shape, ignoring mtimes (used for restore comparison).
function contentSnapshot(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `link|${fs.readlinkSync(abs)}`;
      else if (st.isDirectory()) { out[r] = 'dir'; walk(abs, r); }
      else out[r] = `file|${sha(abs)}`;
    }
  };
  walk(dir, '');
  return out;
}

function assertTreeUnchanged(dir, before) {
  assert.deepEqual(treeSnapshot(dir), before, 'original tree listing/content/mtimes unchanged');
}

function archivesIn(out) {
  return fs.existsSync(out) ? fs.readdirSync(out).filter((n) => n.endsWith('.tar.gz')) : [];
}

function tarList(p) {
  return spawnSync('tar', ['-tzf', p], { encoding: 'utf8' }).stdout;
}

/** A mutated copy of the lib, loaded as its own module. The copy sits next to the original so
 *  its `require('./...')` paths still resolve; it is removed on exit. */
function mutant(label, transform) {
  const src = fs.readFileSync(LIB, 'utf8');
  const out = transform(src);
  assert.notEqual(out, src, `mutation for ${label} did not change the source`);
  const file = path.join(__dirname, `orphan-backup-mutant-${label}.js`);
  fs.writeFileSync(file, out);
  mutants.add(file);
  delete require.cache[path.resolve(file)];
  return require(file);
}

// Corruption that a gzip reader must reject: a byte flipped inside the compressed stream. (Plain
// appended bytes are NOT enough — gzip reports "trailing garbage ignored" and tar still extracts.)
function corruptArchive(file) {
  const buf = fs.readFileSync(file);
  assert.ok(buf.length > 40, 'the archive is long enough to corrupt');
  buf[Math.floor(buf.length / 2)] ^= 0xff;
  fs.writeFileSync(file, buf);
}

// --- 1. the happy path: back up, verify, publish, never touch the source -------------------------

test('backupDir backs up, verifies and publishes without touching the source', () => {
  const f = fixture('happy');
  const d = f.d;
  fs.writeFileSync(path.join(d, 'src.txt'), 'tracked content\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'never committed\n');
  fs.symlinkSync('/etc/hostname', path.join(d, 'link'));
  const before = treeSnapshot(d);

  const res = backupDir(d, f.out);

  assert.equal(res.archive, path.join(f.out, 'wt-orphan.tar.gz'), 'the archive is published under the directory name');
  assert.equal(fs.existsSync(res.archive), true, 'the archive exists');
  assert.equal(res.sha256, sha(res.archive), 'the returned sha256 is the published archive digest');
  assert.ok(res.files >= 3, `the file count includes links (got ${res.files})`);
  assert.ok(res.bytes > 0, 'the byte total is recorded');
  assert.ok(res.restore.includes('tar -xzf'), 'the result carries a restore command');
  assertTreeUnchanged(d, before);
  assert.deepEqual(fs.readdirSync(f.base).sort(), ['archive', 'wt-orphan'],
    'nothing was created outside the archive directory');
  assert.deepEqual(fs.readdirSync(f.out).sort(), ['wt-orphan.tar.gz'],
    'the archive directory holds only the published archive');
  assert.equal(fs.existsSync(path.join(d, '.autopilot-worktree.lock')), false,
    'no lock file was created inside the original');

  const extracted = tmpdir('happy-restore');
  const r = spawnSync('tar', ['-xzf', res.archive, '-C', extracted], { encoding: 'utf8' });
  assert.equal(r.status, 0, `backup extract ran clean: ${r.stderr}`);
  assert.deepEqual(contentSnapshot(extracted), contentSnapshot(d),
    'the backup restores the original file for file');
});

test('the restore command reproduces the original, including odd names and links', () => {
  const f = fixture('restore');
  const d = f.d;
  fs.writeFileSync(path.join(d, 'src.txt'), 'tracked\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'untracked\n');
  fs.symlinkSync('/etc/hostname', path.join(d, 'link'));
  const odd = 'weird name\nwith newline.txt';
  fs.writeFileSync(path.join(d, odd), 'odd\n');
  const before = treeSnapshot(d);

  const res = backupDir(d, f.out);
  assertTreeUnchanged(d, before);

  // The restore command targets the original path; running it over the still-existing directory
  // must rewrite it with byte-identical content.
  const r = spawnSync('sh', ['-c', res.restore], { encoding: 'utf8' });
  assert.equal(r.status, 0, `restore ran clean: ${r.stderr}`);
  const entries = fs.readdirSync(d).sort();
  assert.deepEqual(entries, ['link', 'src.txt', 'untracked.txt', odd].sort(),
    `the restored tree holds exactly the original entries (got ${JSON.stringify(entries)})`);
  assert.equal(fs.readFileSync(path.join(d, 'src.txt'), 'utf8'), 'tracked\n', 'the file survived');
  assert.equal(fs.readFileSync(path.join(d, 'untracked.txt'), 'utf8'), 'untracked\n', 'the untracked file survived');
  assert.equal(fs.readFileSync(path.join(d, odd), 'utf8'), 'odd\n', 'the odd-named file survived');
  assert.equal(fs.readlinkSync(path.join(d, 'link')), '/etc/hostname', 'the link is still a link, not a copy');
});

// --- 2. build output -----------------------------------------------------------------------------

test('rebuildable build output is kept out of the archive', () => {
  const f = fixture('build');
  const d = f.d;
  fs.mkdirSync(path.join(d, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(d, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(4096));
  fs.writeFileSync(path.join(d, 'real.txt'), 'keep me\n');

  const res = backupDir(d, f.out);

  const listed = tarList(res.archive);
  assert.equal(listed.includes('node_modules'), false, 'node_modules is not in the archive');
  assert.ok(listed.includes('real.txt'), 'the real file is still archived');
});

test('a repo-declared build path is excluded too', () => {
  const f = fixture('declared');
  const d = f.d;
  fs.mkdirSync(path.join(d, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autopilot', 'build-artifacts.json'), JSON.stringify({ paths: ['courier/target'] }));
  fs.mkdirSync(path.join(d, 'courier', 'target'), { recursive: true });
  fs.writeFileSync(path.join(d, 'courier', 'target', 'big.o'), 'y'.repeat(2048));

  const res = backupDir(d, f.out);

  const listed = tarList(res.archive);
  assert.equal(listed.includes('courier/target'), false, 'the declared build path is not archived');
  assert.ok(listed.includes('.autopilot/build-artifacts.json'), 'the declaration itself is archived');
});

// --- 3. verification failures keep the original ----------------------------------------------------

test('a corrupted archive fails verification: the original is kept and nothing is published', () => {
  const f = fixture('corrupt');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
  const before = treeSnapshot(f.d);

  // Inject after the pack, before the read-back.
  const mod = mutant('corrupt', (src) => src.replace(
    'const verified = verifyArchive(staged, dir, packed);',
    'corruptArchive(staged);\n  const verified = verifyArchive(staged, dir, packed);',
  ).replace('function listingSignature(', 'function corruptArchive(p) { const b = require("fs").readFileSync(p); b[Math.floor(b.length / 2)] ^= 0xff; require("fs").writeFileSync(p, b); }\nfunction listingSignature('));

  let err;
  try { mod.backupDir(f.d, f.out); } catch (e) { err = e; }

  assert.ok(err, 'the backup failed');
  assert.match(err.why, /verify_failed/, 'the reason is the read-back verification');
  assertTreeUnchanged(f.d, before);
  assert.deepEqual(archivesIn(f.out), [], 'no corrupt archive was published');
});

test('a file added to the original after packing fails the backup', () => {
  const f = fixture('raced');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');

  // Inject: a new file appears between the pack and the re-read.
  const mod = mutant('raced', (src) => src.replace(
    'const recheck = walkTree(dir, excludeRel);',
    'require("fs").writeFileSync(require("path").join(dir, "late.txt"), "appeared during pack\\n");\n  const recheck = walkTree(dir, excludeRel);',
  ));

  let err;
  try { mod.backupDir(f.d, f.out); } catch (e) { err = e; }

  assert.ok(err, 'the backup failed');
  assert.match(err.why, /changed_during_pack/, 'the reason names the re-read');
  assert.equal(fs.existsSync(path.join(f.d, 'late.txt')), true, 'the late file survived in the original');
  assert.deepEqual(archivesIn(f.out), [], 'no archive was published');
});

test('a content swap of the same length is caught by the sha256 comparison', () => {
  const f = fixture('swap');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'original content\n');

  // Inject: the archive is repacked from a directory whose file differs only in content, at the
  // same length. Only a per-file digest can tell these apart.
  const mod = mutant('swap', (src) => src.replace(
    'const verified = verifyArchive(staged, dir, packed);',
    'require("fs").writeFileSync(require("path").join(dir, "a.txt"), "REPLACED content\\n");\n  const verified = verifyArchive(staged, dir, packed);',
  ));

  let err;
  try { mod.backupDir(f.d, f.out); } catch (e) { err = e; }

  assert.ok(err, 'the backup failed');
  assert.match(err.why, /verify_failed|changed_during_pack/, 'the reason is the read-back or the re-read');
  assert.deepEqual(archivesIn(f.out), [], 'no archive was published');
});

// --- 4. symlinks -----------------------------------------------------------------------------------

test('a symlink pointing outside the tree is archived as a link and its target is untouched', () => {
  const f = fixture('outside-link');
  const outside = path.join(f.base, 'outside-target.txt');
  fs.writeFileSync(outside, 'do not touch\n');
  fs.symlinkSync(outside, path.join(f.d, 'escape'));
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
  const beforeOutside = sha(outside);

  const res = backupDir(f.d, f.out);

  assert.equal(fs.existsSync(outside), true, 'the file outside the tree still exists');
  assert.equal(sha(outside), beforeOutside, 'the file outside the tree is unchanged');

  const extracted = tmpdir('outside-restore');
  const r = spawnSync('tar', ['-xzf', res.archive, '-C', extracted], { encoding: 'utf8' });
  assert.equal(r.status, 0, `extract ran clean: ${r.stderr}`);
  assert.ok(fs.lstatSync(path.join(extracted, 'escape')).isSymbolicLink(), 'the extracted entry is a link, not a copy');
  assert.equal(fs.readlinkSync(path.join(extracted, 'escape')), outside, 'the link target is preserved');
});

// --- 5. re-running is safe -------------------------------------------------------------------------

test('a re-run makes a fresh archive instead of trusting the existing one', () => {
  const f = fixture('rerun');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'first run content\n');

  const first = backupDir(f.d, f.out);
  assert.equal(first.archive, path.join(f.out, 'wt-orphan.tar.gz'));

  // The directory content changes; the tool must pack and verify afresh rather than accept the
  // archive already sitting there.
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'second run content\n');
  fs.writeFileSync(path.join(f.d, 'extra.txt'), 'new\n');
  const before = sha(first.archive);

  const second = backupDir(f.d, f.out);

  assert.equal(sha(first.archive), before, 'the existing archive is left byte-identical');
  assert.notEqual(second.archive, first.archive, 'the new archive has a different name');
  assert.match(path.basename(second.archive), /^wt-orphan\.\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/);
  const listed = tarList(second.archive);
  assert.ok(listed.includes('extra.txt'), 'the new archive holds the CURRENT tree, not the old one');
});

test('two runs on the same directory write two differently named backups and leave the old one unchanged', () => {
  const f = fixture('backup-rerun');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'same content\n');

  const first = backupDir(f.d, f.out);
  const firstSha = sha(first.archive);
  assert.equal(archivesIn(f.out).length, 1);

  const second = backupDir(f.d, f.out);

  assert.notEqual(second.archive, first.archive, 'the second backup has a different filename');
  assert.equal(archivesIn(f.out).length, 2, 'both backups exist');
  assert.equal(fs.existsSync(first.archive), true, 'the old backup is still there');
  assert.equal(sha(first.archive), firstSha, 'the old backup is byte-identical');
});

test('an existing same-name archive is never overwritten; a fresh UTC-timestamped archive is written', () => {
  const f = fixture('collision');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'current\n');
  fs.mkdirSync(f.out, { recursive: true });
  const oldArchive = path.join(f.out, 'wt-orphan.tar.gz');
  fs.writeFileSync(oldArchive, 'older complete backup\n');
  const oldSha = sha(oldArchive);

  const res = backupDir(f.d, f.out);

  assert.equal(fs.readFileSync(oldArchive, 'utf8'), 'older complete backup\n',
    'the existing archive is byte-identical');
  assert.equal(sha(oldArchive), oldSha, 'the existing archive digest is unchanged');
  assert.notEqual(res.archive, oldArchive, 'the new archive has its own name');
  assert.match(path.basename(res.archive), /^wt-orphan\.\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/);
  assert.ok(tarList(res.archive).includes('a.txt'), 'the new archive holds the current directory');
});

// --- 6. unreadable and unsupported entries ----------------------------------------------------------

test('a directory with an unreadable subdirectory fails intact', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make the directory unreadable');
    return;
  }
  const f = fixture('unreadable');
  const locked = path.join(f.d, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'secret.txt'), 'keep\n');
  fs.chmodSync(locked, 0o000);
  let err;
  try {
    err = (() => { try { backupDir(f.d, f.out); return null; } catch (e) { return e; } })();
  } finally {
    try { fs.chmodSync(locked, 0o755); } catch { /* already gone */ }
  }
  assert.ok(err, 'the backup failed');
  assert.equal(err.why, 'unreadable_entry', 'the reason names the unreadable entry');
  assert.equal(fs.existsSync(locked), true, 'the unreadable subdirectory survived');
  assert.equal(fs.readFileSync(path.join(locked, 'secret.txt'), 'utf8'), 'keep\n',
    'the original content is unchanged');
});

test('an unreadable excluded build tree fails instead of reporting zero bytes', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make the directory unreadable');
    return;
  }
  const f = fixture('treebytes');
  const locked = path.join(f.d, 'node_modules', 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'huge.bin'), 'x'.repeat(4096));
  fs.writeFileSync(path.join(f.d, 'real.txt'), 'keep\n');
  fs.chmodSync(locked, 0o000);
  let err;
  try {
    err = (() => { try { backupDir(f.d, f.out); return null; } catch (e) { return e; } })();
  } finally {
    try { fs.chmodSync(locked, 0o755); } catch { /* already gone */ }
  }
  assert.ok(err, 'the backup failed');
  assert.equal(err.why, 'unreadable_entry', 'the reason is unreadable_entry');
  assert.equal(fs.existsSync(f.d), true, 'the directory survived');
});

test('a directory containing a fifo fails as unsupported', () => {
  const f = fixture('fifo');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
  const fifo = path.join(f.d, 'pipe');
  const mk = spawnSync('mkfifo', [fifo]);
  assert.equal(mk.status, 0, `mkfifo worked: ${mk.stderr}`);

  let err;
  try { backupDir(f.d, f.out); } catch (e) { err = e; }

  assert.ok(err, 'the backup failed');
  assert.equal(err.why, 'unsupported_entry', 'the reason names the unsupported entry');
  assert.equal(fs.existsSync(f.d), true, 'the directory survived');
  assert.equal(fs.lstatSync(fifo).isFIFO(), true, 'the fifo survived');
});

// --- 7. preserved content ---------------------------------------------------------------------------

test('.git pointer and .scratch content are archived', () => {
  const f = fixture('keep-dot');
  const d = f.d;
  fs.writeFileSync(path.join(d, '.git'), 'gitdir: /gone/.git/worktrees/wt-orphan\n');
  fs.mkdirSync(path.join(d, '.scratch', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, '.scratch', 'sub', 'work.txt'), 'scratch work\n');
  fs.writeFileSync(path.join(d, 'real.txt'), 'real\n');

  const res = backupDir(d, f.out);

  const listed = tarList(res.archive).split('\n');
  assert.ok(listed.includes('.git'), '.git is in the archive');
  assert.ok(listed.includes('.scratch/sub/work.txt'), '.scratch file is in the archive');

  const extracted = tmpdir('keep-dot-restore');
  const r = spawnSync('tar', ['-xzf', res.archive, '-C', extracted], { encoding: 'utf8' });
  assert.equal(r.status, 0, `extract ran clean: ${r.stderr}`);
  assert.equal(fs.readFileSync(path.join(extracted, '.git'), 'utf8'),
    'gitdir: /gone/.git/worktrees/wt-orphan\n', 'the .git pointer is identical');
  assert.equal(fs.readFileSync(path.join(extracted, '.scratch', 'sub', 'work.txt'), 'utf8'), 'scratch work\n',
    'the .scratch file is identical');
});

// --- 8. publish races --------------------------------------------------------------------------------

test('a competing archive created before publish is never overwritten; a fresh name is used', () => {
  const f = fixture('publish-race');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'payload\n');
  const baseArchive = path.join(f.out, 'wt-orphan.tar.gz');
  const rivalContent = 'someone else wrote this\n';
  let rivalPath = null;
  let rivalSha = null;

  const res = backupDir(f.d, f.out, {
    beforePublish(archivePath) {
      if (rivalPath) return;
      rivalPath = archivePath;
      fs.writeFileSync(archivePath, rivalContent);
      rivalSha = sha(archivePath);
    },
  });

  assert.equal(rivalPath, baseArchive, 'the first candidate is the base archive name');
  assert.equal(fs.readFileSync(baseArchive, 'utf8'), rivalContent, 'the rival content is untouched');
  assert.equal(sha(baseArchive), rivalSha, 'the rival sha256 is unchanged');
  assert.notEqual(res.archive, baseArchive, 'the new archive took a fresh name');
  assert.match(path.basename(res.archive), /^wt-orphan\.\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/);
  assert.ok(tarList(res.archive).includes('a.txt'), 'the fresh archive holds the current directory');
});

test('a backup corrupted during publish fails with published_sha256_mismatch', () => {
  const f = fixture('publish-corrupt');
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'payload\n');
  let corrupted = false;

  let err;
  try {
    backupDir(f.d, f.out, {
      afterPublish(archivePath) {
        if (corrupted) return;
        corrupted = true;
        corruptArchive(archivePath);
      },
    });
  } catch (e) { err = e; }

  assert.equal(corrupted, true, 'the publish-period corruption fired');
  assert.ok(err, 'the backup failed');
  assert.equal(err.why, 'published_sha256_mismatch', 'the published file digest no longer matches read-back');
  assert.equal(fs.readFileSync(path.join(f.d, 'a.txt'), 'utf8'), 'payload\n', 'the original content is intact');
  assert.deepEqual(archivesIn(f.out), [], 'the corrupted published backup was discarded');
});

test('a file added to the original during publish fails the backup', () => {
  const f = fixture('publish-late');
  const d = f.d;
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  let added = false;

  let err;
  try {
    backupDir(d, f.out, {
      beforePublish() {
        if (added) return;
        added = true;
        fs.writeFileSync(path.join(d, 'late.txt'), 'appeared during publish\n');
      },
    });
  } catch (e) { err = e; }

  assert.equal(added, true, 'the publish-period injection fired');
  assert.ok(err, 'the backup failed');
  assert.equal(err.why, 'changed_during_pack', 'the reason names the final re-walk');
  assert.equal(fs.existsSync(path.join(d, 'late.txt')), true, 'the new file survived');
  assert.deepEqual(archivesIn(f.out), [], 'the new backup was discarded');
});

// --- 9. NEGATIVE CONTROL: the read-back leg is load-bearing ------------------------------------------------

test('NEGATIVE CONTROL: removing the read-back verification turns the corrupt-archive case red', () => {
  // Same fixture, same corruption, two scripts. The shipped one fails; a mutant whose read-back
  // leg is replaced by `{ ok: true }` publishes an archive that does not hold the content. That
  // difference IS the control: the corrupt case is only green because the verification leg exists.
  const build = (label) => {
    const f = fixture(label);
    fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
    return f;
  };
  const CORRUPT_HELPER = 'function corruptNc(p) { const b = require("fs").readFileSync(p); '
    + 'b[Math.floor(b.length / 2)] ^= 0xff; require("fs").writeFileSync(p, b); }\n';
  const VERIFY_CALL = 'const verified = verifyArchive(staged, dir, packed);';

  // Shipped lib, with corruption injected right before the read-back.
  const fReal = build('nc-real');
  const realMod = mutant('nc-real', (src) => src
    .replace(VERIFY_CALL, `corruptNc(staged);\n  ${VERIFY_CALL}`)
    .replace('function listingSignature(', `${CORRUPT_HELPER}function listingSignature(`));
  let realErr = null;
  try { realMod.backupDir(fReal.d, fReal.out); } catch (e) { realErr = e; }

  // Mutant: same corruption, but the verdict is forced to ok, so nothing is ever compared.
  const fMut = build('nc-mut');
  const mutMod = mutant('nc-mut', (src) => src
    .replace(VERIFY_CALL, `corruptNc(staged);\n  const verified = { ok: true, sha256: sha256File(staged) };`)
    .replace('function listingSignature(', `${CORRUPT_HELPER}function listingSignature(`));
  let mutRes = null;
  let mutErr = null;
  try { mutRes = mutMod.backupDir(fMut.d, fMut.out); } catch (e) { mutErr = e; }

  assert.ok(realErr, 'shipped lib: corruption fails the backup');
  assert.match(realErr.why, /verify_failed/, 'the shipped reason is the read-back verification');
  assert.ok(mutRes, 'mutant: without the read-back verdict the same corruption publishes — the control goes red without it');
  assert.ok(mutRes.archive.startsWith(fMut.out), 'the mutant published the corrupt archive');
});

test('NEGATIVE CONTROL: a delete path turns the untouched-original case red', () => {
  const f = fixture('nc-backup-delete');
  const d = f.d;
  fs.writeFileSync(path.join(d, 'src.txt'), 'tracked\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'never committed\n');
  const before = treeSnapshot(d);

  const mod = mutant('backup-delete', (src) => src.replace(
    'return {\n    archive: published,',
    "require('fs').rmSync(dir, { recursive: true, force: true });\n  return {\n    archive: published,",
  ));
  const res = mod.backupDir(d, f.out);

  assert.equal(fs.existsSync(d), false, 'the mutant took the backup down the delete path');
  assert.throws(() => assertTreeUnchanged(d, before),
    'the untouched-original assertion goes red when backupDir deletes');
});

// --- 10. walk signature ------------------------------------------------------------------------------

test('symlink targets are part of the walk signature and must match the archived link', () => {
  const fixed = new Date('2020-01-01T00:00:00Z');
  const setup = (label) => {
    const f = fixture(label);
    fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
    const link = path.join(f.d, 'link');
    fs.symlinkSync('targetA', link);
    fs.lutimesSync(link, fixed, fixed);
    return { f, link };
  };

  const a = setup('link-signature');
  const swap = () => {
    fs.rmSync(a.link);
    fs.symlinkSync('targetB', a.link);
    fs.lutimesSync(a.link, fixed, fixed);
  };
  let errA = null;
  try { backupDir(a.f.d, a.f.out, { beforeRecheck: swap }); } catch (e) { errA = e; }
  assert.ok(errA, 'the backup failed');
  assert.equal(errA.why, 'changed_during_pack', 'the recheck signature carries the link target');

  const b = setup('link-verify');
  let errB = null;
  try {
    backupDir(b.f.d, b.f.out, {
      beforePack() {
        fs.rmSync(b.link);
        fs.symlinkSync('targetB', b.link);
        fs.lutimesSync(b.link, fixed, fixed);
      },
    });
  } catch (e) { errB = e; }
  assert.ok(errB, 'the backup failed');
  assert.match(errB.why, /verify_failed:link_target_mismatch/,
    'the archive link target is compared with the walk record');
});

test('two symlink targets that differ only in non-UTF-8 bytes are treated as different', () => {
  const fixed = new Date('2020-01-01T00:00:00Z');
  const targetA = Buffer.from([0x61, 0xff]);
  const targetB = Buffer.from([0x61, 0xfe]);
  assert.equal(targetA.toString('utf8'), targetB.toString('utf8'),
    'the two byte targets collapse to the same UTF-8 text — only raw bytes tell them apart');
  const setup = (label) => {
    const f = fixture(label);
    fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
    const link = path.join(f.d, 'link');
    fs.symlinkSync(targetA, link);
    fs.lutimesSync(link, fixed, fixed);
    return { f, link };
  };

  const a = setup('nonutf8-link-signature');
  let errA = null;
  try {
    backupDir(a.f.d, a.f.out, {
      beforeRecheck() {
        fs.rmSync(a.link);
        fs.symlinkSync(targetB, a.link);
        fs.lutimesSync(a.link, fixed, fixed);
      },
    });
  } catch (e) { errA = e; }
  assert.ok(errA, 'the backup failed');
  assert.equal(errA.why, 'changed_during_pack', 'the recheck signature distinguishes raw link bytes');

  const b = setup('nonutf8-link-verify');
  let errB = null;
  try {
    backupDir(b.f.d, b.f.out, {
      beforePack() {
        fs.rmSync(b.link);
        fs.symlinkSync(targetB, b.link);
        fs.lutimesSync(b.link, fixed, fixed);
      },
    });
  } catch (e) { errB = e; }
  assert.ok(errB, 'the backup failed');
  assert.match(errB.why, /verify_failed:link_target_mismatch/,
    'the archive link target is compared as raw bytes against the walk record');
});

test('restore commands shell-quote paths with spaces, quotes, dollars and backticks', () => {
  const base = tmpdir('restore-quote');
  const root = path.join(base, "root $HOME $(false) `false` 'q'");
  const out = path.join(base, "out $HOME $(false) `false` 'q'");
  const d = path.join(root, 'wt-orphan');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'quoted\n');

  const res = backupDir(d, out);
  const r = spawnSync('sh', ['-c', res.restore], { encoding: 'utf8' });
  assert.equal(r.status, 0, `restore ran clean: ${r.stderr}`);
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'quoted\n',
    'the restore wrote to the exact literal path');
});

// --- 11. the final walk --------------------------------------------------------------------------------

function setupFinalWalkFixture(label) {
  const f = fixture(label);
  const sub = path.join(f.d, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
  fs.writeFileSync(path.join(sub, 'b.txt'), 'y\n');
  return { f, sub };
}

function runWithFinalWalkAdds(tool, f, sub) {
  const targets = new Map([
    [path.resolve(f.d), 'late-root.txt'],
    [path.resolve(sub), 'late-sub.txt'],
  ]);
  const added = new Set();
  const origReaddir = fs.readdirSync;
  let active = false;
  fs.readdirSync = function patchedReaddir(p, ...rest) {
    const res = origReaddir.call(fs, p, ...rest);
    if (active) {
      const abs = path.resolve(String(p));
      if (targets.has(abs) && !added.has(abs)) {
        added.add(abs);
        fs.writeFileSync(path.join(abs, targets.get(abs)), 'added during final walk\n');
      }
    }
    return res;
  };
  try {
    const res = tool.backupDir(f.d, f.out, { beforeRecheck() { active = true; } });
    return { res, err: null, added };
  } catch (e) {
    return { res: null, err: e, added };
  } finally {
    fs.readdirSync = origReaddir;
  }
}

test('a file added during the final walk in the root and a subdirectory is detected', () => {
  const a = setupFinalWalkFixture('final-walk-meta');
  const { err, added } = runWithFinalWalkAdds({ backupDir }, a.f, a.sub);

  assert.equal(added.size, 2, 'both mid-walk additions fired');
  assert.ok(err, 'the mid-walk change fails the backup');
  assert.equal(err.why, 'changed_during_pack', 'the reason names the final-walk change');
  assert.equal(fs.readFileSync(path.join(a.f.d, 'late-root.txt'), 'utf8'), 'added during final walk\n',
    'the root addition survived');
  assert.equal(fs.readFileSync(path.join(a.sub, 'late-sub.txt'), 'utf8'), 'added during final walk\n',
    'the subdirectory addition survived');
  assert.deepEqual(archivesIn(a.f.out), [], 'the new archive was discarded');
});

test('NEGATIVE CONTROL: removing the final directory metadata recheck turns the mid-walk case red', () => {
  const a = setupFinalWalkFixture('nc-final-meta-real');
  const real = runWithFinalWalkAdds({ backupDir }, a.f, a.sub);
  assert.ok(real.err, 'shipped lib keeps the mid-walk change');
  assert.equal(real.err.why, 'changed_during_pack');

  const mod = mutant('nc-final-meta', (src) => src.replace(
    'const dirChanged = collectDirMetadataChanges(root, dirMetas, addIssue);',
    'const dirChanged = [];',
  ));
  const b = setupFinalWalkFixture('nc-final-meta-mut');
  const mut = runWithFinalWalkAdds(mod, b.f, b.sub);
  assert.ok(mut.res, 'without the directory metadata recheck the same mid-walk change is not seen — the case goes red');
});

function setupFinalFileAppend(label) {
  const f = fixture(label);
  const log = path.join(f.d, 'z-log.txt');
  const large = path.join(f.d, 'a-large.bin');
  fs.writeFileSync(log, 'initial log\n');
  fs.writeFileSync(large, Buffer.alloc(512 * 1024, 0x41));
  return { f, log, large };
}

function runWithFinalFileAppend(tool, f, log, large, out) {
  let fired = false;
  let active = false;
  const origOpen = fs.openSync;
  fs.openSync = function patchedOpen(p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    if (active && !fired && path.resolve(String(p)) === path.resolve(large)) {
      fired = true;
      fs.appendFileSync(log, 'late append\n');
    }
    return fd;
  };
  try {
    const res = tool.backupDir(f.d, f.out, { beforeRecheck() { active = true; } });
    out.res = res;
    out.err = null;
  } catch (e) {
    out.res = null;
    out.err = e;
  } finally {
    out.fired = fired;
    fs.openSync = origOpen;
  }
}

test('a file appended during the final walk after hashing is rejected', () => {
  const { f, log, large } = setupFinalFileAppend('final-file');
  const out = { res: null, err: null, fired: false };
  runWithFinalFileAppend({ backupDir }, f, log, large, out);

  assert.equal(out.fired, true, 'the late append fired during the final walk');
  assert.ok(out.err, 'the backup failed');
  assert.equal(out.err.why, 'changed_during_pack', 'the file metadata sweep catches the append');
  assert.match(fs.readFileSync(log, 'utf8'), /late append/, 'the append is still in the original');
  assert.deepEqual(archivesIn(f.out), [], 'no archive was published');
});

test('NEGATIVE CONTROL: skipping regular-file metadata in the walk sweep turns the post-hash append red', () => {
  const shipped = setupFinalFileAppend('nc-final-file-real');
  const real = { res: null, err: null, fired: false };
  runWithFinalFileAppend({ backupDir }, shipped.f, shipped.log, shipped.large, real);
  assert.ok(real.err, 'shipped lib keeps the appended original');
  assert.equal(real.err.why, 'changed_during_pack');

  const mod = mutant('nc-final-file-meta', (src) => src
    .replace(
      'if (statKind(st) !== meta.kind || st.size !== meta.size || st.ino !== meta.ino',
      'if (meta.kind !== "dir" ? false : (statKind(st) !== meta.kind || st.size !== meta.size || st.ino !== meta.ino',
    )
    .replace(
      '|| st.mtimeMs !== meta.mtimeMs || st.ctimeMs !== meta.ctimeMs) {',
      '|| st.mtimeMs !== meta.mtimeMs || st.ctimeMs !== meta.ctimeMs)) {',
    ));
  const mutated = setupFinalFileAppend('nc-final-file-mut');
  const mut = { res: null, err: null, fired: false };
  runWithFinalFileAppend(mod, mutated.f, mutated.log, mutated.large, mut);
  assert.ok(mut.res,
    'without regular-file metadata comparison the append escapes and the case goes red');
});

// --- 12. build-name type rule --------------------------------------------------------------------------

test('default build names exclude only real directories: node_modules as a file or symlink is backed up and verified', () => {
  for (const kind of ['file', 'symlink', 'dir']) {
    const f = fixture(`build-name-${kind}`);
    const d = f.d;
    let target = null;
    if (kind === 'dir') {
      fs.mkdirSync(path.join(d, 'node_modules'));
      fs.writeFileSync(path.join(d, 'node_modules', 'pkg.js'), 'cache\n');
    } else if (kind === 'file') {
      fs.writeFileSync(path.join(d, 'node_modules'), 'regular file content\n');
    } else {
      target = path.join(f.base, 'external-node-modules-target');
      fs.writeFileSync(target, 'symlink target\n');
      fs.symlinkSync(target, path.join(d, 'node_modules'));
    }
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');

    const res = backupDir(d, f.out);
    const listed = tarList(res.archive).split('\n');

    if (kind === 'dir') {
      assert.equal(listed.includes('node_modules'), false, 'a real node_modules directory is still excluded');
    } else {
      assert.ok(listed.includes('node_modules'), `${kind}: node_modules is archived as itself`);
      const restored = tmpdir(`build-name-restore-${kind}`);
      const ex = spawnSync('tar', ['-xzf', res.archive, '-C', restored], { encoding: 'utf8' });
      assert.equal(ex.status, 0, `${kind}: archive extracted cleanly: ${ex.stderr}`);
      if (kind === 'file') {
        assert.equal(fs.readFileSync(path.join(restored, 'node_modules'), 'utf8'), 'regular file content\n',
          'a same-named regular file round-trips through the archive');
      } else {
        assert.equal(fs.readlinkSync(path.join(restored, 'node_modules')), target,
          'a same-named symlink round-trips as a symlink with the same target');
      }
    }
  }
});

test('an excluded build item whose type changes before the final walk is treated as changed', () => {
  for (const toKind of ['file', 'symlink']) {
    const f = fixture(`excluded-type-${toKind}`);
    const d = f.d;
    fs.mkdirSync(path.join(d, 'node_modules'));
    fs.writeFileSync(path.join(d, 'node_modules', 'pkg.js'), 'cache\n');
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    let swapped = false;

    let err = null;
    try {
      backupDir(d, f.out, {
        beforeRecheck() {
          if (swapped) return;
          swapped = true;
          fs.rmSync(path.join(d, 'node_modules'), { recursive: true, force: true });
          if (toKind === 'file') fs.writeFileSync(path.join(d, 'node_modules'), 'now a regular file\n');
          else fs.symlinkSync('/etc/hostname', path.join(d, 'node_modules'));
        },
      });
    } catch (e) { err = e; }

    assert.equal(swapped, true, `${toKind}: the type swap fired`);
    assert.ok(err, `${toKind}: the backup failed`);
    assert.equal(err.why, 'changed_during_pack', `${toKind}: the reason names the changed item`);
    assert.equal(fs.existsSync(path.join(d, 'node_modules')), true, `${toKind}: the replacement survived`);
    assert.deepEqual(archivesIn(f.out), [], `${toKind}: the new archive was discarded`);
  }
});

test('NEGATIVE CONTROL: excluding every same-named build entry turns the node_modules file case red', () => {
  const setup = (label) => {
    const f = fixture(label);
    fs.writeFileSync(path.join(f.d, 'node_modules'), 'regular file content\n');
    fs.writeFileSync(path.join(f.d, 'a.txt'), 'keep\n');
    return f;
  };
  const mod = mutant('nc-build-name-type', (src) => src
    .replace('BUILD_NAMES.has(name) && d.isDirectory()', 'BUILD_NAMES.has(name)')
    .replace('if (!declared.has(rel) && !st.isDirectory()) {', 'if (false) {'));

  const fReal = setup('nc-build-name-real');
  const realRes = backupDir(fReal.d, fReal.out);
  assert.ok(tarList(realRes.archive).includes('node_modules'),
    'shipped lib archives a regular file named node_modules');

  const fMut = setup('nc-build-name-mut');
  const mutRes = mod.backupDir(fMut.d, fMut.out);
  assert.equal(tarList(mutRes.archive).includes('node_modules'), false,
    'mutant excludes the regular file by name — the case goes red without the directory-type rule');
});

test('NEGATIVE CONTROL: removing the excluded-type recheck turns the type-change case red', () => {
  const setup = (label) => {
    const f = fixture(label);
    fs.mkdirSync(path.join(f.d, 'node_modules'));
    fs.writeFileSync(path.join(f.d, 'node_modules', 'pkg.js'), 'cache\n');
    fs.writeFileSync(path.join(f.d, 'a.txt'), 'keep\n');
    return f;
  };
  const swap = (f) => {
    fs.rmSync(path.join(f.d, 'node_modules'), { recursive: true, force: true });
    fs.symlinkSync('/etc/hostname', path.join(f.d, 'node_modules'));
  };

  const fReal = setup('nc-excl-type-real');
  let realErr = null;
  try { backupDir(fReal.d, fReal.out, { beforeRecheck: () => swap(fReal) }); } catch (e) { realErr = e; }
  assert.ok(realErr, 'shipped lib keeps a changed excluded item');
  assert.equal(realErr.why, 'changed_during_pack');

  const mod = mutant('nc-excl-type', (src) => src.replace(
    'const exclCheck = excludedTypeChange(dir, exclusions);',
    'const exclCheck = { changed: false };',
  ));
  const fMut = setup('nc-excl-type-mut');
  const mutRes = mod.backupDir(fMut.d, fMut.out, { beforeRecheck: () => swap(fMut) });
  assert.ok(mutRes, 'without the excluded-type recheck the changed type is not seen — the case goes red');
});

// --- 13. names ------------------------------------------------------------------------------------------

function setupNonUtf8Name(label) {
  const f = fixture(label);
  const sep = Buffer.from(path.sep);
  const badDir = Buffer.concat([Buffer.from(f.d), sep, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff])]);
  const twinDir = Buffer.concat([Buffer.from(f.d), sep, Buffer.from('bad-�', 'utf8')]);
  fs.mkdirSync(badDir);
  fs.mkdirSync(twinDir);
  const inside = Buffer.concat([badDir, sep, Buffer.from('inside.txt')]);
  fs.writeFileSync(inside, 'must not be lost\n');
  return { f, badDir, twinDir, inside };
}

test('a non-UTF-8 filename fails and keeps the directory even beside its replacement-character twin', () => {
  const { f, badDir, twinDir, inside } = setupNonUtf8Name('nonutf8-name');
  let err = null;
  try { backupDir(f.d, f.out); } catch (e) { err = e; }

  assert.ok(err, 'the backup failed');
  assert.equal(err.why, 'filename_unrepresentable', 'the reason names the filename');
  assert.equal(fs.existsSync(f.d), true, 'the directory survived');
  assert.equal(fs.existsSync(inside), true, 'the entry inside the invalid-named directory survived');
  assert.equal(fs.existsSync(badDir), true, 'the invalid-named directory survived');
  assert.equal(fs.existsSync(twinDir), true, 'the replacement-character twin survived');
  assert.deepEqual(archivesIn(f.out), [], 'no archive was published');
});

test('NEGATIVE CONTROL: accepting non-UTF-8 names turns the unrepresentable-filename case red', () => {
  const fReal = setupNonUtf8Name('nc-nonutf8-real');
  let realErr = null;
  try { backupDir(fReal.f.d, fReal.f.out); } catch (e) { realErr = e; }
  assert.ok(realErr, 'shipped lib fails the unrepresentable filename');
  assert.equal(realErr.why, 'filename_unrepresentable');
  assert.equal(fs.existsSync(fReal.inside), true, 'shipped lib keeps the invalid-named entry');

  const mod = mutant('nc-nonutf8', (src) => src.replace(
    "return Buffer.from(name, 'utf8').equals(buf) ? name : null;",
    'return name;',
  ));
  const fMut = setupNonUtf8Name('nc-nonutf8-mut');
  const mutRes = mod.backupDir(fMut.f.d, fMut.f.out);
  assert.ok(mutRes,
    'without the byte round-trip check the invalid name collapses and is archived — the case goes red');
});

// --- 14. extraction --------------------------------------------------------------------------------------

test('an extraction-walk issue fails verification instead of being filtered out', () => {
  const f = fixture('extract-issue');
  fs.mkdirSync(path.join(f.d, 'empty'));
  fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
  const origReaddir = fs.readdirSync;
  let fired = 0;
  fs.readdirSync = function patchedReaddir(p, ...rest) {
    const abs = path.resolve(String(p));
    if (abs.includes('.aow-verify-') && path.basename(abs) === 'empty') {
      fired += 1;
      const err = new Error('simulated EIO');
      err.code = 'EIO';
      throw err;
    }
    return origReaddir.call(fs, p, ...rest);
  };
  let err = null;
  try {
    backupDir(f.d, f.out);
  } catch (e) { err = e; } finally {
    fs.readdirSync = origReaddir;
  }

  assert.ok(fired >= 1, 'the extraction walk hit the simulated EIO');
  assert.ok(err, 'the backup failed');
  assert.match(err.why, /verify_failed:extract_unreadable/, 'the reason names the extraction walk issue');
  assert.equal(fs.existsSync(f.d), true, 'the directory survived');
  assert.deepEqual(archivesIn(f.out), [], 'no archive was published');
});

test('NEGATIVE CONTROL: ignoring extraction-walk issues turns the extraction-issue case red', () => {
  const setup = (label) => {
    const f = fixture(label);
    fs.mkdirSync(path.join(f.d, 'empty'));
    fs.writeFileSync(path.join(f.d, 'a.txt'), 'x\n');
    return f;
  };
  const runWith = (tool, f) => {
    const origReaddir = fs.readdirSync;
    let fired = 0;
    fs.readdirSync = function patchedReaddir(p, ...rest) {
      const abs = path.resolve(String(p));
      if (abs.includes('.aow-verify-') && path.basename(abs) === 'empty') {
        fired += 1;
        const err = new Error('simulated EIO');
        err.code = 'EIO';
        throw err;
      }
      return origReaddir.call(fs, p, ...rest);
    };
    try {
      const res = tool.backupDir(f.d, f.out);
      return { res, err: null, fired };
    } catch (e) {
      return { res: null, err: e, fired };
    } finally {
      fs.readdirSync = origReaddir;
    }
  };

  const real = setup('nc-extract-issue-real');
  const realRun = runWith({ backupDir }, real);
  assert.ok(realRun.err, 'shipped lib fails the extraction EIO');
  assert.match(realRun.err.why, /verify_failed:extract_unreadable/);

  const mod = mutant('nc-extract-issue', (src) => src.replace(
    'if (extracted.issues && extracted.issues.length) {',
    'if (false && extracted.issues && extracted.issues.length) {',
  ));
  const mut = setup('nc-extract-issue-mut');
  const mutRun = runWith(mod, mut);
  assert.ok(mutRun.res,
    'without the extraction-walk issue check the EIO is filtered away — the case goes red');
});

// --- residued2-1224: the backup record lists what the archive does NOT contain --------------------

test('the backup record lists excluded build dirs with file and byte counts', () => {
  const f = fixture('excluded');
  const d = f.d;
  // A handwritten build/ the walker excludes: never archived, never recorded before
  // residued2-1224 — a delete left no trace of what was inside it.
  fs.mkdirSync(path.join(d, 'build'), { recursive: true });
  const release = 'console.log(1)\n';
  fs.writeFileSync(path.join(d, 'build', 'release.js'), release);
  fs.writeFileSync(path.join(d, 'real.txt'), 'keep me\n');

  const res = backupDir(d, f.out);

  assert.deepEqual(res.excluded, [{ path: 'build', files: 1, bytes: Buffer.byteLength(release) }],
    `the excluded row names build with 1 file and its bytes: ${JSON.stringify(res.excluded)}`);
  const listed = tarList(res.archive);
  assert.equal(listed.includes('build'), false, 'build stays out of the archive');
  assert.ok(listed.includes('real.txt'), 'the regular file is still archived');
});

test('negative control: without the excluded record the row is empty and the listing assertion goes red', () => {
  const f = fixture('excluded-nc');
  const d = f.d;
  fs.mkdirSync(path.join(d, 'build'), { recursive: true });
  fs.writeFileSync(path.join(d, 'build', 'release.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(d, 'real.txt'), 'keep me\n');
  const mod = mutant('no-excluded-row', (src) => src.replace(
    'excluded: excludedSummary(dir, excludeRel),',
    'excluded: [],',
  ));
  const res = mod.backupDir(d, f.out);
  assert.deepEqual(res.excluded, [],
    'with the recording removed the excluded row is empty — the D assertions above go red');
});
