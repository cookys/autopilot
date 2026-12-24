'use strict';
require('../hooks/tests/isolate-self.js');

// Fixture coverage for scripts/archive-orphan-worktrees.js.
//
// Every case runs in a temp dir under os.tmpdir(); nothing here reads or writes a real repo, a
// real worktree or a real archive.
//
// The process table is injected through run(argv, {procRoot}) — the same seam
// hooks/tests/reap-scratch-checkouts.test.sh uses. A fixture table holds one process whose cwd is
// the fixture base, so the table is KNOWN and nobody is inside a candidate. This host really does
// have /proc entries this user cannot read, so a real table would make the process leg keep
// everything and the delete positive cases could never go green. The real-process case below keeps
// injection off for exactly that reason, and asserts the tool keeps rather than deletes.
//
// Negative controls mutate a COPY of the script written next to it (so its relative requires still
// resolve) and delete it on exit. The shipped file is never mutated.

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { spawn, spawnSync } = require('child_process');

const TOOL = path.join(__dirname, 'archive-orphan-worktrees.js');
const { run } = require(TOOL);

const tmpRoots = [];
const mutants = new Set();

function tmpdir(label) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `aow-${label}-`));
  tmpRoots.push(d);
  return d;
}

/**
 * A fixture root with one directory per class plus a benign single-process table.
 * `benignPid: false` leaves the table empty, which the tool reads as UNKNOWN — that is how the
 * real-process case gets a table it can actually observe.
 */
function fixture(label, opts = {}) {
  const base = tmpdir(label);
  const root = path.join(base, 'root');
  const out = path.join(base, 'archive');
  fs.mkdirSync(root, { recursive: true });
  const dirs = {};
  for (const [name, kind] of Object.entries(opts.classes || {})) {
    const d = path.join(root, name);
    fs.mkdirSync(d, { recursive: true });
    dirs[name] = d;
    if (kind === 'orphan') {
      // A gitdir target that does not exist: the parent repo is gone.
      fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.join(base, 'gone', '.git', 'worktrees', name)}\n`);
    } else if (kind === 'registered') {
      fs.mkdirSync(path.join(d, '.git'));
    }
    // 'unknown' gets no .git at all.
  }
  const proc = path.join(base, 'proc');
  fs.mkdirSync(proc, { recursive: true });
  if (opts.benignPid !== false) {
    fs.mkdirSync(path.join(proc, '4000'));
    fs.symlinkSync(base, path.join(proc, '4000', 'cwd'));
  }
  return { base, root, out, proc, dirs };
}

// Backdate everything so the age gate passes. Must run LAST: anything touching mtimes afterwards
// would silently turn a "too new" fixture into an old one.
function age(dir, when = '10 hours ago') {
  spawnSync('find', [dir, '-depth', '-exec', 'touch', '-h', '-d', when, '{}', '+'], { encoding: 'utf8' });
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

function manifestLines(out) {
  const f = path.join(out, 'manifest.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** A mutated copy of the tool, loaded as its own module. The copy sits next to the original so
 *  its `require('./lib/...')` paths still resolve; it is removed on exit. */
function mutant(label, transform) {
  const src = fs.readFileSync(TOOL, 'utf8');
  const out = transform(src);
  assert.notEqual(out, src, `mutation for ${label} did not change the source`);
  const file = path.join(__dirname, `aow-mutant-${label}.js`);
  fs.writeFileSync(file, out);
  mutants.add(file);
  delete require.cache[path.resolve(file)];
  return require(file);
}

// --- 1. listing writes nothing -------------------------------------------------------------------------

test('listing writes nothing to the filesystem', () => {
  const f = fixture('list', { classes: { 'wt-orphan': 'orphan', 'wt-reg': 'registered', 'wt-unk': 'unknown' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'hello\n');
  const beforeRoot = listing(f.root);
  const beforeBase = listing(f.base);

  const res = run(['--root', f.root, '--archive-dir', f.out]);

  assert.equal(listing(f.root), beforeRoot, 'listing leaves --root byte-identical');
  assert.equal(listing(f.base), beforeBase, 'listing creates nothing anywhere under the fixture');
  assert.equal(fs.existsSync(f.out), false, 'listing does not create --archive-dir');
  assert.deepEqual(res.rows.map((r) => r.class), ['orphan', 'registered', 'unknown'],
    'the three classes are reported as orphan / registered / unknown');
  assert.equal(res.rows[0].result, 'listed', 'an orphan is listed, not acted on');
});

test('a row carries name, class, repo, branch, base_sha, counts, mtime and reason', () => {
  const f = fixture('rowshape', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'abc');
  fs.writeFileSync(path.join(d, '.autopilot-worktree'), 'schema=2\nbranch=feat/readback\nbase_sha=abc1234def\n');

  const row = run(['--root', f.root, '--archive-dir', f.out]).rows[0];

  assert.equal(row.name, 'wt-orphan');
  assert.equal(row.class, 'orphan');
  assert.equal(row.branch, 'feat/readback', 'branch comes from .autopilot-worktree');
  assert.equal(row.base_sha, 'abc1234def', 'base_sha comes from .autopilot-worktree');
  assert.ok(row.bytes > 0);
  assert.ok(!Number.isNaN(Date.parse(row.mtime)), 'mtime is an ISO timestamp');
  assert.equal(row.why, 'gitdir_missing', 'the reason names the classification');
  assert.equal(row.repo, path.join(f.base, 'gone'),
    'repo is the parent repo the gitdir pointed at, with the /.git/worktrees/<name> suffix removed');
});

// --- 2. the orphan happy path -------------------------------------------------------------------------

test('orphan is backed up, verified, deleted, and pending plus final manifest lines are written', () => {
  const f = fixture('apply', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'a.txt'), 'tracked content\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'never committed\n');
  fs.symlinkSync('/etc/hostname', path.join(d, 'link'));
  fs.writeFileSync(path.join(d, 'weird name\nwith newline.txt'), 'x\n');
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  const row = res.rows[0];

  assert.equal(row.result, 'archived', `orphan archived (why=${row.why})`);
  assert.equal(fs.existsSync(d), false, 'the orphan directory is gone');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-orphan.tar.gz')), true, 'the archive exists');

  const lines = manifestLines(f.out);
  assert.equal(lines.length, 2, 'one pending-delete line and one final line');
  assert.equal(lines[0].name, 'wt-orphan');
  assert.equal(lines[0].result, 'archived_pending_delete');
  assert.equal(lines[0].archive_sha256, sha(path.join(f.out, 'wt-orphan.tar.gz')), 'the pending line pins the archive digest');
  assert.ok(lines[0].restore.includes('tar -xzf'), 'the pending line carries a restore command');
  assert.equal(lines[1].name, 'wt-orphan');
  assert.equal(lines[1].result, 'archived');
  assert.equal(lines[1].archive, lines[0].archive, 'both lines name the same archive');
  assert.equal(lines[1].archive_sha256, lines[0].archive_sha256, 'both lines pin the same digest');
  assert.equal(lines[1].class, 'orphan');
});

test('the restore command reproduces the original, including odd names, links and untracked files', () => {
  const f = fixture('restore', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'a.txt'), 'tracked\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'untracked\n');
  fs.symlinkSync('/etc/hostname', path.join(d, 'link'));
  const odd = 'weird name\nwith newline.txt';
  fs.writeFileSync(path.join(d, odd), 'odd\n');
  const gitPointer = fs.readFileSync(path.join(d, '.git'), 'utf8');
  age(f.root);

  run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  const r = spawnSync('sh', ['-c', manifestLines(f.out)[0].restore], { encoding: 'utf8' });
  assert.equal(r.status, 0, `restore ran clean: ${r.stderr}`);

  const restored = listing(d);
  const rows = restored.split('\n');
  // Assert on the filesystem, not on a serialised listing: the odd filename contains a newline,
  // so any line-split view of a tree listing would break it in two.
  const entries = fs.readdirSync(d).sort();
  assert.deepEqual(entries, ['.git', 'link', 'src', 'untracked.txt', odd].sort(),
    `the restored tree holds exactly the original entries (got ${JSON.stringify(entries)})`);
  assert.equal(fs.readFileSync(path.join(d, '.git'), 'utf8'), gitPointer,
    'the .git pointer file survives restore byte-identical');
  assert.ok(fs.lstatSync(path.join(d, 'src')).isDirectory(), 'src is a directory');
  assert.ok(rows.some((l) => l === 'src/a.txt|file|8'), `src/a.txt is in the restored tree\n${restored}`);
  assert.ok(rows.some((l) => l === 'untracked.txt|file|10'), 'the untracked file is in the restored tree');
  assert.ok(rows.some((l) => l === 'link|link|13'), 'the link is in the restored tree');
  assert.ok(rows.some((l) => l.endsWith(`|file|4`)), 'the odd-named file is in the restored tree');
  assert.equal(fs.readlinkSync(path.join(d, 'link')), '/etc/hostname', 'the link is still a link, not a copy');
  assert.equal(fs.readFileSync(path.join(d, 'untracked.txt'), 'utf8'), 'untracked\n', 'the untracked file survived');
  assert.equal(fs.readFileSync(path.join(d, odd), 'utf8'), 'odd\n', 'the odd-named file survived');
  assert.equal(fs.readFileSync(path.join(d, 'src', 'a.txt'), 'utf8'), 'tracked\n', 'the tracked file survived');
});

// --- 3. registered and unknown are untouched ----------------------------------------------------------

test('registered and unknown directories are untouched by --apply', () => {
  const f = fixture('untouched', { classes: { 'wt-reg': 'registered', 'wt-unk': 'unknown' } });
  fs.writeFileSync(path.join(f.dirs['wt-reg'], 'a.txt'), 'r\n');
  fs.writeFileSync(path.join(f.dirs['wt-unk'], 'b.txt'), 'u\n');
  age(f.root);
  const before = listing(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(listing(f.root), before, '--apply changed nothing');
  assert.deepEqual(res.rows.map((r) => r.result), ['untouched', 'untouched'], 'neither class was processed');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-reg.tar.gz')), false, 'no archive for registered');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-unk.tar.gz')), false, 'no archive for unknown');
});

// --- 4. build output ----------------------------------------------------------------------------------

test('rebuildable build output is kept out of the archive and recorded in the manifest', () => {
  const f = fixture('build', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(d, 'node_modules', 'pkg', 'index.js'), 'x'.repeat(4096));
  fs.writeFileSync(path.join(d, 'real.txt'), 'keep me\n');
  age(f.root);

  run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  const listed = spawnSync('tar', ['-tzf', path.join(f.out, 'wt-orphan.tar.gz')], { encoding: 'utf8' }).stdout;
  assert.equal(listed.includes('node_modules'), false, 'node_modules is not in the archive');
  assert.ok(listed.includes('real.txt'), 'the real file is still archived');

  const row = manifestLines(f.out)[0];
  const nm = row.excluded.find((e) => e.path === 'node_modules');
  assert.ok(nm, 'the excluded directory is named in the record');
  assert.ok(nm.bytes >= 4096, `its bytes are recorded (got ${nm && nm.bytes})`);
});

test('a repo-declared build path is excluded too', () => {
  const f = fixture('declared', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autopilot', 'build-artifacts.json'), JSON.stringify({ paths: ['courier/target'] }));
  fs.mkdirSync(path.join(d, 'courier', 'target'), { recursive: true });
  fs.writeFileSync(path.join(d, 'courier', 'target', 'big.o'), 'y'.repeat(2048));
  age(f.root);

  run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  const listed = spawnSync('tar', ['-tzf', path.join(f.out, 'wt-orphan.tar.gz')], { encoding: 'utf8' }).stdout;
  assert.equal(listed.includes('courier/target'), false, 'the declared build path is not archived');
  const row = manifestLines(f.out)[0];
  assert.ok(row.excluded.some((e) => e.path === 'courier/target' && e.bytes >= 2048),
    'the declared path and its bytes are recorded');
});

// --- 5. the three keep gates ----------------------------------------------------------------------------

test('a directory with a process cwd inside is kept', () => {
  const f = fixture('liveproc', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  fs.mkdirSync(path.join(f.proc, '4242'));
  fs.symlinkSync(f.dirs['wt-orphan'], path.join(f.proc, '4242', 'cwd'));

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept');
  assert.match(res.rows[0].why, /live_process_cwd/, 'the reason names the live process');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), true, 'the directory survived');
});

test('a real sleep process inside the directory keeps it (real process table, no injection)', () => {
  const f = fixture('realsleep', { classes: { 'wt-orphan': 'orphan' }, benignPid: false });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  const p = spawn('sleep', ['30'], { cwd: f.dirs['wt-orphan'], stdio: 'ignore' });
  let res;
  try {
    // Wait for the kernel to publish the new cwd rather than assuming a fixed delay.
    const deadline = Date.now() + 10000;
    for (;;) {
      res = run(['--root', f.root, '--archive-dir', f.out, '--apply']); // real /proc
      if (res.rows[0].result === 'kept') break;
      if (Date.now() > deadline) break;
      spawnSync('sleep', ['0.3']);
    }
  } finally {
    try { p.kill('SIGKILL'); } catch { /* already gone */ }
  }

  assert.equal(res.rows[0].result, 'kept', 'a real process cwd keeps the directory');
  assert.match(res.rows[0].why, /live_process_cwd|process_table_unknown/, 'the reason is the process leg');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), true, 'the directory survived');
});

test('an unreadable process cwd is unknown, so the directory is kept', () => {
  const f = fixture('proc-eacc', { classes: { 'wt-orphan': 'orphan' }, benignPid: false });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  // A pid whose cwd cannot be read: same uid, so the table is UNKNOWN, not empty.
  fs.mkdirSync(path.join(f.proc, '4243'));
  fs.writeFileSync(path.join(f.proc, '4243', 'cwd.err'), 'EACCES\n');
  fs.writeFileSync(path.join(f.proc, '4243', 'status'),
    `Name:\tsleep\nState:\tS (sleeping)\nUid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`
    + `Gid:\t${process.getgid()}\t${process.getgid()}\t${process.getgid()}\t${process.getgid()}\n`);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept', 'an unknown process table never authorises a delete');
  assert.equal(res.rows[0].why, 'process_table_unknown');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), true, 'the directory survived');
});

test('a held lifetime lock keeps the directory', () => {
  const f = fixture('locked', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const lockPath = path.join(d, '.autopilot-worktree.lock');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  fs.writeFileSync(lockPath, '');
  age(f.root);
  const holder = spawn('flock', ['-n', lockPath, '-c', 'sleep 8'], { stdio: 'ignore' });
  try {
    // Wait until the lock is genuinely held instead of guessing a delay.
    const deadline = Date.now() + 5000;
    let held = false;
    while (Date.now() < deadline && !held) {
      held = spawnSync('flock', ['-n', lockPath, 'true']).status !== 0;
      if (!held) spawnSync('sleep', ['0.2']);
    }
    assert.ok(held, 'the fixture lock is held before the run');
    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
    assert.equal(res.rows[0].result, 'kept', 'a held lock keeps the directory');
    assert.match(res.rows[0].why, /^lock_/, 'the reason names the lock');
    assert.equal(fs.existsSync(d), true, 'the directory survived');
  } finally {
    try { holder.kill('SIGKILL'); } catch { /* already gone */ }
  }
});

test('a directory newer than the age gate is kept', () => {
  const f = fixture('too-new', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  // No backdating: everything is moments old.

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept');
  assert.match(res.rows[0].why, /too_new/, 'the reason names the age gate');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), true, 'the directory survived');
});

test('--min-age-hours raises the gate and is floored at 1', () => {
  const f = fixture('minage', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root, '3 hours ago');

  const a = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(a.rows[0].result, 'kept', 'the 6-hour default rejects a 3-hour-old directory');

  age(f.root, '3 hours ago');
  const b = run(['--root', f.root, '--archive-dir', f.out, '--apply', '--min-age-hours', '1'], { procRoot: f.proc });
  assert.equal(b.rows[0].result, 'archived', 'a 1-hour gate accepts it');

  assert.throws(() => run(['--root', f.root, '--archive-dir', f.out, '--min-age-hours', '0.5']),
    /--min-age-hours/, 'a floor below 1 hour is a usage error');
});

// --- 6. verification failures keep the original ---------------------------------------------------------

// Corruption that a gzip reader must reject: a byte flipped inside the compressed stream. (Plain
// appended bytes are NOT enough — gzip reports "trailing garbage ignored" and tar still extracts.)
function corruptArchive(file) {
  const buf = fs.readFileSync(file);
  assert.ok(buf.length > 40, 'the archive is long enough to corrupt');
  buf[Math.floor(buf.length / 2)] ^= 0xff;
  fs.writeFileSync(file, buf);
}

test('a corrupted archive fails verification: the original is kept and nothing is published', () => {
  const f = fixture('corrupt', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  const before = listing(f.root);

  // Inject after the pack, before the read-back.
  const mod = mutant('corrupt', (src) => src.replace(
    'const verified = verifyArchive(staged, dir, packed);',
    'corruptArchive(staged);\n  const verified = verifyArchive(staged, dir, packed);',
  ).replace('function listingSignature(', 'function corruptArchive(p) { const b = require("fs").readFileSync(p); b[Math.floor(b.length / 2)] ^= 0xff; require("fs").writeFileSync(p, b); }\nfunction listingSignature('));

  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept', 'a corrupted archive keeps the original');
  assert.match(res.rows[0].why, /verify_failed/, 'the reason is the read-back verification');
  assert.equal(listing(f.root), before, 'the original is byte-identical');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-orphan.tar.gz')), false, 'no corrupt archive was published');
});

test('a file added to the original after packing keeps the directory', () => {
  const f = fixture('raced', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);

  // Inject: a new file appears between the pack and the re-read.
  const mod = mutant('raced', (src) => src.replace(
    'const recheck = walkTree(dir, excludeRel);',
    'require("fs").writeFileSync(require("path").join(dir, "late.txt"), "appeared during pack\\n");\n  const recheck = walkTree(dir, excludeRel);',
  ));

  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept', 'a changed original keeps the directory');
  assert.match(res.rows[0].why, /changed_during_pack/, 'the reason names the re-read');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), true, 'the original survived');
});

test('a content swap of the same length is caught by the sha256 comparison', () => {
  const f = fixture('swap', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'original content\n');
  age(f.root);

  // Inject: the archive is repacked from a directory whose file differs only in content, at the
  // same length. Only a per-file digest can tell these apart.
  const mod = mutant('swap', (src) => src.replace(
    'const verified = verifyArchive(staged, dir, packed);',
    'require("fs").writeFileSync(require("path").join(dir, "a.txt"), "REPLACED content\\n");\n  const verified = verifyArchive(staged, dir, packed);',
  ));

  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept', 'a same-length content difference is caught');
  assert.match(res.rows[0].why, /verify_failed|changed_during_pack/, 'the reason is the read-back or the re-read');
});

// --- 7. pre-flight refusals ------------------------------------------------------------------------------

test('too little free space is refused before anything is written', () => {
  const f = fixture('space', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x'.repeat(8192));
  age(f.root);
  const before = listing(f.root);

  const prev = process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES;
  process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES = '1';
  let err;
  try { run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc }); } catch (e) { err = e; } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES;
    else process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES = prev;
  }

  assert.ok(err, 'the run refused');
  assert.match(err.message, /refused/, 'the reason is the space figure');
  assert.equal(listing(f.root), before, 'nothing was written');
});

test('an --archive-dir inside --root is refused before anything is written', () => {
  const f = fixture('inside', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  const before = listing(f.root);

  let err;
  try { run(['--root', f.root, '--archive-dir', path.join(f.root, 'nested')], { procRoot: f.proc }); } catch (e) { err = e; }

  assert.ok(err, 'the run refused');
  assert.match(err.message, /must not be inside --root/, 'the reason names the containment');
  assert.equal(listing(f.root), before, 'nothing was written');
});

// --- 8. symlinks pointing out of the tree ------------------------------------------------------------------

test('a symlink pointing outside the tree is archived as a link and its target is untouched', () => {
  const f = fixture('outside-link', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const outside = path.join(f.base, 'outside-target.txt');
  fs.writeFileSync(outside, 'do not touch\n');
  fs.symlinkSync(outside, path.join(d, 'escape'));
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);
  const beforeOutside = sha(outside);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);

  assert.equal(fs.existsSync(outside), true, 'the file outside the tree still exists');
  assert.equal(sha(outside), beforeOutside, 'the file outside the tree is unchanged');

  const r = spawnSync('sh', ['-c', manifestLines(f.out)[0].restore], { encoding: 'utf8' });
  assert.equal(r.status, 0, `restore ran clean: ${r.stderr}`);
  assert.ok(fs.lstatSync(path.join(d, 'escape')).isSymbolicLink(), 'the restored entry is a link, not a copy');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'do not touch\n', 'the target is still the same file');
});

// --- 9. re-running is safe ----------------------------------------------------------------------------------

test('a re-run over an existing archive re-verifies instead of trusting it', () => {
  const f = fixture('rerun', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);

  const first = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(first.rows[0].result, 'archived');

  // A second orphan appears under the SAME name, with different content. The tool must pack and
  // verify afresh rather than accept the archive already sitting there.
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.join(f.base, 'gone', '.git', 'worktrees', 'wt-orphan')}\n`);
  fs.writeFileSync(path.join(d, 'a.txt'), 'second run content\n');
  fs.writeFileSync(path.join(d, 'extra.txt'), 'new\n');
  age(f.root);
  const baseArchive = path.join(f.out, 'wt-orphan.tar.gz');
  const before = sha(baseArchive);

  const second = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(second.rows[0].result, 'archived', `second run archived (why=${second.rows[0].why})`);
  assert.equal(sha(baseArchive), before, 'the existing archive is left byte-identical');
  const fresh = fs.readdirSync(f.out)
    .filter((n) => /^wt-orphan\.\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/.test(n));
  assert.equal(fresh.length, 1, `one timestamped second archive (got ${JSON.stringify(fs.readdirSync(f.out))})`);
  const freshArchive = path.join(f.out, fresh[0]);
  assert.notEqual(freshArchive, baseArchive, 'the new archive has a different name');
  const listed = spawnSync('tar', ['-tzf', freshArchive], { encoding: 'utf8' }).stdout;
  assert.ok(listed.includes('extra.txt'), 'the new archive holds the CURRENT tree, not the old one');
  assert.deepEqual(manifestLines(f.out).map((l) => l.result),
    ['archived_pending_delete', 'archived', 'archived_pending_delete', 'archived'],
    'each run appends its pending and final line');
});

