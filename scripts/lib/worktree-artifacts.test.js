#!/usr/bin/env node
'use strict';

// worktree-artifacts.test.js — the re-creatable build-output cleaner for a kept dispatch
// worktree. A throwaway git repo stands in for the worktree; the closed directory list, the
// keep-legs (symlink / owner / mount table / git-ignored / no tracked file / build marker /
// process in use), the dry-run no-op and the untouched non-artifacts are all pinned here. The process-in-use leg reuses safe-delete's own /proc check; the reason
// matrix (in_use / use_unknown / deletable root unknown) runs against fake proc roots so it
// never depends on the host /proc being quiet. Two cases do read the REAL host /proc on
// purpose: the regression this suite once missed (a normal account always sees unreadable
// root processes, which used to fail closed to "keep" and made every real-host clean a
// no-op) and a live child holding a file open. The CLI is pointed at the fake root through
// the module's test seam (AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 + AUTOPILOT_TEST_PROC_ROOT).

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
// The self/mountinfo carries one row for the root filesystem (as the other fake roots do):
// a real /proc always has a readable mount table, so a root that omits it would now fail
// the mount leg closed (fs_unknown) instead of reaching the process leg.
function fakeProcUsing(targetDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-proc-'));
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const pid = '4242';
  const pd = path.join(root, pid);
  fs.mkdirSync(pd, { recursive: true });
  fs.mkdirSync(path.join(root, 'self'), { recursive: true });
  fs.writeFileSync(path.join(root, 'self', 'mountinfo'), '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n');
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

// ---- the own-mount-table leg (mountpoint / fs_unknown) ----

// A fake proc root like emptyProc() whose self/mountinfo lists exactly the given mount
// points: the process leg stays deterministically clean while the mount leg is driven
// purely by the rows written here (the real host mount table is never consulted).
function mountProc(mountPoints) {
  const root = emptyProc();
  const lines = mountPoints.map((mp, i) => `9${i} 48 9:127 / ${mp} rw,noatime - tmpfs tmpfs rw\n`);
  fs.writeFileSync(path.join(root, 'self', 'mountinfo'), lines.join(''));
  return root;
}

test('a mount point at the candidate directory keeps it (mountpoint)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const real = fs.realpathSync(t);
  const proc = mountProc([real]);
  try {
    const r = A.cleanArtifacts(repo, { procRoot: proc });
    assert.strictEqual(reasonFor(r, '/target'), 'mountpoint', JSON.stringify(r));
    assert.strictEqual(fs.existsSync(t), true, 'a mounted-over target is not removed');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(proc, { recursive: true, force: true });
  }
});

test('a mount point inside the candidate directory keeps it (mountpoint)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const real = fs.realpathSync(t);
  const proc = mountProc([path.join(real, 'deps')]);
  try {
    const r = A.cleanArtifacts(repo, { procRoot: proc });
    assert.strictEqual(reasonFor(r, '/target'), 'mountpoint', JSON.stringify(r));
    assert.strictEqual(fs.existsSync(t), true, 'a target with an inside mount is not removed');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(proc, { recursive: true, force: true });
  }
});

test('a mount point that only shares a name prefix does not keep it', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const real = fs.realpathSync(t);
  const proc = mountProc([`${real}x`]);
  try {
    const r = A.cleanArtifacts(repo, { procRoot: proc });
    const rm = removedPath(r);
    assert.ok(rm.path.endsWith('/target'), `removed ${rm.path}`);
    assert.strictEqual(fs.existsSync(t), false, 'a prefix-similar mount point is not under the target');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(proc, { recursive: true, force: true });
  }
});

test('an unreadable own mount table keeps it (fs_unknown)', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const proc = emptyProc();
  fs.writeFileSync(path.join(proc, 'self', 'mountinfo.err'), 'EACCES');
  try {
    const r = A.cleanArtifacts(repo, { procRoot: proc });
    assert.strictEqual(reasonFor(r, '/target'), 'fs_unknown', JSON.stringify(r));
    assert.strictEqual(fs.existsSync(t), true, 'the target is not removed while the mount table is unreadable');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(proc, { recursive: true, force: true });
  }
});

// ---- literal pathspecs: a `* ? [` in a candidate path must never be globbed ----

