#!/usr/bin/env node
'use strict';
// worktree-collapse.test.js — collapse/expand/inspect against disposable linked worktrees
// (Fleet-Task 01MAEFWF7YH3SYDDV7XKWK91DG). Every negative control below runs the same
// scenario against a deliberately broken copy of the module (.mut-*.js, same dir, fixed
// paths, removed at the end) and must be red there before the real module is green.
require('./test-tmp').isolateTmp('wc-');
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mkTestTmp } = require('./test-tmp');

const MODULE = path.resolve(__dirname, 'worktree-collapse.js');
const DIR = path.resolve(__dirname);
const mutantsToClean = [];

function tmp(prefix) {
  return mkTestTmp(prefix);
}

function git(dir, args, opts = {}) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    input: opts.input,
    ...opts,
  });
}

function sha1(p) {
  return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
}

// Full disk snapshot: relative path (base64 of the raw name bytes) -> { mode, hash or
// link target }. Byte-safe: names are read as Buffers, so a non-UTF-8 path survives the
// walk and identical trees still produce identical snapshots.
function snapshot(root) {
  const out = {};
  const sep = Buffer.from(path.sep);
  const walk = (abs, rel) => {
    for (const nameBuf of fs.readdirSync(abs, { encoding: 'buffer' })) {
      const a = Buffer.concat([abs, sep, nameBuf]);
      const r = rel ? `${rel}/${nameBuf.toString('base64')}` : nameBuf.toString('base64');
      const st = fs.lstatSync(a);
      if (st.isDirectory()) walk(a, r);
      else if (st.isSymbolicLink()) out[r] = { mode: st.mode, link: fs.readlinkSync(a) };
      else out[r] = { mode: st.mode, hash: sha1(a) };
    }
  };
  walk(Buffer.from(root), '');
  return out;
}