// --- 10. unreadable and unsupported entries ------------------------------------------------------------

test('a directory with an unreadable subdirectory is kept intact', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make the directory unreadable');
    return;
  }
  const f = fixture('unreadable', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const locked = path.join(d, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'secret.txt'), 'keep\n');
  age(f.root);
  fs.chmodSync(locked, 0o000);
  try {
    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
    const row = res.rows[0];
    assert.equal(row.result, 'kept', 'an unreadable child keeps the directory');
    assert.equal(row.why, 'unreadable_entry', 'the reason names the unreadable entry');
    assert.ok(row.issues.some((i) => i.path === 'locked' && i.reason === 'unreadable_entry'),
      'the issue records the path and reason');
    assert.equal(fs.existsSync(d), true, 'the directory survived');
    assert.equal(fs.existsSync(locked), true, 'the unreadable subdirectory survived');
  } finally {
    try { fs.chmodSync(locked, 0o755); } catch { /* already gone */ }
  }
  assert.equal(fs.readFileSync(path.join(locked, 'secret.txt'), 'utf8'), 'keep\n',
    'the original content is unchanged');
});

test('an unreadable excluded build tree keeps the directory instead of reporting zero bytes', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make the directory unreadable');
    return;
  }
  const f = fixture('treebytes', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const locked = path.join(d, 'node_modules', 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'huge.bin'), 'x'.repeat(4096));
  fs.writeFileSync(path.join(d, 'real.txt'), 'keep\n');
  age(f.root);
  fs.chmodSync(locked, 0o000);
  try {
    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
    const row = res.rows[0];
    assert.equal(row.result, 'kept', 'treeBytes failure keeps the directory');
    assert.equal(row.why, 'unreadable_entry', 'the reason is unreadable_entry');
    assert.ok(row.issues.some((i) => i.path === 'node_modules/locked' && i.reason === 'unreadable_entry'),
      'the unreadable excluded path is recorded');
    assert.equal(fs.existsSync(d), true, 'the directory survived');
  } finally {
    try { fs.chmodSync(locked, 0o755); } catch { /* already gone */ }
  }
});

test('a directory containing a fifo is kept as unsupported', () => {
  const f = fixture('fifo', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  const fifo = path.join(d, 'pipe');
  const mk = spawnSync('mkfifo', [fifo]);
  assert.equal(mk.status, 0, `mkfifo worked: ${mk.stderr}`);
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  const row = res.rows[0];
  assert.equal(row.result, 'kept', 'a fifo keeps the directory');
  assert.equal(row.why, 'unsupported_entry', 'the reason names the unsupported entry');
  assert.ok(row.issues.some((i) => i.path === 'pipe' && i.reason === 'unsupported_entry'),
    'the issue records the fifo path and reason');
  assert.equal(fs.existsSync(d), true, 'the directory survived');
  assert.equal(fs.lstatSync(fifo).isFIFO(), true, 'the fifo survived');
});

test('listing reports an unreadable or unsupported entry in the reason column and still lists it', () => {
  const f = fixture('list-issue', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  const fifo = path.join(d, 'pipe');
  const mk = spawnSync('mkfifo', [fifo]);
  assert.equal(mk.status, 0, `mkfifo worked: ${mk.stderr}`);
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out]);
  assert.equal(res.rows.length, 1, 'the directory is still listed');
  assert.equal(res.rows[0].result, 'listed', 'listing still reports the orphan');
  assert.equal(res.rows[0].why, 'unsupported_entry', 'the reason column carries the issue');
  assert.equal(fs.existsSync(d), true, 'listing changed nothing');
});

// --- 11. preserved content, archive collisions and manifest durability --------------------------------

test('.git pointer and .scratch content are archived and restored', () => {
  const f = fixture('keep-dot', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, '.scratch', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, '.scratch', 'sub', 'work.txt'), 'scratch work\n');
  fs.writeFileSync(path.join(d, 'real.txt'), 'real\n');
  const gitPointer = fs.readFileSync(path.join(d, '.git'), 'utf8');
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);

  const archivePath = res.rows[0].archive;
  const listed = spawnSync('tar', ['-tzf', archivePath], { encoding: 'utf8' }).stdout;
  assert.ok(listed.split('\n').includes('.git'), '.git is in the archive');
  assert.ok(listed.split('\n').includes('.scratch/sub/work.txt'), '.scratch file is in the archive');

  const restore = manifestLines(f.out).find((l) => l.result === 'archived').restore;
  const r = spawnSync('sh', ['-c', restore], { encoding: 'utf8' });
  assert.equal(r.status, 0, `restore ran clean: ${r.stderr}`);
  assert.equal(fs.readFileSync(path.join(d, '.git'), 'utf8'), gitPointer,
    'the restored .git pointer is identical');
  assert.equal(fs.readFileSync(path.join(d, '.scratch', 'sub', 'work.txt'), 'utf8'), 'scratch work\n',
    'the restored .scratch file is identical');
});

test('an existing same-name archive is never overwritten; a fresh UTC-timestamped archive is written', () => {
  const f = fixture('collision', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'current\n');
  fs.mkdirSync(f.out, { recursive: true });
  const oldArchive = path.join(f.out, 'wt-orphan.tar.gz');
  fs.writeFileSync(oldArchive, 'older complete backup\n');
  const oldSha = sha(oldArchive);
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);
  assert.equal(fs.readFileSync(oldArchive, 'utf8'), 'older complete backup\n',
    'the existing archive is byte-identical');
  assert.equal(sha(oldArchive), oldSha, 'the existing archive digest is unchanged');

  const fresh = fs.readdirSync(f.out)
    .filter((n) => /^wt-orphan\.\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/.test(n));
  assert.equal(fresh.length, 1, `one UTC timestamped archive was created (got ${JSON.stringify(fs.readdirSync(f.out))})`);
  const freshArchive = path.join(f.out, fresh[0]);
  assert.notEqual(freshArchive, oldArchive, 'the new archive has its own name');
  assert.equal(res.rows[0].archive, freshArchive, 'the result names the new archive');
  const listed = spawnSync('tar', ['-tzf', freshArchive], { encoding: 'utf8' }).stdout;
  assert.ok(listed.includes('a.txt'), 'the new archive holds the current directory');
});

test('a manifest write failure keeps the directory and reports manifest_write_failed', () => {
  const f = fixture('manifest-fail', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);
  const before = listing(d);
  fs.mkdirSync(f.out, { recursive: true });
  fs.mkdirSync(path.join(f.out, 'manifest.jsonl'));

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  const row = res.rows[0];
  assert.equal(row.result, 'failed', 'the result is failed when the pending manifest cannot be written');
  assert.equal(row.why, 'manifest_write_failed', 'the reason names the manifest write');
  assert.equal(fs.existsSync(d), true, 'the directory survived');
  assert.equal(listing(d), before, 'the directory content is unchanged');
});

test('the archived_pending_delete manifest line exists before the directory is deleted', () => {
  const f = fixture('pending-before-delete', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);

  const rc = "const fsPre = require('fs');\n"
    + "const preLines = fsPre.readFileSync(path.join(opts.archiveDir, MANIFEST), 'utf8')"
    + ".trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l));\n"
    + "if (!preLines.some((l) => l.result === 'archived_pending_delete' && l.archive"
    + " && l.archive_sha256 && typeof l.restore === 'string' && l.restore.includes('tar -xzf')))"
    + " throw new Error('pending_delete line missing before delete');\n    ";
  const mod = mutant('pending-before-delete', (src) => src.replace(
    'fs.rmSync(dir, { recursive: true, force: true });',
    rc + 'fs.rmSync(dir, { recursive: true, force: true });',
  ));
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);

  const lines = manifestLines(f.out);
  assert.equal(lines.length, 2, 'pending and final lines are both present');
  assert.equal(lines[0].result, 'archived_pending_delete');
  assert.ok(lines[0].archive, 'the pending line carries the archive path');
  assert.ok(lines[0].archive_sha256, 'the pending line carries the sha256');
  assert.ok(lines[0].restore.includes('tar -xzf'), 'the pending line carries the restore command');
  assert.equal(lines[1].result, 'archived');
  assert.equal(lines[1].archive, lines[0].archive, 'the final line names the same archive');
});