// A fake `git` on PATH that emulates the OLD (globbing) pathspec behavior: without
// --literal-pathspecs, `ls-files -- <p>` glob-matches <p> against the tracked list, so a
// literal bracket-named directory like pkg/foo[bar]/target matches no tracked file and
// its tracked content would be deleted. With the flag the pathspec is literal. The shim
// also records every argv so the flag placement (top-level, before the subcommand) is
// pinned. check-ignore answers from an exact-match table (current git resolves its
// argument the same way for an existing path; it cannot carry the flag at all).
function writeGitShim(dir) {
  const shim = path.join(dir, 'git');
  const src = [
    "#!/usr/bin/env node",
    "'use strict';",
    "const fs = require('node:fs');",
    "const argv = process.argv.slice(2);",
    "fs.appendFileSync(process.env.FAKE_GIT_ARGS, JSON.stringify(argv) + '\\n');",
    "const literal = argv.includes('--literal-pathspecs');",
    "const rest = argv.filter((a) => a !== '--literal-pathspecs');",
    "const subcmd = rest[2]; // -C <worktree> <subcmd> -- <rel>",
    "const rel = rest[rest.indexOf('--') + 1];",
    "const lines = (f) => fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean);",
    "function globRe(p) {",
    "  let out = '';",
    "  for (let i = 0; i < p.length; i += 1) {",
    "    const c = p[i];",
    "    if (c === '*') out += '[\\\\s\\\\S]*';",
    "    else if (c === '?') out += '[\\\\s\\\\S]';",
    "    else if (c === '[') {",
    "      const close = p.indexOf(']', i + 1);",
    "      if (close < 0) { out += '\\\\['; continue; }",
    "      out += '[' + p.slice(i + 1, close) + ']';",
    "      i = close;",
    "    } else out += c.replace(/[.+^${}()|\\\\]/g, '\\\\$&');",
    "  }",
    "  return out;",
    "}",
    "if (subcmd === 'ls-files') {",
    "  const files = lines(process.env.FAKE_GIT_TRACKED);",
    "  const matches = files.filter((f) => literal",
    "    ? (f === rel || f.startsWith(rel + '/'))",
    "    : new RegExp('^(?:' + globRe(rel) + ')(?:/.*)?$').test(f));",
    "  if (matches.length) process.stdout.write(matches.join('\\n') + '\\n');",
    "  process.exit(0);",
    "}",
    "if (subcmd === 'check-ignore') {",
    "  process.exit(lines(process.env.FAKE_GIT_IGNORED).includes(rel) ? 0 : 1);",
    "}",
    "process.exit(129);",
  ].join('\n');
  fs.writeFileSync(shim, src);
  fs.chmodSync(shim, 0o755);
}