function cleanVerdict(wt) {
  const r = spawnSync('git', ['-C', wt, 'status', '--porcelain', '--untracked-files=normal',
    '--ignore-submodules=none', '--', '.', ':(exclude).autopilot-worktree',
    ':(exclude).autopilot-worktree.lock'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `clean verdict must run: ${r.stderr}`);
  return r.stdout;
}

const IGNORED_FILES = ['ignored-dir/ignored.txt', 'ignored.txt'];

// A disposable repo with sub dirs, an executable, symlinks (incl. dangling), CJK+space
// names, ignored paths, both marker files, a merged branch — plus one linked worktree.
// `decl` additionally commits a .autopilot/build-artifacts.json declaring build-output/.
function makeFixture({ name, gitlink = false, decl = false } = {}) {
  const repo = tmp('wtcollapse-repo-');
  const wt = path.join(tmp('wtcollapse-wt-'), 'wt');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'wt-collapse-test']);
  git(repo, ['config', 'user.email', 'wt-collapse-test']);
  fs.writeFileSync(path.join(repo, 'root.txt'), 'root\n');
  fs.mkdirSync(path.join(repo, 'sub'));
  fs.writeFileSync(path.join(repo, 'sub', 'inside.txt'), 'inside\n');
  fs.writeFileSync(path.join(repo, 'exe.sh'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(repo, 'exe.sh'), 0o755);
  fs.symlinkSync('sub/inside.txt', path.join(repo, 'link'));
  fs.symlinkSync('gone-target', path.join(repo, 'dlink'));
  fs.writeFileSync(path.join(repo, '中文 檔案.txt'), '中文內容\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored-dir/\nignored.txt\nkeep.txt\n' + (decl ? 'build-output/\n' : ''));
  if (decl) {
    fs.mkdirSync(path.join(repo, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.autopilot', 'build-artifacts.json'), '{"paths":["build-output"]}\n');
  }
  fs.mkdirSync(path.join(repo, 'ignored-dir'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'ignored-dir', 'ignored.txt'), 'ignored data\n');
  if (gitlink) {
    fs.writeFileSync(path.join(repo, '.gitmodules'),
      '[submodule "gl"]\n\tpath = gl\n\turl = ./nowhere\n\tignore = all\n');
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  if (gitlink) {
    git(repo, ['update-index', '--add', '--cacheinfo',
      `160000,${git(repo, ['rev-parse', 'HEAD']).toString().trim()},gl`]);
    git(repo, ['commit', '-q', '-m', 'gitlink']);
  }
  git(repo, ['branch', 'merged-side-branch']); // points at HEAD: deletable later
  git(repo, ['worktree', 'add', wt, '-b', 'fix/wt']);
  // Ignored paths are untracked: they exist only where a worker created them — here, in
  // the worktree. Collapse and expand must never touch them.
  fs.mkdirSync(path.join(wt, 'ignored-dir'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'ignored-dir', 'ignored.txt'), 'ignored data\n');
  fs.writeFileSync(path.join(wt, 'ignored.txt'), 'ignored data\n');
  // The two untracked marker files a dispatch worktree always carries.
  fs.writeFileSync(path.join(wt, '.autopilot-worktree'), '{"schema":1}\n');
  fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
  if (decl) {
    fs.mkdirSync(path.join(wt, 'build-output'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'build-output', 'artifact.bin'), 'out\n');
  }
  return { repo, wt };
}

function gitDirOf(wt) {
  return git(wt, ['rev-parse', '--absolute-git-dir']).toString().trim();
}

function loadModule(p) {
  delete require.cache[require.resolve(p)];
  return require(p);
}

// Run the module in a child that SIGKILLs itself at the named stage.
function killAtStage(stage, wt, modulePath = MODULE, sub = 'collapse', extraOpts = {}) {
  const script = [
    `const m = require(${JSON.stringify(modulePath)});`,
    `const wt = process.argv[1];`,
    `const fn = m[${JSON.stringify(sub)}];`,
    `fn.call(m, wt, Object.assign({}, ${JSON.stringify(extraOpts)}, { onStage: (s) => { if (s === ${JSON.stringify(stage)}) process.kill(process.pid, 'SIGKILL'); } }));`,
    `process.stdout.write('done');`,
  ].join('\n');
  const r = spawnSync(process.execPath, ['-e', script, wt], { encoding: 'utf8', timeout: 60000 });
  return r;
}

function writeMutant(name, replacements) {
  let src = fs.readFileSync(MODULE, 'utf8');
  for (const [from, to] of replacements) {
    assert.ok(src.includes(from), `mutant anchor not found: ${from}`);
    src = src.replace(from, to);
  }
  const p = path.join(DIR, name);
  fs.writeFileSync(p, src);
  mutantsToClean.push(p);
  return p;
}

// Run one scenario via a child that requires the (possibly mutant) module; the child
// prints one JSON line. Used by the negative controls: a mutant must actually run.
function runScenario(modulePath, code, fixture) {
  const r = spawnSync(process.execPath, ['-e', code, modulePath, fixture], {
    encoding: 'utf8', timeout: 120000, cwd: DIR,
  });
  assert.ok(r.stdout.trim().length > 0, `scenario produced no output (module ${modulePath})`);
  return r;
}

test('collapse leaves only markers+ignored, expand restores byte-identical state', () => {
  const fx = makeFixture();
  const m = loadModule(MODULE);
  const before = snapshot(fx.wt);
  const ignoredBefore = Object.fromEntries(IGNORED_FILES.map((f) => [f, sha1(path.join(fx.wt, f))]));
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, `collapse ok: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'collapsed');
  assert.ok(r.deleted > 0, 'files were deleted');
  const left = fs.readdirSync(fx.wt).sort();
  assert.deepStrictEqual(left.filter((f) => f !== '.git'),
    ['.autopilot-worktree', '.autopilot-worktree.lock', 'ignored-dir', 'ignored.txt']);
  assert.ok(fs.lstatSync(path.join(fx.wt, '.git')).isFile(), '.git pointer survives');
  assert.strictEqual(cleanVerdict(fx.wt), '');
  for (const args of [['diff'], ['diff', 'HEAD'], ['diff', '--cached']]) {
    assert.strictEqual(git(fx.wt, args).toString(), '', `git ${args.join(' ')} empty`);
  }
  assert.strictEqual(git(fx.wt, ['ls-files', '-d', '-z']).toString(), '');
  assert.ok(git(fx.wt, ['log', '--oneline', '-1']).toString().includes('base'), 'git log works');
  assert.doesNotThrow(() => git(fx.wt, ['branch', '-d', 'merged-side-branch']),
    'branch -d works on the collapsed tree');
  assert.ok(git(fx.wt, ['worktree', 'list']).toString().includes('wt'), 'worktree list works');
  assert.strictEqual(m.inspect(fx.wt).state, 'collapsed');
  assert.deepStrictEqual(m.inspect(fx.wt).stray, []);
  // expand: byte-identical restore, ignored files untouched
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.strictEqual(e.reason, 'expanded');
  const after = snapshot(fx.wt);
  assert.deepStrictEqual(after, before);
  for (const [f, h] of Object.entries(ignoredBefore)) {
    assert.strictEqual(sha1(path.join(fx.wt, f)), h, `ignored file untouched: ${f}`);
  }
  assert.strictEqual(m.inspect(fx.wt).state, 'none');
  assert.strictEqual(fs.readdirSync(gitDirOf(fx.wt)).filter((f) => f.startsWith('ap-collapse')).length, 0,
    'marker removed');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('no git config is written anywhere', () => {
  const fx = makeFixture();
  const m = loadModule(MODULE);
  const before = git(fx.wt, ['config', '--list', '--show-origin']).toString();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const mid = git(fx.wt, ['config', '--list', '--show-origin']).toString();
  assert.strictEqual(m.expand(fx.wt, {}).ok, true);
  const after = git(fx.wt, ['config', '--list', '--show-origin']).toString();
  assert.strictEqual(mid, before, 'config identical after collapse');
  assert.strictEqual(after, before, 'config identical after expand');
  assert.ok(!after.includes('config.worktree'), 'no config.worktree');
  assert.ok(!after.includes('worktreeconfig'), 'no worktreeconfig extension');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('refusals: sparse, foreign bits, index.lock, dirty, untracked, gitlink, main checkout', () => {
  const m = loadModule(MODULE);
  const cases = [];
 // sparse (cone): collapses, expand restores the sparse shape
  {
    const fx = makeFixture();
    git(fx.wt, ['sparse-checkout', 'set', 'sub']);
    const before = git(fx.wt, ['config', '--list', '--show-origin']).toString();
    const lsBefore = git(fx.wt, ['ls-files', '-v']).toString();
    const r = m.collapse(fx.wt, {});
    assert.strictEqual(r.ok, true, `sparse collapse ok: ${JSON.stringify(r)}`);
    assert.strictEqual(r.reason, 'collapsed');
    assert.strictEqual(m.inspect(fx.wt).state, 'collapsed');
    const e = m.expand(fx.wt, {});
    assert.strictEqual(e.ok, true, `sparse expand ok: ${JSON.stringify(e)}`);
    assert.strictEqual(git(fx.wt, ['ls-files', '-v']).toString(), lsBefore,
      'expand restores the sparse shape');
    assert.strictEqual(git(fx.wt, ['config', '--list', '--show-origin']).toString(), before,
      'sparse config untouched');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
 // foreign skip-worktree bit
  {
    const fx = makeFixture();
    git(fx.wt, ['update-index', '--skip-worktree', 'root.txt']);
    const before = snapshot(fx.wt);
    const r = m.collapse(fx.wt, {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'hidden_index_flags');
    assert.deepStrictEqual(snapshot(fx.wt), before, 'tree untouched');
    assert.strictEqual(m.inspect(fx.wt).state, 'none');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
 // pre-existing index.lock
  {
    const fx = makeFixture();
    const lock = path.join(gitDirOf(fx.wt), 'index.lock');
    fs.writeFileSync(lock, '');
    const r = m.collapse(fx.wt, {});
    assert.strictEqual(r.reason, 'index_locked');
    assert.ok(fs.existsSync(lock), 'foreign index.lock is never removed');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
 // modified tracked file / untracked file
  for (const kind of ['modified', 'untracked']) {
    cases.push(kind);
    const fx = makeFixture();
    if (kind === 'modified') fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'edited\n');
    else fs.writeFileSync(path.join(fx.wt, 'extra-untracked.txt'), 'hi\n');
    const before = snapshot(fx.wt);
    const r = m.collapse(fx.wt, {});
    assert.strictEqual(r.ok, false, `${kind} must refuse`);
    assert.strictEqual(r.reason, 'dirty');
    assert.deepStrictEqual(snapshot(fx.wt), before, `${kind}: tree untouched`);
    assert.strictEqual(m.inspect(fx.wt).state, 'none');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
 // committed gitlink
  {
    const fx = makeFixture({ gitlink: true });
    const r = m.collapse(fx.wt, {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'has_submodule');
    assert.strictEqual(m.inspect(fx.wt).state, 'none');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
 // main checkout
  {
    const fx = makeFixture();
    const r = m.collapse(fx.repo, {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'main_checkout');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
  assert.deepStrictEqual(cases, ['modified', 'untracked']);
});

test('keep list is read from HEAD, not from the worktree', () => {
  const m = loadModule(MODULE);
 // HEAD keep list keeps listed paths only
  {
    const fx = makeFixture();
    fs.mkdirSync(path.join(fx.repo, 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(fx.repo, 'keep.txt'), 'root.txt\n# comment\nsub/\n');
    git(fx.repo, ['add', '-f', 'keep.txt']);
    git(fx.repo, ['commit', '-q', '-m', 'keep list']);
    git(fx.repo, ['worktree', 'remove', '--force', fx.wt]);
    git(fx.repo, ['worktree', 'add', fx.wt, '-b', 'fix/wt2', 'main']);
    const r = m.collapse(fx.wt, { keepFile: 'keep.txt' });
    assert.strictEqual(r.ok, true, `collapse with keep list: ${JSON.stringify(r)}`);
    assert.ok(fs.existsSync(path.join(fx.wt, 'root.txt')), 'kept file survives');
    assert.ok(fs.existsSync(path.join(fx.wt, 'sub', 'inside.txt')), 'kept dir prefix survives');
    assert.ok(!fs.existsSync(path.join(fx.wt, 'exe.sh')), 'non-listed file is deleted');
    assert.strictEqual(m.expand(fx.wt, {}).ok, true);
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
 // worktree-only keep list (ignored file) must NOT act as a keep list
  {
    const fx = makeFixture();
    fs.writeFileSync(path.join(fx.wt, 'keep.txt'), 'root.txt\n'); // ignored, HEAD lacks it
    const r = m.collapse(fx.wt, { keepFile: 'keep.txt' });
    assert.strictEqual(r.ok, true);
    assert.ok(!fs.existsSync(path.join(fx.wt, 'root.txt')),
      'worktree-only keep list is ignored: root.txt deleted');
    assert.strictEqual(m.expand(fx.wt, {}).ok, true);
    assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'root.txt'), 'utf8'), 'root\n');
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
});

test('kill during collapse: inspect says collapsing, expand restores; recovery path works', () => {
  const m = loadModule(MODULE);
  for (const stage of ['after_marker', 'after_bits', 'before_delete', 'mid_delete', 'before_verify']) {
    const fx = makeFixture();
    const before = snapshot(fx.wt);
    const r = killAtStage(stage, fx.wt);
    assert.strictEqual(r.signal, 'SIGKILL', `${stage}: child killed itself`);
    assert.strictEqual(m.inspect(fx.wt).state, 'collapsing', `${stage}: marker is collapsing`);
    const e = m.expand(fx.wt, {});
    assert.strictEqual(e.ok, true, `${stage}: expand recovers: ${JSON.stringify(e)}`);
    assert.deepStrictEqual(snapshot(fx.wt), before, `${stage}: byte-identical after expand`);
    assert.strictEqual(cleanVerdict(fx.wt), '');
    assert.strictEqual(m.inspect(fx.wt).state, 'none');
   // killed, then collapse again (the recovery path), then expand
    const fx2 = makeFixture();
    killAtStage(stage, fx2.wt);
    const r2 = m.collapse(fx2.wt, {});
    assert.strictEqual(r2.ok, true, `${stage}: collapse after kill completes: ${JSON.stringify(r2)}`);
    assert.strictEqual(m.expand(fx2.wt, {}).ok, true, `${stage}: expand after recovery`);
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
    fs.rmSync(fx2.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx2.wt), { recursive: true, force: true });
  }
});

test('kill during expand: a second expand restores fully', () => {
  const m = loadModule(MODULE);
  for (const stage of ['after_clear_bits', 'after_restore']) {
    const fx = makeFixture();
    const before = snapshot(fx.wt);
    assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
    const r = killAtStage(stage, fx.wt, MODULE, 'expand');
    assert.strictEqual(r.signal, 'SIGKILL', `${stage}: child killed itself`);
    const e = m.expand(fx.wt, {});
    assert.strictEqual(e.ok, true, `${stage}: second expand restores: ${JSON.stringify(e)}`);
    assert.deepStrictEqual(snapshot(fx.wt), before, `${stage}: byte-identical`);
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
});

test('rewrite during collapse: verify_failed keeps the edit, tree fully expanded', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const r = m.collapse(fx.wt, { onStage: (s) => {
    if (s === 'before_delete') fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'race edit\n');
  } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'verify_failed');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'root.txt'), 'utf8'), 'race edit\n',
    'the rewrite survives');
  assert.ok(cleanVerdict(fx.wt).includes(' M root.txt'), 'git status shows the modification');
  assert.ok(!git(fx.wt, ['ls-files', '-v', '-z']).toString().split('\0')
    .some((e) => e.startsWith('S ')), 'no residual skip-worktree bits');
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'expanded: no marker left');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('stray rewrite while collapsed: inspect lists it, expand never overwrites it', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'rewritten while collapsed\n');
  const ins = m.inspect(fx.wt);
  assert.deepStrictEqual(ins.stray, ['root.txt']);
  assert.strictEqual(m.expand(fx.wt, {}).ok, true);
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'root.txt'), 'utf8'),
    'rewritten while collapsed\n', 'expand preserves the rewritten bytes');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('index.lock handling on expand: fresh lock waits/blocks, stale lock is removed', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const lock = path.join(gitDirOf(fx.wt), 'index.lock');
  fs.writeFileSync(lock, '');
  const r = m.expand(fx.wt, { lockWaitMs: 0 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'index_locked');
  assert.ok(fs.existsSync(lock), 'fresh lock kept');
  const old = new Date(Date.now() - 200000);
  fs.utimesSync(lock, old, old);
  const r2 = m.expand(fx.wt, { lockWaitMs: 0 });
  assert.strictEqual(r2.ok, true, `stale lock removed then expand: ${JSON.stringify(r2)}`);
  assert.ok(!fs.existsSync(lock), 'stale lock deleted');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('repeat calls and detached worktrees', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).reason, 'collapsed');
  assert.strictEqual(m.collapse(fx.wt, {}).reason, 'already_collapsed');
  assert.strictEqual(m.expand(fx.wt, {}).reason, 'expanded');
  assert.strictEqual(m.expand(fx.wt, {}).reason, 'not_collapsed');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
 // detached HEAD linked worktree
  const repo2 = tmp('wtcollapse-repo-');
  const wt2 = path.join(tmp('wtcollapse-wt-'), 'dt');
  fs.mkdirSync(path.dirname(wt2), { recursive: true });
  git(repo2, ['init', '-q', '-b', 'main']);
  git(repo2, ['config', 'user.name', 'wt-collapse-test']);
  git(repo2, ['config', 'user.email', 'wt-collapse-test']);
  fs.writeFileSync(path.join(repo2, 'a.txt'), 'a\n');
  git(repo2, ['add', '-A']);
  git(repo2, ['commit', '-q', '-m', 'base']);
  git(repo2, ['worktree', 'add', '--detach', wt2]);
  fs.writeFileSync(path.join(wt2, '.autopilot-worktree'), '{}\n');
  fs.writeFileSync(path.join(wt2, '.autopilot-worktree.lock'), '');
  assert.strictEqual(m.collapse(wt2, {}).ok, true, 'detached worktree collapses');
  assert.strictEqual(m.expand(wt2, {}).ok, true, 'detached worktree expands');
  assert.strictEqual(git(wt2, ['rev-parse', 'HEAD']).toString().trim(),
    git(repo2, ['rev-parse', 'HEAD']).toString().trim());
  fs.rmSync(repo2, { recursive: true, force: true });
  fs.rmSync(path.dirname(wt2), { recursive: true, force: true });
});

test('CLI: three subcommands, one JSON line, exit code follows ok', () => {
  const fx = makeFixture();
  const cli = (args) => spawnSync(process.execPath, [MODULE, ...args], { encoding: 'utf8' });
  let r = cli(['collapse', fx.wt]);
  assert.strictEqual(r.status, 0, `collapse exit 0: ${r.stdout}${r.stderr}`);
  assert.strictEqual(r.stdout.trim().split('\n').length, 1, 'one JSON line');
  assert.strictEqual(JSON.parse(r.stdout).reason, 'collapsed');
  r = cli(['inspect', fx.wt]);
  assert.strictEqual(r.status, 0);
  const ins = JSON.parse(r.stdout);
  assert.strictEqual(ins.state, 'collapsed');
  r = cli(['expand', fx.wt]);
  assert.strictEqual(r.status, 0, `expand exit 0: ${r.stdout}${r.stderr}`);
  assert.strictEqual(JSON.parse(r.stdout).reason, 'expanded');
  r = cli(['expand', fx.wt]);
  assert.strictEqual(r.status, 0, 'expand of an uncollapsed tree is ok');
  assert.strictEqual(JSON.parse(r.stdout).reason, 'not_collapsed');
  r = cli(['collapse', path.join(os.tmpdir(), 'wtcollapse-not-a-repo')]);
  assert.strictEqual(r.status, 1, 'not a worktree: exit 1');
  assert.strictEqual(JSON.parse(r.stdout).reason, 'not_a_worktree');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

// ---- negative controls: red on a broken copy, green on the real module ----
const RACE_CODE = `const m = require(process.argv[1]);
const wt = process.argv[2];
const r = m.collapse(wt, { onStage: (s) => {
  if (s === 'before_delete') require('fs').writeFileSync(require('path').join(wt, 'root.txt'), 'race edit\\n');
} });
process.stdout.write(JSON.stringify(r));
`;
const SCENARIO = (body) => `const m = require(process.argv[1]); const wt = process.argv[2];
(async () => { ${body} })().catch((e) => { console.error(e); process.exit(9); });
`;

test('negative controls: each mutation is red before the real module is green', () => {
  const mk = () => makeFixture();
  const cleanup = (fx) => {
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  };
 // m1: no mtime/ctime guard -> the stage-8 race must go red
  {
    const p = writeMutant('worktree-collapse.mut-m1.js', [[
      'if (st.isDirectory() || st.mtimeMs > tCheck || st.ctimeMs > tCheck) {',
      'if (st.isDirectory()) {']]);
    const fx = mk();
    const out = runScenario(p, RACE_CODE, fx.wt);
    const r = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.strictEqual(r.reason, 'collapsed',
      'm1 mutant collapses (red for the race assertion), output was non-empty');
    const real = loadModule(MODULE);
    const fx2 = mk();
    const rr = real.collapse(fx2.wt, { onStage: (s) => {
      if (s === 'before_delete') fs.writeFileSync(path.join(fx2.wt, 'root.txt'), 'race edit\n');
    } });
    assert.strictEqual(rr.reason, 'verify_failed', 'real module: race -> verify_failed');
    cleanup(fx); cleanup(fx2);
  }
 // m2: cleanliness verdict removed -> a modified tracked file must go red
  {
    const p = writeMutant('worktree-collapse.mut-m2.js', [[
      "if (!opts.saveDirty) return { ok: false, reason: 'dirty', deleted: 0, ms: Date.now() - t0 };",
      'if (false) return { ok: false, reason: \'dirty\', deleted: 0, ms: Date.now() - t0 };']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path');
      fs.writeFileSync(path.join(wt, 'root.txt'), 'edited\\n');
      const r = m.collapse(wt, {});
      process.stdout.write(JSON.stringify(r));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.ok(JSON.parse(out.stdout.trim().split('\n').pop()).reason === 'collapsed',
      'm2 mutant collapses over dirt (red)');
    const real = loadModule(MODULE);
    const fx2 = mk();
    fs.writeFileSync(path.join(fx2.wt, 'root.txt'), 'edited\n');
    assert.strictEqual(real.collapse(fx2.wt, {}).reason, 'dirty', 'real module refuses dirt');
    cleanup(fx); cleanup(fx2);
  }
 // m3: expand -f -> the stray rewrite must be clobbered (red). -f alone is a no-op while
 // the fed list holds only missing files (ls-files -d excludes existing strays), so the
 // mutant also widens the fed list — the shape in which -f actually bites.
  {
    const p = writeMutant('worktree-collapse.mut-m3.js', [[
      "'checkout-index', '--ignore-skip-worktree-bits', '-u', '-z', '--stdin'", "'checkout-index', '-f', '--ignore-skip-worktree-bits', '-u', '-z', '--stdin'"], [
      "try { fs.lstatSync(path.join(res.wtReal, p)); } catch (e) { missing.push(p); }", "missing.push(p);"]]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path');
      m.collapse(wt, {});
      fs.writeFileSync(path.join(wt, 'root.txt'), 'rewritten\\n');
      const e = m.expand(wt, {});
      process.stdout.write(JSON.stringify({ e, c: fs.readFileSync(path.join(wt, 'root.txt'), 'utf8') }));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).c, 'root\n',
      'm3 mutant clobbers the stray rewrite (red)');
    const real = loadModule(MODULE);
    const fx2 = mk();
    real.collapse(fx2.wt, {});
    fs.writeFileSync(path.join(fx2.wt, 'root.txt'), 'rewritten\n');
    real.expand(fx2.wt, {});
    assert.strictEqual(fs.readFileSync(path.join(fx2.wt, 'root.txt'), 'utf8'), 'rewritten\n',
      'real module preserves the rewrite');
    cleanup(fx); cleanup(fx2);
  }
 // m4: expand does not clear bits -> the final full check refuses the fold residue (red)
  {
    const p = writeMutant('worktree-collapse.mut-m4.js', [[
      "git(wt, ['update-index', '-z', '--no-skip-worktree', '--stdin'], withBits.join",
      "git(wt, ['update-index', '-z', '--stdin'], withBits.join"]]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path');
      m.collapse(wt, {});
      const e = m.expand(wt, {});
      process.stdout.write(JSON.stringify({ e, there: fs.existsSync(path.join(wt, 'root.txt')) }));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).e.reason, 'restore_incomplete',
      'm4 mutant leaves skip-worktree bits behind; the final check must refuse (red)');
    const real = loadModule(MODULE);
    const fx2 = mk();
    real.collapse(fx2.wt, {});
    real.expand(fx2.wt, {});
    assert.ok(fs.existsSync(path.join(fx2.wt, 'root.txt')), 'real module restores the file');
    cleanup(fx); cleanup(fx2);
  }
 // m5: keep list read from the worktree -> a worktree-only keep.txt must wrongly keep (red)
  {
    const p = writeMutant('worktree-collapse.mut-m5.js', [[
      "if (!ok(git(wt, ['cat-file', '-e', 'HEAD:' + keepFile]))) return { ok: true, files: [], dirs: [] };",
      'if (false) return { ok: true, files: [], dirs: [] };'], [
      "const s = git(wt, ['show', 'HEAD:' + keepFile]);",
      "const s = (() => { try { return { status: 0, stdout: fs.readFileSync(path.join(wt, keepFile)) }; } catch (e) { return null; } })();"]]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path');
      fs.writeFileSync(path.join(wt, 'keep.txt'), 'root.txt\\n');
      const r = m.collapse(wt, { keepFile: 'keep.txt' });
      process.stdout.write(JSON.stringify({ r, kept: fs.existsSync(path.join(wt, 'root.txt')) }));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).kept, true,
      'm5 mutant reads the worktree keep list (red)');
    const real = loadModule(MODULE);
    const fx2 = mk();
    fs.writeFileSync(path.join(fx2.wt, 'keep.txt'), 'root.txt\n'); // ignored, not in HEAD
    real.collapse(fx2.wt, { keepFile: 'keep.txt' });
    assert.ok(!fs.existsSync(path.join(fx2.wt, 'root.txt')), 'real module: HEAD-only keep list');
    cleanup(fx); cleanup(fx2);
  }
});

// ---- round: hidden flags, mid-collapse writes, expand order, declaration, subdirs ----

test('hidden index flags (assume-unchanged) refuse the fold: content stays on disk', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  git(fx.wt, ['update-index', '--assume-unchanged', 'root.txt']);
  fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'assume-unchanged edit\n');
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'hidden_index_flags');
  assert.deepStrictEqual(r.paths, ['root.txt'], 'the reason names the flagged path');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'tree untouched');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'root.txt'), 'utf8'), 'assume-unchanged edit\n',
    'the hidden edit survives');
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'no marker written');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('a lowercase-s index tag is a skip-worktree path expand must clear', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  git(fx.wt, ['update-index', '--skip-worktree', 'root.txt']);
  git(fx.wt, ['update-index', '--assume-unchanged', 'root.txt']); // tag becomes lowercase s
  assert.strictEqual(git(fx.wt, ['ls-files', '-v', 'root.txt']).toString()[0], 's',
    'fixture: tag is lowercase s');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand with an s-tagged path: ${JSON.stringify(e)}`);
  assert.strictEqual(git(fx.wt, ['ls-files', '-v', 'root.txt']).toString()[0], 'h',
    'skip-worktree cleared on the s-tagged path (assume-unchanged may remain)');
  assert.ok(fs.existsSync(path.join(fx.wt, 'root.txt')), 's-tagged missing file restored');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('failed bit-clear mid-collapse: fold refused, git status shows the race edit', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const lock = path.join(gitDirOf(fx.wt), 'index.lock');
  const r = m.collapse(fx.wt, { onStage: (s) => {
    if (s === 'before_delete') {
      fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'race edit\n');
      fs.writeFileSync(lock, '');
      // a concurrent writer removes its lock shortly after: the recovery expand waits it out
      spawn('bash', ['-c', 'sleep 1.2; rm -f "$1"', 'sh', lock], { detached: true, stdio: 'ignore' }).unref();
    }
  } });
  assert.strictEqual(r.ok, false, `fold refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'clear_bits_failed');
  assert.ok(cleanVerdict(fx.wt).includes(' M root.txt'), 'git status shows the race edit');
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'fully expanded, no marker left');
  assert.strictEqual(git(fx.wt, ['ls-files', '-v', '-z']).toString().split('\0')
    .filter((e) => /^[Ss] /.test(e)).length, 0, 'no residual skip-worktree bits');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('a file rewritten after deletion is caught by the final strays check', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const r = m.collapse(fx.wt, { onStage: (s) => {
    if (s === 'before_verify') fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'late write\n');
  } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'verify_failed', 'bit set + file on disk must fail the verify');
  assert.ok(cleanVerdict(fx.wt).includes(' M root.txt'), 'the late write is visible');
  assert.strictEqual(m.inspect(fx.wt).state, 'none');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('failed expand leaves the tree clean-looking; removing the cause lets expand succeed', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const before = snapshot(fx.wt);
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  fs.chmodSync(fx.wt, 0o500); // file writes into the worktree root fail
  const e = m.expand(fx.wt, {});
  fs.chmodSync(fx.wt, 0o755);
  assert.strictEqual(e.ok, false, `expand failed: ${JSON.stringify(e)}`);
  assert.strictEqual(e.reason, 'restore_failed');
  assert.strictEqual(cleanVerdict(fx.wt), '', 'failed expand reads clean, not like deletions');
  assert.ok(git(fx.wt, ['ls-files', '-v', '-z']).toString().split('\0').some((t) => t.startsWith('S ')),
    'bits still set: the collapsed shape is intact');
  const e2 = m.expand(fx.wt, {});
  assert.strictEqual(e2.ok, true, `retry expands: ${JSON.stringify(e2)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical after the retry');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('collapse over a collapsing marker restores the full tree first', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const before = snapshot(fx.wt);
  const k = killAtStage('mid_delete', fx.wt);
  assert.strictEqual(k.signal, 'SIGKILL', 'fixture: child killed mid-delete');
  const tracked = git(fx.wt, ['ls-files']).toString().split('\n').filter((s) => s);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, `recovery collapse: ${JSON.stringify(r)}`);
  assert.strictEqual(r.deleted, tracked.length,
    'recovery expanded first, so every tracked file is folded again');
  assert.strictEqual(m.expand(fx.wt, {}).ok, true);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical after the round trip');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('expand from a subdirectory is refused, marker untouched; root expands fully', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const before = snapshot(fx.wt);
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const e = m.expand(path.join(fx.wt, 'ignored-dir'), {});
  assert.strictEqual(e.ok, false, `subdir expand refused: ${JSON.stringify(e)}`);
  assert.strictEqual(e.reason, 'not_worktree_root');
  assert.strictEqual(m.inspect(fx.wt).state, 'collapsed', 'marker untouched');
  assert.strictEqual(cleanVerdict(fx.wt), '', 'still folded');
  const e2 = m.expand(fx.wt, {});
  assert.strictEqual(e2.ok, true, `root expand: ${JSON.stringify(e2)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical after expanding from the root');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('the build-artifacts declaration always survives collapse', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture({ decl: true });
  const stateDir = tmp('wtcollapse-state-');
  const reap = () => spawnSync(process.execPath,
    [path.resolve(DIR, '..', 'reap-build-artifacts.js'), 'reap', '--worktree', fx.wt, '--dry-run', '--json'],
    { encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: stateDir } });
  const before = JSON.parse(reap().stdout);
  assert.strictEqual(before.removed.length, 1, 'fixture declares exactly one artifact dir');
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const after = JSON.parse(reap().stdout);
  assert.deepStrictEqual(after, before, 'reap-build-artifacts lists the same before and after');
  assert.ok(fs.existsSync(path.join(fx.wt, '.autopilot', 'build-artifacts.json')),
    'declaration file still on disk');
  assert.strictEqual(m.expand(fx.wt, {}).ok, true);
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('a tracked file whose parent resolves outside the tree is kept, not deleted', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  // Mid-collapse the worker swaps the real sub/ dir for a symlink pointing outside the
  // tree (a planted race). The parent-realpath guard must then keep sub/inside.txt —
  // deleting it would unlink through the symlink into the outside directory.
  const outside = tmp('wtcollapse-out-');
  fs.writeFileSync(path.join(outside, 'inside.txt'), 'REAL EDIT\n');
  const r = m.collapse(fx.wt, { onStage: (s) => {
    if (s === 'after_bits') {
      fs.rmSync(path.join(fx.wt, 'sub'), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(fx.wt, 'sub'));
    }
  } });
  assert.strictEqual(r.ok, false, `the planted symlink reads dirty: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'verify_failed');
  assert.strictEqual(fs.readFileSync(path.join(outside, 'inside.txt'), 'utf8'), 'REAL EDIT\n',
    'the file outside the tree keeps its bytes');
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'expanded back, no marker left');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test('round negative controls: each new check is red on a broken copy, green on the real one', () => {
  const mk = () => makeFixture();
  const cleanup = (fx) => {
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  };
  const statusOf = (wt) => spawnSync('git', ['-C', wt, 'status', '--porcelain',
    '--untracked-files=normal', '--ignore-submodules=none', '--', '.',
    ':(exclude).autopilot-worktree', ':(exclude).autopilot-worktree.lock'],
    { encoding: 'utf8' }).stdout;
 // n1: hidden-flag refusal removed -> collapse proceeds over an assume-unchanged edit (red)
  {
    const p = writeMutant('worktree-collapse.mut-n1.js', [[
      'if (flagged.length > 0) {', 'if (false) {']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      cp.execFileSync('git', ['-C', wt, 'update-index', '--assume-unchanged', 'root.txt']);
      fs.writeFileSync(path.join(wt, 'root.txt'), 'assume-unchanged edit\\n');
      const r = m.collapse(wt, {});
      process.stdout.write(JSON.stringify(r));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.ok(JSON.parse(out.stdout.trim().split('\n').pop()).reason !== 'hidden_index_flags',
      'n1 mutant does not refuse with the hidden-flags reason (red)');
    cleanup(fx);
  }
 // n2: clear-bits return value ignored -> the failure is silent (red)
  {
    const p = writeMutant('worktree-collapse.mut-n2.js', [[
      "if (!ok(git(wt, ['update-index', '-z', '--no-skip-worktree', '--stdin'], touched.join('\\0') + '\\0'))) {",
      'if (false) {']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      const lock = cp.execFileSync('git', ['-C', wt, 'rev-parse', '--absolute-git-dir']).toString().trim();
      const r = m.collapse(wt, { onStage: (s) => {
        if (s === 'before_delete') {
          fs.writeFileSync(path.join(wt, 'root.txt'), 'race edit\\n');
          fs.writeFileSync(path.join(lock, 'index.lock'), '');
          cp.spawn('bash', ['-c', 'sleep 1.2; rm -f "$1"', 'sh', path.join(lock, 'index.lock')],
            { detached: true, stdio: 'ignore' }).unref();
        }
      } });
      process.stdout.write(JSON.stringify(r));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).reason, 'verify_failed',
      'n2 mutant reports verify_failed, never the clear_bits_failed refusal (red)');
    cleanup(fx);
  }
 // n3: strays check removed -> a bit-set file on disk folds hidden (red)
  {
    const p = writeMutant('worktree-collapse.mut-n3.js', [[
      'for (const p of skipWorktreePaths(wt) || []) {', 'for (const p of []) {']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      const r = m.collapse(wt, { onStage: (s) => {
        if (s === 'before_verify') fs.writeFileSync(path.join(wt, 'root.txt'), 'late write\\n');
      } });
      process.stdout.write(JSON.stringify(r));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    const r = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.strictEqual(r.reason, 'collapsed', 'n3 mutant folds over the hidden late write (red)');
    assert.strictEqual(statusOf(fx.wt), '', 'n3 mutant: the hidden write is invisible to status (red)');
    cleanup(fx);
  }
 // n4: restore failure ignored -> the failed expand leaves a dirty, bitless tree (red)
  {
    const p = writeMutant('worktree-collapse.mut-n4.js', [[
      "if (!ok(git(wt, ['checkout-index', '--ignore-skip-worktree-bits', '-u', '-z', '--stdin'], missing.join('\\0') + '\\0'))) {",
      'if (false) {']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      m.collapse(wt, {});
      fs.chmodSync(wt, 0o500);
      const e = m.expand(wt, {});
      fs.chmodSync(wt, 0o755);
      const status = cp.execFileSync('git', ['-C', wt, 'status', '--porcelain',
        '--untracked-files=normal', '--ignore-submodules=none', '--', '.',
        ':(exclude).autopilot-worktree', ':(exclude).autopilot-worktree.lock']).toString();
      process.stdout.write(JSON.stringify({ e, status }));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.ok(parsed.status.length > 0,
      'n4 mutant: the failed expand reads as deletions (red)');
    cleanup(fx);
  }
 // n5: final full check removed -> expand reports ok with a skip-worktree bit left (red)
  {
    const p = writeMutant('worktree-collapse.mut-n5.js', [[
      'const bitsLeftAll = skipWorktreePaths(wt);', 'const bitsLeftAll = [];']]);
    const code = SCENARIO(`
      const cp = require('child_process');
      m.collapse(wt, {});
      const e = m.expand(wt, { onStage: (s) => {
        if (s === 'after_clear_bits') {
          cp.execFileSync('git', ['-C', wt, 'update-index', '--skip-worktree', 'root.txt']);
        }
      } });
      process.stdout.write(JSON.stringify(e));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).reason, 'expanded',
      'n5 mutant reports expanded with a bit left behind (red)');
    cleanup(fx);
  }
 // n6: parent-realpath guard removed -> deletion follows the planted symlink outside (red)
  {
    const p = writeMutant('worktree-collapse.mut-n6.js', [[
      'if (!parentReal || !(parentReal === wtReal || parentReal.startsWith(wtReal + path.sep))) {',
      'if (false) {']]);
    const fx = mk();
    const outside = tmp('wtcollapse-out-');
    fs.writeFileSync(path.join(outside, 'inside.txt'), 'REAL EDIT\n');
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path');
      m.collapse(wt, { onStage: (s) => {
        if (s === 'after_bits') {
          fs.rmSync(path.join(wt, 'sub'), { recursive: true, force: true });
          fs.symlinkSync(${JSON.stringify(outside)}, path.join(wt, 'sub'));
        }
      } });
      const content = (() => {
        try { return fs.readFileSync(path.join(${JSON.stringify(outside)}, 'inside.txt'), 'utf8'); }
        catch (e) { return '<gone>'; }
      })();
      process.stdout.write(JSON.stringify({ content }));
    `);
    const out = runScenario(p, code, fx.wt);
    assert.ok(JSON.parse(out.stdout.trim().split('\n').pop()).content !== 'REAL EDIT\\n',
      'n6 mutant does not preserve the outside bytes (red)');
    cleanup(fx);
    fs.rmSync(outside, { recursive: true, force: true });
  }
 // n7: collapsing recovery removed -> the interrupted run is folded over, not restored (red)
  {
    const p = writeMutant('worktree-collapse.mut-n7.js', [[
      "if (marker && marker.state === 'collapsing') {",
      "if (false && marker && marker.state === 'collapsing') {"]]);
    const killScript = "const m=require(process.argv[1]);const wt=process.argv[2];" +
      'm.collapse(wt,{onStage:(s)=>{if(s==="mid_delete")process.kill(process.pid,"SIGKILL")}});';
    const code = SCENARIO(`
      const cp = require('child_process');
      cp.spawnSync(process.execPath, ['-e', ${JSON.stringify(killScript)}, process.argv[1], wt], { encoding: 'utf8' });
      const r = m.collapse(wt, {});
      const n = cp.execFileSync('git', ['-C', wt, 'ls-files']).toString().split('\\n').filter(Boolean).length;
      process.stdout.write(JSON.stringify({ deleted: r.deleted, n }));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.ok(parsed.deleted < parsed.n,
      'n7 mutant folds only the surviving half without restoring first (red)');
    cleanup(fx);
  }
 // n8: declaration exclusion removed -> the reaper's declaration is folded away (red)
  {
    const p = writeMutant('worktree-collapse.mut-n8.js', [[
      'if (kept(p, keep) || p === KEEP_DECLARATION) continue;',
      'if (kept(p, keep)) continue;']]);
    const fx = mk({ decl: true });
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path');
      const r = m.collapse(wt, {});
      process.stdout.write(JSON.stringify({
        declThere: fs.existsSync(path.join(wt, '.autopilot', 'build-artifacts.json')), r }));
    `);
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).declThere, false,
      'n8 mutant folds the declaration file away (red)');
    cleanup(fx);
  }
});

// ---- resume: a failed expand half-writes files; the next expand must repair them ----

// A `git` shim: while FAKE_GIT_HALF_FILE is set, checkout-index first half-writes that
// file (the first FAKE_GIT_HALF_BYTES of FAKE_GIT_SRC) and fails — a disk-full write;
// every other invocation passes through to the real git via REAL_GIT.
function makeGitShim() {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'fixture: real git resolved before PATH is shimmed');
  const dir = tmp('wtcollapse-shim-');
  fs.writeFileSync(path.join(dir, 'git'), [
    '#!/bin/sh',
    'if [ -n "$FAKE_GIT_HALF_FILE" ]; then',
    '  for a in "$@"; do',
    '    if [ "$a" = "checkout-index" ]; then',
    '      cat > "$FAKE_GIT_STDIN_TMP"',
    '      if [ -z "$FAKE_GIT_FAIL_PATH" ] || grep -qz "$FAKE_GIT_FAIL_PATH" "$FAKE_GIT_STDIN_TMP"; then',
    '        head -c "$FAKE_GIT_HALF_BYTES" "$FAKE_GIT_SRC" > "$FAKE_GIT_HALF_FILE" || exit 1',
    '        exit 1',
    '      fi',
    '      exec "$REAL_GIT" "$@" < "$FAKE_GIT_STDIN_TMP"',
    '    fi',
    '  done',
    'fi',
    'exec "$REAL_GIT" "$@"',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(dir, 'git'), 0o755);
  return { dir, realGit };
}

// Put the shim first on PATH for this process; returns the disarm closure. The shim is
// inert once FAKE_GIT_HALF_FILE is unset, so the disarm also serves as "user freed space".
// `failPath` arms the selective mode: checkout-index fails half-writing `halfName` only
// when its path list contains failPath — every other call passes through to real git
// (a disk that fills exactly while writing that one file back). `halfName` names the
// file the half-write lands in.
function armGitShim(shim, wt, big, failPath = null, halfName = 'big.bin') {
  const prevPath = process.env.PATH;
  const prevReal = process.env.REAL_GIT;
  fs.writeFileSync(path.join(shim.dir, 'full.bin'), big);
  process.env.PATH = shim.dir + path.delimiter + prevPath;
  process.env.REAL_GIT = shim.realGit;
  process.env.FAKE_GIT_HALF_FILE = path.join(wt, halfName);
  process.env.FAKE_GIT_SRC = path.join(shim.dir, 'full.bin');
  process.env.FAKE_GIT_HALF_BYTES = String(64 * 1024);
  process.env.FAKE_GIT_STDIN_TMP = path.join(shim.dir, 'stdin');
  if (failPath) process.env.FAKE_GIT_FAIL_PATH = failPath;
  return () => {
    process.env.PATH = prevPath;
    if (prevReal === undefined) delete process.env.REAL_GIT; else process.env.REAL_GIT = prevReal;
    delete process.env.FAKE_GIT_HALF_FILE;
    delete process.env.FAKE_GIT_SRC;
    delete process.env.FAKE_GIT_HALF_BYTES;
    delete process.env.FAKE_GIT_STDIN_TMP;
    delete process.env.FAKE_GIT_FAIL_PATH;
  };
}

// A fixture with one >=100 KB tracked file committed from the worktree.
function makeBigFixture() {
  const fx = makeFixture();
  const big = crypto.randomBytes(150 * 1024);
  fs.writeFileSync(path.join(fx.wt, 'big.bin'), big);
  git(fx.wt, ['add', 'big.bin']);
  git(fx.wt, ['commit', '-q', '-m', 'big file']);
  return { fx, big };
}

test('failed expand half-writes a file: the resumed expand repairs it byte-identically', () => {
  const m = loadModule(MODULE);
  const { fx, big } = makeBigFixture();
  const before = snapshot(fx.wt);
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const shim = makeGitShim();
  const disarm = armGitShim(shim, fx.wt, big);
  let e1;
  let e2;
  try {
    e1 = m.expand(fx.wt, {}); // disk-full: half-writes big.bin, fails
    disarm(); // user freed space: git passes through again
    e2 = m.expand(fx.wt, {});
  } finally {
    disarm();
  }
  assert.strictEqual(e1.ok, false, `first expand failed: ${JSON.stringify(e1)}`);
  assert.strictEqual(e1.reason, 'restore_failed');
  assert.strictEqual(e2.ok, true, `resumed expand ok: ${JSON.stringify(e2)}`);
  assert.strictEqual(e2.reason, 'expanded');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'every file byte-identical to HEAD');
  assert.strictEqual(cleanVerdict(fx.wt), '', 'git status --porcelain empty');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(shim.dir, { recursive: true, force: true });
});

test('resume leaves a file the user rewrote after the failed expand untouched', () => {
  const m = loadModule(MODULE);
  const { fx, big } = makeBigFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const shim = makeGitShim();
  const disarm = armGitShim(shim, fx.wt, big);
  let e1;
  let e2;
  try {
    e1 = m.expand(fx.wt, {});
    disarm();
    fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'user edit\n'); // user edits another file
    e2 = m.expand(fx.wt, {});
  } finally {
    disarm();
  }
  assert.strictEqual(e1.ok, false, `first expand failed: ${JSON.stringify(e1)}`);
  assert.strictEqual(e2.ok, true, `resumed expand ok: ${JSON.stringify(e2)}`);
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'root.txt'), 'utf8'), 'user edit\n',
    'the user edit survives byte-for-byte');
  assert.ok(cleanVerdict(fx.wt).includes(' M root.txt'), 'git sees the edit');
  assert.strictEqual(sha1(path.join(fx.wt, 'big.bin')), sha1(path.join(shim.dir, 'full.bin')),
    'the half-written file is fully repaired');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(shim.dir, { recursive: true, force: true });
});

test('re-collapse after an interrupted collapse still refuses hidden index flags', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const k = killAtStage('after_bits', fx.wt);
  assert.strictEqual(k.signal, 'SIGKILL', 'fixture: child killed itself mid-collapse');
  assert.strictEqual(m.inspect(fx.wt).state, 'collapsing', 'the marker is still present');
  git(fx.wt, ['update-index', '--assume-unchanged', 'sub/inside.txt']);
  fs.writeFileSync(path.join(fx.wt, 'sub', 'inside.txt'), 'hidden edit\n');
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'hidden_index_flags');
  assert.deepStrictEqual(r.paths, ['sub/inside.txt'], 'the flagged path is named');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'sub', 'inside.txt'), 'utf8'), 'hidden edit\n',
    'content unchanged');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