// --- 12. negative control ------------------------------------------------------------------------------------

test('NEGATIVE CONTROL: removing the read-back verification turns the corrupt-archive case red', () => {
  // Same fixture, same corruption, two scripts. The shipped one keeps the original; a mutant
  // whose read-back leg is replaced by `{ ok: true }` deletes on an archive that does not hold
  // the content. That difference IS the control: the corrupt case is only green because the
  // verification leg exists.
  const build = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
    age(f.root);
    return f;
  };
  const CORRUPT_HELPER = 'function corruptNc(p) { const b = require("fs").readFileSync(p); '
    + 'b[Math.floor(b.length / 2)] ^= 0xff; require("fs").writeFileSync(p, b); }\n';
  const VERIFY_CALL = 'const verified = verifyArchive(staged, dir, packed);';

  // Shipped tool, with corruption injected right before the read-back.
  const fReal = build('nc-real');
  const realMod = mutant('nc-real', (src) => src
    .replace(VERIFY_CALL, `corruptNc(staged);\n  ${VERIFY_CALL}`)
    .replace('function listingSignature(', `${CORRUPT_HELPER}function listingSignature(`));
  const realRes = realMod.run(['--root', fReal.root, '--archive-dir', fReal.out, '--apply'], { procRoot: fReal.proc });

  // Mutant: same corruption, but the verdict is forced to ok, so nothing is ever compared.
  const fMut = build('nc-mut');
  const mutMod = mutant('nc-mut', (src) => src
    .replace(VERIFY_CALL, `corruptNc(staged);\n  const verified = { ok: true, sha256: sha256File(staged) };`)
    .replace('function listingSignature(', `${CORRUPT_HELPER}function listingSignature(`));
  const mutRes = mutMod.run(['--root', fMut.root, '--archive-dir', fMut.out, '--apply'], { procRoot: fMut.proc });

  assert.equal(realRes.rows[0].result, 'kept', 'shipped tool: corruption keeps the original');
  assert.equal(mutRes.rows[0].result, 'archived',
    'mutant: without the read-back verdict the same corruption deletes — the control goes red without it');
});

// --- 13. publish races, lock recheck, real containment and build exclusions ----------------------------

test('a competing archive created before publish is never overwritten; a fresh name is used and the directory is removed', () => {
  const f = fixture('publish-race', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'payload\n');
  age(f.root);
  const baseArchive = path.join(f.out, 'wt-orphan.tar.gz');
  const rivalContent = 'someone else wrote this\n';
  let rivalPath = null;
  let rivalSha = null;

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforePublish(archivePath) {
      if (rivalPath) return;
      rivalPath = archivePath;
      fs.writeFileSync(archivePath, rivalContent);
      rivalSha = sha(archivePath);
    },
  });

  assert.equal(rivalPath, baseArchive, 'the first candidate is the base archive name');
  assert.equal(fs.existsSync(baseArchive), true, 'the rival archive exists');
  assert.equal(fs.readFileSync(baseArchive, 'utf8'), rivalContent, 'the rival content is untouched');
  assert.equal(sha(baseArchive), rivalSha, 'the rival sha256 is unchanged');
  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);
  assert.notEqual(res.rows[0].archive, baseArchive, 'the new archive took a fresh name');
  assert.match(path.basename(res.rows[0].archive), /^wt-orphan\.\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/);
  assert.equal(fs.existsSync(d), false, 'the directory was removed');
  const listed = spawnSync('tar', ['-tzf', res.rows[0].archive], { encoding: 'utf8' }).stdout;
  assert.ok(listed.includes('a.txt'), 'the fresh archive holds the current directory');
});

test('a lock taken during packing keeps the directory', () => {
  const f = fixture('lock-race', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const lockPath = path.join(d, '.autopilot-worktree.lock');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  fs.writeFileSync(lockPath, '');
  age(f.root);
  let holder = null;
  let held = false;
  try {
    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
      procRoot: f.proc,
      beforeRecheck() {
        if (holder) return;
        holder = spawn('flock', ['-n', lockPath, '-c', 'sleep 8'], { stdio: 'ignore' });
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !held) {
          held = spawnSync('flock', ['-n', lockPath, 'true']).status !== 0;
          if (!held) spawnSync('sleep', ['0.2']);
        }
      },
    });
    assert.ok(held, 'the fixture lock was held during the recheck');
    assert.equal(res.rows[0].result, 'kept', 'the lock keeps the directory');
    assert.match(res.rows[0].why, /^lock_.*_before_delete$/, 'the reason names the lock recheck');
    assert.equal(fs.existsSync(d), true, 'the directory survived');
    assert.equal(fs.existsSync(path.join(f.out, 'wt-orphan.tar.gz')), false, 'the staged archive was discarded');
  } finally {
    if (holder) { try { holder.kill('SIGKILL'); } catch { /* already gone */ } }
  }
});

test('an --archive-dir symlink into --root is refused with exit 2 and writes or deletes nothing', () => {
  const f = fixture('symlink-inside', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const inner = path.join(d, 'node_modules');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  fs.symlinkSync(inner, f.out);
  age(f.root);
  const beforeRoot = listing(f.root);
  const beforeTarget = listing(inner);

  const r = spawnSync(process.execPath,
    [TOOL, '--root', f.root, '--archive-dir', f.out, '--apply'], { encoding: 'utf8' });

  assert.equal(r.status, 2, `exit code is 2 (stderr: ${r.stderr})`);
  assert.match(r.stderr, /must not be inside --root/, 'the refusal names the containment');
  assert.equal(listing(f.root), beforeRoot, '--root is unchanged');
  assert.equal(listing(inner), beforeTarget, 'the symlink target is unchanged');
  assert.equal(fs.existsSync(d), true, 'the orphan directory survived');
  assert.equal(fs.existsSync(path.join(f.out, 'manifest.jsonl')), false, 'nothing was written');
});

test('an --archive-dir symlink into a dotdot-prefixed orphan directory is refused with exit 2 and writes or deletes nothing', () => {
  const f = fixture('symlink-dotdot-name', { classes: { '..wt': 'orphan' } });
  const d = f.dirs['..wt'];
  const inner = path.join(d, 'node_modules');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'pkg.txt'), 'keep\n');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  fs.symlinkSync(inner, f.out);
  age(f.root);
  const beforeRoot = listing(f.root);
  const beforeTarget = listing(inner);

  const r = spawnSync(process.execPath,
    [TOOL, '--root', f.root, '--archive-dir', f.out, '--apply'], { encoding: 'utf8' });

  assert.equal(r.status, 2, `exit code is 2 (stderr: ${r.stderr})`);
  assert.match(r.stderr, /must not be inside --root/, 'the refusal names the containment');
  assert.equal(listing(f.root), beforeRoot, '--root is unchanged');
  assert.equal(listing(inner), beforeTarget, 'the symlink target is unchanged');
  assert.equal(fs.existsSync(d), true, 'the orphan directory survived');
  assert.equal(fs.existsSync(path.join(f.out, 'manifest.jsonl')), false, 'nothing was written');
});

test('a same-length, same-mtime content swap during packing keeps the directory', () => {
  const f = fixture('swap-mtime', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const file = path.join(d, 'a.txt');
  fs.writeFileSync(file, 'original content\n');
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      const st = fs.statSync(file);
      const original = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, 'X'.repeat(original.length));
      fs.utimesSync(file, st.atime, st.mtime);
    },
  });

  assert.equal(res.rows[0].result, 'kept', 'the swap keeps the directory');
  assert.equal(res.rows[0].why, 'changed_during_pack', 'the reason names the recheck');
  assert.equal(fs.existsSync(d), true, 'the directory survived');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-orphan.tar.gz')), false, 'no archive was published');
});

test('a file made unreadable during packing keeps the directory', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make the file unreadable');
    return;
  }
  const f = fixture('unreadable-during-pack', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const file = path.join(d, 'a.txt');
  fs.writeFileSync(file, 'secret\n');
  age(f.root);
  try {
    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
      procRoot: f.proc,
      beforeRecheck() { fs.chmodSync(file, 0o000); },
    });
    assert.equal(res.rows[0].result, 'kept', 'an unreadable recheck keeps the directory');
    assert.equal(res.rows[0].why, 'unreadable_entry', 'the reason is the recheck issue');
    assert.ok(res.rows[0].issues.some((i) => i.path === 'a.txt' && i.reason === 'unreadable_entry'),
      'the recheck issue records the path and reason');
    assert.equal(fs.existsSync(d), true, 'the directory survived');
    assert.equal(fs.existsSync(path.join(f.out, 'wt-orphan.tar.gz')), false, 'no archive was published');
  } finally {
    try { fs.chmodSync(file, 0o644); } catch { /* already gone */ }
  }
});

test('old files in a just-modified directory keep it as too_new', () => {
  const f = fixture('dir-too-new', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);
  const now = new Date();
  fs.utimesSync(d, now, now);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'kept', 'the directory mtime is part of the age gate');
  assert.match(res.rows[0].why, /too_new/, 'the reason names the age gate');
  assert.equal(fs.existsSync(d), true, 'the directory survived');
});

test('a declared build path that does not exist is skipped and the directory is archived', () => {
  const f = fixture('declared-absent', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autopilot', 'build-artifacts.json'),
    JSON.stringify({ paths: ['courier/target'] }));
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);
  assert.equal(fs.existsSync(d), false, 'the directory was removed');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-orphan.tar.gz')), true, 'the archive exists');
});

test('a declared build path that returns EACCES keeps the directory', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make the path unreadable');
    return;
  }
  const f = fixture('declared-eacces', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const secret = path.join(f.base, 'secret');
  fs.mkdirSync(secret);
  fs.mkdirSync(path.join(d, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(d, '.autopilot', 'build-artifacts.json'),
    JSON.stringify({ paths: ['courier/target'] }));
  fs.symlinkSync(secret, path.join(d, 'courier'));
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);
  fs.chmodSync(secret, 0o000);
  try {
    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
    assert.equal(res.rows[0].result, 'kept', 'a declared path EACCES keeps the directory');
    assert.equal(res.rows[0].why, 'unreadable_entry', 'the reason is unreadable_entry');
    assert.ok(res.rows[0].issues.some((i) => i.path === 'courier/target' && i.reason === 'unreadable_entry'),
      'the declared path EACCES is recorded');
    assert.equal(fs.existsSync(d), true, 'the directory survived');
  } finally {
    try { fs.chmodSync(secret, 0o755); } catch { /* already gone */ }
  }
});

// --- 14. --backup-only: read-only backup with manifest and restore --------------------------------------

test('--backup-only backs up and verifies without writing anything in the original tree', () => {
  const f = fixture('backup-only', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'a.txt'), 'tracked\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'never committed\n');
  fs.symlinkSync('/etc/hostname', path.join(d, 'link'));
  fs.writeFileSync(path.join(d, '.autopilot-worktree'), 'schema=2\nbranch=feat/backup\nbase_sha=deadbeef\n');
  age(f.root);
  const before = treeSnapshot(d);
  const beforeRoot = listing(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  const row = res.rows[0];

  assert.equal(row.result, 'backed_up', `backed up (why=${row.why})`);
  assert.equal(row.in_use, false, 'no process cwd inside');
  assertTreeUnchanged(d, before);
  assert.equal(listing(f.root), beforeRoot, '--root is unchanged');
  assert.equal(fs.existsSync(path.join(d, '.autopilot-worktree.lock')), false,
    'no lock file was created inside the original');

  const lines = manifestLines(f.out);
  assert.equal(lines.length, 1, 'one backed_up manifest line');
  const rec = lines[0];
  assert.equal(rec.name, 'wt-orphan');
  assert.equal(rec.repo, path.join(f.base, 'gone'));
  assert.equal(rec.branch, 'feat/backup');
  assert.equal(rec.base_sha, 'deadbeef');
  assert.equal(rec.path, d, 'the record carries the original path');
  assert.ok(!Number.isNaN(Date.parse(rec.mtime)), 'the record carries the original mtime');
  assert.equal(rec.files, row.files);
  assert.ok(rec.files >= 4, `file count includes links (got ${rec.files})`);
  assert.equal(rec.bytes, row.bytes);
  assert.ok(rec.bytes > 0, 'byte count is recorded');
  assert.deepEqual(rec.excluded, [], 'no build output to exclude');
  assert.equal(rec.archive, path.join(f.out, 'wt-orphan.tar.gz'));
  assert.equal(rec.archive_sha256, sha(rec.archive), 'the record pins the backup digest');
  assert.ok(rec.restore.includes('tar -xzf'), 'the record carries a restore command');
  assert.equal(rec.result, 'backed_up');
  assert.equal(rec.in_use, false);

  const restored = tmpdir('backup-restore');
  const r = spawnSync('tar', ['-xzf', rec.archive, '-C', restored], { encoding: 'utf8' });
  assert.equal(r.status, 0, `backup extract ran clean: ${r.stderr}`);
  assert.deepEqual(contentSnapshot(restored), contentSnapshot(d),
    'the backup restores the original file for file');
});

test('--backup-only still backs up when a process cwd is inside and records in_use true', () => {
  const f = fixture('backup-in-use', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'busy\n');
  age(f.root);
  fs.mkdirSync(path.join(f.proc, '4242'));
  fs.symlinkSync(d, path.join(f.proc, '4242', 'cwd'));
  const before = treeSnapshot(d);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  const row = res.rows[0];

  assert.equal(row.result, 'backed_up', `live cwd is not a skip gate for backup (why=${row.why})`);
  assert.equal(row.in_use, true, 'the result reports in_use true');
  const rec = manifestLines(f.out)[0];
  assert.equal(rec.in_use, true, 'the manifest records in_use true');
  assert.equal(rec.result, 'backed_up');
  assertTreeUnchanged(d, before);
});

test('--backup-only records in_use null when the process table is unknown', () => {
  const f = fixture('backup-proc-unknown', { classes: { 'wt-orphan': 'orphan' }, benignPid: false });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  fs.mkdirSync(path.join(f.proc, '4243'));
  fs.writeFileSync(path.join(f.proc, '4243', 'cwd.err'), 'EACCES\n');
  fs.writeFileSync(path.join(f.proc, '4243', 'status'),
    `Name:\tsleep\nState:\tS (sleeping)\nUid:\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\t${process.getuid()}\n`
    + `Gid:\t${process.getgid()}\t${process.getgid()}\t${process.getgid()}\t${process.getgid()}\n`);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  assert.equal(res.rows[0].result, 'backed_up', 'an unknown process table still backs up');
  assert.equal(res.rows[0].in_use, null);
  assert.equal(manifestLines(f.out)[0].in_use, null, 'the manifest records in_use null');
});

test('--backup-only fails and leaves no backup when a file changes during packing', () => {
  const f = fixture('backup-race', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const a = path.join(d, 'a.txt');
  fs.writeFileSync(a, 'original content\n');
  age(f.root);

  const res = run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], {
    procRoot: f.proc,
    beforeRecheck() { fs.writeFileSync(a, 'changed during pack\n'); },
  });
  const row = res.rows[0];

  assert.equal(row.result, 'failed', 'a changed original fails the backup');
  assert.match(row.why, /changed_during_pack/, 'the reason names the pre/post difference');
  assert.equal(row.archive, null, 'no archive was published');
  const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
  assert.deepEqual(archives, [], 'no staged or published tar.gz was left behind');
  assert.equal(manifestLines(f.out).length, 0, 'no backed_up record was written');
});