test('tracked files under a bracket-named directory are seen: runGit passes --literal-pathspecs (globbing-git shim)', () => {
  const repo = mkrepo();
  const t = path.join(repo, 'pkg', 'foo[bar]', 'target');
  fs.mkdirSync(t, { recursive: true });
  fs.writeFileSync(path.join(t, 'CACHEDIR.TAG'), '# tag\n');
  write(path.join(t, 'deps', 'a.o'), 'x'.repeat(500));
  const trackedFile = path.join(t, 'f.o');
  fs.writeFileSync(trackedFile, 'obj\n');
  spawnSync('git', ['-C', repo, 'add', '-f', 'pkg/foo[bar]/target/f.o'], { encoding: 'utf8' });
  spawnSync('git', ['-C', repo, 'commit', '-q', '-m', 'tracked build file'], { encoding: 'utf8' });
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gitshim-'));
  const argsLog = path.join(shimDir, 'git-args.jsonl');
  writeGitShim(shimDir);
  const proc = emptyProc();
  const prevPath = process.env.PATH;
  const prevEnv = {};
  try {
    fs.writeFileSync(path.join(shimDir, 'tracked.txt'), 'pkg/foo[bar]/target/f.o\n');
    fs.writeFileSync(path.join(shimDir, 'ignored.txt'), 'pkg/foo[bar]/target\n');
    fs.writeFileSync(argsLog, '');
    process.env.PATH = `${shimDir}${path.delimiter}${prevPath}`;
    for (const [k, v] of Object.entries({
      FAKE_GIT_ARGS: argsLog,
      FAKE_GIT_TRACKED: path.join(shimDir, 'tracked.txt'),
      FAKE_GIT_IGNORED: path.join(shimDir, 'ignored.txt'),
    })) {
      prevEnv[k] = process.env[k];
      process.env[k] = v;
    }
    const r = A.cleanArtifacts(repo, { procRoot: proc });
    assert.strictEqual(reasonFor(r, '/target'), 'has_tracked_files', JSON.stringify(r));
    assert.strictEqual(fs.existsSync(trackedFile), true, 'the tracked file behind the glob name survives');
    // the flag is passed at top level, before the subcommand
    const calls = fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const ls = calls.find((c) => c.includes('ls-files'));
    assert.ok(ls, 'the shim saw the ls-files call');
    assert.deepStrictEqual(ls, ['-C', path.resolve(repo), '--literal-pathspecs', 'ls-files', '--', 'pkg/foo[bar]/target']);
  } finally {
    process.env.PATH = prevPath;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(proc, { recursive: true, force: true });
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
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

// ---- the process-in-use reason split (in_use / use_unknown / deletable root unknown) ----

// A fake proc root holding ONE partially unreadable process.
// kind 'root': the Uid line is readable (uid 0), the cwd is not — the classic unreadable
// root process every real host has. kind 'own': even the Uid line is unreadable
// (<pid>/status.err), so the unknown cannot be attributed to a root query and fails closed.
function fakeProcUnreadable(kind) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-proc-'));
  const pd = path.join(root, '4242');
  fs.mkdirSync(pd, { recursive: true });
  fs.mkdirSync(path.join(root, 'self'), { recursive: true });
  fs.writeFileSync(path.join(root, 'self', 'mountinfo'), '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n');
  if (kind === 'root') {
    fs.writeFileSync(path.join(pd, 'status'), 'Uid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\n');
  } else {
    fs.writeFileSync(path.join(pd, 'status.err'), 'EACCES');
  }
  fs.writeFileSync(path.join(pd, 'cwd.err'), 'EACCES');
  return root;
}

// Pin AUTOPILOT_CONFIG_FILE to a config WITHOUT a root_query_command so a host config
// cannot answer the root query and flip an expectation. Returns a restore function.
function pinEmptyConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cfg-'));
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  const prev = process.env.AUTOPILOT_CONFIG_FILE;
  process.env.AUTOPILOT_CONFIG_FILE = path.join(dir, 'config.json');
  return () => {
    if (prev === undefined) delete process.env.AUTOPILOT_CONFIG_FILE;
    else process.env.AUTOPILOT_CONFIG_FILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

// A root_query_command answering "in use" (with a users list) for every directory asked.
function writeInUseAnswerer(dir) {
  const script = path.join(dir, 'answer-in-use.js');
  fs.writeFileSync(script, "const fs = require('node:fs');\n"
    + "fs.readFileSync(0).toString().split('\\0').filter(Boolean).forEach((d) => {\n"
    + "  process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'in_use', users: [{ pid: 4242, comm: 'holder' }] }) + '\\n');\n"
    + '});\n');
  return `node ${JSON.stringify(script)}`;
}

test('fake /proc reason split: unreadable root deletes, unreadable own keeps (use_unknown), cwd-inside and root-query-in-use keep (in_use)', () => {
  const unpin = pinEmptyConfig();
  try {
    // (a) one unreadable ROOT process: the only unknown is a root-query question -> delete.
    const repoA = mkrepo();
    const tA = makeTarget(repoA);
    const procA = fakeProcUnreadable('root');
    const rA = A.cleanArtifacts(repoA, { procRoot: procA });
    assert.strictEqual(rA.removed.length, 1, `root-unknown target should be removed, got ${JSON.stringify(rA)}`);
    assert.strictEqual(fs.existsSync(tA), false, 'the root-unknown target is gone');

    // (b) one process even the status of which is unreadable: fails closed to use_unknown.
    const repoB = mkrepo();
    const tB = makeTarget(repoB);
    const procB = fakeProcUnreadable('own');
    const rB = A.cleanArtifacts(repoB, { procRoot: procB });
    assert.strictEqual(reasonFor(rB, '/target'), 'use_unknown', `got ${JSON.stringify(rB)}`);
    assert.strictEqual(fs.existsSync(tB), true, 'the use_unknown target stays');

    // (c) an own-account process with its cwd inside: a definite user keeps (in_use).
    const repoC = mkrepo();
    const tC = makeTarget(repoC);
    const procC = fakeProcUsing(tC);
    const rC = A.cleanArtifacts(repoC, { procRoot: procC });
    assert.strictEqual(reasonFor(rC, '/target'), 'in_use');
    assert.strictEqual(fs.existsSync(tC), true);

    // (d) a configured root query answering "in use" keeps the directory: the verdict
    // arrives through pids/blockers and always outranks the root-unknown rule.
    const repoD = mkrepo();
    const tD = makeTarget(repoD);
    const procD = fakeProcUnreadable('root');
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cfg-'));
    const cfgFile = path.join(cfgDir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ safe_delete: { root_query_command: writeInUseAnswerer(cfgDir) } }));
    const prev = process.env.AUTOPILOT_CONFIG_FILE;
    process.env.AUTOPILOT_CONFIG_FILE = cfgFile;
    let rD;
    try {
      rD = A.cleanArtifacts(repoD, { procRoot: procD });
    } finally {
      if (prev === undefined) delete process.env.AUTOPILOT_CONFIG_FILE;
      else process.env.AUTOPILOT_CONFIG_FILE = prev;
    }
    assert.strictEqual(reasonFor(rD, '/target'), 'in_use', `root query said in_use, got ${JSON.stringify(rD)}`);
    assert.strictEqual(fs.existsSync(tD), true, 'the root-query-in-use target stays');

    for (const [repo, proc] of [[repoA, procA], [repoB, procB], [repoC, procC], [repoD, procD]]) {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(proc, { recursive: true, force: true });
    }
    fs.rmSync(cfgDir, { recursive: true, force: true });
  } finally {
    unpin();
  }
});

test('real /proc: an ignored target and __pycache__ nobody uses are both removed', () => {
  const unpin = pinEmptyConfig();
  try {
    const repo = mkrepo();
    const t = path.join(repo, 'target');
    fs.mkdirSync(t, { recursive: true });
    fs.writeFileSync(path.join(t, 'CACHEDIR.TAG'), '# see https://cachedir.org\n');
    write(path.join(t, 'deps', 'big.o'), 'x'.repeat(5000));
    const py = path.join(repo, 'pkg', '__pycache__');
    write(path.join(py, 'mod.pyc'), 'y'.repeat(1000));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'target/\n__pycache__/\n');
    // A host this account cannot fully read may keep a directory as use_unknown; that is
    // the one retryable keep. Five attempts, then the expectation really fails.
    const done = new Map([[t, false], [py, false]]);
    for (let attempt = 0; attempt < 5 && [...done.values()].some((v) => !v); attempt += 1) {
      const r = A.cleanArtifacts(repo); // the host /proc, no fake root
      for (const rm of r.removed) if (done.has(rm.path)) done.set(rm.path, true);
      for (const k of r.kept) {
        if (done.has(k.path) && !done.get(k.path)) {
          assert.strictEqual(k.reason, 'use_unknown', `unexpected keep reason for ${k.path}: ${k.reason}`);
        }
      }
    }
    for (const [p, ok] of done) assert.ok(ok, `${p} not removed after 5 attempts`);
    assert.strictEqual(fs.existsSync(t), false);
    assert.strictEqual(fs.existsSync(py), false);
    fs.rmSync(repo, { recursive: true, force: true });
  } finally {
    unpin();
  }
});