// The resume scenario runs in a child so a mutant can drive it end to end; the parent
// arms the git shim (env) and stages the full big.bin copy the shim half-writes from.
const RESUME_CODE = SCENARIO(`
  const cp = require('child_process');
  const crypto = require('crypto');
  const e1 = m.expand(wt, {});
  delete process.env.FAKE_GIT_HALF_FILE; // the user freed space
  const e2 = m.expand(wt, {});
  const status = cp.execFileSync('git', ['-C', wt, 'status', '--porcelain',
    '--untracked-files=normal', '--ignore-submodules=none', '--', '.',
    ':(exclude).autopilot-worktree', ':(exclude).autopilot-worktree.lock'], { encoding: 'utf8' });
  const big = crypto.createHash('sha1')
    .update(require('fs').readFileSync(require('path').join(wt, 'big.bin'))).digest('hex');
  process.stdout.write(JSON.stringify({ e1, e2, status, big }));
`);
const RESUME_EDIT_CODE = SCENARIO(`
  const e1 = m.expand(wt, {});
  delete process.env.FAKE_GIT_HALF_FILE; // the user freed space
  require('fs').writeFileSync(require('path').join(wt, 'root.txt'), 'user edit\\n');
  const e2 = m.expand(wt, {});
  const root = require('fs').readFileSync(require('path').join(wt, 'root.txt'), 'utf8');
  process.stdout.write(JSON.stringify({ e1, e2, root }));
`);

