'use strict';
require('./lib/test-git-env'); // fixture repos must not run the account's global git config
// Run: node --test scripts/check-js-syntax.test.js
//
// Fast `node --test` contract for scripts/check-js-syntax.js. The full-only shell gate
// (hooks/tests/check-js-syntax.test.sh, the post-merge >10s leg that includes the
// real-repo scan) stays the owner of that scan; this file keeps the scratch-repo
// fixture set of the same contract so the behavior is verified on every fast run.
//
// check-js-syntax.js self-executes main() on load and process.exit()s, so no case
// requires it as a module: each case runs it as a child process against its own
// scratch git repo. The script is copied to <scratch>/scripts/check-js-syntax.js so
// its REPO_ROOT (path.resolve(__dirname, '..')) is the scratch root and its
// `git ls-files` sweep sees exactly the tracked fixtures. Fixtures are staged (git
// add, no commit): ls-files reads the index, and test-git-env's scrubbed env keeps
// the fixture repo away from the account's global git config.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'check-js-syntax.js');

// Every fixture repo is removed at exit, even when a test dies mid-cleanup.
const repos = [];
after(() => {
  for (const root of repos) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch { /* best effort */ }
  }
});

// The suite builds every fixture under os.tmpdir(). On a host whose /tmp is read-only
// (dispatch verification runs `env -u TMPDIR node --test ...`), os.tmpdir() resolves
// to /tmp and every mkdtemp dies with EROFS. When os.tmpdir() is not writable,
// repoint TMPDIR at lib/big-tmp.js's root; when even that resolves to the unwritable
// os.tmpdir(), fall back to a scratch dir under the worktree (gitignored), removed at
// exit. On a writable host this whole block is a no-op.
{
  let writable = false;
  try { fs.accessSync(os.tmpdir(), fs.constants.W_OK); writable = true; } catch { /* EROFS/EACCES */ }
  if (!writable) {
    const { bigTmpRoot } = require('./lib/big-tmp.js');
    let root = bigTmpRoot();
    if (root === os.tmpdir()) { // big-tmp fell through to the unwritable os.tmpdir()
      root = fs.mkdtempSync(path.join(__dirname, '..', '.check-js-syntax-scratch-'));
      process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    process.env.TMPDIR = root;
  }
}

// A fresh scratch git repo with the gate script tracked at scripts/check-js-syntax.js
// plus the given fixtures (rel path -> body), all staged via `git add -A`. The
// unmarked root package.json pins the nearest-package.json walk at the repo root:
// the same CommonJS-unmarked category as no package.json at all, but immune to a
// stray ancestor package.json on the host changing a fixture's module type or the
// spawn-count assertions.
function makeRepo(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-js-syntax-test-'));
  repos.push(root);
  const write = (rel, body) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  };
  write('package.json', '{"name":"check-js-syntax-scratch"}\n');
  write('scripts/check-js-syntax.js', fs.readFileSync(SCRIPT, 'utf8'));
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  const git = (...args) => execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, stdio: 'pipe' }
  );
  git('init', '-q');
  git('add', '-A');
  return {
    root,
    git,
    // Run the gate as a child in this repo; {status, stdout, stderr}.
    run: (args = []) => spawnSync(process.execPath, ['scripts/check-js-syntax.js', ...args], { cwd: root, encoding: 'utf8' }),
    // Run `node --check` on a fixture exactly the way the gate's child does (oracle).
    check: (rel) => spawnSync(process.execPath, ['--check', path.join(root, rel)], { cwd: root, encoding: 'utf8' }),
  };
}

const CJS = "'use strict';\nmodule.exports = { ok: 1 };\n";

test('--help prints usage and exits 0 without touching git', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: node scripts\/check-js-syntax\.js/);
});

test('zero tracked JS files: precondition failure, exit 2 (no false-green)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-js-syntax-test-'));
  repos.push(root);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'check-js-syntax.js')); // on disk, untracked
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' });
  const r = spawnSync(process.execPath, ['scripts/check-js-syntax.js'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /precondition failure/);
});

test('a clean tracked tree passes: count line, house prefix, zero spawned processes', () => {
  const repo = makeRepo({}); // the tracked script copy itself is the only .js
  const r = repo.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 tracked \.js\/\.cjs\/\.mjs file\(s\) parse cleanly/);
  assert.match(r.stdout, /✓ check-js-syntax:/);
  assert.match(r.stdout, /（0 個另開行程）/);
});

// The comment-close sequence as a string constant, so this file's own comments can
// never trip the incident pattern they describe.
const CLOSE = '*/';

test('PLANTED NEGATIVE — v2.34.41 incident: a block comment containing the comment-close sequence early-terminates and fails', () => {
  const incident = `'use strict';

/**
 * Describes something with an example ${CLOSE} embedded right here by accident.
 * The rest of this doc comment is now dangling as bad code below the early close.
 */
function broken() { return 1; }

module.exports = { broken };
`;
  const repo = makeRepo({ 'dispatch-plan-review.js': incident });
  const r = repo.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /dispatch-plan-review\.js/);
  assert.match(r.stderr, /SyntaxError/);
});

test('valid ESM, valid CJS, .mjs and .cjs fixtures all pass (module-type handling does not false-fail)', () => {
  const repo = makeRepo({
    'esm-pkg/package.json': '{"type":"module"}\n',
    'esm-pkg/valid.js': 'export const x = 1;\nexport function add(a, b) { return a + b; }\n',
    'cjs-pkg/package.json': '{"type":"commonjs"}\n',
    'cjs-pkg/valid.js': "'use strict';\nfunction add(a, b) { return a + b; }\nmodule.exports = { add };\n",
    'plain.mjs': 'export const m = 1;\n',
    'plain.cjs': 'module.exports = { c: 1 };\n',
  });
  const r = repo.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /parse cleanly/);
});