test('a real child process holding a file open inside target keeps it (in_use) — real /proc', async () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  const held = path.join(t, 'held.o');
  fs.writeFileSync(held, 'x\n');
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const fd = fs.openSync(process.argv[1], 'r');
    process.stdout.write('ready\\n');
    setTimeout(() => process.exit(0), 8000);
  `, held], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((resolve) => {
      child.stdout.on('data', (d) => { if (String(d).includes('ready')) resolve(); });
      child.on('exit', () => resolve());
      setTimeout(resolve, 2000);
    });
    const r = A.cleanArtifacts(repo); // the host /proc: the child really holds the fd
    assert.strictEqual(reasonFor(r, '/target'), 'in_use', `got ${JSON.stringify(r)}`);
    assert.strictEqual(fs.existsSync(t), true, 'the target with the live fd is not removed');
    assert.strictEqual(fs.existsSync(held), true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => { child.on('exit', resolve); setTimeout(resolve, 1000); });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('preRemoveCheck re-asks owner and tracked files right before the removal', () => {
  const repo = mkrepo();
  const t = makeTarget(repo);
  // unchanged tree: the removal may proceed
  assert.deepStrictEqual(A.preRemoveCheck(repo, t), { ok: true });
  // negative control — a tracked file appears between the judgment and the removal: kept.
  write(path.join(t, 'late.o'), 'obj\n');
  spawnSync('git', ['-C', repo, 'add', '-f', path.join(t, 'late.o')], { encoding: 'utf8' });
  const guard = A.preRemoveCheck(repo, t);
  assert.strictEqual(guard.ok, false, `expected a keep, got ${JSON.stringify(guard)}`);
  assert.strictEqual(guard.reason, 'has_tracked_files');
  // an owner change keeps too (only provable as root; unprivileged runs skip this leg)
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    const st0 = fs.lstatSync(t);
    try {
      fs.chownSync(t, 65534, 65534);
      assert.deepStrictEqual(A.preRemoveCheck(repo, t), { ok: false, reason: 'foreign_owner' });
    } finally {
      fs.chownSync(t, st0.uid, st0.gid);
    }
  }
  fs.rmSync(repo, { recursive: true, force: true });
});