test('resume negative controls: each repair step is red on a broken copy, green on the real one', () => {
  const realShaOf = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
  const cleanupFx = (f) => {
    fs.rmSync(f.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(f.wt), { recursive: true, force: true });
  };
  // makeBigFixture returns { fx, big }: flatten to { repo, wt, big } for these blocks.
  const mk = () => {
    const f = makeBigFixture();
    return { repo: f.fx.repo, wt: f.fx.wt, big: f.big };
  };
 // r1: the resumed repair disabled — expand reports ok while the half-written file stays
  // buried behind a modification git can see (red).
  {
    const p = writeMutant('worktree-collapse.mut-r1.js', [[
      'if (resumed) {', 'if (false) {']]);
    const f1 = mk();
    const cf1 = loadModule(MODULE).collapse(f1.wt, {});
    assert.strictEqual(cf1.ok, true, `f1 fixture collapse: ${JSON.stringify(cf1)}`);
    const shim = makeGitShim();
    const disarm = armGitShim(shim, f1.wt, f1.big);
    try {
      const out = runScenario(p, RESUME_CODE, f1.wt);
      const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
      assert.strictEqual(parsed.e2.ok, true, 'r1 mutant reports expand success (red)');
      assert.ok(parsed.status.length > 0, 'r1 mutant leaves the half-written file buried (red)');
      assert.notStrictEqual(parsed.big, realShaOf(f1.big), 'r1 mutant: big.bin still half (red)');
    } finally { disarm(); }
    cleanupFx(f1);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
  {
    const f2 = mk();
    const cf2 = loadModule(MODULE).collapse(f2.wt, {});
    assert.strictEqual(cf2.ok, true, `f2 fixture collapse: ${JSON.stringify(cf2)}`);
    const shim = makeGitShim();
    const disarm = armGitShim(shim, f2.wt, f2.big);
    try {
      const out = runScenario(MODULE, RESUME_CODE, f2.wt);
      const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
      assert.strictEqual(parsed.status, '', 'real module: status empty after the resume');
      assert.strictEqual(parsed.big, realShaOf(f2.big), 'real module: big.bin repaired');
    } finally { disarm(); }
    cleanupFx(f2);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
 // r2: the strict-prefix guard dropped — the user's rewrite is treated as a half-write
  // and clobbered with the index blob (red).
  {
    const p = writeMutant('worktree-collapse.mut-r2.js', [[
      'if (cur.length < blob.stdout.length && blob.stdout.subarray(0, cur.length).equals(cur)) {',
      'if (true) {']]);
    const f3 = mk();
    const cf3 = loadModule(MODULE).collapse(f3.wt, {});
    assert.strictEqual(cf3.ok, true, `f3 fixture collapse: ${JSON.stringify(cf3)}`);
    const shim = makeGitShim();
    const disarm = armGitShim(shim, f3.wt, f3.big);
    try {
      const out = runScenario(p, RESUME_EDIT_CODE, f3.wt);
      const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
      assert.strictEqual(parsed.root, 'root\n', 'r2 mutant clobbers the user edit (red)');
    } finally { disarm(); }
    cleanupFx(f3);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
  {
    const f4 = mk();
    const cf4 = loadModule(MODULE).collapse(f4.wt, {});
    assert.strictEqual(cf4.ok, true, `f4 fixture collapse: ${JSON.stringify(cf4)}`);
    const shim = makeGitShim();
    const disarm = armGitShim(shim, f4.wt, f4.big);
    try {
      const out = runScenario(MODULE, RESUME_EDIT_CODE, f4.wt);
      const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
      assert.strictEqual(parsed.root, 'user edit\n', 'real module: the user edit survives');
    } finally { disarm(); }
    cleanupFx(f4);
    fs.rmSync(shim.dir, { recursive: true, force: true });
  }
 // r3: the hidden-flag check skipped whenever a marker exists — an interrupted collapse
  // gets re-folded over an assume-unchanged edit instead of refusing (red).
  {
    const p = writeMutant('worktree-collapse.mut-r3.js', [[
      'const flaggedAll = hiddenFlaggedPaths(wt);',
      'const flaggedAll = marker ? [] : hiddenFlaggedPaths(wt);']]);
    const f5 = makeFixture();
    const k = killAtStage('after_bits', f5.wt, p);
    assert.strictEqual(k.signal, 'SIGKILL', 'r3 fixture: child killed itself mid-collapse');
    git(f5.wt, ['update-index', '--assume-unchanged', 'sub/inside.txt']);
    fs.writeFileSync(path.join(f5.wt, 'sub', 'inside.txt'), 'hidden edit\n');
    const r = loadModule(p).collapse(f5.wt, {});
    assert.strictEqual(r.reason, 'collapsed', 'r3 mutant folds over the hidden edit (red)');
    cleanupFx(f5);
    const f6 = makeFixture();
    const k2 = killAtStage('after_bits', f6.wt, MODULE);
    assert.strictEqual(k2.signal, 'SIGKILL', 'fixture: child killed itself mid-collapse');
    git(f6.wt, ['update-index', '--assume-unchanged', 'sub/inside.txt']);
    fs.writeFileSync(path.join(f6.wt, 'sub', 'inside.txt'), 'hidden edit\n');
    const rr = loadModule(MODULE).collapse(f6.wt, {});
    assert.strictEqual(rr.reason, 'hidden_index_flags', 'real module refuses the re-fold');
    assert.strictEqual(fs.readFileSync(path.join(f6.wt, 'sub', 'inside.txt'), 'utf8'),
      'hidden edit\n', 'real module: the hidden edit survives');
    cleanupFx(f6);
  }
});

// The half-file repair block, verbatim as it lives in expandInner, plus the pre-fix
// version it replaced (repair after the bit-clear). The order mutant below moves one
// into the other; if the module block drifts, writeMutant's anchor assert fails loudly.
const RESUMED_REPAIR_BLOCK = [
  '  if (resumed) {',
  '    // An earlier expand stopped part way: a write that failed leaves a strict prefix of the',
  '    // file. Drop those now, while the bits still hide the gap, and restore them with the rest.',
  '    const gone = new Set(missing);',
  '    const here = withBits.filter((p) => !gone.has(p));',
  "    const sizes = here.length ? git(wt, ['cat-file', '--batch-check=%(objectsize)', '-z'], here.map((p) => ':' + p).join('\\0') + '\\0') : null;",
  "    if (here.length && !ok(sizes)) return { ok: false, reason: 'restore_failed', restored: 0, ms: Date.now() - t0 };",
  "    const want = here.length ? sizes.stdout.toString().split('\\n') : [];",
  '    for (let i = 0; i < here.length; i++) {',
  '      const abs = path.join(res.wtReal, here[i]);',
  '      const st = fs.lstatSync(abs);',
  '      if (!st.isFile() || String(st.size) === want[i]) continue;',
  "      const blob = git(wt, ['cat-file', '--filters', ':' + here[i]]); // as checkout would write it",
  '      if (!ok(blob)) continue;',
  '      const cur = fs.readFileSync(abs);',
  '      if (cur.length < blob.stdout.length && blob.stdout.subarray(0, cur.length).equals(cur)) { fs.unlinkSync(abs); missing.push(here[i]); }',
  '    }',
  '  }',
].join('\n');
const POST_CLEAR_REPAIR_BLOCK = [
  '  if (resumed) {',
  '    // A write that failed half way leaves a file that is a strict prefix of its index blob.',
  "    const mod = git(wt, ['diff-files', '--name-only', '-z']);",
  "    if (!ok(mod)) return { ok: false, reason: 'restore_failed', restored, ms: Date.now() - t0 };",
  "    for (const p of mod.stdout.toString().split('\\0').filter((x) => x && !late.includes(x))) {",
  '      const abs = path.join(res.wtReal, p);',
  "      const blob = git(wt, ['cat-file', 'blob', ':' + p]);",
  '      if (!ok(blob) || !fs.lstatSync(abs).isFile()) continue;',
  '      const cur = fs.readFileSync(abs);',
  '      if (cur.length < blob.stdout.length && blob.stdout.subarray(0, cur.length).equals(cur)) { fs.unlinkSync(abs); late.push(p); }',
  '    }',
  '  }',
].join('\n');

// Two expands in a row while the disk is still short (the shim fails checkout-index
// exactly when big.bin is among the paths to write): both fail half-writing big.bin.
const RESUME_TWICE_CODE = SCENARIO(`
  const cp = require('child_process');
  const e1 = m.expand(wt, {});
  const e2 = m.expand(wt, {});
  const status = cp.execFileSync('git', ['-C', wt, 'status', '--porcelain',
    '--untracked-files=normal', '--ignore-submodules=none', '--', '.',
    ':(exclude).autopilot-worktree', ':(exclude).autopilot-worktree.lock'], { encoding: 'utf8' });
  process.stdout.write(JSON.stringify({ e1, e2, status }));
`);

test('two expands fail half-way in a row: status reads clean, the third is byte-identical', () => {
  const m = loadModule(MODULE);
  const { fx, big } = makeBigFixture();
  const before = snapshot(fx.wt);
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const shim = makeGitShim();
  // Disk fills whenever big.bin is among the paths checkout-index would write, so both
  // expands fail half-writing it and nothing else gets restored in between.
  const disarm = armGitShim(shim, fx.wt, big, 'big.bin');
  let e1; let e2;
  try {
    e1 = m.expand(fx.wt, {}); // half-writes big.bin, fails
    e2 = m.expand(fx.wt, {}); // space is still short: fails half-writing it again
    assert.strictEqual(e1.ok, false, `first expand failed: ${JSON.stringify(e1)}`);
    assert.strictEqual(e2.ok, false, `second expand failed: ${JSON.stringify(e2)}`);
    assert.strictEqual(e2.reason, 'restore_failed');
    assert.strictEqual(cleanVerdict(fx.wt), '',
      'the bits still hide the gap: no ` M` field after the second failure');
  } finally {
    disarm(); // user freed space
  }
  const e3 = m.expand(fx.wt, {});
  assert.strictEqual(e3.ok, true, `third expand: ${JSON.stringify(e3)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'every file byte-identical to HEAD');
  assert.strictEqual(cleanVerdict(fx.wt), '');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(shim.dir, { recursive: true, force: true });
});

test('a half-written eol=crlf file is repaired byte-identically on the next expand', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '*.txt eol=crlf\n');
  const lines = [];
  for (let i = 0; i < 12 * 1024; i++) lines.push(`line ${i} 0123456789abcdef`);
  fs.writeFileSync(path.join(fx.wt, 'crlf.txt'), lines.join('\n') + '\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'crlf']);
  // The checkout form is what a real checkout writes: re-checkout every tracked file
  // under the new attribute (checkout-index skips up-to-date files, so delete first),
  // so the pre-collapse snapshot matches what expand restores. The index blob keeps LF,
  // so sizes alone cannot tell a half-written CRLF file from a whole one — the repair
  // must compare against the filtered form.
  for (const f of git(fx.wt, ['ls-files', '-z']).toString().split('\0').filter((s) => s)) {
    fs.rmSync(path.join(fx.wt, f));
  }
  git(fx.wt, ['checkout-index', '--all', '-u', '-f']);
  const full = fs.readFileSync(path.join(fx.wt, 'crlf.txt'));
  assert.ok(full.includes(Buffer.from('\r\n')), 'fixture: checkout wrote CRLF');
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `eol=crlf refuses the whole tree: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'attr_unsafe', r.why);
  assert.strictEqual(r.deleted, 0, 'nothing deleted');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.ok(fs.readFileSync(path.join(fx.wt, 'crlf.txt')).equals(full),
    'the CRLF file is untouched');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'whole tree byte-identical');
  assert.strictEqual(cleanVerdict(fx.wt), '');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('expand carries the retry hint on restore_failed, never on success', () => {
  const m = loadModule(MODULE);
  const { fx, big } = makeBigFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const shim = makeGitShim();
  const disarm = armGitShim(shim, fx.wt, big);
  let e1; let e2;
  try {
    e1 = m.expand(fx.wt, {}); // fails: the retry hint belongs here
    disarm(); // user freed space
    e2 = m.expand(fx.wt, {});
  } finally {
    disarm();
  }
  assert.strictEqual(e1.ok, false, `first expand failed: ${JSON.stringify(e1)}`);
  assert.strictEqual(e1.reason, 'restore_failed');
  assert.strictEqual(e1.hint, 'run expand again before editing files');
  assert.strictEqual(e2.ok, true, `resumed expand: ${JSON.stringify(e2)}`);
  assert.strictEqual(e2.hint, undefined, 'a successful expand carries no hint');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(shim.dir, { recursive: true, force: true });
});

test('order negative control: the repair after the bit-clear leaks ` M` on a second failure', () => {
  const mk = () => {
    const f = makeBigFixture();
    return { repo: f.fx.repo, wt: f.fx.wt, big: f.big };
  };
  const cleanupFx = (f) => {
    fs.rmSync(f.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(f.wt), { recursive: true, force: true });
  };
  const runBoth = (modulePath) => {
    const f = mk();
    const shim = makeGitShim();
    const disarm = armGitShim(shim, f.wt, f.big, 'big.bin');
    try {
      assert.strictEqual(loadModule(MODULE).collapse(f.wt, {}).ok, true, 'fixture collapse');
      const out = runScenario(modulePath, RESUME_TWICE_CODE, f.wt);
      return JSON.parse(out.stdout.trim().split('\n').pop());
    } finally {
      disarm();
      fs.rmSync(shim.dir, { recursive: true, force: true });
    }
  };
  // The repair moved back to after the bit-clear (the pre-fix order): the second failure
  // happens with the bits already cleared, so the half-written file shows as ` M` — red.
  {
    const p = writeMutant('worktree-collapse.mut-order.js', [
      [RESUMED_REPAIR_BLOCK, ''],
      ['  if (late.length > 0 && marker.dirty !== true) {', POST_CLEAR_REPAIR_BLOCK + '\n  if (late.length > 0 && marker.dirty !== true) {'],
    ]);
    const parsed = runBoth(p);
    assert.strictEqual(parsed.e1.ok, false, 'mutant fixture: first expand fails');
    assert.strictEqual(parsed.e2.reason, 'restore_failed', 'mutant: same failure point');
    assert.ok(parsed.status.length > 0, 'mutant: git status shows the half-written file (red)');
  }
  // The real module: green — after the second failure the status still reads clean.
  {
    const parsed = runBoth(MODULE);
    assert.strictEqual(parsed.e1.ok, false, 'real fixture: first expand fails');
    assert.strictEqual(parsed.e2.reason, 'restore_failed');
    assert.strictEqual(parsed.status, '', 'real module: status empty after the second failure');
  }
});

// A dirty worktree fixture for --save-dirty: one change of every kind the save must
// capture — modified text, modified binary, mode-bit-only change, staged-only new file,
// one file where index and worktree differ, a deleted tracked file, and untracked files
// with awkward names (space, newline, a non-UTF-8 byte, a symlink, a nested dir).
function makeDirtyFixture() {
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, 'root.txt'), 'root-edited\n'); // modified text
  fs.writeFileSync(path.join(fx.wt, 'bin.dat'), 'binary-base\n');
  git(fx.wt, ['add', 'bin.dat']);
  git(fx.wt, ['commit', '-q', '-m', 'binary']);
  fs.writeFileSync(path.join(fx.wt, 'bin.dat'), Buffer.from([0, 1, 2, 0, 255, 254])); // modified binary
  fs.chmodSync(path.join(fx.wt, 'exe.sh'), 0o644); // mode-bit-only change (exec bit off: git filemode only sees owner-exec)
  fs.writeFileSync(path.join(fx.wt, 'sub', 'inside.txt'), 'inside-staged\n'); // staged-only
  git(fx.wt, ['add', 'sub/inside.txt']);
  fs.writeFileSync(path.join(fx.wt, 'split.txt'), 'A\n'); // index B, worktree C
  git(fx.wt, ['add', 'split.txt']);
  git(fx.wt, ['commit', '-q', '-m', 'split-A']);
  fs.writeFileSync(path.join(fx.wt, 'split.txt'), 'B\n');
  git(fx.wt, ['add', 'split.txt']);
  fs.writeFileSync(path.join(fx.wt, 'split.txt'), 'C\n');
  fs.writeFileSync(path.join(fx.wt, 'gone.txt'), 'gone\n'); // deleted in the worktree
  git(fx.wt, ['add', 'gone.txt']);
  git(fx.wt, ['commit', '-q', '-m', 'gone']);
  fs.unlinkSync(path.join(fx.wt, 'gone.txt'));
  fs.writeFileSync(path.join(fx.wt, 'with space.txt'), 'space\n');
  fs.writeFileSync(path.join(fx.wt, 'with\nnewline.txt'), 'newline\n');
  // a genuinely non-UTF-8 path byte (0xFC alone), addressed via a Buffer path
  fs.writeFileSync(Buffer.from(fx.wt + path.sep + 'bad-\xFC.txt', 'latin1'), 'non-utf8\n');
  fs.symlinkSync('root.txt', path.join(fx.wt, 'ulink'));
  fs.mkdirSync(path.join(fx.wt, 'untracked-dir'));
  fs.writeFileSync(path.join(fx.wt, 'untracked-dir', 'inner.txt'), 'inner\n');
  return fx;
}

test('collapse --save-dirty folds a dirty tree; collapse+expand round trips every change byte-identically', () => {
  const fx = makeDirtyFixture();
  const m = loadModule(MODULE);
  const before = snapshot(fx.wt);
  const statusBefore = git(fx.wt, ['status', '--porcelain']).toString();
  const diffBefore = git(fx.wt, ['diff']).toString();
  const diffCachedBefore = git(fx.wt, ['diff', '--cached']).toString();
  const rootShaBefore = sha1(path.join(fx.wt, 'root.txt'));
  const splitBefore = fs.readFileSync(path.join(fx.wt, 'split.txt')).toString();
  // via the CLI so the --save-dirty flag parsing is exercised too
  const cli = spawnSync(process.execPath, [MODULE, 'collapse', fx.wt, '--save-dirty'], { encoding: 'utf8' });
  const r = JSON.parse(cli.stdout.trim().split('\n').pop());
  assert.strictEqual(r.ok, true, `collapse ok: ${cli.stdout}`);
  assert.strictEqual(r.reason, 'collapsed');
  assert.ok(r.dirty_saved && r.dirty_saved.endsWith('ap-collapse-dirty'), `dirty_saved path: ${r.dirty_saved}`);
  const dirtyDir = r.dirty_saved;
  assert.strictEqual(fs.statSync(dirtyDir).mode & 0o777, 0o700, 'dirty dir is 0700');
  for (const f of ['tracked.patch', 'staged.patch', 'untracked.json']) {
    const st = fs.statSync(path.join(dirtyDir, f));
    assert.strictEqual(st.mode & 0o777, 0o600, `${f} is 0600`);
    assert.ok(st.size >= 0, `${f} exists`);
  }
  assert.ok(fs.statSync(path.join(dirtyDir, 'tracked.patch')).size > 0, 'tracked.patch non-empty');
  const saved = JSON.parse(fs.readFileSync(path.join(dirtyDir, 'untracked.json'), 'utf8'));
  assert.strictEqual(saved.schema, 1);
  const savedPaths = saved.files.map((f) => Buffer.from(f.p, 'base64').toString());
  assert.ok(saved.files.some((f) => Buffer.from(f.p, 'base64').includes(0xfc)), 'non-UTF-8 name saved byte-exact');
  assert.ok(savedPaths.includes('with space.txt'), 'space name saved');
  assert.ok(savedPaths.includes('with\nnewline.txt'), 'newline name saved');
  const ulink = saved.files.find((f) => Buffer.from(f.p, 'base64').toString() === 'ulink');
  assert.strictEqual(ulink.link, 'root.txt', 'symlink target saved');
  const marker = JSON.parse(fs.readFileSync(path.join(path.dirname(dirtyDir), 'ap-collapse.json'), 'utf8'));
  assert.strictEqual(marker.state, 'collapsed');
  assert.strictEqual(marker.dirty, true, 'marker flags the dirty fold');
  // git status byte-identical after the fold; nothing lost
  assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusBefore, 'status identical');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'root.txt')).toString(), 'root-edited\n');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'split.txt')).toString(), 'C\n', 'worktree split content kept');
  assert.strictEqual(fs.statSync(path.join(fx.wt, 'exe.sh')).mode & 0o777, 0o644, 'mode bit kept');
  assert.ok(fs.existsSync(path.join(fx.wt, 'with\nnewline.txt')), 'untracked newline file kept');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'link')), 'HEAD-identical tracked file folded');
  // expand: everything back, byte-identical
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'tree byte-identical after the round trip');
  assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusBefore, 'status identical after expand');
  assert.strictEqual(git(fx.wt, ['diff']).toString(), diffBefore, 'git diff identical');
  assert.strictEqual(git(fx.wt, ['diff', '--cached']).toString(), diffCachedBefore, 'git diff --cached identical');
  assert.strictEqual(sha1(path.join(fx.wt, 'root.txt')), rootShaBefore, 'modified file hash identical');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'split.txt')).toString(), splitBefore, 'split content restored');
  assert.ok(fs.existsSync(path.join(fx.wt, 'gone.txt')) === false, 'deleted tracked file stays deleted');
  assert.strictEqual(fs.statSync(path.join(fx.wt, 'exe.sh')).mode & 0o777, 0o644, 'mode bit restored');
  assert.ok(fs.existsSync(dirtyDir), 'ap-collapse-dirty kept after expand');
  // without --save-dirty the old behavior is unchanged: dirty refuses
  assert.strictEqual(m.collapse(fx.wt, {}).reason, 'dirty', 'plain collapse still refuses a dirty tree');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('negative controls for --save-dirty: a corrupted patch is refused with nothing lost, and the dirty-name protection is red when removed', () => {
  const cleanup = (fx) => {
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  };
  // 1) corrupt one byte of the saved tracked.patch at the test seam: the read-back
  //    verification must fail the whole fold with dirty_save_failed and lose nothing.
  const fx = makeDirtyFixture();
  const before = snapshot(fx.wt);
  const statusBefore = git(fx.wt, ['status', '--porcelain']).toString();
  const m = loadModule(MODULE);
  const r = m.collapse(fx.wt, {
    saveDirty: true,
    onStage: (s) => {
      if (s !== 'after_dirty_save') return;
      const dir = path.join(gitDirOf(fx.wt), 'ap-collapse-dirty');
      const p = path.join(dir, 'tracked.patch');
      const buf = fs.readFileSync(p);
      let i = buf.length - 1;
      if (buf[i] === 0x0a) i -= 1;
      buf[i] ^= 0xff;
      fs.writeFileSync(p, buf);
    },
  });
  assert.strictEqual(r.ok, false, `corrupt patch refuses the fold: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'dirty_save_failed', 'reason names the failed save');
  assert.strictEqual(r.deleted, 0, 'no file was deleted');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'tree untouched');
  assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusBefore, 'status untouched');
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'no marker written');
  cleanup(fx);
  // 2) the fold-set protection removed: a modified tracked file gets folded behind a
  //    skip-worktree bit and the collapse must go red (status drifts). The property is
  //    enforced by two layers — the dirty-name set and the unfiltered disk-hash check —
  //    so the mutant removes both.
  const p = writeMutant('worktree-collapse.mut-dirty.js', [[
    'if (dirtyNames && dirtyNames.has(nameBuf.toString(\'hex\'))) continue;', 'if (false) continue;',
  ], [
    'if (row.keep || row.sha !== c.sha) keep.add(c.p);', 'if (false) keep.add(c.p);',
  ]]);
  const code = SCENARIO(`
    fs.writeFileSync(path.join(wt, 'root.txt'), 'edited\\n');
    const r = m.collapse(wt, { saveDirty: true });
    process.stdout.write(JSON.stringify(r));
  `);
  const fxE = makeFixture();
  fs.writeFileSync(path.join(fxE.wt, 'untracked-x.txt'), 'x\n');
  const out = runScenario(p, code, fxE.wt);
  const mr = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.strictEqual(mr.ok, false, 'mutant: the staged-change fold goes red');
  assert.strictEqual(mr.reason, 'verify_failed', 'mutant: status drift is caught');
  const real = loadModule(MODULE);
  const fx2 = makeFixture();
  fs.writeFileSync(path.join(fx2.wt, 'root.txt'), 'edited\n');
  fs.writeFileSync(path.join(fx2.wt, 'untracked-x.txt'), 'x\n');
  const rr = real.collapse(fx2.wt, { saveDirty: true });
  assert.strictEqual(rr.ok, true, 'real module folds the same tree');
  cleanup(fxE); cleanup(fx2);
});

// ---- fold-safety round: interrupted dirty folds, ITA ghosts, conversion-safe folds ----

test('kill during a --save-dirty collapse: expand never resurrects the deleted tracked file', () => {
  const m = loadModule(MODULE);
  for (const stage of ['after_marker', 'after_bits', 'mid_delete', 'before_verify']) {
    const fx = makeDirtyFixture();
    const before = snapshot(fx.wt);
    const statusBefore = git(fx.wt, ['status', '--porcelain']).toString();
    const k = killAtStage(stage, fx.wt, MODULE, 'collapse', { saveDirty: true });
    assert.strictEqual(k.signal, 'SIGKILL', `${stage}: child killed itself`);
    assert.strictEqual(m.inspect(fx.wt).state, 'collapsing', `${stage}: marker is collapsing`);
    const marker = JSON.parse(fs.readFileSync(path.join(gitDirOf(fx.wt), 'ap-collapse.json'), 'utf8'));
    assert.strictEqual(marker.dirty, true, `${stage}: the collapsing marker carries dirty:true`);
    const e = m.expand(fx.wt, {});
    assert.strictEqual(e.ok, true, `${stage}: expand recovers: ${JSON.stringify(e)}`);
    assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusBefore,
      `${stage}: git status byte-identical after the recovery`);
    assert.ok(!fs.existsSync(path.join(fx.wt, 'gone.txt')), `${stage}: the deleted file stays deleted`);
    assert.deepStrictEqual(snapshot(fx.wt), before, `${stage}: tree byte-identical`);
    assert.strictEqual(m.inspect(fx.wt).state, 'none', `${stage}: no marker left`);
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
});

// A mid-collapse edit of a clean tracked file: the worker rewrites 中文 檔案.txt while
// the fold is running, then the child kills itself before the fold finishes. The edit
// must survive the recovery expand, and the deliberately deleted gone.txt must not come
// back — the status is byte-identical across the whole recovery.
test('a file modified mid-collapse keeps the edit through the recovery expand', () => {
  const m = loadModule(MODULE);
  const fx = makeDirtyFixture();
  const script = [
    `const m = require(${JSON.stringify(MODULE)});`,
    `const wt = process.argv[1];`,
    `m.collapse(wt, { saveDirty: true, onStage: (s) => {`,
    `  if (s === 'mid_delete') require('fs').writeFileSync(require('path').join(wt, '中文 檔案.txt'), 'mid-edit\\n');`,
    `  if (s === 'before_verify') process.kill(process.pid, 'SIGKILL');`,
    `} });`,
  ].join('\n');
  const k = spawnSync(process.execPath, ['-e', script, fx.wt], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(k.signal, 'SIGKILL', 'child killed itself before the fold finished');
  assert.strictEqual(m.inspect(fx.wt).state, 'collapsing', 'marker is collapsing');
  const statusAtStop = git(fx.wt, ['status', '--porcelain']).toString();
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand recovers: ${JSON.stringify(e)}`);
  assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusAtStop,
    'git status byte-identical across the recovery');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, '中文 檔案.txt'), 'utf8'), 'mid-edit\n',
    'the mid-collapse edit survives');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'gone.txt')), 'the deleted file stays deleted');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('re-collapse after a mid-delete kill keeps the dirty state byte-identical', () => {
  const m = loadModule(MODULE);
  const fx = makeDirtyFixture();
  const before = snapshot(fx.wt);
  const k = killAtStage('mid_delete', fx.wt, MODULE, 'collapse', { saveDirty: true });
  assert.strictEqual(k.signal, 'SIGKILL', 'fixture: child killed itself mid-delete');
  const statusMid = git(fx.wt, ['status', '--porcelain']).toString();
  const r = m.collapse(fx.wt, { saveDirty: true });
  assert.strictEqual(r.ok, true, `re-collapse completes: ${JSON.stringify(r)}`);
  assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusMid,
    'status identical across the re-collapse');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.strictEqual(git(fx.wt, ['status', '--porcelain']).toString(), statusMid,
    'status identical after the round trip');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'tree byte-identical after the round trip');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'gone.txt')), 'the deleted file stays deleted');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('an intent-to-add file deleted from disk stays deleted through the fold', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, 'ita.txt'), 'ita\n');
  git(fx.wt, ['add', '-N', 'ita.txt']);
  fs.unlinkSync(path.join(fx.wt, 'ita.txt'));
  const before = snapshot(fx.wt);
  const statusBefore = cleanVerdict(fx.wt);
  assert.ok(statusBefore.includes(' D ita.txt'), 'fixture: the ITA entry reads as deleted');
  const r = m.collapse(fx.wt, { saveDirty: true });
  assert.strictEqual(r.ok, true, `collapse ok: ${JSON.stringify(r)}`);
  assert.ok(!fs.existsSync(path.join(fx.wt, 'ita.txt')), 'nothing resurrected by the fold');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.ok(!fs.existsSync(path.join(fx.wt, 'ita.txt')), 'expand does not materialize an empty file');
  assert.strictEqual(cleanVerdict(fx.wt), statusBefore, 'status byte-identical');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'tree byte-identical');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