test('--backup-only run twice on the same directory writes two differently named backups and leaves the old one unchanged', () => {
  const f = fixture('backup-rerun', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'same content\n');
  age(f.root);

  const first = run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  assert.equal(first.rows[0].result, 'backed_up', `first backup (why=${first.rows[0].why})`);
  const firstArchive = first.rows[0].archive;
  const firstSha = sha(firstArchive);
  const tarsOf = () => fs.readdirSync(f.out).filter((n) => /^wt-orphan.*\.tar\.gz$/.test(n));
  assert.equal(tarsOf().length, 1);

  const second = run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  assert.equal(second.rows[0].result, 'backed_up', `second backup is made fresh (why=${second.rows[0].why})`);
  assert.notEqual(second.rows[0].archive, firstArchive, 'the second backup has a different filename');
  assert.equal(tarsOf().length, 2, 'both backups exist');
  assert.equal(fs.existsSync(firstArchive), true, 'the old backup is still there');
  assert.equal(sha(firstArchive), firstSha, 'the old backup is byte-identical');
  assert.equal(manifestLines(f.out).filter((l) => l.result === 'backed_up').length, 2,
    'a second backed_up record was appended');
});

test('--backup-only and --apply are mutually exclusive: exit 2 and nothing done', () => {
  const f = fixture('backup-mutex', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  const before = listing(f.root);

  const r = spawnSync(process.execPath,
    [TOOL, '--root', f.root, '--archive-dir', f.out, '--backup-only', '--apply'], { encoding: 'utf8' });

  assert.equal(r.status, 2, `exit code is 2 (stderr: ${r.stderr})`);
  assert.match(r.stderr, /mutually exclusive/, 'the refusal names the conflict');
  assert.equal(listing(f.root), before, '--root is unchanged');
  assert.equal(fs.existsSync(f.out), false, '--archive-dir was not created');
});

test('--backup-only keeps the --archive-dir pre-flight refusals', () => {
  const f = fixture('backup-preflight', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x'.repeat(8192));
  age(f.root);
  const before = listing(f.root);

  const prev = process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES;
  process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES = '1';
  let err;
  try {
    run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  } catch (e) { err = e; } finally {
    if (prev === undefined) delete process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES;
    else process.env.AUTOPILOT_ARCHIVE_ORPHAN_FREE_BYTES = prev;
  }
  assert.ok(err, 'short free space refused');
  assert.match(err.message, /refused/, 'the reason is the space figure');
  assert.equal(listing(f.root), before, 'nothing was written');

  const inside = spawnSync(process.execPath,
    [TOOL, '--root', f.root, '--archive-dir', path.join(f.root, 'nested'), '--backup-only'], { encoding: 'utf8' });
  assert.equal(inside.status, 2, `inside --root exits 2 (stderr: ${inside.stderr})`);
  assert.match(inside.stderr, /must not be inside --root/, 'the refusal names containment');
  assert.equal(listing(f.root), before, 'still nothing written');
});

// --- 15. --only filtering and validation ---------------------------------------------------------------

test('--only restricts listing, --backup-only and --apply to the named directories', () => {
  const f = fixture('only', { classes: { 'wt-a': 'orphan', 'wt-b': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-a'], 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(f.dirs['wt-b'], 'b.txt'), 'b\n');
  age(f.root);

  const listedOne = run(['--root', f.root, '--archive-dir', f.out, '--only', 'wt-a'], { procRoot: f.proc });
  assert.deepEqual(listedOne.rows.map((r) => r.name), ['wt-a'], 'listing is filtered');
  const listedBoth = run(['--root', f.root, '--archive-dir', f.out, '--only', 'wt-a', '--only', 'wt-b'], { procRoot: f.proc });
  assert.deepEqual(listedBoth.rows.map((r) => r.name), ['wt-a', 'wt-b'], '--only is repeatable');

  const backed = run(['--root', f.root, '--archive-dir', f.out, '--backup-only', '--only', 'wt-a'], { procRoot: f.proc });
  assert.deepEqual(backed.rows.map((r) => r.name), ['wt-a']);
  assert.equal(backed.rows[0].result, 'backed_up');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-a.tar.gz')), true, 'wt-a was backed up');
  assert.equal(fs.existsSync(path.join(f.out, 'wt-b.tar.gz')), false, 'wt-b was not backed up');
  assert.equal(fs.existsSync(f.dirs['wt-b']), true, 'wt-b still exists');
  assert.equal(fs.existsSync(f.dirs['wt-a']), true, 'wt-a still exists');

  const applied = run(['--root', f.root, '--archive-dir', f.out, '--apply', '--only', 'wt-b'], { procRoot: f.proc });
  assert.deepEqual(applied.rows.map((r) => r.name), ['wt-b']);
  assert.equal(applied.rows[0].result, 'archived', `wt-b archived (why=${applied.rows[0].why})`);
  assert.equal(fs.existsSync(f.dirs['wt-b']), false, 'wt-b was removed');
  assert.equal(fs.existsSync(f.dirs['wt-a']), true, 'wt-a was left alone');
});

test('--only rejects illegal and absent names with exit 2 and does nothing', () => {
  const f = fixture('only-bad', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  age(f.root);
  const before = listing(f.root);

  for (const bad of ['', '.', '..', 'a/b']) {
    const r = spawnSync(process.execPath,
      [TOOL, '--root', f.root, '--archive-dir', f.out, '--only', bad], { encoding: 'utf8' });
    assert.equal(r.status, 2, `illegal --only ${JSON.stringify(bad)} exits 2 (stderr: ${r.stderr})`);
    assert.match(r.stderr, /--only/, 'the refusal names --only');
    assert.equal(listing(f.root), before, `illegal name ${JSON.stringify(bad)} changed nothing`);
    assert.equal(fs.existsSync(f.out), false, 'no archive dir was created');
  }

  const missing = spawnSync(process.execPath,
    [TOOL, '--root', f.root, '--archive-dir', f.out, '--only', 'nope', '--only', 'gone'], { encoding: 'utf8' });
  assert.equal(missing.status, 2, `absent --only exits 2 (stderr: ${missing.stderr})`);
  assert.match(missing.stderr, /nope/, 'the error lists the first missing name');
  assert.match(missing.stderr, /gone/, 'the error lists every missing name');
  assert.equal(listing(f.root), before, 'an absent name changed nothing');
  assert.equal(fs.existsSync(f.out), false, 'an absent name created no archive dir');

  const noValue = spawnSync(process.execPath,
    [TOOL, '--root', f.root, '--archive-dir', f.out, '--only'], { encoding: 'utf8' });
  assert.equal(noValue.status, 2, '--only without a value exits 2');
});

// --- 16. --backup-only negative control -----------------------------------------------------------------

test('NEGATIVE CONTROL: a --backup-only delete path turns the untouched-original case red', () => {
  const f = fixture('nc-backup-delete', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'a.txt'), 'tracked\n');
  fs.writeFileSync(path.join(d, 'untracked.txt'), 'never committed\n');
  age(f.root);
  const before = treeSnapshot(d);

  const mod = mutant('backup-delete', (src) => src.replace(
    "out.result = 'backed_up';",
    "require('fs').rmSync(dir, { recursive: true, force: true });\n  out.result = 'backed_up';",
  ));
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });

  assert.equal(res.rows[0].result, 'backed_up', 'the mutant still reports a successful backup');
  assert.equal(fs.existsSync(d), false, 'the mutant took --backup-only down the delete path');
  assert.throws(() => assertTreeUnchanged(d, before),
    'the untouched-original assertion goes red when --backup-only deletes');
});

// --- 17. orphan backup hardening ------------------------------------------------------------------------

test('manifest writes never follow symlinks and require a sole-link regular manifest (apply and backup-only)', () => {
  for (const mode of ['--apply', '--backup-only']) {
    for (const bad of ['symlink', 'hardlink']) {
      const f = fixture(`manifest-${mode.slice(2)}-${bad}`, { classes: { 'wt-orphan': 'orphan' } });
      const d = f.dirs['wt-orphan'];
      fs.writeFileSync(path.join(d, 'a.txt'), 'payload\n');
      age(f.root);
      fs.mkdirSync(f.out, { recursive: true });
      const target = path.join(f.base, 'outside-manifest.jsonl');
      fs.writeFileSync(target, 'untouched\n');
      const manifest = path.join(f.out, 'manifest.jsonl');
      if (bad === 'symlink') fs.symlinkSync(target, manifest);
      else fs.linkSync(target, manifest);

      const res = run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc });
      const row = res.rows[0];

      assert.equal(row.result, 'failed',
        `${mode}/${bad}: manifest write must be treated as failed (got ${row.result}:${row.why})`);
      assert.equal(row.why, 'manifest_write_failed', `${mode}/${bad}: the reason names the manifest write`);
      assert.equal(fs.readFileSync(target, 'utf8'), 'untouched\n',
        `${mode}/${bad}: the symlink/hardlink target was not written through`);
      assert.equal(fs.existsSync(d), true, `${mode}/${bad}: the original survived`);
      const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
      assert.deepEqual(archives, [], `${mode}/${bad}: no archive was published`);
    }
  }
});

test('symlink targets are part of the walk signature and must match the archived link', () => {
  const fixed = new Date('2020-01-01T00:00:00Z');
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    const link = path.join(d, 'link');
    fs.symlinkSync('targetA', link);
    age(f.root);
    fs.lutimesSync(link, fixed, fixed);
    return { f, link };
  };

  const a = setup('link-signature');
  const swap = () => {
    fs.rmSync(a.link);
    fs.symlinkSync('targetB', a.link);
    fs.lutimesSync(a.link, fixed, fixed);
  };
  const resA = run(['--root', a.f.root, '--archive-dir', a.f.out, '--apply'], {
    procRoot: a.f.proc,
    beforeRecheck: swap,
  });
  assert.equal(resA.rows[0].result, 'kept',
    `a same-size, same-mtime link target swap keeps the directory (got ${resA.rows[0].result}:${resA.rows[0].why})`);
  assert.equal(resA.rows[0].why, 'changed_during_pack', 'the recheck signature carries the link target');
  assert.equal(fs.existsSync(a.f.dirs['wt-orphan']), true, 'the original survived');

  const b = setup('link-verify');
  const resB = run(['--root', b.f.root, '--archive-dir', b.f.out, '--apply'], {
    procRoot: b.f.proc,
    beforePack() {
      fs.rmSync(b.link);
      fs.symlinkSync('targetB', b.link);
      fs.lutimesSync(b.link, fixed, fixed);
    },
  });
  assert.equal(resB.rows[0].result, 'kept', `a mismatched archived link keeps the directory (why=${resB.rows[0].why})`);
  assert.match(resB.rows[0].why, /verify_failed:link_target_mismatch/,
    'the archive link target is compared with the walk record');
  assert.equal(fs.existsSync(b.f.dirs['wt-orphan']), true, 'the original survived');
});

test('--only rejects a first-level file or symlink with exit 2 and does nothing', () => {
  const f = fixture('only-types', { classes: { 'wt-orphan': 'orphan' } });
  fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
  const file = path.join(f.root, 'not-a-dir');
  fs.writeFileSync(file, 'x\n');
  const link = path.join(f.root, 'link-to-dir');
  fs.symlinkSync(f.dirs['wt-orphan'], link);
  age(f.root);
  const before = listing(f.root);

  for (const bad of ['not-a-dir', 'link-to-dir']) {
    const r = spawnSync(process.execPath,
      [TOOL, '--root', f.root, '--archive-dir', f.out, '--backup-only', '--only', 'wt-orphan', '--only', bad],
      { encoding: 'utf8' });
    assert.equal(r.status, 2, `--only ${bad} exits 2 (stderr: ${r.stderr})`);
    assert.match(r.stderr, /--only/, 'the refusal names --only');
    assert.equal(listing(f.root), before, `--only ${bad} changed nothing`);
    assert.equal(fs.existsSync(f.out), false, `--only ${bad} created no archive dir and did no work`);
  }
});