test('a tracked file deleted from the working tree but not staged is skipped, not reported', () => {
  const repo = makeRepo({
    'keeper.js': CJS,
    'deleted-unstaged.js': "'use strict';\nmodule.exports = { goneSoon: 1 };\n",
  });
  fs.rmSync(path.join(repo.root, 'deleted-unstaged.js')); // deletion not staged
  const r = repo.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /deleted-unstaged\.js/);
});

test('a stale exclusion prefix (matches nothing) fails closed with exit 2 naming the prefix', () => {
  const original = fs.readFileSync(SCRIPT, 'utf8');
  const patched = original.replace(
    'const EXCLUDED_PREFIXES = [];',
    'const EXCLUDED_PREFIXES = ["no-such-path-in-this-repo/"];'
  );
  assert.notEqual(patched, original, 'the shipped script still has the expected empty exclusion line');
  const repo = makeRepo({});
  fs.writeFileSync(path.join(repo.root, 'scripts', 'check-js-syntax.js'), patched);
  repo.git('add', 'scripts/check-js-syntax.js');
  const r = repo.run();
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /no-such-path-in-this-repo\//);
  assert.match(r.stderr, /stale exclusion/);
});

test('a body that closes a naive function wrapper early still fails (real CommonJS function-body parse)', () => {
  const repo = makeRepo({ 'wrapper-escape.js': '}); (function(){\n' });
  const r = repo.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /wrapper-escape\.js/);
});

// ESM syntax detection for an unmarked .js only exists from Node 22 on; older hosts
// legitimately cannot accept `import` / top-level `await` in an unmarked .js.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);

test('unmarked .js with import or top-level await passes (Node >= 22 syntax detection)', {
  skip: NODE_MAJOR < 22 ? `requires Node >= 22 (have ${process.versions.node})` : false,
}, () => {
  const repo = makeRepo({
    'no-pkg-import.js': 'import fs from "fs";\nexport const hasFs = !!fs;\n',
    'no-pkg-await.js': 'const value = await Promise.resolve(1);\nmodule.exports = { value };\n',
  });
  const r = repo.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /parse cleanly/);
});

test('explicit "type":"commonjs" forbids ESM syntax: import fails and is named', () => {
  const repo = makeRepo({
    'cjs-import-pkg/package.json': '{"type":"commonjs"}\n',
    'cjs-import-pkg/bad.js': 'import fs from "fs";\nmodule.exports = { fs };\n',
  });
  const r = repo.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /cjs-import-pkg\/bad\.js/);
});

test('an unparseable package.json defers to node --check (oracle) and never leaks a TypeError', () => {
  const repo = makeRepo({
    'pkg-null/package.json': 'null\n',
    'pkg-null/valid.js': "'use strict';\nmodule.exports = { ok: 1 };\n",
  });
  const oracle = repo.check('pkg-null/valid.js');
  const r = repo.run();
  assert.equal(
    r.status,
    oracle.status,
    `gate exit ${r.status} must match node --check exit ${oracle.status}\n${r.stdout}${r.stderr}`
  );
  const out = r.stdout + r.stderr;
  assert.doesNotMatch(out, /TypeError/);
  if (oracle.status === 0) {
    assert.match(r.stdout, /parse cleanly/);
  } else {
    assert.match(out, /pkg-null\/valid\.js/);
  }
});

test('a valid shebang file passes through the in-process parse', () => {
  const repo = makeRepo({
    'shebang-ok.js': '#!/usr/bin/env node\n\'use strict\';\nconst ok = 1;\nmodule.exports = { ok };\n',
  });
  const r = repo.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /parse cleanly/);
});

test('a shebang file with a later syntax error exits 1 with the original line number', () => {
  const repo = makeRepo({
    'shebang-bad.js': '#!/usr/bin/env node\n\'use strict\';\nconst ok = 1;\nconst bad = ;\n',
  });
  const r = repo.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /shebang-bad\.js/);
  assert.match(r.stderr, /shebang-bad\.js:4/); // shebang strip keeps the newline: numbers do not shift
});

test('a shebang closed by a bare CR keeps the rest of the file: bad code after it still fails', () => {
  const repo = makeRepo({ 'shebang-cr-bad.js': '#!/usr/bin/env node\rconst bad = ;' });
  const r = repo.run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /shebang-cr-bad\.js/);
});

test('twenty normal CommonJS files parse with zero separate processes', () => {
  const files = {};
  for (let i = 1; i <= 20; i += 1) {
    files[`twenty-cjs/cjs-${i}.js`] = `'use strict';\nmodule.exports = { n: ${i} };\n`;
  }
  const repo = makeRepo(files);
  const r = repo.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /parse cleanly/);
  assert.match(r.stdout, /（0 個另開行程）/);
});

test('the nearest-package.json walk goes past the repo root: a type:module parent makes top-level return fail', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'check-js-syntax-test-'));
  repos.push(base);
  const repoDir = path.join(base, 'repo');
  fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(base, 'package.json'), '{"type":"module"}\n');
  fs.writeFileSync(path.join(repoDir, 'escaping.js'), 'return 1;\n');
  // .cjs copy: the parent's type:module must not flip the gate's OWN process into
  // ESM (REPO_ROOT still resolves to repo/ from __dirname, one level up).
  fs.copyFileSync(SCRIPT, path.join(repoDir, 'scripts', 'check-js-syntax.cjs')); // on disk only, untracked
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'init', '-q'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'escaping.js'], { cwd: repoDir, stdio: 'pipe' });
  const r = spawnSync(process.execPath, ['scripts/check-js-syntax.cjs'], { cwd: repoDir, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /escaping\.js/);
});