// A repo whose attributes make git call the tree clean while checkout-index would write
// different bytes than the ones on disk. `git add conv.txt` settles the stat cache so the
// status really reads clean (a plain refresh does not re-run the conversions).
function makeConversionFixture(kind) {
  const fx = makeFixture();
  if (kind === 'filter') {
    git(fx.wt, ['config', 'filter.stripclean.clean', 'grep -v DROP']);
    git(fx.wt, ['config', 'filter.stripclean.smudge', 'cat']);
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '*.txt filter=stripclean\n');
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'one\ntwo\n');
    git(fx.wt, ['add', '-A']);
    git(fx.wt, ['commit', '-q', '-m', 'attr']);
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'one\nDROP me\ntwo\n');
  } else if (kind === 'eol') {
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '*.txt eol=crlf\n');
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n');
    git(fx.wt, ['add', '-A']);
    git(fx.wt, ['commit', '-q', '-m', 'attr']);
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n'); // LF on disk
  } else if (kind === 'text') {
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '* text=auto\n');
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n');
    git(fx.wt, ['add', '-A']);
    git(fx.wt, ['commit', '-q', '-m', 'attr']);
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\r\nl2\r\n'); // CRLF on disk
  }
  git(fx.wt, ['add', 'conv.txt']);
  assert.strictEqual(cleanVerdict(fx.wt), '', `fixture (${kind}): git reads the tree clean`);
  return fx;
}

test('conversion-clean files survive the fold byte-identically (filter, eol, text=auto)', () => {
  const m = loadModule(MODULE);
  for (const kind of ['filter', 'eol', 'text']) {
    const fx = makeConversionFixture(kind);
    const before = snapshot(fx.wt);
    const r = m.collapse(fx.wt, {});
    if (kind === 'text') {
      // text=auto is an allowed value: the CRLF file's id differs, so that file stays
      // and the rest of the tree still folds.
      assert.strictEqual(r.ok, true, `${kind}: collapse ok: ${JSON.stringify(r)}`);
      assert.ok(fs.existsSync(path.join(fx.wt, 'conv.txt')), `${kind}: the converted file stays on disk`);
      const tag = git(fx.wt, ['ls-files', '-v', 'conv.txt']).toString();
      assert.ok(tag.startsWith('H'), `${kind}: the converted file carries no skip-worktree bit`);
    } else {
      assert.strictEqual(r.ok, false, `${kind}: whole tree refused: ${JSON.stringify(r)}`);
      assert.strictEqual(r.reason, 'attr_unsafe', `${kind}: ${r.why}`);
      assert.strictEqual(r.deleted, 0, `${kind}: nothing deleted`);
      assert.ok(fs.existsSync(path.join(fx.wt, 'conv.txt')), `${kind}: conv.txt untouched`);
    }
    const e = m.expand(fx.wt, {});
    assert.strictEqual(e.ok, true, `${kind}: expand ok: ${JSON.stringify(e)}`);
    assert.deepStrictEqual(snapshot(fx.wt), before, `${kind}: byte-identical round trip`);
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  }
});

test('the conversion check also holds on the --save-dirty path', () => {
  const m = loadModule(MODULE);
  const fx = makeConversionFixture('eol');
  fs.writeFileSync(path.join(fx.wt, 'untracked-x.txt'), 'x\n'); // dirt: forces --save-dirty
  const before = snapshot(fx.wt);
  const statusBefore = cleanVerdict(fx.wt);
  const r = m.collapse(fx.wt, { saveDirty: true });
  assert.strictEqual(r.ok, false, `whole tree refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'attr_unsafe', r.why);
  assert.strictEqual(r.deleted, 0, 'nothing deleted');
  assert.ok(fs.existsSync(path.join(fx.wt, 'conv.txt')), 'the LF file stays on disk');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  assert.strictEqual(cleanVerdict(fx.wt), statusBefore, 'status byte-identical');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('folding more than 10000 paths reports the verification time as hash_ms', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  for (let i = 0; i < 10001; i++) {
    fs.writeFileSync(path.join(fx.wt, `f${String(i).padStart(5, '0')}.txt`), `${i}\n`);
  }
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'many']);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, `collapse ok: ${JSON.stringify(r)}`);
  assert.strictEqual(typeof r.hash_ms, 'number', `hash_ms reported: ${JSON.stringify(r)}`);
  assert.ok(r.hash_ms >= 0, `hash_ms non-negative: ${r.hash_ms}`);
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('names a newline feed cannot carry are folded from the raw bytes; a non-UTF-8 name stays', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(Buffer.from(fx.wt + path.sep + 'bad-\xFC.txt', 'latin1'), 'non-utf8\n');
  fs.writeFileSync(path.join(fx.wt, 'with\nnewline.txt'), 'newline\n');
  fs.writeFileSync(path.join(fx.wt, 'plain2.txt'), 'plain\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'names']);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `whole tree refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'non_utf8_name', r.why);
  assert.strictEqual(r.deleted, 0, 'a non-UTF-8 name refuses the whole tree');
  assert.ok(fs.existsSync(Buffer.from(fx.wt + path.sep + 'bad-\xFC.txt', 'latin1')),
    'the non-UTF-8 file stays on disk');
  assert.ok(fs.existsSync(path.join(fx.wt, 'with\nnewline.txt')),
    'the newline name is not folded either');
  assert.ok(fs.existsSync(path.join(fx.wt, 'plain2.txt')), 'plain-named files stay too');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
});