test('a file added to the original during publish keeps --apply from deleting and fails --backup-only', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`publish-late-${mode.slice(2)}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    age(f.root);
    let added = false;

    const res = run(['--root', f.root, '--archive-dir', f.out, mode], {
      procRoot: f.proc,
      beforePublish() {
        if (added) return;
        added = true;
        fs.writeFileSync(path.join(d, 'late.txt'), 'appeared during publish\n');
      },
    });
    const row = res.rows[0];
    assert.equal(added, true, `${mode}: the publish-period injection fired`);
    assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
      `${mode}: a publish-period change must not succeed (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'changed_during_pack', `${mode}: the reason names the final re-walk`);
    assert.equal(fs.existsSync(d), true, `${mode}: the original directory survived`);
    assert.equal(fs.existsSync(path.join(d, 'late.txt')), true, `${mode}: the new file survived`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: the new backup was discarded`);
  }
});

test('a backup corrupted during publish keeps --apply from deleting the original', () => {
  const f = fixture('publish-corrupt', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'payload\n');
  age(f.root);
  let corrupted = false;

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    afterPublish(archivePath) {
      if (corrupted) return;
      corrupted = true;
      corruptArchive(archivePath);
    },
  });
  const row = res.rows[0];

  assert.equal(corrupted, true, 'the publish-period corruption fired');
  assert.equal(row.result, 'kept', `a corrupted published backup keeps the directory (got ${row.result}:${row.why})`);
  assert.equal(row.why, 'published_sha256_mismatch', 'the published file digest no longer matches read-back');
  assert.equal(fs.existsSync(d), true, 'the original directory survived');
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'payload\n', 'the original content is intact');
  const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
  assert.deepEqual(archives, [], 'the corrupted published backup was discarded');
});

test('two symlink targets that differ only in non-UTF-8 bytes are treated as different', () => {
  const fixed = new Date('2020-01-01T00:00:00Z');
  const targetA = Buffer.from([0x61, 0xff]);
  const targetB = Buffer.from([0x61, 0xfe]);
  assert.equal(targetA.toString('utf8'), targetB.toString('utf8'),
    'the two byte targets collapse to the same UTF-8 text — only raw bytes tell them apart');
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    const link = path.join(d, 'link');
    fs.symlinkSync(targetA, link);
    age(f.root);
    fs.lutimesSync(link, fixed, fixed);
    return { f, link };
  };

  const a = setup('nonutf8-link-signature');
  const resA = run(['--root', a.f.root, '--archive-dir', a.f.out, '--apply'], {
    procRoot: a.f.proc,
    beforeRecheck() {
      fs.rmSync(a.link);
      fs.symlinkSync(targetB, a.link);
      fs.lutimesSync(a.link, fixed, fixed);
    },
  });
  assert.equal(resA.rows[0].result, 'kept',
    `the raw-byte link target change keeps the directory (got ${resA.rows[0].result}:${resA.rows[0].why})`);
  assert.equal(resA.rows[0].why, 'changed_during_pack', 'the recheck signature distinguishes raw link bytes');
  assert.equal(fs.existsSync(a.f.dirs['wt-orphan']), true, 'the original survived');

  const b = setup('nonutf8-link-verify');
  const resB = run(['--root', b.f.root, '--archive-dir', b.f.out, '--apply'], {
    procRoot: b.f.proc,
    beforePack() {
      fs.rmSync(b.link);
      fs.symlinkSync(targetB, b.link);
      fs.lutimesSync(b.link, fixed, fixed);
    },
  });
  assert.equal(resB.rows[0].result, 'kept', `a mismatched raw-byte archived link keeps the directory (why=${resB.rows[0].why})`);
  assert.match(resB.rows[0].why, /verify_failed:link_target_mismatch/,
    'the archive link target is compared as raw bytes against the walk record');
  assert.equal(fs.existsSync(b.f.dirs['wt-orphan']), true, 'the original survived');
});

test('restore commands shell-quote paths with spaces, quotes, dollars and backticks', () => {
  const base = tmpdir('restore-quote');
  const root = path.join(base, "root $HOME $(false) `false` 'q'");
  const out = path.join(base, "out $HOME $(false) `false` 'q'");
  const d = path.join(root, 'wt-orphan');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, '.git'), `gitdir: ${path.join(base, 'gone', '.git', 'worktrees', 'wt-orphan')}\n`);
  fs.writeFileSync(path.join(d, 'a.txt'), 'quoted\n');
  const proc = path.join(base, 'proc');
  fs.mkdirSync(path.join(proc, '4000'), { recursive: true });
  fs.symlinkSync(base, path.join(proc, '4000', 'cwd'));
  age(root);

  const res = run(['--root', root, '--archive-dir', out, '--apply'], { procRoot: proc });
  assert.equal(res.rows[0].result, 'archived', `archived (why=${res.rows[0].why})`);
  const restore = manifestLines(out)[0].restore;
  const r = spawnSync('sh', ['-c', restore], { encoding: 'utf8' });
  assert.equal(r.status, 0, `restore ran clean: ${r.stderr}`);
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'quoted\n',
    'the restore wrote to the exact literal path');
});

// --- 18. orphan backup final checks ---------------------------------------------------------------

function setupFinalWalkFixture(label) {
  const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const sub = path.join(d, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  fs.writeFileSync(path.join(sub, 'b.txt'), 'y\n');
  age(f.root);
  return { f, d, sub };
}

function runWithFinalWalkAdds(tool, f, d, sub, mode) {
  const targets = new Map([
    [path.resolve(d), 'late-root.txt'],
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
    const res = tool.run(['--root', f.root, '--archive-dir', f.out, mode], {
      procRoot: f.proc,
      beforeRecheck() { active = true; },
    });
    return { res, added };
  } finally {
    fs.readdirSync = origReaddir;
  }
}

function withManifestCloseFailure(manifestPath, fn) {
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const manifestFds = new Set();
  fs.openSync = function patchedOpen(p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    if (String(p) === manifestPath) manifestFds.add(fd);
    return fd;
  };
  fs.closeSync = function patchedClose(fd) {
    if (manifestFds.has(fd)) {
      manifestFds.delete(fd);
      origClose.call(fs, fd);
      const err = new Error('simulated manifest close failure');
      err.code = 'EIO';
      throw err;
    }
    return origClose.call(fs, fd);
  };
  try {
    return fn();
  } finally {
    fs.openSync = origOpen;
    fs.closeSync = origClose;
  }
}

test('a file added during the final walk in the root and a subdirectory is detected (--apply and --backup-only)', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const { f, d, sub } = setupFinalWalkFixture(`final-walk-meta-${mode.slice(2)}`);
    const { res, added } = runWithFinalWalkAdds({ run }, f, d, sub, mode);
    const row = res.rows[0];

    assert.equal(added.size, 2, `${mode}: both mid-walk additions fired`);
    assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
      `${mode}: a mid-walk change must not report success (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'changed_during_pack', `${mode}: the reason names the final-walk change`);
    assert.equal(fs.existsSync(d), true, `${mode}: the original survived`);
    assert.equal(fs.readFileSync(path.join(d, 'late-root.txt'), 'utf8'), 'added during final walk\n',
      `${mode}: the root addition survived`);
    assert.equal(fs.readFileSync(path.join(sub, 'late-sub.txt'), 'utf8'), 'added during final walk\n',
      `${mode}: the subdirectory addition survived`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: the new archive was discarded`);
  }
});

test('NEGATIVE CONTROL: removing the final directory metadata recheck turns the mid-walk case red', () => {
  const a = setupFinalWalkFixture('nc-final-meta-real');
  const real = runWithFinalWalkAdds({ run }, a.f, a.d, a.sub, '--apply');
  assert.equal(real.res.rows[0].result, 'kept', 'shipped tool keeps the mid-walk change');
  assert.equal(real.res.rows[0].why, 'changed_during_pack');

  const mod = mutant('nc-final-meta', (src) => src.replace(
    'const dirChanged = collectDirMetadataChanges(root, dirMetas, addIssue);',
    'const dirChanged = [];',
  ));
  const b = setupFinalWalkFixture('nc-final-meta-mut');
  const mut = runWithFinalWalkAdds(mod, b.f, b.d, b.sub, '--apply');
  assert.equal(mut.res.rows[0].result, 'archived',
    'without the directory metadata recheck the same mid-walk change is not seen — the case goes red');
  assert.equal(fs.existsSync(b.d), false, 'mutant removed the directory despite the mid-walk additions');
});

test('default build names exclude only real directories: node_modules as a file or symlink is backed up and verified', () => {
  for (const kind of ['file', 'symlink', 'dir']) {
    const f = fixture(`build-name-${kind}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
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
    age(f.root);

    const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
    const row = res.rows[0];
    assert.equal(row.result, 'archived', `${kind}: archived (why=${row.why})`);
    const listed = spawnSync('tar', ['-tzf', row.archive], { encoding: 'utf8' }).stdout.split('\n');

    if (kind === 'dir') {
      assert.equal(listed.includes('node_modules'), false, 'a real node_modules directory is still excluded');
      assert.ok(row.excluded.some((e) => e.path === 'node_modules' && e.bytes > 0),
        'the excluded directory is recorded with its bytes');
    } else {
      assert.ok(listed.includes('node_modules'), `${kind}: node_modules is archived as itself`);
      assert.equal(row.excluded.some((e) => e.path === 'node_modules'), false,
        `${kind}: a non-directory node_modules is not recorded as excluded`);
      const restored = tmpdir(`build-name-restore-${kind}`);
      const ex = spawnSync('tar', ['-xzf', row.archive, '-C', restored], { encoding: 'utf8' });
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
  for (const mode of ['--apply', '--backup-only']) {
    for (const toKind of ['file', 'symlink']) {
      const f = fixture(`excluded-type-${mode.slice(2)}-${toKind}`, { classes: { 'wt-orphan': 'orphan' } });
      const d = f.dirs['wt-orphan'];
      fs.mkdirSync(path.join(d, 'node_modules'));
      fs.writeFileSync(path.join(d, 'node_modules', 'pkg.js'), 'cache\n');
      fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
      age(f.root);
      let swapped = false;

      const res = run(['--root', f.root, '--archive-dir', f.out, mode], {
        procRoot: f.proc,
        beforeRecheck() {
          if (swapped) return;
          swapped = true;
          fs.rmSync(path.join(d, 'node_modules'), { recursive: true, force: true });
          if (toKind === 'file') fs.writeFileSync(path.join(d, 'node_modules'), 'now a regular file\n');
          else fs.symlinkSync('/etc/hostname', path.join(d, 'node_modules'));
        },
      });
      const row = res.rows[0];

      assert.equal(swapped, true, `${mode}/${toKind}: the type swap fired`);
      assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
        `${mode}/${toKind}: a changed excluded type must not report success (got ${row.result}:${row.why})`);
      assert.equal(row.why, 'changed_during_pack', `${mode}/${toKind}: the reason names the changed item`);
      assert.equal(fs.existsSync(d), true, `${mode}/${toKind}: the original directory survived`);
      assert.equal(fs.existsSync(path.join(d, 'node_modules')), true, `${mode}/${toKind}: the replacement survived`);
      const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
      assert.deepEqual(archives, [], `${mode}/${toKind}: the new archive was discarded`);
    }
  }
});

test('NEGATIVE CONTROL: excluding every same-named build entry turns the node_modules file case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'node_modules'), 'regular file content\n');
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    return f;
  };
  const mod = mutant('nc-build-name-type', (src) => src
    .replace('BUILD_NAMES.has(name) && d.isDirectory()', 'BUILD_NAMES.has(name)')
    .replace('if (!declared.has(rel) && !st.isDirectory()) {', 'if (false) {'));

  const fReal = setup('nc-build-name-real');
  const realRes = run(['--root', fReal.root, '--archive-dir', fReal.out, '--apply'], { procRoot: fReal.proc });
  const realListed = spawnSync('tar', ['-tzf', realRes.rows[0].archive], { encoding: 'utf8' }).stdout.split('\n');
  assert.ok(realListed.includes('node_modules'), 'shipped tool archives a regular file named node_modules');

  const fMut = setup('nc-build-name-mut');
  const mutRes = mod.run(['--root', fMut.root, '--archive-dir', fMut.out, '--apply'], { procRoot: fMut.proc });
  const mutListed = spawnSync('tar', ['-tzf', mutRes.rows[0].archive], { encoding: 'utf8' }).stdout.split('\n');
  assert.equal(mutRes.rows[0].result, 'archived');
  assert.equal(mutListed.includes('node_modules'), false,
    'mutant excludes the regular file by name — the case goes red without the directory-type rule');
});

test('NEGATIVE CONTROL: removing the excluded-type recheck turns the type-change case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.mkdirSync(path.join(d, 'node_modules'));
    fs.writeFileSync(path.join(d, 'node_modules', 'pkg.js'), 'cache\n');
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    return f;
  };
  const swap = (f) => {
    fs.rmSync(path.join(f.dirs['wt-orphan'], 'node_modules'), { recursive: true, force: true });
    fs.symlinkSync('/etc/hostname', path.join(f.dirs['wt-orphan'], 'node_modules'));
  };

  const fReal = setup('nc-excl-type-real');
  const realRes = run(['--root', fReal.root, '--archive-dir', fReal.out, '--apply'], {
    procRoot: fReal.proc, beforeRecheck: () => swap(fReal),
  });
  assert.equal(realRes.rows[0].result, 'kept', 'shipped tool keeps a changed excluded item');
  assert.equal(realRes.rows[0].why, 'changed_during_pack');

  const mod = mutant('nc-excl-type', (src) => src.replace(
    'const exclCheck = excludedTypeChange(dir, exclusions);',
    'const exclCheck = { changed: false };',
  ));
  const fMut = setup('nc-excl-type-mut');
  const mutRes = mod.run(['--root', fMut.root, '--archive-dir', fMut.out, '--apply'], {
    procRoot: fMut.proc, beforeRecheck: () => swap(fMut),
  });
  assert.equal(mutRes.rows[0].result, 'archived',
    'without the excluded-type recheck the changed type is not seen — the case goes red');
  assert.equal(fs.existsSync(fMut.dirs['wt-orphan']), false, 'mutant deleted the changed original');
});

test('a non-UTF-8 filename fails and keeps the orphan even beside its replacement-character twin', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    const sep = Buffer.from(path.sep);
    const badDir = Buffer.concat([Buffer.from(d), sep, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff])]);
    const twinDir = Buffer.concat([Buffer.from(d), sep, Buffer.from('bad-\uFFFD', 'utf8')]);
    fs.mkdirSync(badDir);
    fs.mkdirSync(twinDir);
    const inside = Buffer.concat([badDir, sep, Buffer.from('inside.txt')]);
    fs.writeFileSync(inside, 'must not be lost\n');
    age(f.root);
    return { f, d, badDir, twinDir, inside };
  };

  for (const mode of ['--apply', '--backup-only']) {
    const { f, d, badDir, twinDir, inside } = setup(`nonutf8-name-${mode.slice(2)}`);
    const res = run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc });
    const row = res.rows[0];

    assert.equal(row.result, 'failed',
      `${mode}: an unrepresentable filename must fail the orphan (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'filename_unrepresentable', `${mode}: the reason names the filename`);
    assert.ok(row.issues.some((i) => i.reason === 'filename_unrepresentable'),
      `${mode}: the issue records the unrepresentable filename`);
    assert.equal(fs.existsSync(d), true, `${mode}: the orphan directory survived`);
    assert.equal(fs.existsSync(inside), true, `${mode}: the entry inside the invalid-named directory survived`);
    assert.equal(fs.existsSync(badDir), true, `${mode}: the invalid-named directory survived`);
    assert.equal(fs.existsSync(twinDir), true, `${mode}: the replacement-character twin survived`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: no archive was published`);
  }
});

test('NEGATIVE CONTROL: accepting non-UTF-8 names turns the unrepresentable-filename case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    const sep = Buffer.from(path.sep);
    const badDir = Buffer.concat([Buffer.from(d), sep, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff])]);
    const twinDir = Buffer.concat([Buffer.from(d), sep, Buffer.from('bad-\uFFFD', 'utf8')]);
    fs.mkdirSync(badDir);
    fs.mkdirSync(twinDir);
    const inside = Buffer.concat([badDir, sep, Buffer.from('inside.txt')]);
    fs.writeFileSync(inside, 'must not be lost\n');
    age(f.root);
    return { f, d, inside };
  };

  const fReal = setup('nc-nonutf8-real');
  const realRes = run(['--root', fReal.f.root, '--archive-dir', fReal.f.out, '--apply'], { procRoot: fReal.f.proc });
  assert.equal(realRes.rows[0].result, 'failed', 'shipped tool fails the unrepresentable filename');
  assert.equal(realRes.rows[0].why, 'filename_unrepresentable');
  assert.equal(fs.existsSync(fReal.inside), true, 'shipped tool keeps the invalid-named entry');

  const mod = mutant('nc-nonutf8', (src) => src.replace(
    "return Buffer.from(name, 'utf8').equals(buf) ? name : null;",
    'return name;',
  ));
  const fMut = setup('nc-nonutf8-mut');
  const mutRes = mod.run(['--root', fMut.f.root, '--archive-dir', fMut.f.out, '--apply'], { procRoot: fMut.f.proc });
  assert.equal(mutRes.rows[0].result, 'archived',
    'without the byte round-trip check the invalid name collapses and is archived — the case goes red');
  assert.equal(fs.existsSync(fMut.inside), false, 'mutant deleted the invalid-named entry');
});

