#!/usr/bin/env node
'use strict';
// worktree-collapse.test.js — collapse/expand/inspect against disposable linked worktrees
// (Fleet-Task 01MAEFWF7YH3SYDDV7XKWK91DG). Every negative control below runs the same
// scenario against a deliberately broken copy of the module (.mut-*.js, same dir, fixed
// paths, removed at the end) and must be red there before the real module is green.
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MODULE = path.resolve(__dirname, 'worktree-collapse.js');
const DIR = path.resolve(__dirname);
const mutantsToClean = [];

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

// Full disk snapshot: relative path -> { mode, hash or link target }.
function snapshot(root) {
  const out = {};
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs)) {
      const a = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(a);
      if (st.isDirectory()) walk(a, r);
      else if (st.isSymbolicLink()) out[r] = { mode: st.mode, link: fs.readlinkSync(a) };
      else out[r] = { mode: st.mode, hash: sha1(a) };
    }
  };
  walk(root, '');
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
function killAtStage(stage, wt, modulePath = MODULE, sub = 'collapse') {
  const script = [
    `const m = require(${JSON.stringify(modulePath)});`,
    `const wt = process.argv[1];`,
    `const fn = m[${JSON.stringify(sub)}];`,
    `fn.call(m, wt, { onStage: (s) => { if (s === ${JSON.stringify(stage)}) process.kill(process.pid, 'SIGKILL'); } });`,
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
 // sparse
  {
    const fx = makeFixture();
    git(fx.wt, ['sparse-checkout', 'set', 'sub']);
    const before = git(fx.wt, ['config', '--list', '--show-origin']).toString();
    const r = m.collapse(fx.wt, {});
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'already_sparse');
    assert.strictEqual(m.inspect(fx.wt).state, 'none', 'no marker written');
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
      "if (!isClean(wt)) return { ok: false, reason: 'dirty', deleted: 0, ms: Date.now() - t0 };",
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
      'const bitsLeft = skipWorktreePaths(wt);', 'const bitsLeft = [];']]);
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
      'if (!kept(p, keep) && p !== KEEP_DECLARATION) list.push(p);',
      'if (!kept(p, keep)) list.push(p);']]);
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
      'const flagged = hiddenFlaggedPaths(wt);',
      'const flagged = marker ? [] : hiddenFlaggedPaths(wt);']]);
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
  assert.strictEqual(m.collapse(fx.wt, {}).ok, true);
  const shim = makeGitShim();
  const disarm = armGitShim(shim, fx.wt, full, null, 'crlf.txt');
  let e1; let e2;
  try {
    e1 = m.expand(fx.wt, {}); // half-writes crlf.txt with the CRLF form, fails
    disarm(); // user freed space
    e2 = m.expand(fx.wt, {});
  } finally {
    disarm();
  }
  assert.strictEqual(e1.ok, false, `first expand failed: ${JSON.stringify(e1)}`);
  assert.strictEqual(e2.ok, true, `resumed expand: ${JSON.stringify(e2)}`);
  assert.ok(fs.readFileSync(path.join(fx.wt, 'crlf.txt')).equals(full),
    'the CRLF file is repaired byte-for-byte');
  assert.deepStrictEqual(snapshot(fx.wt), before, 'whole tree byte-identical');
  assert.strictEqual(cleanVerdict(fx.wt), '');
  fs.rmSync(fx.repo, { recursive: true, force: true });
  fs.rmSync(path.dirname(fx.wt), { recursive: true, force: true });
  fs.rmSync(shim.dir, { recursive: true, force: true });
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
      ['  if (late.length > 0) {', POST_CLEAR_REPAIR_BLOCK + '\n  if (late.length > 0) {'],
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

test.after(() => {
  for (const p of mutantsToClean) {
    try { fs.rmSync(p, { force: true }); } catch (e) { /* best effort */ }
  }
});