test('fold-safety negative controls: each new check is red on a broken copy, green on the real one', () => {
  const mk = () => makeDirtyFixture();
  const cleanup = (fx) => {
    fs.rmSync(fx.repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  };
 // f1: the collapsing marker loses dirty:true -> the recovery expand resurrects the
  //    deliberately deleted tracked file (red).
  {
    const p = writeMutant('worktree-collapse.mut-marker.js', [[
      "{ state: 'collapsing', head, at: new Date().toISOString(), ...(isSparse ? { sparse: true } : {}), ...((dirtyInfo || keepDisk.race) ? { dirty: true } : {}) }",
      "{ state: 'collapsing', head, at: new Date().toISOString() }"]]);
    const killScript = "const m=require(process.argv[1]);const wt=process.argv[2];" +
      'm.collapse(wt,{saveDirty:true,onStage:(s)=>{if(s==="after_marker")process.kill(process.pid,"SIGKILL")}});';
    const code = SCENARIO(`
      const cp = require('child_process');
      cp.spawnSync(process.execPath, ['-e', ${JSON.stringify(killScript)}, process.argv[1], wt], { encoding: 'utf8' });
      const e = m.expand(wt, {});
      process.stdout.write(JSON.stringify({ e, gone: fs.existsSync(require('path').join(wt, 'gone.txt')) }));
    `);
    const fx = mk();
    const out = runScenario(p, code, fx.wt);
    assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).gone, true,
      'f1 mutant resurrects the deleted file (red)');
    cleanup(fx);
    const fx2 = mk();
    const out2 = runScenario(MODULE, code, fx2.wt);
    assert.strictEqual(JSON.parse(out2.stdout.trim().split('\n').pop()).gone, false,
      'real module: the deleted file stays deleted');
    cleanup(fx2);
  }
 // f2: the "missing from disk never enters the fold list" property removed layer by
  //    layer (the gone-from-git list, the on-disk check, the unhashable keep) -> the
  //    intent-to-add ghost enters the fold list, the fold freezes it behind a bit and
  //    the status drift is caught (red).
  {
    const p = writeMutant('worktree-collapse.mut-ita.js', [[
      'if (goneSet.has(nameBuf.toString(\'hex\'))) continue;', 'if (false) continue;'], [
      'continue; // not on disk: nothing to fold, no bit', 'kind = \'file\';'], [
      'if (row.keep || row.sha !== c.sha) keep.add(c.p);',
      'if (row.sha !== undefined && row.sha !== c.sha) keep.add(c.p);'], [
      'try { now = fs.lstatSync(row.abs, { bigint: true }); } catch (e) {\n      keep.add(row.c.p);\n      race = true;\n      continue;\n    }',
      'try { now = fs.lstatSync(row.abs, { bigint: true }); } catch (e) {\n      continue;\n    }']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      fs.writeFileSync(path.join(wt, 'ita.txt'), 'ita\\n');
      cp.execFileSync('git', ['-C', wt, 'add', '-N', 'ita.txt']);
      fs.unlinkSync(path.join(wt, 'ita.txt'));
      const r = m.collapse(wt, { saveDirty: true });
      process.stdout.write(JSON.stringify({ r, ita: fs.existsSync(path.join(wt, 'ita.txt')) }));
    `);
    const fx = makeFixture();
    const out = runScenario(p, code, fx.wt);
    const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.strictEqual(parsed.r.ok, false, 'f2 mutant: the fold is refused (red)');
    assert.strictEqual(parsed.r.reason, 'verify_failed', 'f2 mutant: the status drift is caught');
    const fx2 = makeFixture();
    const out2 = runScenario(MODULE, code, fx2.wt);
    const okParsed = JSON.parse(out2.stdout.trim().split('\n').pop());
    assert.strictEqual(okParsed.r.ok, true, 'real module: the fold succeeds');
    assert.strictEqual(okParsed.ita, false, 'real module: no empty ITA file comes back');
    cleanup(fx); cleanup(fx2);
  }
 // f3: the checkout-form comparison removed -> an eol=crlf tree folds the LF disk file
  //    and expand rewrites CRLF over it (red).
  {
    const p = writeMutant('worktree-collapse.mut-conv.js', [[
      "if (rec.eol !== 'unspecified' && rec.eol !== 'lf') {",
      'if (false && rec.eol !== \'unspecified\' && rec.eol !== \'lf\') {']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      fs.writeFileSync(path.join(wt, '.gitattributes'), '*.txt eol=crlf\\n');
      fs.writeFileSync(path.join(wt, 'conv.txt'), 'l1\\nl2\\n');
      cp.execFileSync('git', ['-C', wt, 'add', '-A']);
      cp.execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'attr']);
      fs.writeFileSync(path.join(wt, 'conv.txt'), 'l1\\nl2\\n');
      cp.execFileSync('git', ['-C', wt, 'add', 'conv.txt']);
      const r = m.collapse(wt, {});
      const e = m.expand(wt, {});
      process.stdout.write(JSON.stringify({ r, e, bytes: fs.readFileSync(path.join(wt, 'conv.txt')).toString('hex') }));
    `);
    const fx = makeFixture();
    const out = runScenario(p, code, fx.wt);
    const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.strictEqual(parsed.r.ok, true, 'f3 fixture: the mutant folds the tree');
    assert.ok(parsed.bytes.includes('0d0a'), 'f3 mutant: the LF file comes back CRLF (red)');
    const fx2 = makeFixture();
    const out2 = runScenario(MODULE, code, fx2.wt);
    const okParsed = JSON.parse(out2.stdout.trim().split('\n').pop());
    assert.strictEqual(okParsed.r.ok, false, 'real module: eol=crlf refuses the whole tree');
    assert.strictEqual(okParsed.r.reason, 'attr_unsafe', okParsed.r.why);
    assert.strictEqual(okParsed.bytes, Buffer.from('l1\nl2\n').toString('hex'),
      'real module: the LF file comes back byte-identical');
    cleanup(fx); cleanup(fx2);
  }
 // f4: the non-UTF-8 name property removed layer by layer (the UTF-8 gate, the on-disk
  //    check, the unhashable keep) -> the mangled name reaches the update-index feed and
  //    the whole bit set fails (set_bits_failed) (red).
  {
    const p = writeMutant('worktree-collapse.mut-utf8.js', [[
      "return { ok: false, reason: 'non_utf8_name', why: 'a candidate path is not valid UTF-8', deleted: 0, ms: Date.now() - t0 };",
      'continue;']]);
    const code = SCENARIO(`
      const fs = require('fs'); const path = require('path'); const cp = require('child_process');
      fs.writeFileSync(Buffer.from(wt + require('path').sep + 'bad-\\xFC.txt', 'latin1'), 'non-utf8\\n');
      cp.execFileSync('git', ['-C', wt, 'add', '-A']);
      cp.execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'names']);
      const r = m.collapse(wt, {});
      process.stdout.write(JSON.stringify(r));
    `);
    const fx = makeFixture();
    const out = runScenario(p, code, fx.wt);
    const bad = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.strictEqual(bad.ok, true, 'f4 mutant folds the other files (red)');
    assert.ok(bad.deleted > 0, 'f4 mutant deleted files');
    const fx2 = makeFixture();
    const out2 = runScenario(MODULE, code, fx2.wt);
    const good = JSON.parse(out2.stdout.trim().split('\n').pop());
    assert.strictEqual(good.reason, 'non_utf8_name', good.why);
    assert.strictEqual(good.deleted, 0, 'real module: a non-UTF-8 name refuses the whole tree');
    cleanup(fx); cleanup(fx2);
  }
});

function roundTrip(fx, m) {
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, `collapse: ${JSON.stringify(r)}`);
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'collapse+expand is byte-identical');
  return r;
}

function cleanupFx(fx) {
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
}

// What expand would write, without trusting `:<path>` parsing (0:foo, quotes, dashes).
function checkoutBytes(wt, rel) {
  const dir = tmp('wtcollapse-co-');
  const r = spawnSync('git', ['-C', wt, 'checkout-index', '--prefix', dir + path.sep, '-f', '-z', '--stdin'], {
    input: Buffer.from(rel + '\0'),
  });
  assert.strictEqual(r.status, 0, `checkout-index ${rel}: ${r.stderr}`);
  return fs.readFileSync(Buffer.concat([Buffer.from(dir + path.sep), Buffer.from(rel)]));
}

function installStamp(fx) {
  const clean = path.join(fx.repo, 'stamp-clean.sh');
  const smudge = path.join(fx.repo, 'stamp-smudge.sh');
  fs.writeFileSync(clean, '#!/bin/sh\ngrep -v "^STAMP:" || true\n');
  fs.writeFileSync(smudge, '#!/bin/sh\necho "STAMP:$(date +%s%N)"\ncat\n');
  fs.chmodSync(clean, 0o755);
  fs.chmodSync(smudge, 0o755);
  git(fx.wt, ['config', 'filter.stamp.clean', clean]);
  git(fx.wt, ['config', 'filter.stamp.smudge', smudge]);
}

// The pre-change decision: cat-file --filters on `:` + path, fold when that hash equals
// the unfiltered disk hash. Red on every case below — the bytes checkout writes differ
// from the file that comparison would have deleted.
function legacyPathFiltersWouldFold(wt, rel, disk) {
  const r = spawnSync('git', ['-C', wt, 'cat-file', '--filters', ':' + rel], { encoding: 'buffer' });
  if (r.status !== 0) return false;
  const h = crypto.createHash('sha1').update(`blob ${r.stdout.length}\0`).update(r.stdout).digest('hex');
  const diskH = crypto.createHash('sha1').update(`blob ${disk.length}\0`).update(disk).digest('hex');
  return h === diskH;
}

test('a clean/smudge filter that stamps the current time stays on disk', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  installStamp(fx);
  fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '*.txt filter=stamp\n');
  fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'hello\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'stamp']);
  const disk = fs.readFileSync(path.join(fx.wt, 'conv.txt'));
  const rewritten = checkoutBytes(fx.wt, 'conv.txt');
  assert.ok(!rewritten.equals(disk), 'smudge inserts a timestamp (folding would change bytes)');
  // Index bytes equal the disk (clean already stripped the stamp) so a hash-only fold,
  // which is what a filters simulation cannot safely approve, deletes the file.
  const p = writeMutant('worktree-collapse.mut-stamp.js', [[
    "if (rec.filter !== 'unspecified') {", "if (false && rec.filter !== 'unspecified') {"]]);
  const code = SCENARIO(`
    const fs = require('fs'); const path = require('path'); const cp = require('child_process');
    const crypto = require('crypto');
    const clean = path.join(path.dirname(wt), 'stamp-clean.sh');
    const smudge = path.join(path.dirname(wt), 'stamp-smudge.sh');
    fs.writeFileSync(clean, '#!/bin/sh\\ngrep -v "^STAMP:" || true\\n');
    fs.writeFileSync(smudge, '#!/bin/sh\\necho "STAMP:$(date +%s%N)"\\ncat\\n');
    fs.chmodSync(clean, 0o755); fs.chmodSync(smudge, 0o755);
    cp.execFileSync('git', ['-C', wt, 'config', 'filter.stamp.clean', clean]);
    cp.execFileSync('git', ['-C', wt, 'config', 'filter.stamp.smudge', smudge]);
    fs.writeFileSync(path.join(wt, '.gitattributes'), '*.txt filter=stamp\\n');
    fs.writeFileSync(path.join(wt, 'conv.txt'), 'hello\\n');
    cp.execFileSync('git', ['-C', wt, 'add', '-A']);
    cp.execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'stamp']);
    const before = fs.readFileSync(path.join(wt, 'conv.txt'));
    const r = m.collapse(wt, {});
    const e = m.expand(wt, {});
    const after = fs.readFileSync(path.join(wt, 'conv.txt'));
    process.stdout.write(JSON.stringify({ r, e, same: before.equals(after) }));
  `);
  const fxM = makeFixture();
  const out = runScenario(p, code, fxM.wt);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.strictEqual(parsed.r.ok, true, 'stamp mutant folds');
  assert.strictEqual(parsed.same, false, 'old hash-only fold rewrites the stamped file (red)');
  cleanupFx(fxM);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `whole tree refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'attr_unsafe', r.why);
  assert.strictEqual(r.deleted, 0, 'nothing deleted');
  assert.ok(fs.existsSync(path.join(fx.wt, 'conv.txt')), 'the stamped path stays on disk');
  assert.ok(fs.readFileSync(path.join(fx.wt, 'conv.txt')).equals(disk), 'bytes untouched by the fold');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  cleanupFx(fx);
});

test('quoted and plain a.txt round-trip; the quote name is not read as the plain one', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  installStamp(fx);
  const quoted = '"a.txt"';
  fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '"\\"a.txt\\"" filter=stamp\n');
  fs.writeFileSync(path.join(fx.wt, 'a.txt'), 'AAA\n');
  fs.writeFileSync(path.join(fx.wt, quoted), 'QQQ\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'quotes']);
  const disk = fs.readFileSync(path.join(fx.wt, quoted));
  const blob = spawnSync('git', ['-C', fx.wt, 'cat-file', 'blob', 'HEAD:' + quoted]);
  assert.strictEqual(blob.status, 0);
  assert.ok(blob.stdout.equals(disk), 'the index blob is the clean bytes');
  assert.ok(!checkoutBytes(fx.wt, quoted).equals(disk),
    'a hash-only fold would delete bytes smudge rewrites (red)');
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `whole tree refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'attr_unsafe', r.why);
  assert.strictEqual(r.deleted, 0, 'a filter anywhere refuses the whole tree');
  assert.ok(fs.existsSync(path.join(fx.wt, 'a.txt')), 'plain a.txt stays');
  assert.ok(fs.existsSync(path.join(fx.wt, quoted)), 'quoted name stayed');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  cleanupFx(fx);
});

test('core.autocrlf=yes, core.eol=crlf, and the legacy crlf attribute stay uncollapsed', () => {
  const m = loadModule(MODULE);
  const run = (label, setup, after) => {
    const fx = makeFixture();
    setup(fx);
    git(fx.wt, ['add', '-A']);
    git(fx.wt, ['commit', '-q', '-m', label]);
    if (after) after(fx);
    const disk = fs.readFileSync(path.join(fx.wt, 'conv.txt'));
    if (label !== 'crlfattr') {
      const out = checkoutBytes(fx.wt, 'conv.txt');
      assert.ok(!out.equals(disk), `${label}: checkout rewrites the file`);
    }
    if (label === 'crlfattr') {
      const attr = spawnSync('git', ['-C', fx.wt, 'check-attr', '-z', '--stdin', 'crlf', 'eol', 'text'], {
        input: 'conv.txt\0',
      });
      const text = attr.stdout.toString('utf8');
      assert.ok(text.includes('crlf') && text.includes('set'), `crlf attribute is set: ${text}`);
      assert.ok(legacyPathFiltersWouldFold(fx.wt, 'conv.txt', disk),
        'old code ignored the crlf attribute and folded on the index sha (red)');
    } else if (label === 'autocrlf') {
      const cfg = git(fx.wt, ['config', '--get', 'core.autocrlf']).toString().trim();
      assert.strictEqual(cfg, 'yes');
      assert.strictEqual(cfg === 'true' || cfg === 'input', false,
        'old code only treated true/input as autocrlf (red)');
    } else {
      assert.ok(!legacyPathFiltersWouldFold(fx.wt, 'conv.txt', disk),
        'a filters simulation disagrees with the LF disk; folding anyway would be wrong');
    }
    const before = snapshot(fx.wt);
    const r = m.collapse(fx.wt, {});
    if (label === 'crlfattr') {
      // git 2.53 does not rewrite a legacy `crlf` attribute, and the whole-tree
      // gate does not query that key. The file folds; expand is byte-identical.
      assert.strictEqual(r.ok, true, `${label}: ${JSON.stringify(r)}`);
      assert.ok(r.deleted > 0, `${label}: files fold`);
    } else {
      assert.strictEqual(r.ok, false, `${label}: whole tree refused: ${JSON.stringify(r)}`);
      assert.strictEqual(r.deleted, 0, `${label}: nothing deleted`);
      assert.strictEqual(r.reason, label === 'autocrlf' ? 'core_autocrlf' : 'core_eol', r.why);
      assert.ok(fs.existsSync(path.join(fx.wt, 'conv.txt')), `${label}: conv.txt stays`);
      assert.ok(fs.readFileSync(path.join(fx.wt, 'conv.txt')).equals(disk), `${label}: bytes kept`);
      assert.ok(fs.existsSync(path.join(fx.wt, 'safe.bin')), `${label}: text=unset does not fold either`);
    }
    const e = m.expand(fx.wt, {});
    assert.strictEqual(e.ok, true, `${label} expand: ${JSON.stringify(e)}`);
    assert.deepStrictEqual(snapshot(fx.wt), before, `${label}: byte-identical`);
    cleanupFx(fx);
  };
  run('autocrlf', (fx) => {
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n');
    fs.writeFileSync(path.join(fx.wt, 'safe.bin'), 'bin\n');
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), 'safe.bin -text\n');
  }, (fx) => {
    git(fx.wt, ['config', 'core.autocrlf', 'yes']);
  });
  run('eolcfg', (fx) => {
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '* text=auto\nsafe.bin -text\n');
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n');
    fs.writeFileSync(path.join(fx.wt, 'safe.bin'), 'bin\n');
  }, (fx) => {
    git(fx.wt, ['config', 'core.eol', 'crlf']);
  });
  run('crlfattr', (fx) => {
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '*.txt crlf\nsafe.bin -text\n');
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n');
    fs.writeFileSync(path.join(fx.wt, 'safe.bin'), 'bin\n');
  });
  const p = writeMutant('worktree-collapse.mut-autocrlf.js', [[
    "if (!ac.unset && ac.value.toLowerCase() !== 'false' && ac.value.toLowerCase() !== 'input') {",
    "if (false && !ac.unset && ac.value.toLowerCase() !== 'false' && ac.value.toLowerCase() !== 'input') {"]]);
  const code = SCENARIO(`
    const fs = require('fs'); const path = require('path'); const cp = require('child_process');
    fs.writeFileSync(path.join(wt, 'conv.txt'), 'l1\\nl2\\n');
    fs.writeFileSync(path.join(wt, '.gitattributes'), '');
    cp.execFileSync('git', ['-C', wt, 'add', '-A']);
    cp.execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'ac']);
    cp.execFileSync('git', ['-C', wt, 'config', 'core.autocrlf', 'yes']);
    const before = fs.readFileSync(path.join(wt, 'conv.txt'));
    m.collapse(wt, {});
    m.expand(wt, {});
    process.stdout.write(JSON.stringify({ same: before.equals(fs.readFileSync(path.join(wt, 'conv.txt'))) }));
  `);
  const fxM = makeFixture();
  const out = runScenario(p, code, fxM.wt);
  assert.strictEqual(JSON.parse(out.stdout.trim().split('\n').pop()).same, false,
    'ignoring autocrlf=yes rewrites LF into CRLF (red)');
  cleanupFx(fxM);
});