test('a manifest close error fails the write and never deletes the original (--apply and --backup-only)', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`manifest-close-${mode.slice(2)}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    age(f.root);
    const manifestPath = path.join(f.out, 'manifest.jsonl');
    fs.mkdirSync(f.out, { recursive: true });
    const prior = `${JSON.stringify({ prior: true })}\n`;
    fs.writeFileSync(manifestPath, prior);

    const res = withManifestCloseFailure(manifestPath,
      () => run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc }));
    const row = res.rows[0];

    assert.equal(row.result, 'failed',
      `${mode}: a manifest close error must not report success (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'manifest_write_failed', `${mode}: the reason routes through the manifest failure path`);
    assert.equal(fs.existsSync(d), true, `${mode}: the original directory survived`);
    assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'x\n', `${mode}: the original content is intact`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: no archive was published`);
    assert.equal(fs.readFileSync(manifestPath, 'utf8'), prior,
      `${mode}: the failed append is rolled back and earlier records survive`);
    assert.deepEqual(manifestLines(f.out).map((l) => l.prior), [true],
      `${mode}: no phantom backed_up or pending record remains in the manifest`);
    assert.equal(fs.existsSync(path.join(f.out, '.manifest.jsonl.lock')), false,
      `${mode}: the manifest writer lock was released`);
  }
});

test('NEGATIVE CONTROL: swallowing the manifest close error turns the close-failure case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    age(f.root);
    return f;
  };

  const fReal = setup('nc-manifest-close-real');
  const realRes = withManifestCloseFailure(path.join(fReal.out, 'manifest.jsonl'),
    () => run(['--root', fReal.root, '--archive-dir', fReal.out, '--apply'], { procRoot: fReal.proc }));
  assert.equal(realRes.rows[0].result, 'failed', 'shipped tool fails on the manifest close error');
  assert.equal(realRes.rows[0].why, 'manifest_write_failed');
  assert.equal(fs.existsSync(fReal.dirs['wt-orphan']), true, 'shipped tool keeps the original');

  const mod = mutant('nc-manifest-close', (src) => src.replace(
    "    try {\n      fs.closeSync(fd);\n    } catch (e) {\n      if (!failure) failure = e;\n    }\n    if (failure && wrote && baseSize != null) {",
    "    try {\n      fs.closeSync(fd);\n    } catch { /* swallowed */ }\n    if (failure && wrote && baseSize != null) {",
  ));
  const fMut = setup('nc-manifest-close-mut');
  const mutRes = withManifestCloseFailure(path.join(fMut.out, 'manifest.jsonl'),
    () => mod.run(['--root', fMut.root, '--archive-dir', fMut.out, '--apply'], { procRoot: fMut.proc }));
  assert.equal(mutRes.rows[0].result, 'archived',
    'mutant swallows the close error and reports success — the case goes red');
  assert.equal(fs.existsSync(fMut.dirs['wt-orphan']), false, 'mutant deleted the original after swallowing close');
});

test('NEGATIVE CONTROL: skipping the manifest rollback leaves a phantom backed_up record', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'x\n');
    age(f.root);
    fs.mkdirSync(f.out, { recursive: true });
    fs.writeFileSync(path.join(f.out, 'manifest.jsonl'), `${JSON.stringify({ prior: true })}\n`);
    return f;
  };

  const fReal = setup('nc-manifest-rollback-real');
  const realRes = withManifestCloseFailure(path.join(fReal.out, 'manifest.jsonl'),
    () => run(['--root', fReal.root, '--archive-dir', fReal.out, '--backup-only'], { procRoot: fReal.proc }));
  assert.equal(realRes.rows[0].result, 'failed');
  assert.deepEqual(manifestLines(fReal.out).map((l) => l.prior), [true],
    'shipped tool rolls the failed record back');

  const mod = mutant('nc-manifest-rollback', (src) => src.replace(
    'if (failure && wrote && baseSize != null) {',
    'if (false && failure && wrote && baseSize != null) {',
  ));
  const fMut = setup('nc-manifest-rollback-mut');
  const mutRes = withManifestCloseFailure(path.join(fMut.out, 'manifest.jsonl'),
    () => mod.run(['--root', fMut.root, '--archive-dir', fMut.out, '--backup-only'], { procRoot: fMut.proc }));
  assert.equal(mutRes.rows[0].result, 'failed');
  const phantom = manifestLines(fMut.out).filter((l) => l.result === 'backed_up');
  assert.equal(phantom.length, 1,
    'without rollback the manifest advertises a deleted archive as backed up — the case goes red');
});

// --- 19. orphan backup uniform recheck fixes ---------------------------------------------------------

function runWithFinalFileAppend(tool, f, d, log, large, mode) {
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
    const res = tool.run(['--root', f.root, '--archive-dir', f.out, mode], {
      procRoot: f.proc,
      beforeRecheck() { active = true; },
    });
    return { res, fired };
  } finally {
    fs.openSync = origOpen;
  }
}

function setupFinalFileAppend(label) {
  const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const log = path.join(d, 'z-log.txt');
  const large = path.join(d, 'a-large.bin');
  fs.writeFileSync(log, 'initial log\n');
  fs.writeFileSync(large, Buffer.alloc(512 * 1024, 0x41));
  age(f.root);
  return { f, d, log, large };
}

test('a file appended during the final walk after hashing is rejected (--apply and --backup-only)', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const { f, d, log, large } = setupFinalFileAppend(`final-file-${mode.slice(2)}`);
    const { res, fired } = runWithFinalFileAppend({ run }, f, d, log, large, mode);
    const row = res.rows[0];

    assert.equal(fired, true, `${mode}: the late append fired during the final walk`);
    assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
      `${mode}: a post-hash append must not succeed (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'changed_during_pack', `${mode}: the file metadata sweep catches the append`);
    assert.equal(fs.existsSync(d), true, `${mode}: the original survived`);
    assert.match(fs.readFileSync(log, 'utf8'), /late append/, `${mode}: the append is still in the original`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: no archive was published`);
  }
});

test('NEGATIVE CONTROL: skipping regular-file metadata in the walk sweep turns the post-hash append red', () => {
  const shipped = setupFinalFileAppend('nc-final-file-real');
  const real = runWithFinalFileAppend({ run }, shipped.f, shipped.d, shipped.log, shipped.large, '--apply');
  assert.equal(real.res.rows[0].result, 'kept', 'shipped tool keeps the appended original');
  assert.equal(real.res.rows[0].why, 'changed_during_pack');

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
  const mut = runWithFinalFileAppend(mod, mutated.f, mutated.d, mutated.log, mutated.large, '--apply');
  assert.equal(mut.res.rows[0].result, 'archived',
    'without regular-file metadata comparison the append escapes and the case goes red');
  assert.equal(fs.existsSync(mutated.d), false, 'mutant deleted the unarchived append');
});

function setupContainmentEio(label) {
  const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const inner = path.join(d, 'node_modules');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'pkg.txt'), 'keep\n');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  fs.symlinkSync(inner, f.out);
  age(f.root);
  return { f, d, inner };
}

function runWithContainmentEio(tool, f) {
  const origStat = fs.statSync;
  let fired = false;
  fs.statSync = function patchedStat(p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(f.out)) {
      fired = true;
      const err = new Error('simulated EIO');
      err.code = 'EIO';
      throw err;
    }
    return origStat.call(fs, p, ...rest);
  };
  try {
    let res = null;
    let error = null;
    try {
      res = tool.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
    } catch (e) { error = e; }
    return { res, error, fired };
  } finally {
    fs.statSync = origStat;
  }
}

test('a transient EIO while resolving --archive-dir containment refuses before any write or delete', () => {
  const { f, d, inner } = setupContainmentEio('contain-eio');
  const beforeRoot = listing(f.root);
  const beforeInner = listing(inner);

  const { res, error, fired } = runWithContainmentEio({ run }, f);
  assert.equal(fired, true, 'the containment resolution EIO fired');
  assert.ok(error, 'the resolution failure refuses the run');
  assert.match(error.message, /could not be resolved/, 'the refusal names the resolution failure');
  assert.equal(res, null, 'nothing was processed');
  assert.equal(listing(f.root), beforeRoot, '--root is unchanged');
  assert.equal(listing(inner), beforeInner, 'the symlink target is unchanged');
  assert.equal(fs.existsSync(d), true, 'the orphan survived');
  assert.equal(fs.existsSync(path.join(f.out, 'manifest.jsonl')), false, 'nothing was written');
});

test('NEGATIVE CONTROL: lexical containment fallback on stat errors turns the EIO containment case red', () => {
  const mod = mutant('nc-contain-eio', (src) => src
    .replace(
      "      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;\n      lastError = e;",
      '      lastError = e;',
    )
    .replace(
      '  const real = fs.realpathSync(existing);',
      '  let real;\n  try { real = fs.realpathSync(existing); } catch { return abs; }',
    )
    .replace('  const archiveDirWhy = archiveDirFailure(ctx);', '  const archiveDirWhy = null;')
    .replace('    appendManifestLine(opts.archiveDir, manifestRow(out));', '    void 0;'));
  const { f, d, inner } = setupContainmentEio('nc-contain-eio-mut');
  const { res, error } = runWithContainmentEio(mod, f);
  assert.equal(error, null, 'the mutant does not refuse on the resolution error');
  assert.ok(res, 'the mutant proceeds into the orphan');
  assert.equal(fs.existsSync(d), false,
    'with the lexical fallback the archive escapes into the excluded directory and the orphan is deleted — the case goes red');
  assert.equal(fs.existsSync(inner), false, 'mutant deleted the excluded backup directory too');
});

function setupRootNonUtf8(label) {
  const f = fixture(label, { classes: {} });
  const sep = Buffer.from(path.sep);
  const badDir = Buffer.concat([Buffer.from(f.root), sep, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff])]);
  const twinDir = Buffer.concat([Buffer.from(f.root), sep, Buffer.from('bad-\uFFFD', 'utf8')]);
  fs.mkdirSync(badDir);
  fs.mkdirSync(twinDir);
  fs.writeFileSync(Buffer.concat([badDir, sep, Buffer.from('.git')]),
    `gitdir: ${path.join(f.base, 'gone', '.git', 'worktrees', 'bad')}\n`);
  fs.writeFileSync(Buffer.concat([badDir, sep, Buffer.from('orphan.txt')]), 'must not be lost\n');
  age(f.root);
  return { f, badDir, twinDir };
}

test('an unrepresentable first-level root entry is failed and never aliases a representable twin', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const { f, badDir, twinDir } = setupRootNonUtf8(`root-nonutf8-${mode.slice(2)}`);
    const res = run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc });
    const failed = res.rows.filter((r) => r.result === 'failed');

    assert.equal(failed.length, 1, `${mode}: the unrepresentable root entry is reported as failed`);
    assert.equal(failed[0].why, 'filename_unrepresentable', `${mode}: the reason names the filename`);
    assert.ok(failed[0].issues.some((i) => i.reason === 'filename_unrepresentable'),
      `${mode}: the issue carries the raw name`);
    assert.equal(fs.existsSync(badDir), true, `${mode}: the invalid-named orphan survived`);
    assert.equal(fs.readFileSync(Buffer.concat([badDir, Buffer.from(path.sep), Buffer.from('orphan.txt')]), 'utf8'),
      'must not be lost\n', `${mode}: the invalid-named orphan content survived`);
    assert.equal(fs.existsSync(twinDir), true, `${mode}: the representable twin survived`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: no archive was published`);
  }
});

test('NEGATIVE CONTROL: decoding root entries as UTF-8 turns the unrepresentable-root-entry case red', () => {
  const mod = mutant('nc-root-nonutf8', (src) => src.replace(
    /  let rawRootNames;\n[\s\S]*?  allNames\.sort\(\);/,
    '  const allNames = fs.readdirSync(opts.root).sort();\n  const unrepresentable = [];',
  ));
  const { f, badDir } = setupRootNonUtf8('nc-root-nonutf8-mut');
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--backup-only'], { procRoot: f.proc });
  assert.equal(res.rows.some((r) => r.result === 'failed'), false,
    'without buffer round-trip validation the orphan alias is skipped with no failure — the case goes red');
  assert.equal(fs.existsSync(badDir), true, 'the unrepresentable orphan is not backed up');
});

function setupInitialWalkEio(label) {
  const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const a = path.join(d, 'a.txt');
  fs.writeFileSync(a, 'payload\n');
  age(f.root);
  return { f, d, a };
}

function runWithInitialWalkEio(tool, f, a, mode) {
  const origOpen = fs.openSync;
  let fired = false;
  fs.openSync = function patchedOpen(p, ...rest) {
    if (!fired && path.resolve(String(p)) === path.resolve(a)) {
      fired = true;
      const err = new Error('simulated EIO');
      err.code = 'EIO';
      throw err;
    }
    return origOpen.call(fs, p, ...rest);
  };
  try {
    const res = tool.run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc });
    return { res, fired };
  } finally {
    fs.openSync = origOpen;
  }
}

test('an initial source-walk issue rejects the orphan even when the fresh walk reads cleanly', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const { f, d, a } = setupInitialWalkEio(`initial-walk-${mode.slice(2)}`);
    const { res, fired } = runWithInitialWalkEio({ run }, f, a, mode);
    const row = res.rows[0];

    assert.equal(fired, true, `${mode}: the initial walk error fired`);
    assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
      `${mode}: the recorded initial issue must reject the orphan (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'unreadable_entry', `${mode}: the reason is the initial walk issue`);
    assert.ok(row.issues.some((i) => i.reason === 'unreadable_entry'),
      `${mode}: the initial issue remains on the row`);
    assert.equal(fs.existsSync(d), true, `${mode}: the orphan survived`);
    assert.equal(fs.existsSync(a), true, `${mode}: the file survived`);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: no archive was published`);
  }
});

test('NEGATIVE CONTROL: dropping the initial-walk issue check turns the initial-walk case red', () => {
  const mod = mutant('nc-initial-walk', (src) => src
    .replace('  if (out.issues.length) {\n', '  if (false && out.issues.length) {\n')
    .replace('  if (out.issues.length) return fail(chooseIssue(out.issues).reason);\n',
      '  if (false && out.issues.length) return fail(chooseIssue(out.issues).reason);\n'));
  const { f, d, a } = setupInitialWalkEio('nc-initial-walk-mut');
  const { res } = runWithInitialWalkEio(mod, f, a, '--apply');
  assert.equal(res.rows[0].result, 'archived',
    'without the initial-walk issue check the transient error is forgotten — the case goes red');
  assert.equal(fs.existsSync(d), false, 'mutant deleted the orphan despite the initial read error');
});

