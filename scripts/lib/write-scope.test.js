'use strict';
/**
 * Tests for scripts/lib/write-scope.js — the write-scope contract dispatch-hetero.sh enforces
 * before its wrapper commit.
 * Run: node --test scripts/lib/write-scope.test.js
 * Every repo is a fresh mkdtemp dir under the sandbox root, removed when its test ends (test.after);
 * every git/CLI subprocess runs with a sandbox HOME, GIT_CONFIG_NOSYSTEM and the fixed test identity,
 * so nothing here reads or writes a real HOME, the live store, or the account's global git config.
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'write-scope.js');

// One sandbox root per run: every fixture dir and the sandbox HOME live under it, and the whole
// root is removed once (test.after). Nothing leaks into the host tmpdir between runs.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'write-scope-run-'));
test.after(() => { fs.rmSync(SANDBOX, { recursive: true, force: true }); });
const SANDBOX_HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(SANDBOX_HOME, { recursive: true });
const ENV = {
  ...process.env,
  HOME: SANDBOX_HOME,
  GIT_CONFIG_GLOBAL: path.join(__dirname, 'test-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
};
// A fixture must never be redirected into the launching repo: drop GIT_DIR before any subprocess.
delete ENV.GIT_DIR;
delete ENV.GIT_WORK_TREE;
delete ENV.GIT_INDEX_FILE;
delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
delete process.env.GIT_INDEX_FILE;
const WS = require('./write-scope.js');

function mk(t) {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'repo-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
}
function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 30000, env: ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}
// A repo on `main` with one commit touching a.txt.
function repo(t) {
  const dir = mk(t);
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

// ------------------------------------------------------------ parseScopeFromBrief

test('parseScopeFromBrief extracts the declared paths from a SCOPE line', () => {
  const text = [
    '# Implementation task',
    '',
    'GOAL: do a thing',
    '',
    'SCOPE: You may create or modify ONLY these paths: src/a.js, src/b.js.',
    'Never modify test files.',
    '',
  ].join('\n');
  assert.deepStrictEqual(WS.parseScopeFromBrief(text), ['src/a.js', 'src/b.js']);
});

test('parseScopeFromBrief trims whitespace and drops empty entries', () => {
  assert.deepStrictEqual(
    WS.parseScopeFromBrief('SCOPE: You may create or modify ONLY these paths:  a.js , , b.md .'),
    ['a.js', 'b.md'],
  );
});

test('parseScopeFromBrief accepts a line with or without the trailing period', () => {
  assert.deepStrictEqual(
    WS.parseScopeFromBrief('SCOPE: You may create or modify ONLY these paths: x/y.js'),
    ['x/y.js'],
  );
  assert.deepStrictEqual(
    WS.parseScopeFromBrief('SCOPE: You may create or modify ONLY these paths: x/y.js.'),
    ['x/y.js'],
  );
});

test('parseScopeFromBrief returns null when no SCOPE line exists', () => {
  assert.strictEqual(WS.parseScopeFromBrief('GOAL: nothing declared here\n'), null);
  assert.strictEqual(WS.parseScopeFromBrief(''), null);
  assert.strictEqual(WS.parseScopeFromBrief(null), null);
});

test('parseScopeFromBrief only matches a line-initial SCOPE (not an indented mention)', () => {
  assert.strictEqual(WS.parseScopeFromBrief('  SCOPE: You may create or modify ONLY these paths: a.js'), null);
});

// Fleet 01MA4CKV1SKE1M9S2FGT6AP5FG: the bare planner-style `Scope:` wording parses too.
test('parseScopeFromBrief extracts the declared paths from a bare Scope line', () => {
  const text = [
    '# Implementation task',
    '',
    'GOAL: do a thing',
    '',
    'Scope: allowed.txt, scripts/lib/write-scope.js',
    '',
  ].join('\n');
  assert.deepStrictEqual(WS.parseScopeFromBrief(text), ['allowed.txt', 'scripts/lib/write-scope.js']);
});

test('parseScopeFromBrief accepts a bare Scope line with a trailing period', () => {
  assert.deepStrictEqual(
    WS.parseScopeFromBrief('Scope: x/y.js, z.md.'),
    ['x/y.js', 'z.md'],
  );
});

test('parseScopeFromBrief does NOT read a prose Scope sentence as a path list', () => {
  // The six-element element 2 is "exact file paths"; a prose sentence (a plan's Scope
  // paragraph) must read as no-scope, never as a set of mangled allowlist entries.
  assert.strictEqual(
    WS.parseScopeFromBrief('Scope: run manifests, the dispatch rails\' child launch, and one read-only renderer.'),
    null,
  );
  assert.strictEqual(WS.parseScopeFromBrief('Scope: applies to a session that dispatched other members.'), null);
});

test('parseScopeFromBrief prefers the canonical SCOPE line when a brief carries both', () => {
  const text = [
    'Scope: prose-like.js',
    'SCOPE: You may create or modify ONLY these paths: canonical.js, other.md.',
  ].join('\n');
  assert.deepStrictEqual(WS.parseScopeFromBrief(text), ['canonical.js', 'other.md']);
});

test('parseScopeFromBrief only matches a line-initial bare Scope (not an indented mention)', () => {
  assert.strictEqual(WS.parseScopeFromBrief('  Scope: a.js, b.md'), null);
});

// ------------------------------------------------------------ stagedPaths

test('stagedPaths lists staged paths with renames split into old and new', (t) => {
  const dir = repo(t);
  git(dir, 'mv', 'a.txt', 'b.txt');
  assert.deepStrictEqual(WS.stagedPaths(dir).sort(), ['a.txt', 'b.txt']);
});

test('stagedPaths is empty when nothing is staged', (t) => {
  const dir = repo(t);
  assert.deepStrictEqual(WS.stagedPaths(dir), []);
});

test('stagedPaths throws when repoDir is not a git repository (fail closed)', () => {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'not-a-repo-'));
  assert.throws(() => WS.stagedPaths(dir), /write-scope/);
});

test('stagedPaths ignores an ambient GIT_DIR override', (t) => {
  const dir = repo(t);
  fs.writeFileSync(path.join(dir, 'in-scope.txt'), 'x\n');
  git(dir, 'add', 'in-scope.txt');
  // An ambient GIT_DIR pointing elsewhere must not redirect the diff: the module strips it.
  const other = repo(t);
  const r = spawnSync(process.execPath, ['-e', `
    const ws = require(${JSON.stringify(path.join(__dirname, 'write-scope.js'))});
    process.stdout.write(JSON.stringify(ws.stagedPaths(${JSON.stringify(dir)})));
  `], { encoding: 'utf8', env: { ...ENV, GIT_DIR: path.join(other, '.git') } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), ['in-scope.txt']);
});

// ------------------------------------------------------------ diffPaths (base..HEAD range)

test('diffPaths lists the committed paths between base and head', (t) => {
  const dir = repo(t);
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git(dir, 'add', 'new.txt', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'worker commit');
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(WS.diffPaths(dir, base, head).sort(), ['a.txt', 'new.txt']);
});

test('diffPaths is empty when base == head', (t) => {
  const dir = repo(t);
  const sha = git(dir, 'rev-parse', 'HEAD');
  assert.deepStrictEqual(WS.diffPaths(dir, sha, sha), []);
});

test('diffPaths throws on a bad base (fail closed)', (t) => {
  const dir = repo(t);
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.throws(() => WS.diffPaths(dir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', head), /write-scope/);
});

test('diffPaths ignores an ambient GIT_DIR override', (t) => {
  const dir = repo(t);
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'in-scope.txt'), 'x\n');
  git(dir, 'add', 'in-scope.txt');
  git(dir, 'commit', '-q', '-m', 'x');
  const head = git(dir, 'rev-parse', 'HEAD');
  const other = repo(t);
  const r = spawnSync(process.execPath, ['-e', `
    const ws = require(${JSON.stringify(path.join(__dirname, 'write-scope.js'))});
    process.stdout.write(JSON.stringify(ws.diffPaths(${JSON.stringify(dir)}, ${JSON.stringify(base)}, ${JSON.stringify(head)})));
  `], { encoding: 'utf8', env: { ...ENV, GIT_DIR: path.join(other, '.git') } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), ['in-scope.txt']);
});

// ------------------------------------------------------------ outsideScope

test('outsideScope reports only the paths not in the allowlist, order preserved', () => {
  const paths = ['a.js', 'b.js', 'src/c.md'];
  assert.deepStrictEqual(WS.outsideScope(paths, ['a.js', 'src/c.md']), ['b.js']);
});

test('outsideScope normalizes a leading ./ on both sides', () => {
  assert.deepStrictEqual(WS.outsideScope(['./a.js', 'b.js'], ['a.js']), ['b.js']);
  assert.deepStrictEqual(WS.outsideScope(['a.js'], ['./a.js']), []);
});

test('outsideScope is exact match, not prefix match', () => {
  assert.deepStrictEqual(WS.outsideScope(['src/other.js'], ['src/a.js']), ['src/other.js']);
  assert.deepStrictEqual(WS.outsideScope(['src/a.js.bak'], ['src/a.js']), ['src/a.js.bak']);
});

// ------------------------------------------------------------ CLI

function cli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 30000, env: opts.env || ENV,
  });
}

test('CLI check: no scope declared exits 0 with outside []', (t) => {
  const dir = repo(t);
  fs.writeFileSync(path.join(dir, 'anything.txt'), 'x\n');
  git(dir, 'add', 'anything.txt');
  const r = cli(['check', '--repo', dir, '--paths', '']);
  // --paths '' is an empty list: no scope → no check.
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { scope: null, outside: [] });
});

test('CLI check: in-scope staged paths exit 0', (t) => {
  const dir = repo(t);
  fs.mkdirSync(path.join(dir, 'in'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'in/ok.txt'), 'x\n');
  git(dir, 'add', 'in/ok.txt');
  const r = cli(['check', '--repo', dir, '--paths', 'in/ok.txt']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { scope: ['in/ok.txt'], outside: [] });
});

test('CLI check: an out-of-scope staged path exits 1 and names it', (t) => {
  const dir = repo(t);
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'out/bad.txt'), 'x\n');
  git(dir, 'add', 'out/bad.txt');
  const r = cli(['check', '--repo', dir, '--paths', 'in/ok.txt']);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { scope: ['in/ok.txt'], outside: ['out/bad.txt'] });
});

test('CLI check: --brief derives the scope from the brief file', (t) => {
  const dir = repo(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git(dir, 'add', 'a.txt');
  const brief = path.join(dir, 'brief.txt');
  fs.writeFileSync(brief, 'SCOPE: You may create or modify ONLY these paths: a.txt.\n');
  const r = cli(['check', '--repo', dir, '--brief', brief]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { scope: ['a.txt'], outside: [] });
});

// Fleet 01MA4CKV1SKE1M9S2FGT6AP5FG: --base/--head check the committed range, not the index.
test('CLI check: --base/--head checks the committed range and names the out-of-scope path', (t) => {
  const dir = repo(t);
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'allowed\n');
  fs.writeFileSync(path.join(dir, 'ok2.txt'), 'also allowed\n');
  git(dir, 'add', 'ok.txt', 'ok2.txt');
  git(dir, 'commit', '-q', '-m', 'worker commit');
  const head = git(dir, 'rev-parse', 'HEAD');
  // Nothing staged: only the range mode sees the worker's files.
  const r = cli(['check', '--repo', dir, '--paths', 'ok.txt', '--base', base, '--head', head]);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { scope: ['ok.txt'], outside: ['ok2.txt'] });
});

test('CLI check: --base/--head in-scope committed range exits 0', (t) => {
  const dir = repo(t);
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'allowed\n');
  git(dir, 'add', 'ok.txt');
  git(dir, 'commit', '-q', '-m', 'worker commit');
  const head = git(dir, 'rev-parse', 'HEAD');
  const r = cli(['check', '--repo', dir, '--paths', 'ok.txt,a.txt', '--base', base, '--head', head]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout), { scope: ['ok.txt', 'a.txt'], outside: [] });
});

test('CLI check: --base without --head (or vice versa) exits 2', (t) => {
  const dir = repo(t);
  assert.strictEqual(cli(['check', '--repo', dir, '--paths', 'a.txt', '--base', 'abc']).status, 2);
  assert.strictEqual(cli(['check', '--repo', dir, '--paths', 'a.txt', '--head', 'abc']).status, 2);
});

test('CLI check: git failure exits 2 (fail closed), never 0', () => {
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'cli-not-a-repo-'));
  const r = cli(['check', '--repo', dir, '--paths', 'a.txt']);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /write-scope/);
});

test('CLI check: missing --repo or both/neither source exits 2', () => {
  assert.strictEqual(cli(['check', '--paths', 'a.txt']).status, 2);
  const dir = fs.mkdtempSync(path.join(SANDBOX, 'cli-usage-'));
  assert.strictEqual(cli(['check', '--repo', dir]).status, 2);
  assert.strictEqual(cli(['check', '--repo', dir, '--paths', 'a', '--brief', 'b']).status, 2);
});

test('CLI scope: prints the derived allowlist, empty when no SCOPE line', () => {
  const brief = path.join(SANDBOX, 'scope-brief.txt');
  fs.writeFileSync(brief, 'SCOPE: You may create or modify ONLY these paths: a.js, b.md.\n');
  const r = cli(['scope', '--brief', brief]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.trim(), 'a.js,b.md');
  const plain = path.join(SANDBOX, 'scope-plain.txt');
  fs.writeFileSync(plain, 'no scope here\n');
  const r2 = cli(['scope', '--brief', plain]);
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(r2.stdout.trim(), '');
});
// The wrapper treats a non-zero `scope` exit as "scope unreadable" and refuses the commit
// (fail closed), so an unreadable brief must exit non-zero, never print an empty scope.
test('scope CLI exits non-zero on an unreadable brief (missing file or directory)', () => {
  const missing = cli(['scope', '--brief', path.join(SANDBOX, 'no-such-brief.md')]);
  assert.notStrictEqual(missing.status, 0);
  assert.strictEqual(missing.stdout.trim(), '');
  const dirBrief = cli(['scope', '--brief', SANDBOX]);
  assert.notStrictEqual(dirBrief.status, 0);
});