test('foo and 0:foo: the colon form is stage 0 of foo, and 0:foo with eol=crlf stays', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, 'foo'), 'FOO\n');
  fs.writeFileSync(path.join(fx.wt, '0:foo'), 'FOO\n');
  fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '0:foo eol=crlf\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'colon']);
  const mis = spawnSync('git', ['-C', fx.wt, 'cat-file', '--filters', ':0:foo']);
  assert.strictEqual(mis.status, 0);
  assert.ok(mis.stdout.equals(Buffer.from('FOO\n')), 'old cat-file :0:foo returns foo, not 0:foo');
  const disk = fs.readFileSync(path.join(fx.wt, '0:foo'));
  assert.ok(legacyPathFiltersWouldFold(fx.wt, '0:foo', disk),
    'old compare folds 0:foo because it hashed foo (red)');
  assert.ok(!checkoutBytes(fx.wt, '0:foo').equals(disk), 'real checkout of 0:foo is CRLF');
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `whole tree refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'attr_unsafe', r.why);
  assert.ok(fs.readFileSync(path.join(fx.wt, '0:foo')).equals(disk), '0:foo stayed LF');
  assert.ok(fs.existsSync(path.join(fx.wt, 'foo')), 'foo stays too');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  cleanupFx(fx);
});

test('two symlinks: a vanished first link must not make the second compare equal', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.symlinkSync('target-a', path.join(fx.wt, 'link-a'));
  fs.symlinkSync('target-b', path.join(fx.wt, 'link-b'));
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'links']);
  const before = snapshot(fx.wt);
  // Old batch cursor: a failed readlink does not consume that blob, so the next link is
  // compared with the previous target. Retarget link-b at target-a and the compare hits.
  const shas = git(fx.wt, ['ls-files', '-s', '-z']);
  const blobs = [];
  for (const entry of shas.toString('utf8').split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const name = entry.slice(tab + 1);
    if (name === 'link-a' || name === 'link-b') blobs.push(entry.slice(0, tab).split(' ')[1]);
  }
  assert.strictEqual(blobs.length, 2);
  const batch = spawnSync('git', ['-C', fx.wt, 'cat-file', '--batch'], {
    input: blobs[0] + '\n' + blobs[1] + '\n',
  });
  let cur = 0;
  const contents = [];
  for (let n = 0; n < 2; n++) {
    const nl = batch.stdout.indexOf(0x0a, cur);
    const size = Number(batch.stdout.subarray(cur, nl).toString('latin1').split(' ').pop());
    cur = nl + 1;
    contents.push(batch.stdout.subarray(cur, cur + size));
    cur += size + 1;
  }
  assert.ok(contents[0].equals(Buffer.from('target-a')));
  const p = writeMutant('worktree-collapse.mut-relink.js', [[
    'const drifted = (!sameStat(row.ident, statId(now)))\n      || (row.target && !row.target.equals(nowTarget));',
    'const drifted = false;'], [
    'st.mtimeMs > tCheck || st.ctimeMs > tCheck',
    'false']]);
  const codeHook = SCENARIO(`
    const fs = require('fs'); const path = require('path');
    const r = m.collapse(wt, { onStage: (s) => {
      if (s !== 'before_recheck') return;
      fs.unlinkSync(path.join(wt, 'link-a'));
      fs.unlinkSync(path.join(wt, 'link-b'));
      fs.symlinkSync('other-target', path.join(wt, 'link-b'));
    } });
    const e = m.expand(wt, {});
    let linkA = true;
    try { fs.lstatSync(path.join(wt, 'link-a')); } catch (err) { linkA = false; }
    const linkB = fs.readlinkSync(path.join(wt, 'link-b'));
    process.stdout.write(JSON.stringify({ r: { ok: r.ok, reason: r.reason, deleted: r.deleted }, eOk: e.ok, linkA, linkB }));
  `);
  const fxM = makeFixture();
  fs.symlinkSync('target-a', path.join(fxM.wt, 'link-a'));
  fs.symlinkSync('target-b', path.join(fxM.wt, 'link-b'));
  git(fxM.wt, ['add', '-A']);
  git(fxM.wt, ['commit', '-q', '-m', 'links']);
  const out = runScenario(p, codeHook, fxM.wt);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.strictEqual(parsed.linkB, 'target-b', 'without the recheck, expand restores the old link-b (red)');
  cleanupFx(fxM);
  const r = m.collapse(fx.wt, { onStage: (s) => {
    if (s !== 'before_recheck') return;
    fs.unlinkSync(path.join(fx.wt, 'link-a'));
    fs.unlinkSync(path.join(fx.wt, 'link-b'));
    fs.symlinkSync('other-target', path.join(fx.wt, 'link-b'));
  } });
  assert.strictEqual(fs.existsSync(path.join(fx.wt, 'link-a')), false, 'deleted link-a stays gone');
  assert.strictEqual(fs.readlinkSync(path.join(fx.wt, 'link-b')), 'other-target');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.strictEqual(fs.existsSync(path.join(fx.wt, 'link-a')), false, 'expand does not resurrect link-a');
  assert.strictEqual(fs.readlinkSync(path.join(fx.wt, 'link-b')), 'other-target',
    'expand keeps the retargeted link');
  const after = snapshot(fx.wt);
  delete before[Buffer.from('link-a').toString('base64')];
  before[Buffer.from('link-b').toString('base64')] = {
    mode: fs.lstatSync(path.join(fx.wt, 'link-b')).mode,
    link: fs.readlinkSync(path.join(fx.wt, 'link-b')),
  };
  assert.deepStrictEqual(after, before, 'the rest of the tree matches, links keep the new state');
  cleanupFx(fx);
});

test('newline, leading-dash, and non-UTF-8 names round-trip byte for byte', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, 'with\nnewline.txt'), 'newline\n');
  fs.writeFileSync(path.join(fx.wt, '-dash.txt'), 'dash\n');
  fs.writeFileSync(Buffer.from(fx.wt + path.sep + 'bad-\xFC.txt', 'latin1'), 'non-utf8\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'odd']);
  const feed = Buffer.from('with\nnewline.txt\n-dash.txt\n', 'utf8');
  const old = spawnSync('git', ['-C', fx.wt, 'hash-object', '--no-filters', '--stdin-paths'], { input: feed });
  assert.notStrictEqual(old.status, 0, 'old newline-separated hash-object cannot carry these names (red)');
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `whole tree refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'non_utf8_name', r.why);
  assert.ok(fs.existsSync(Buffer.from(fx.wt + path.sep + 'bad-\xFC.txt', 'latin1')),
    'non-UTF-8 stays');
  assert.ok(fs.existsSync(path.join(fx.wt, '-dash.txt')), 'a leading dash stays when the tree is refused');
  assert.ok(fs.existsSync(path.join(fx.wt, 'with\nnewline.txt')), 'a newline in the name stays too');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)}`);
  assert.deepStrictEqual(snapshot(fx.wt), before, 'byte-identical round trip');
  cleanupFx(fx);
});

test('a normal * text=auto repo still folds files', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '* text=auto\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'auto']);
  const r = roundTrip(fx, m);
  assert.ok(r.deleted > 0, `text=auto still releases files: ${r.deleted}`);
  const p = writeMutant('worktree-collapse.mut-textauto.js', [[
    "const TEXT_OK = new Set(['set', 'unset', 'auto', 'unspecified']);",
    "const TEXT_OK = new Set(['set', 'unset', 'unspecified']);"]]);
  const code = SCENARIO(`
    const fs = require('fs'); const path = require('path'); const cp = require('child_process');
    fs.writeFileSync(path.join(wt, '.gitattributes'), '* text=auto\\n');
    cp.execFileSync('git', ['-C', wt, 'add', '-A']);
    cp.execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'auto']);
    const r = m.collapse(wt, {});
    process.stdout.write(JSON.stringify(r));
  `);
  const fxM = makeFixture();
  const out = runScenario(p, code, fxM.wt);
  const kept = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.strictEqual(kept.ok, false, 'dropping auto from the allow list refuses the tree');
  assert.strictEqual(kept.reason, 'attr_unsafe', kept.why);
  assert.ok(fs.existsSync(path.join(fxM.wt, 'root.txt')),
    'treating text=auto as unsafe releases none of them (red)');
  cleanupFx(fx); cleanupFx(fxM);
});

test('git subprocess count does not grow from 20 files to 2000', () => {
  const m = loadModule(MODULE);
  const which = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  function countCollapse(n) {
    const fx = makeFixture();
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(fx.wt, `n${i}.txt`), `${i}\n`);
    git(fx.wt, ['add', '-A']);
    git(fx.wt, ['commit', '-q', '-m', 'n']);
    const bin = tmp('wtcollapse-git-');
    const log = path.join(bin, 'log');
    fs.writeFileSync(path.join(bin, 'git'),
      `#!/bin/sh\nprintf 'x\\n' >> ${JSON.stringify(log)}\nexec ${JSON.stringify(which)} "$@"\n`);
    fs.chmodSync(path.join(bin, 'git'), 0o755);
    const prev = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${prev}`;
    let r;
    try { r = m.collapse(fx.wt, {}); }
    finally { process.env.PATH = prev; }
    assert.strictEqual(r.ok, true, `collapse ${n}: ${JSON.stringify(r)}`);
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
    cleanupFx(fx);
    return calls;
  }
  const a = countCollapse(20);
  const b = countCollapse(2000);
  assert.strictEqual(a, b, `git calls 20=${a} 2000=${b}`);
  assert.ok(a < 80, `fixed budget, not one call per file: ${a}`);
});

function treeFileBytes(root) {
  let n = 0;
  const walk = (abs) => {
    for (const name of fs.readdirSync(abs)) {
      const p = path.join(abs, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) n += st.size;
    }
  };
  walk(root);
  return n;
}

test('an empty file written after the open stat keeps that content', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, 'empty.txt'), '');
  git(fx.wt, ['add', 'empty.txt']);
  git(fx.wt, ['commit', '-q', '-m', 'empty']);
  const p = writeMutant('worktree-collapse.mut-restat.js', [[
    'const drifted = (!sameStat(row.ident, statId(now)))\n      || (row.target && !row.target.equals(nowTarget));',
    'const drifted = false;'], [
    'st.mtimeMs > tCheck || st.ctimeMs > tCheck',
    'false']]);
  const code = SCENARIO(`
    const fs = require('fs'); const path = require('path');
    const r = m.collapse(wt, { onStage: (s) => {
      if (s === 'before_recheck') fs.writeFileSync(path.join(wt, 'empty.txt'), 'now-has-bytes\\n');
    } });
    const e = m.expand(wt, {});
    process.stdout.write(JSON.stringify({
      r: { ok: r.ok, reason: r.reason }, eOk: e.ok,
      bytes: fs.readFileSync(path.join(wt, 'empty.txt')).toString('utf8'),
    }));
  `);
  const fxM = makeFixture();
  fs.writeFileSync(path.join(fxM.wt, 'empty.txt'), '');
  git(fxM.wt, ['add', 'empty.txt']);
  git(fxM.wt, ['commit', '-q', '-m', 'empty']);
  const out = runScenario(p, code, fxM.wt);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.notStrictEqual(parsed.bytes, 'now-has-bytes\n', 'without the second stat the new bytes are lost (red)');
  cleanupFx(fxM);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, { onStage: (s) => {
    if (s === 'before_recheck') fs.writeFileSync(path.join(fx.wt, 'empty.txt'), 'now-has-bytes\n');
  } });
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'empty.txt'), 'utf8'), 'now-has-bytes\n');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand: ${JSON.stringify(e)} collapse ${JSON.stringify(r)}`);
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'empty.txt'), 'utf8'), 'now-has-bytes\n',
    'content written after the open stat is still there');
  const after = snapshot(fx.wt);
  before[Buffer.from('empty.txt').toString('base64')] = after[Buffer.from('empty.txt').toString('base64')];
  assert.deepStrictEqual(after, before, 'every other path matches');
  cleanupFx(fx);
});

test('a worktree include that forces autocrlf false still refuses the whole tree', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const globalCfg = path.join(fx.repo, 'global.gitconfig');
  fs.writeFileSync(globalCfg, '[core]\n\tautocrlf = yes\n');
  fs.writeFileSync(path.join(fx.wt, 'z.cfg'), '[core]\n\tautocrlf = false\n');
  fs.writeFileSync(path.join(fx.wt, 'lf.txt'), 'l1\nl2\n');
  // Local includes stand in for a global autocrlf=yes overridden by a worktree file.
  // The second include wins, so the effective value is false, and its origin is z.cfg.
  git(fx.wt, ['config', '--add', 'include.path', globalCfg]);
  git(fx.wt, ['config', '--add', 'include.path', path.join(fx.wt, 'z.cfg')]);
  git(fx.wt, ['add', 'z.cfg', 'lf.txt']);
  git(fx.wt, ['commit', '-q', '-m', 'include']);
  const p = writeMutant('worktree-collapse.mut-origin.js', [[
    'if (isInsideDir(wtReal, p) && !isInsideDir(gitDirReal, p)) {',
    'if (false && isInsideDir(wtReal, p) && !isInsideDir(gitDirReal, p)) {'], [
    'if (isInsideDir(wtReal, rp)) {',
    'if (false && isInsideDir(wtReal, rp)) {']]);
  const code = SCENARIO(`
    const fs = require('fs'); const path = require('path');
    const r = m.collapse(wt, {});
    const e = m.expand(wt, {});
    process.stdout.write(JSON.stringify({
      r: { ok: r.ok, reason: r.reason, deleted: r.deleted }, eOk: e.ok,
      lf: fs.readFileSync(path.join(wt, 'lf.txt')).toString('hex'),
    }));
  `);
  const fxM = makeFixture();
  const g2 = path.join(fxM.repo, 'global.gitconfig');
  fs.writeFileSync(g2, '[core]\n\tautocrlf = yes\n');
  fs.writeFileSync(path.join(fxM.wt, 'z.cfg'), '[core]\n\tautocrlf = false\n');
  fs.writeFileSync(path.join(fxM.wt, 'lf.txt'), 'l1\nl2\n');
  git(fxM.wt, ['config', '--add', 'include.path', g2]);
  git(fxM.wt, ['config', '--add', 'include.path', path.join(fxM.wt, 'z.cfg')]);
  git(fxM.wt, ['add', 'z.cfg', 'lf.txt']);
  git(fxM.wt, ['commit', '-q', '-m', 'include']);
  const out = runScenario(p, code, fxM.wt);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.notStrictEqual(parsed.lf, Buffer.from('l1\nl2\n').toString('hex'),
    'ignoring a worktree config file lets autocrlf rewrite LF on expand (red)');
  cleanupFx(fxM);
  const before = snapshot(fx.wt);
  const disk = fs.readFileSync(path.join(fx.wt, 'lf.txt'));
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'config_in_worktree', r.why);
  assert.strictEqual(r.deleted, 0);
  assert.ok(fs.readFileSync(path.join(fx.wt, 'lf.txt')).equals(disk));
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.deepStrictEqual(snapshot(fx.wt), before, 'LF files unchanged');
  cleanupFx(fx);
});

test('filter=unset with filter.unset.smudge refuses the whole tree', () => {
  const m = loadModule(MODULE);
  const install = (fx) => {
    const smudge = path.join(fx.repo, 'unset-smudge.sh');
    fs.writeFileSync(smudge, '#!/bin/sh\necho "STAMP:$(date +%s%N)"\ncat\n');
    fs.chmodSync(smudge, 0o755);
    git(fx.wt, ['config', 'filter.unset.smudge', smudge]);
    fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '*.txt filter=unset\n');
    fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'hello\n');
    git(fx.wt, ['add', '-A']);
    git(fx.wt, ['commit', '-q', '-m', 'unset']);
    return smudge;
  };
  const p = writeMutant('worktree-collapse.mut-filtername.js', [[
    'if (reservedFilterKey(rec.key)) {',
    'if (false && reservedFilterKey(rec.key)) {'], [
    "if (rec.filter !== 'unspecified') {",
    "if (false && rec.filter !== 'unspecified') {"]]);
  const code = SCENARIO(`
    const fs = require('fs'); const path = require('path'); const cp = require('child_process');
    const smudge = path.join(path.dirname(path.dirname(wt)), 'unset-smudge.sh');
    fs.writeFileSync(smudge, '#!/bin/sh\\necho "STAMP:$(date +%s%N)"\\ncat\\n');
    fs.chmodSync(smudge, 0o755);
    cp.execFileSync('git', ['-C', wt, 'config', 'filter.unset.smudge', smudge]);
    fs.writeFileSync(path.join(wt, '.gitattributes'), '*.txt filter=unset\\n');
    fs.writeFileSync(path.join(wt, 'conv.txt'), 'hello\\n');
    cp.execFileSync('git', ['-C', wt, 'add', '-A']);
    cp.execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'unset']);
    const blob = cp.execFileSync('git', ['-C', wt, 'cat-file', 'blob', 'HEAD:conv.txt']);
    fs.writeFileSync(path.join(wt, 'conv.txt'), blob);
    const before = fs.readFileSync(path.join(wt, 'conv.txt'));
    const r = m.collapse(wt, {});
    const e = m.expand(wt, {});
    process.stdout.write(JSON.stringify({
      r: { ok: r.ok, deleted: r.deleted }, eOk: e.ok,
      same: before.equals(fs.readFileSync(path.join(wt, 'conv.txt'))),
    }));
  `);
  const fxM = makeFixture();
  const out = runScenario(p, code, fxM.wt);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.strictEqual(parsed.same, false, 'filter.unset.smudge rewrites the file when the name check is gone (red)');
  cleanupFx(fxM);
  const fx = makeFixture();
  install(fx);
  const before = snapshot(fx.wt);
  const disk = fs.readFileSync(path.join(fx.wt, 'conv.txt'));
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'filter_reserved_name', r.why);
  assert.strictEqual(r.deleted, 0);
  assert.ok(fs.readFileSync(path.join(fx.wt, 'conv.txt')).equals(disk));
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.deepStrictEqual(snapshot(fx.wt), before);
  cleanupFx(fx);
});