test('an extraction-walk issue fails verification instead of being filtered out', () => {
  const f = fixture('extract-issue', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.mkdirSync(path.join(d, 'empty'));
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  age(f.root);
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
  let res;
  try {
    res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  } finally {
    fs.readdirSync = origReaddir;
  }
  const row = res.rows[0];

  assert.ok(fired >= 1, 'the extraction walk hit the simulated EIO');
  assert.equal(row.result, 'kept', `an extraction-walk issue must fail verification (why=${row.why})`);
  assert.match(row.why, /verify_failed:extract_unreadable/, 'the reason names the extraction walk issue');
  assert.equal(fs.existsSync(d), true, 'the orphan survived');
  const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
  assert.deepEqual(archives, [], 'no archive was published');
});

test('NEGATIVE CONTROL: ignoring extraction-walk issues turns the extraction-issue case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.mkdirSync(path.join(d, 'empty'));
    fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
    age(f.root);
    return { f, d };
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
      const res = tool.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
      return { res, fired };
    } finally {
      fs.readdirSync = origReaddir;
    }
  };

  const real = setup('nc-extract-issue-real');
  const realRun = runWith({ run }, real.f);
  assert.equal(realRun.res.rows[0].result, 'kept', 'shipped tool keeps the directory');
  assert.match(realRun.res.rows[0].why, /verify_failed:extract_unreadable/);

  const mod = mutant('nc-extract-issue', (src) => src.replace(
    'if (extracted.issues && extracted.issues.length) {',
    'if (false && extracted.issues && extracted.issues.length) {',
  ));
  const mut = setup('nc-extract-issue-mut');
  const mutRun = runWith(mod, mut.f);
  assert.equal(mutRun.res.rows[0].result, 'archived',
    'without the extraction-walk issue check the EIO is filtered away — the case goes red');
  assert.equal(fs.existsSync(mut.d), false, 'mutant deleted the orphan despite the extraction EIO');
});

test('a transient EIO on the age-gate lstat never treats the root mtime as zero', () => {
  const f = fixture('mtime-eio', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'old\n');
  age(f.root);
  const now = new Date();
  fs.utimesSync(d, now, now);
  const origLstat = fs.lstatSync;
  let dirCalls = 0;
  let fired = false;
  fs.lstatSync = function patchedLstat(p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(d)) {
      dirCalls += 1;
      if (dirCalls === 7) {
        fired = true;
        const err = new Error('simulated EIO');
        err.code = 'EIO';
        throw err;
      }
    }
    return origLstat.call(fs, p, ...rest);
  };
  let res;
  try {
    res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  } finally {
    fs.lstatSync = origLstat;
  }
  const row = res.rows[0];

  assert.equal(fired, false, 'the age gate reused the captured root timestamp instead of a fallible lstat');
  assert.equal(row.result, 'kept',
    `a recently modified root must be kept (got ${row.result}:${row.why})`);
  assert.match(row.why, /too_new/, 'the reason names the age gate');
  assert.equal(fs.existsSync(d), true, 'the orphan survived');
  const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
  assert.deepEqual(archives, [], 'no archive was published');
});

test('NEGATIVE CONTROL: reverting to mtimeOf zero fallback turns the age-gate EIO case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'old\n');
    age(f.root);
    const now = new Date();
    fs.utimesSync(d, now, now);
    return { f, d };
  };
  const runWith = (tool, f, d) => {
    const origLstat = fs.lstatSync;
    let dirCalls = 0;
    let fired = false;
    fs.lstatSync = function patchedLstat(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(d)) {
        dirCalls += 1;
        if (dirCalls === 7) {
          fired = true;
          const err = new Error('simulated EIO');
          err.code = 'EIO';
          throw err;
        }
      }
      return origLstat.call(fs, p, ...rest);
    };
    try {
      const res = tool.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
      return { res, fired };
    } finally {
      fs.lstatSync = origLstat;
    }
  };

  const mod = mutant('nc-mtime-fallback', (src) => src.replace(
    '  let freshMtime = packed.rootMeta.mtimeMs;',
    '  let freshMtime = (() => { try { return fs.lstatSync(dir).mtimeMs; } catch { return 0; } })();',
  ));
  const { f, d } = setup('nc-mtime-fallback-mut');
  const { res } = runWith(mod, f, d);
  assert.equal(res.rows[0].result, 'archived',
    'with the zero fallback the unknown root timestamp passes the age gate — the case goes red');
  assert.equal(fs.existsSync(d), false, 'mutant deleted the recently modified root');
});

test('a classification read error marks an explicitly requested backup row failed', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make .git unreadable');
    return;
  }
  const f = fixture('classify-eacces', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const git = path.join(d, '.git');
  fs.writeFileSync(path.join(d, 'a.txt'), 'payload\n');
  age(f.root);
  fs.chmodSync(git, 0o000);
  try {
    const res = run(['--root', f.root, '--archive-dir', f.out, '--backup-only', '--only', 'wt-orphan'], { procRoot: f.proc });
    const row = res.rows[0];
    assert.equal(row.result, 'failed',
      `a classification read error must not exit as untouched success (got ${row.result}:${row.why})`);
    assert.match(row.why, /unreadable/, 'the reason names the read error');
    assert.equal(fs.existsSync(d), true, 'the orphan survived');
    assert.equal(fs.existsSync(git), true, '.git survived');
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], 'no archive was published');
  } finally {
    try { fs.chmodSync(git, 0o644); } catch { /* already gone */ }
  }
});

test('NEGATIVE CONTROL: masking a classification read error as ordinary unknown turns the case red', (t) => {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    t.skip('running as root: chmod 000 does not make .git unreadable');
    return;
  }
  const mod = mutant('nc-classify-eacces', (src) => src.replace(
    "return { target: null, why: 'gitdir_unreadable', readError: true };",
    "return { target: null, why: 'gitdir_unreadable', readError: false };",
  ));
  const f = fixture('nc-classify-eacces-mut', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  const git = path.join(d, '.git');
  fs.writeFileSync(path.join(d, 'a.txt'), 'payload\n');
  age(f.root);
  fs.chmodSync(git, 0o000);
  try {
    const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--backup-only', '--only', 'wt-orphan'], {
      procRoot: f.proc,
    });
    assert.notEqual(res.rows[0].result, 'failed',
      'masking the read error as ordinary unknown reports success — the case goes red');
    assert.equal(fs.existsSync(d), true, 'the unread orphan was skipped');
  } finally {
    try { fs.chmodSync(git, 0o644); } catch { /* already gone */ }
  }
});


// --- 20. final recheck before delete and pointer/filter hardening --------------------------------

test('final delete recheck keeps the orphan when its gitdir target reappears before delete', () => {
  const f = fixture('final-orphan-reappears', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
  age(f.root);
  const before = treeSnapshot(d);
  const target = path.join(f.base, 'gone', '.git', 'worktrees', 'wt-orphan');
  let injected = false;

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      if (injected) return;
      injected = true;
      fs.mkdirSync(target, { recursive: true });
    },
  });
  const row = res.rows[0];

  assert.equal(injected, true, 'the gitdir target reappeared after backup');
  assert.equal(row.result, 'failed', `a reappeared gitdir target must fail the delete (got ${row.result}:${row.why})`);
  assert.match(row.why, /^orphan_recheck_failed:gitdir_present$/, 'the reason names the orphan recheck');
  assert.equal(fs.existsSync(d), true, 'the orphan directory survived');
  assertTreeUnchanged(d, before);
  const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
  assert.deepEqual(archives, [], 'the archive was discarded');
});

test('published archive metadata is rechecked before delete and before the backup-only record', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`published-meta-${mode.slice(2)}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    const before = treeSnapshot(d);
    const archive = path.join(f.out, 'wt-orphan.tar.gz');
    let injected = false;

    const res = run(['--root', f.root, '--archive-dir', f.out, mode], {
      procRoot: f.proc,
      beforeRecheck() {
        if (injected) return;
        injected = true;
        fs.appendFileSync(archive, 'tampered');
      },
    });
    const row = res.rows[0];

    assert.equal(injected, true, `${mode}: the published archive was changed after validation`);
    assert.equal(row.result, 'failed', `${mode}: a changed backup must fail (got ${row.result}:${row.why})`);
    assert.match(row.why, mode === '--apply' ? /^archive_changed_before_delete$/ : /^archive_changed_before_record$/,
      `${mode}: the reason names the published-archive recheck`);
    assert.equal(fs.existsSync(d), true, `${mode}: the original directory survived`);
    assertTreeUnchanged(d, before);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: the changed archive was discarded`);
  }
});

test('gitdir existence uses the raw target string and preserves .. through symlinks', () => {
  const f = fixture('gitdir-dotdot', { classes: {} });
  const d = path.join(f.root, 'wt-orphan');
  fs.mkdirSync(d);
  const linkTarget = path.join(f.base, 'link-target');
  fs.mkdirSync(linkTarget);
  fs.symlinkSync(linkTarget, path.join(d, 'sym'));
  const realTarget = path.join(f.base, 'admin-target');
  const lexicalTarget = path.join(d, 'admin-target');
  fs.writeFileSync(path.join(d, '.git'), `gitdir: ${d}/sym/../admin-target\n`);
  fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
  age(f.root);
  const before = treeSnapshot(d);
  let injected = false;

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      if (injected) return;
      injected = true;
      fs.mkdirSync(realTarget, { recursive: true });
    },
  });
  const row = res.rows[0];

  assert.equal(injected, true, 'the raw-path target appeared after backup');
  assert.equal(fs.existsSync(lexicalTarget), false, 'the lexically normalized target stays absent');
  assert.equal(row.result, 'failed', `a live raw gitdir target must fail the delete (got ${row.result}:${row.why})`);
  assert.match(row.why, /^orphan_recheck_failed:/, 'the reason names the orphan recheck');
  assert.equal(fs.existsSync(d), true, 'the orphan directory survived');
  assertTreeUnchanged(d, before);
  const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
  assert.deepEqual(archives, [], 'the archive was discarded');
});

test('final delete recheck keeps the orphan when the archive directory real path changes', () => {
  const f = fixture('archive-dir-realpath', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
  age(f.root);
  const before = treeSnapshot(d);
  const moved = `${f.out}.moved`;
  let injected = false;

  const res = run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      if (injected) return;
      injected = true;
      fs.renameSync(f.out, moved);
      fs.symlinkSync(moved, f.out);
    },
  });
  const row = res.rows[0];

  assert.equal(injected, true, 'the archive directory real path changed after backup');
  assert.equal(row.result, 'failed', `an archive-dir real-path change must fail the delete (got ${row.result}:${row.why})`);
  assert.equal(row.why, 'archive_dir_changed', 'the reason names the archive-dir recheck');
  assert.equal(fs.existsSync(d), true, 'the orphan directory survived');
  assertTreeUnchanged(d, before);
});

test('--only rejects a name that matches the decoded display of an unrepresentable root entry', () => {
  const f = fixture('only-aliases-nonutf8', { classes: {} });
  const sep = Buffer.from(path.sep);
  const badDir = Buffer.concat([Buffer.from(f.root), sep, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff])]);
  fs.mkdirSync(badDir);
  const twin = path.join(f.root, 'bad-\uFFFD');
  fs.mkdirSync(twin);
  fs.writeFileSync(path.join(twin, '.git'), `gitdir: ${path.join(f.base, 'gone', '.git', 'worktrees', 'bad')}\n`);
  fs.writeFileSync(path.join(twin, 'a.txt'), 'keep\n');
  fs.writeFileSync(Buffer.concat([badDir, sep, Buffer.from('.git')]),
    `gitdir: ${path.join(f.base, 'gone', '.git', 'worktrees', 'bad')}\n`);
  fs.writeFileSync(Buffer.concat([badDir, sep, Buffer.from('a.txt')]), 'bad keep\n');
  age(f.root);
  const before = listing(f.root);

  let err = null;
  try {
    run(['--root', f.root, '--archive-dir', f.out, '--apply', '--only', 'bad-\uFFFD'], { procRoot: f.proc });
  } catch (e) { err = e; }

  assert.ok(err, 'the whole run is rejected');
  assert.match(err.message, /unrepresentable/, 'the refusal names the unrepresentable alias');
  assert.equal(listing(f.root), before, 'no row was processed');
  assert.equal(fs.existsSync(f.out), false, 'no archive directory was created');
  assert.equal(fs.existsSync(twin), true, 'the representable twin survived');
  assert.equal(fs.existsSync(badDir), true, 'the unrepresentable entry survived');
});

test('listing signature is structured JSON and catches a concatenation collision', () => {
  const MTIME = 1600000000000;
  const when = new Date(MTIME);
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`signature-collision-${mode.slice(2)}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    const fa = path.join(d, 'a');
    const fb = path.join(d, 'b');
    fs.writeFileSync(fa, '1');
    fs.writeFileSync(fb, '2');
    fs.utimesSync(fa, when, when);
    fs.utimesSync(fb, when, when);
    age(f.root);
    fs.utimesSync(fa, when, when);
    fs.utimesSync(fb, when, when);
    const shaA = sha(fa);
    const shaB = sha(fb);
    let injectedSnapshot = null;

    const res = run(['--root', f.root, '--archive-dir', f.out, mode], {
      procRoot: f.proc,
      beforeRecheck() {
        if (injectedSnapshot) return;
        fs.rmSync(fa);
        fs.rmSync(fb);
        const collided = path.join(d, `a|file|1|${MTIME}|${shaA}|\nb`);
        fs.writeFileSync(collided, '2');
        fs.utimesSync(collided, when, when);
        injectedSnapshot = treeSnapshot(d);
      },
    });
    const row = res.rows[0];

    assert.ok(injectedSnapshot, `${mode}: the colliding entry was injected`);
    assert.equal(row.why, 'changed_during_pack', `${mode}: the structured signature detects the collision`);
    assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
      `${mode}: the colliding tree must not report success (got ${row.result})`);
    assert.equal(fs.existsSync(d), true, `${mode}: the original directory survived`);
    assertTreeUnchanged(d, injectedSnapshot);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: the new archive was discarded`);
  }
});

test('NEGATIVE CONTROL: dropping the final orphan recheck turns the reappeared-target case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'keep\n');
    age(f.root);
    return f;
  };
  const mod = mutant('nc-orphan-reappears', (src) => src.replace(
    '  if (orphanNow.cls !== \'orphan\' || orphanNow.gitdir !== row.gitdir\n      || orphanNow.gitRaw !== row.gitRaw) {',
    '  if (false) {',
  ));
  const f = setup('nc-orphan-reappears-mut');
  const target = path.join(f.base, 'gone', '.git', 'worktrees', 'wt-orphan');
  let injected = false;
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() { if (!injected) { injected = true; fs.mkdirSync(target, { recursive: true }); } },
  });
  assert.equal(res.rows[0].result, 'archived', 'without the recheck the mutant deletes the directory — the case goes red');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), false, 'mutant removed the orphan whose target reappeared');
});

test('NEGATIVE CONTROL: dropping the published metadata recheck turns the tampered-archive case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'keep\n');
    age(f.root);
    return f;
  };
  const mod = mutant('nc-published-meta', (src) => src.replace(
    "  if (!samePublishedIdentity(publishedStat, publishedNow)) {\n    return failBeforeDelete('archive_changed_before_delete');\n  }",
    '  if (false) { return failBeforeDelete(\'archive_changed_before_delete\'); }',
  ));
  const f = setup('nc-published-meta-mut');
  const archive = path.join(f.out, 'wt-orphan.tar.gz');
  let injected = false;
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() { if (!injected) { injected = true; fs.appendFileSync(archive, 'tampered'); } },
  });
  assert.equal(res.rows[0].result, 'archived', 'without the metadata recheck the mutant deletes — the case goes red');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), false, 'mutant removed the orphan despite the changed archive');
});