test('text=unset plus autocrlf=yes refuses the whole tree', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  fs.writeFileSync(path.join(fx.wt, '.gitattributes'), '* text=unset\n');
  fs.writeFileSync(path.join(fx.wt, 'conv.txt'), 'l1\nl2\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'unset text']);
  git(fx.wt, ['config', 'core.autocrlf', 'yes']);
  const before = snapshot(fx.wt);
  const disk = fs.readFileSync(path.join(fx.wt, 'conv.txt'));
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'core_autocrlf', r.why);
  assert.strictEqual(r.deleted, 0);
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.ok(fs.readFileSync(path.join(fx.wt, 'conv.txt')).equals(disk));
  assert.deepStrictEqual(snapshot(fx.wt), before);
  cleanupFx(fx);
});

test('an empty core.eol refuses the whole tree', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  git(fx.wt, ['config', 'core.eol', '']);
  const got = git(fx.wt, ['config', '--get', 'core.eol']);
  assert.strictEqual(got.toString(), '\n', 'core.eol is set to the empty string');
  const p = writeMutant('worktree-collapse.mut-emptyeol.js', [[
    "if (!eol.unset && eol.value.toLowerCase() !== 'lf') {",
    "if (false && !eol.unset && eol.value.toLowerCase() !== 'lf') {"]]);
  const code = SCENARIO(`
    const cp = require('child_process');
    cp.execFileSync('git', ['-C', wt, 'config', 'core.eol', '']);
    const r = m.collapse(wt, {});
    process.stdout.write(JSON.stringify({ ok: r.ok, reason: r.reason, deleted: r.deleted }));
  `);
  const fxM = makeFixture();
  const out = runScenario(p, code, fxM.wt);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.strictEqual(parsed.ok, true, 'without the eol gate the tree folds (red)');
  assert.ok(parsed.deleted > 0, 'files were removed');
  cleanupFx(fxM);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'core_eol', r.why);
  assert.match(r.why, /empty/);
  assert.strictEqual(r.deleted, 0);
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.deepStrictEqual(snapshot(fx.wt), before);
  cleanupFx(fx);
});

test('a plain repo and an autopilot-style attributes file still free bytes', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const before = snapshot(fx.wt);
  const bytesBefore = treeFileBytes(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.deleted > 0, 'plain repo folds');
  assert.ok(bytesBefore - treeFileBytes(fx.wt) > 0, 'bytes left the worktree');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.deepStrictEqual(snapshot(fx.wt), before);
  cleanupFx(fx);
  const fx2 = makeFixture();
  fs.mkdirSync(path.join(fx2.wt, '.hippo', 'bodies'), { recursive: true });
  fs.writeFileSync(path.join(fx2.wt, '.gitattributes'),
    '.hippo/ops/* merge=union eol=lf\n.hippo/bodies/* eol=lf\ndocs/scripts-inventory.md merge=union\n');
  fs.writeFileSync(path.join(fx2.wt, '.hippo', 'bodies', 'a.md'), 'body\n');
  git(fx2.wt, ['add', '-A']);
  git(fx2.wt, ['commit', '-q', '-m', 'ap style']);
  const before2 = snapshot(fx2.wt);
  const bytes2 = treeFileBytes(fx2.wt);
  const r2 = m.collapse(fx2.wt, {});
  assert.strictEqual(r2.ok, true, JSON.stringify(r2));
  assert.ok(r2.deleted > 0, 'autopilot-style repo folds');
  assert.ok(bytes2 - treeFileBytes(fx2.wt) > 0, 'bytes left the autopilot-style tree');
  const e2 = m.expand(fx2.wt, {});
  assert.strictEqual(e2.ok, true, JSON.stringify(e2));
  assert.deepStrictEqual(snapshot(fx2.wt), before2);
  cleanupFx(fx2);
});

test('a config include whose written path is inside the worktree but whose target is outside refuses the whole tree', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const outside = path.join(fx.repo, 'outside.cfg');
  fs.writeFileSync(outside, '[core]\n\tautocrlf = false\n');
  const link = path.join(fx.wt, 'in.cfg');
  fs.symlinkSync(outside, link);
  git(fx.wt, ['add', 'in.cfg']);
  git(fx.wt, ['commit', '-q', '-m', 'include link']);
  git(fx.wt, ['config', '--add', 'include.path', link]);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'config_in_worktree', r.why);
  assert.strictEqual(r.deleted, 0, 'a worktree path keeps the whole tree even when realpath leaves it');
  assert.ok(fs.existsSync(path.join(fx.wt, 'root.txt')), 'nothing was deleted');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.deepStrictEqual(snapshot(fx.wt), before);
  cleanupFx(fx);
});

test('a symlink whose target is not valid UTF-8 folds and expands to the same bytes', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const target = Buffer.from([0xff, 0xfe, 0x61]);
  const link = path.join(fx.wt, 'rawlink');
  fs.symlinkSync(target, link);
  git(fx.wt, ['add', 'rawlink']);
  git(fx.wt, ['commit', '-q', '-m', 'rawlink']);
  const before = snapshot(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  let present = true;
  try { fs.lstatSync(link); } catch (e) { present = false; }
  assert.strictEqual(present, false, 'the HEAD-identical raw link is folded');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, JSON.stringify(e));
  assert.ok(fs.readlinkSync(link, { encoding: 'buffer' }).equals(target), 'raw target bytes come back');
  assert.deepStrictEqual(snapshot(fx.wt), before);
  cleanupFx(fx);
});

test('a file or link that vanishes before the first read is not resurrected', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const which = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = tmp('wtcollapse-git-');
  const wt = fx.wt;
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
for a in "$@"; do
  if [ "$a" = check-attr ]; then
    rm -f ${JSON.stringify(path.join(wt, 'root.txt'))} ${JSON.stringify(path.join(wt, 'link'))}
    break
  fi
done
exec ${JSON.stringify(which)} "$@"
`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const prev = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prev}`;
  let r;
  try { r = m.collapse(fx.wt, {}); }
  finally { process.env.PATH = prev; }
  assert.strictEqual(r.reason, 'verify_failed', JSON.stringify(r));
  assert.strictEqual(fs.existsSync(path.join(fx.wt, 'root.txt')), false, 'the vanished file stays gone');
  let linkHere = true;
  try { fs.lstatSync(path.join(fx.wt, 'link')); } catch (e) { linkHere = false; }
  assert.strictEqual(linkHere, false, 'the vanished link stays gone');
  assert.ok(fs.existsSync(path.join(fx.wt, 'sub', 'inside.txt')), 'the rest of the tree is restored');
  cleanupFx(fx);
});

test('a dirty non-UTF-8 name does not hide a different clean non-UTF-8 name', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  const dirty = Buffer.from(fx.wt + path.sep + '\xfe', 'latin1');
  const clean = Buffer.from(fx.wt + path.sep + '\xff', 'latin1');
  fs.writeFileSync(dirty, 'same\n');
  fs.writeFileSync(clean, 'same\n');
  git(fx.wt, ['add', '-A']);
  git(fx.wt, ['commit', '-q', '-m', 'twins']);
  fs.writeFileSync(dirty, 'edited\n');
  const r = m.collapse(fx.wt, { saveDirty: true });
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.strictEqual(r.reason, 'non_utf8_name', r.why);
  assert.strictEqual(r.deleted, 0, 'the clean twin is not a dirty name, so the whole tree stays');
  assert.strictEqual(fs.readFileSync(dirty, 'utf8'), 'edited\n', 'the edit stays');
  assert.strictEqual(fs.readFileSync(clean, 'utf8'), 'same\n', 'the clean twin stays');
  cleanupFx(fx);
});

test('a fifo swapped in before the first open does not block the fold', () => {
  const fx = makeFixture();
  const which = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = tmp('wtcollapse-git-');
  const wt = fx.wt;
  const root = path.join(wt, 'root.txt');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
for a in "$@"; do
  if [ "$a" = check-attr ]; then
    rm -f ${JSON.stringify(root)}
    mkfifo ${JSON.stringify(root)}
    break
  fi
done
exec ${JSON.stringify(which)} "$@"
`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const code = `
    const m = require(process.argv[1]);
    const wt = process.argv[2];
    const bin = process.argv[3];
    process.env.PATH = bin + require('path').delimiter + process.env.PATH;
    const r = m.collapse(wt, {});
    process.stdout.write(JSON.stringify({ ok: r.ok, reason: r.reason, deleted: r.deleted }));
  `;
  const started = Date.now();
  const out = spawnSync(process.execPath, ['-e', code, MODULE, fx.wt, bin], {
    encoding: 'utf8', timeout: 5000,
  });
  const elapsed = Date.now() - started;
  assert.ok(!out.error, `fold blocked or failed: ${out.error && out.error.code} after ${elapsed}ms`);
  assert.strictEqual(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.ok(parsed.reason === 'verify_failed' || parsed.reason === 'collapsed' || parsed.reason === 'restore_failed',
    JSON.stringify(parsed));
  assert.ok(elapsed < 5000, `returned in ${elapsed}ms`);
  cleanupFx(fx);
});

// ---- sparse-checkout trees: collapse folds the checked-out files, expand keeps big/ out ----
function makeSparseFixture() {
  const fx = makeFixture();
  fs.mkdirSync(path.join(fx.wt, 'big'), { recursive: true });
  fs.writeFileSync(path.join(fx.wt, 'big', 'a.txt'), 'big-a\n');
  fs.writeFileSync(path.join(fx.wt, 'big', 'b.txt'), 'big-b\n');
  git(fx.wt, ['add', 'big']);
  git(fx.wt, ['commit', '-q', '-m', 'big dir']);
  git(fx.wt, ['sparse-checkout', 'set', '--no-cone', '/*', '!/big/']);
  return fx;
}
test('sparse tree collapses and expands back to the original sparse shape', () => {
  const m = loadModule(MODULE);
  const fx = makeSparseFixture();
  assert.ok(!fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'fixture: big/ checked out away');
  const before = snapshot(fx.wt);
  const lsBefore = git(fx.wt, ['ls-files', '-v']).toString();
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, true, `collapse ok: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'collapsed');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'root.txt')), 'checked-out files folded');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'big/ still absent');
  const gd = gitDirOf(fx.wt);
  assert.ok(fs.existsSync(path.join(gd, 'ap-collapse.json.sparse')), '.sparse sidecar written');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.ok(!fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'big/ stays absent after expand');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'other files byte-identical');
  assert.strictEqual(cleanVerdict(fx.wt), '', 'status clean after expand');
  assert.strictEqual(git(fx.wt, ['ls-files', '-v']).toString(), lsBefore,
    'ls-files -v identical to before collapse');
  assert.ok(!fs.existsSync(path.join(gd, 'ap-collapse.json.sparse')), '.sparse removed');
  cleanupFx(fx);
});

test('sparse expand without the .sparse file fails restore_failed and touches nothing', () => {
  const m = loadModule(MODULE);
  const fx = makeSparseFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const gd = gitDirOf(fx.wt);
  const sidecar = path.join(gd, 'ap-collapse.json.sparse');
  const saved = fs.readFileSync(sidecar);
  fs.unlinkSync(sidecar);
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, false, `expand refused: ${JSON.stringify(e)}`);
  assert.strictEqual(e.reason, 'restore_failed');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'root.txt')), 'no file written out');
  assert.strictEqual(m.inspect(fx.wt).state, 'collapsed', 'still collapsed');
  fs.writeFileSync(sidecar, saved);
  const e2 = m.expand(fx.wt, {});
  assert.strictEqual(e2.ok, true, `expand succeeds once the sidecar is back: ${JSON.stringify(e2)}`);
  assert.ok(fs.existsSync(path.join(fx.wt, 'root.txt')), 'files restored');
  assert.ok(!fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'big/ still absent');
  cleanupFx(fx);
});

test('a sparse path put back on disk by hand still refuses with hidden_index_flags', () => {
  const m = loadModule(MODULE);
  const fx = makeSparseFixture();
  fs.mkdirSync(path.join(fx.wt, 'big'), { recursive: true });
  fs.writeFileSync(path.join(fx.wt, 'big', 'a.txt'), 'hand-edited\n');
  // The put-back path carries a hidden bit, which is the state this gate exists for.
  // git >= 2.53 drops skip-worktree from any path that is present in a sparse tree (the
  // bit only survives on paths still absent), so assume-unchanged is the flag that
  // reaches the gate here — the same class hiddenFlaggedPaths names, and the one the
  // module documents as never exempt: a flagged path still on disk is not sparse-absent.
  git(fx.wt, ['update-index', '--assume-unchanged', 'big/a.txt']);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'hidden_index_flags', `refusal reason: ${r.reason}`);
  assert.deepStrictEqual(r.paths, ['big/a.txt'], 'the put-back path is the one named');
  assert.strictEqual(fs.readFileSync(path.join(fx.wt, 'big', 'a.txt'), 'utf8'), 'hand-edited\n',
    'the hand-written file stays');
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'no marker written');
  cleanupFx(fx);
});

test('a sparse path put back on disk byte-identical to the repo also refuses with hidden_index_flags', () => {
  const m = loadModule(MODULE);
  const fx = makeSparseFixture();
  fs.mkdirSync(path.join(fx.wt, 'big'), { recursive: true });
  fs.writeFileSync(path.join(fx.wt, 'big', 'a.txt'), 'big-a\n'); // exactly what the repo holds
  git(fx.wt, ['update-index', '--assume-unchanged', 'big/a.txt']); // hidden from git status
  const gd = gitDirOf(fx.wt);
  const r = m.collapse(fx.wt, {});
  assert.strictEqual(r.ok, false, `refused: ${JSON.stringify(r)}`);
  assert.strictEqual(r.reason, 'hidden_index_flags', `refusal reason: ${r.reason}`);
  assert.ok(fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'the put-back file stays');
  const left = fs.readdirSync(gd).filter((f) => f.startsWith('ap-collapse'));
  assert.deepStrictEqual(left, [], `no marker file and no .sparse file: ${left}`);
  assert.strictEqual(m.inspect(fx.wt).state, 'none', 'no marker written');
  cleanupFx(fx);
});

test('a non-sparse tree gets no sparse field and no .sparse file', () => {
  const m = loadModule(MODULE);
  const fx = makeFixture();
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const gd = gitDirOf(fx.wt);
  const marker = JSON.parse(fs.readFileSync(path.join(gd, 'ap-collapse.json'), 'utf8'));
  assert.ok(!('sparse' in marker), 'no sparse field on a plain tree');
  assert.ok(!fs.readdirSync(gd).includes('ap-collapse.json.sparse'), 'no .sparse file');
  assert.strictEqual(m.expand(fx.wt, {}).ok, true);
  assert.ok(!fs.readdirSync(gd).some((f) => f.startsWith('ap-collapse')), 'nothing left');
  cleanupFx(fx);
});

test('interrupted sparse collapse re-collapses and big/ still stays out', () => {
  const m = loadModule(MODULE);
  const fx = makeSparseFixture();
  const lsBefore = git(fx.wt, ['ls-files', '-v']).toString();
  const r1 = m.collapse(fx.wt, { onStage: (s) => { if (s === 'after_bits') throw new Error('interrupt'); } });
  assert.strictEqual(r1.ok, false, 'interrupted collapse reports failure');
  assert.strictEqual(m.inspect(fx.wt).state, 'collapsing', 'marker left collapsing');
  const r2 = m.collapse(fx.wt, {});
  assert.strictEqual(r2.ok, true, `re-collapse ok: ${JSON.stringify(r2)}`);
  assert.ok(!fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'big/ absent after re-collapse');
  const e = m.expand(fx.wt, {});
  assert.strictEqual(e.ok, true, `expand ok: ${JSON.stringify(e)}`);
  assert.ok(!fs.existsSync(path.join(fx.wt, 'big', 'a.txt')), 'big/ still absent after expand');
  assert.strictEqual(git(fx.wt, ['ls-files', '-v']).toString(), lsBefore,
    'sparse shape restored');
  cleanupFx(fx);
});

test.after(() => {
  for (const p of mutantsToClean) {
    try { fs.rmSync(p, { force: true }); } catch (e) { /* best effort */ }
  }
});