test('NEGATIVE CONTROL: lexical target normalization turns the dotdot-symlink case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: {} });
    const d = path.join(f.root, 'wt-orphan');
    fs.mkdirSync(d);
    const linkTarget = path.join(f.base, 'link-target');
    fs.mkdirSync(linkTarget);
    fs.symlinkSync(linkTarget, path.join(d, 'sym'));
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ${d}/sym/../admin-target\n`);
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    return { f, d, realTarget: path.join(f.base, 'admin-target') };
  };
  const mod = mutant('nc-dotdot-raw', (src) => src.replace(
    "  const base = real.endsWith('/') ? real.slice(0, -1) : real;\n  return { resolved: path.isAbsolute(target) ? target : `${base}/${target}`, absent: false, code: null };",
    '  return { resolved: path.resolve(real, target), absent: false, code: null };',
  ));
  const { f, d, realTarget } = setup('nc-dotdot-raw-mut');
  let injected = false;
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() { if (!injected) { injected = true; fs.mkdirSync(realTarget, { recursive: true }); } },
  });
  assert.equal(res.rows[0].result, 'archived', 'with lexical normalization the live raw target is missed — the case goes red');
  assert.equal(fs.existsSync(d), false, 'mutant removed the orphan with a live raw gitdir target');
});

test('NEGATIVE CONTROL: dropping the archive-dir identity recheck turns the realpath-swap case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    fs.writeFileSync(path.join(f.dirs['wt-orphan'], 'a.txt'), 'keep\n');
    age(f.root);
    return f;
  };
  const mod = mutant('nc-archive-dir-swap', (src) => src.replace(
    '  const archiveDirWhy = archiveDirFailure(ctx);',
    '  const archiveDirWhy = null;',
  ));
  const f = setup('nc-archive-dir-swap-mut');
  const moved = `${f.out}.moved`;
  let injected = false;
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      if (!injected) { injected = true; fs.renameSync(f.out, moved); fs.symlinkSync(moved, f.out); }
    },
  });
  assert.equal(res.rows[0].result, 'archived', 'without the archive-dir recheck the mutant deletes — the case goes red');
  assert.equal(fs.existsSync(f.dirs['wt-orphan']), false, 'mutant removed the orphan after the archive dir changed');
});

test('NEGATIVE CONTROL: dropping the --only alias refusal turns the unrepresentable-alias case red', () => {
  const setup = (label) => {
    const f = fixture(label, { classes: {} });
    const sep = Buffer.from(path.sep);
    const badDir = Buffer.concat([Buffer.from(f.root), sep, Buffer.from([0x62, 0x61, 0x64, 0x2d, 0xff])]);
    fs.mkdirSync(badDir);
    const twin = path.join(f.root, 'bad-\uFFFD');
    fs.mkdirSync(twin);
    fs.writeFileSync(path.join(twin, '.git'), `gitdir: ${path.join(f.base, 'gone', '.git', 'worktrees', 'bad')}\n`);
    fs.writeFileSync(path.join(twin, 'a.txt'), 'keep\n');
    fs.writeFileSync(Buffer.concat([badDir, sep, Buffer.from('.git')]),
      `gitdir: ${path.join(f.base, 'gone', '.git', 'worktrees', 'bad')}\n`);
    fs.writeFileSync(Buffer.concat([badDir, sep, Buffer.from('a.txt')]), 'bad keep\n');
    age(f.root);
    return { f, twin };
  };
  const mod = mutant('nc-only-alias', (src) => src.replace(
    '    if (aliasedOnly.length) {',
    '    if (false) {',
  ));
  const { f, twin } = setup('nc-only-alias-mut');
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply', '--only', 'bad-\uFFFD'], { procRoot: f.proc });
  assert.equal(res.rows.some((r) => r.result === 'archived' || r.result === 'kept'), true,
    'without the alias refusal the run processes rows — the case goes red');
  assert.equal(fs.existsSync(twin), false, 'mutant processed and removed the representable twin');
});

test('NEGATIVE CONTROL: separator concatenation turns the signature-collision case red', () => {
  const MTIME = 1600000000000;
  const when = new Date(MTIME);
  const setup = (label) => {
    const f = fixture(label, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    const fa = path.join(d, 'a');
    const fb = path.join(d, 'b');
    fs.writeFileSync(fa, '1');
    fs.writeFileSync(fb, '2');
    age(f.root);
    fs.utimesSync(fa, when, when);
    fs.utimesSync(fb, when, when);
    return { f, d, fa, fb, shaA: sha(fa), shaB: sha(fb) };
  };
  const mod = mutant('nc-signature-json', (src) => src.replace(
    "function listingSignature(entries) {\n  return JSON.stringify(entries.map((e) => [\n    e.rel,\n    e.kind,\n    e.size,\n    Math.round(e.mtimeMs),\n    e.sha256 || '',\n    e.kind === 'link' ? (e.linkTarget || '') : '',\n  ]));\n}",
    "function listingSignature(entries) {\n  return entries.map((e) => `${e.rel}|${e.kind}|${e.size}|${Math.round(e.mtimeMs)}|${e.sha256 || ''}|${e.kind === 'link' ? (e.linkTarget || '') : ''}`).join('\\n');\n}",
  ));
  const { f, d, fa, fb, shaA } = setup('nc-signature-json-mut');
  let injected = false;
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      if (injected) return;
      injected = true;
      fs.rmSync(fa);
      fs.rmSync(fb);
      const collided = path.join(d, `a|file|1|${MTIME}|${shaA}|\nb`);
      fs.writeFileSync(collided, '2');
      fs.utimesSync(collided, when, when);
    },
  });
  assert.equal(res.rows[0].result, 'archived', 'with separator concatenation the colliding tree passes — the case goes red');
  assert.equal(fs.existsSync(d), false, 'mutant removed the orphan with the colliding listing');
});

test('a .git pointer ending in CRLF is kept and failed even when its target exists (--apply and --backup-only)', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`git-crlf-${mode.slice(2)}`, { classes: {} });
    const d = path.join(f.root, 'wt-orphan');
    fs.mkdirSync(d);
    const admin = path.join(f.base, 'live-admin');
    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ${admin}\r\n`);
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    const before = treeSnapshot(d);

    const res = run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc });
    const row = res.rows[0];

    assert.equal(row.result, 'failed',
      `${mode}: a CRLF pointer must fail, not report success (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'gitdir_crlf', `${mode}: the reason names the CRLF pointer`);
    assert.equal(fs.existsSync(d), true, `${mode}: the directory survived`);
    assertTreeUnchanged(d, before);
    const archives = fs.existsSync(f.out) ? fs.readdirSync(f.out).filter((n) => n.endsWith('.tar.gz')) : [];
    assert.deepEqual(archives, [], `${mode}: no archive was published`);
  }
});

test('NEGATIVE CONTROL: dropping the CR check turns the CRLF pointer into a deleted orphan', () => {
  const mod = mutant('nc-git-crlf', (src) => src.replace(
    "  if (body.includes('\\r')) {",
    "  if (false && body.includes('\\r')) {",
  ));
  const f = fixture('nc-git-crlf-mut', { classes: {} });
  const d = path.join(f.root, 'wt-orphan');
  fs.mkdirSync(d);
  const admin = path.join(f.base, 'live-admin');
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(d, '.git'), `gitdir: ${admin}\r\n`);
  fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
  age(f.root);
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], { procRoot: f.proc });
  assert.equal(res.rows[0].result, 'archived', 'without the CR check the CRLF pointer is treated as an orphan');
  assert.equal(fs.existsSync(d), false, 'mutant deleted the CRLF-pointer directory');
});

function runWithPublishedSwap(tool, f, archive, mode, replacement) {
  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  let archiveFd = null;
  let swapped = false;
  fs.openSync = function patchedOpen(p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    if (path.resolve(String(p)) === path.resolve(archive)) archiveFd = fd;
    return fd;
  };
  fs.readSync = function patchedRead(fd, ...rest) {
    const n = origRead.call(fs, fd, ...rest);
    if (!swapped && fd === archiveFd) {
      swapped = true;
      const decoy = `${archive}.decoy`;
      fs.writeFileSync(decoy, replacement);
      fs.renameSync(decoy, archive);
    }
    return n;
  };
  try {
    const res = tool.run(['--root', f.root, '--archive-dir', f.out, mode], { procRoot: f.proc });
    return { res, swapped };
  } finally {
    fs.openSync = origOpen;
    fs.readSync = origRead;
  }
}

test('a published archive replaced by the same name during hashing fails and keeps the orphan', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`published-swap-hash-${mode.slice(2)}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    const before = treeSnapshot(d);
    const archive = path.join(f.out, 'wt-orphan.tar.gz');

    const { res, swapped } = runWithPublishedSwap({ run }, f, archive, mode, 'replacement bytes\n');
    const row = res.rows[0];

    assert.equal(swapped, true, `${mode}: the published file was swapped during hashing`);
    assert.equal(row.result, mode === '--apply' ? 'kept' : 'failed',
      `${mode}: a mid-hash swap must not succeed (got ${row.result}:${row.why})`);
    assert.equal(row.why, 'archive_changed_during_hash', `${mode}: the reason names the mid-hash swap`);
    assert.equal(fs.existsSync(d), true, `${mode}: the orphan directory survived`);
    assertTreeUnchanged(d, before);
  }
});

test('NEGATIVE CONTROL: restoring the post-hash identity capture deletes the orphan after a mid-hash swap', () => {
  const applyBlock = `  // The published file's sha256 must equal the digest of the copy that passed read-back.
  let publishedStat;
  try { publishedStat = publishedIdentity(published); } catch (e) {
    discard(published);
    return keep(\`archive_meta_unreadable:\${e.code || 'ERR'}\`);
  }
  let publishedSha;
  try { publishedSha = sha256File(published); } catch (e) {
    discard(published);
    return keep(\`archive_unreadable:\${e.code || 'ERR'}\`);
  }
  let publishedAfterHash;
  try { publishedAfterHash = publishedIdentity(published); } catch (e) {
    discard(published);
    return keep(\`archive_meta_unreadable:\${e.code || 'ERR'}\`);
  }
  if (!samePublishedIdentity(publishedStat, publishedAfterHash)) {
    discardPublishedIfOwned(published, publishedStat, ctx);
    return keep('archive_changed_during_hash');
  }`;
  const oldBlock = `  let publishedSha;
  try { publishedSha = sha256File(published); } catch (e) {
    discard(published);
    return keep(\`archive_unreadable:\${e.code || 'ERR'}\`);
  }
  if (publishedSha !== verifiedSha) {
    discard(published);
    return keep('published_sha256_mismatch');
  }
  let publishedStat;
  try { publishedStat = publishedIdentity(published); } catch (e) {
    discard(published);
    return keep(\`archive_meta_unreadable:\${e.code || 'ERR'}\`);
  }`;
  const mod = mutant('nc-published-hash-identity', (src) => src.replace(applyBlock, oldBlock));
  const f = fixture('nc-published-hash-identity-mut', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
  age(f.root);
  const archive = path.join(f.out, 'wt-orphan.tar.gz');

  const { res, swapped } = runWithPublishedSwap(mod, f, archive, '--apply', 'replacement bytes\n');
  assert.equal(swapped, true, 'the mid-hash swap fired');
  assert.equal(res.rows[0].result, 'archived',
    'without the pre-hash identity and immediate comparison the swap escapes — the case goes red');
  assert.equal(fs.existsSync(d), false, 'mutant deleted the orphan despite the swapped archive');
});

test('a published archive replaced by another file before the final comparison is left in place and its path is printed', () => {
  for (const mode of ['--apply', '--backup-only']) {
    const f = fixture(`published-replace-${mode.slice(2)}`, { classes: { 'wt-orphan': 'orphan' } });
    const d = f.dirs['wt-orphan'];
    fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
    age(f.root);
    const before = treeSnapshot(d);
    const archive = path.join(f.out, 'wt-orphan.tar.gz');
    const replacement = 'someone else file\n';
    let injected = false;
    const chunks = [];
    const origWrite = process.stderr.write;
    process.stderr.write = function patchedWrite(chunk, ...rest) {
      chunks.push(String(chunk));
      return origWrite.call(process.stderr, chunk, ...rest);
    };
    let res;
    try {
      res = run(['--root', f.root, '--archive-dir', f.out, mode], {
        procRoot: f.proc,
        beforeRecheck() {
          if (injected) return;
          injected = true;
          const decoy = `${archive}.other`;
          fs.writeFileSync(decoy, replacement);
          fs.renameSync(decoy, archive);
        },
      });
    } finally {
      process.stderr.write = origWrite;
    }
    const row = res.rows[0];

    assert.equal(injected, true, `${mode}: the published archive was replaced`);
    assert.equal(row.result, 'failed', `${mode}: a replaced backup must fail (got ${row.result}:${row.why})`);
    assert.match(row.why, mode === '--apply' ? /^archive_changed_before_delete$/ : /^archive_changed_before_record$/,
      `${mode}: the reason names the published-archive recheck`);
    assert.equal(fs.existsSync(d), true, `${mode}: the orphan directory survived`);
    assertTreeUnchanged(d, before);
    assert.equal(fs.readFileSync(archive, 'utf8'), replacement, `${mode}: the replacement file is untouched`);
    assert.ok(chunks.join('').includes(archive), `${mode}: the left-in-place path was printed`);
  }
});

test('NEGATIVE CONTROL: removing the identity guard turns the replaced-archive cleanup into a deletion', () => {
  const mod = mutant('nc-published-cleanup-identity', (src) => src.replace(
    "  if (!dirSt.isDirectory() || dirSt.dev !== ctx.archiveDir.dev || dirSt.ino !== ctx.archiveDir.ino\n      || fileSt.dev !== id.dev || fileSt.ino !== id.ino) {",
    '  if (false) {',
  ));
  const f = fixture('nc-published-cleanup-identity-mut', { classes: { 'wt-orphan': 'orphan' } });
  const d = f.dirs['wt-orphan'];
  fs.writeFileSync(path.join(d, 'a.txt'), 'keep\n');
  age(f.root);
  const archive = path.join(f.out, 'wt-orphan.tar.gz');
  let injected = false;
  const res = mod.run(['--root', f.root, '--archive-dir', f.out, '--apply'], {
    procRoot: f.proc,
    beforeRecheck() {
      if (injected) return;
      injected = true;
      const decoy = `${archive}.other`;
      fs.writeFileSync(decoy, 'someone else file\n');
      fs.renameSync(decoy, archive);
    },
  });
  assert.equal(injected, true, 'the replacement fired');
  assert.equal(res.rows[0].result, 'failed', 'the replaced archive still fails the comparison');
  assert.equal(fs.existsSync(archive), false,
    'without the identity guard the replacement file is removed — the case goes red');
});

test.after(() => {
  for (const f of mutants) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } }
  for (const d of tmpRoots) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }
});