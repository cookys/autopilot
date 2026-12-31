'use strict';
// hot-path.test.js — unit tests for scripts/lib/hot-path.js (Q2a, Fleet-Task
// 01M9QPJQM1JGF05B7GGF2VV2PF). Covers the pure glob/judge core, the config loader
// (absent file = all non-hot, invalid = hard error), the base-ref config loader (the CLI
// reads the policy from <base>, so a branch cannot edit or delete it), and the CLI
// end-to-end against a throwaway git repo. No real fleet, no real config dir is touched.
require('./test-tmp').isolateTmp('hp-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { globToRegex, fileMatchesGlob, matchFiles, loadConfig, loadConfigAtRef, judge } = require('./hot-path.js');
// The CLI path is overridable for the negative control (old-code run of the new tests).
const CLI = process.env.HOT_PATH_CLI || path.join(__dirname, 'hot-path.js');

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-path-test-'));
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git(['init', '-q', '-b', 'main', '.']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  git(['checkout', '-q', '-b', 'feat']);
  fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hub', 'x.js'), 'x\n');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'y.md'), 'y\n');
  git(['add', '.']);
  git(['commit', '-qm', 'feat']);
  const head = git(['rev-parse', 'feat']).trim();
  git(['checkout', '-q', 'main']);
  const base = git(['rev-parse', 'main']).trim();
  return { dir, base, head, git };
}

function writeConfig(dir, json) {
  fs.mkdirSync(path.join(dir, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.autopilot', 'hot-paths.json'), json);
}

function runCli(dir, base, head) {
  try {
    const out = execFileSync('node', [CLI, '--repo-root', dir, '--base', base, '--head', head], { encoding: 'utf8' });
    return { rc: 0, json: JSON.parse(out) };
  } catch (e) {
    return { rc: e.status == null ? -1 : e.status, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

// ---- glob semantics ----
test('globToRegex: * stays inside one segment, ** crosses segments, ? is one char', () => {
  assert.ok(globToRegex('hub/*.js').test('hub/x.js'));
  assert.ok(!globToRegex('hub/*.js').test('hub/sub/x.js'));
  assert.ok(globToRegex('hub/**').test('hub/sub/deep/x.js'));
  assert.ok(globToRegex('hub/**').test('hub/x.js'));
  assert.ok(globToRegex('a?c').test('abc'));
  assert.ok(!globToRegex('a?c').test('ac'));
  assert.ok(!globToRegex('a?c').test('abbc'));
});

test('fileMatchesGlob: bare pattern covers the directory tree; wildcard patterns match exactly', () => {
  assert.ok(fileMatchesGlob('hub/x.js', 'hub'));
  assert.ok(fileMatchesGlob('hub/sub/x.js', 'hub'));
  assert.ok(!fileMatchesGlob('hubx/y.js', 'hub'));
  assert.ok(fileMatchesGlob('hub/x.js', 'hub/**'));
  assert.ok(!fileMatchesGlob('docs/y.md', 'hub/**'));
  assert.ok(fileMatchesGlob('src/a/b.ts', 'src/**/*'));
  // A trailing slash on the pattern is tolerated.
  assert.ok(fileMatchesGlob('hub/x.js', 'hub/'));
  // Empty pattern never matches.
  assert.ok(!fileMatchesGlob('hub/x.js', ''));
});

// ---- pure judge ----
test('judge: matched files make the branch hot; an empty glob list is never hot', () => {
  assert.deepEqual(judge(['hub/x.js', 'docs/y.md'], ['hub/**']), { hot: true, matched: ['hub/x.js'] });
  assert.deepEqual(judge(['docs/y.md'], ['hub/**']), { hot: false, matched: [] });
  assert.deepEqual(judge(['hub/x.js'], []), { hot: false, matched: [] });
  assert.deepEqual(matchFiles(['a', 'hub/b', 'hub/c/d'], ['hub']), ['hub/b', 'hub/c/d']);
});

// ---- config loader (working-tree form; the CLI itself reads from <base> via loadConfigAtRef) ----
test('loadConfig: absent file means all non-hot (globs [], no error)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-path-cfg-'));
  try {
    const cfg = loadConfig(dir);
    assert.deepEqual(cfg.globs, []);
    assert.equal(cfg.error, null);
    assert.equal(cfg.configPath, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: globs missing/empty/absent are all "no hot paths", never an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-path-cfg-'));
  try {
    writeConfig(dir, '{}');
    assert.deepEqual(loadConfig(dir).globs, []);
    assert.equal(loadConfig(dir).error, null);
    writeConfig(dir, '{"globs":[]}');
    assert.deepEqual(loadConfig(dir).globs, []);
    assert.equal(loadConfig(dir).error, null);
    writeConfig(dir, '{"globs":null}');
    assert.deepEqual(loadConfig(dir).globs, []);
    assert.equal(loadConfig(dir).error, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: invalid JSON or a non-string globs entry is a hard error (fail closed)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-path-cfg-'));
  try {
    writeConfig(dir, '{"globs":');
    assert.match(loadConfig(dir).error, /invalid JSON/);
    writeConfig(dir, '{"globs":3}');
    assert.match(loadConfig(dir).error, /array of strings/);
    writeConfig(dir, '{"globs":["ok",42]}');
    assert.match(loadConfig(dir).error, /array of strings/);
    writeConfig(dir, '["hub"]');
    assert.match(loadConfig(dir).error, /JSON object/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- base-ref config loader (what the CLI uses) ----
test('loadConfigAtRef: reads the config from the ref, not the working tree', () => {
  const { dir, git } = tmpRepo();
  try {
    writeConfig(dir, '{"globs":["hub/**"]}');
    git(['add', '.autopilot/hot-paths.json']);
    git(['commit', '-qm', 'cfg']);
    const base = git(['rev-parse', 'HEAD']).trim();
    // Working tree now differs from the ref: the loader must return the ref's content.
    writeConfig(dir, '{"globs":[]}');
    const cfg = loadConfigAtRef(dir, base, 30000);
    assert.deepEqual(cfg.globs, ['hub/**']);
    assert.equal(cfg.error, null);
    assert.equal(cfg.configPath, path.join(dir, '.autopilot', 'hot-paths.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfigAtRef: path absent on the ref is ENOENT-equivalent (globs [], no error)', () => {
  const { dir } = tmpRepo();
  try {
    const cfg = loadConfigAtRef(dir, 'HEAD', 30000);
    assert.deepEqual(cfg.globs, []);
    assert.equal(cfg.error, null);
    assert.equal(cfg.configPath, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfigAtRef: invalid JSON on the ref is a hard error; a bad ref is a fail-closed error', () => {
  const { dir, git } = tmpRepo();
  try {
    writeConfig(dir, '{"globs":');
    git(['add', '.autopilot/hot-paths.json']);
    git(['commit', '-qm', 'cfg']);
    const base = git(['rev-parse', 'HEAD']).trim();
    const bad = loadConfigAtRef(dir, base, 30000);
    assert.match(bad.error, /invalid JSON/);
    // A ref that does not exist is NOT "path absent": fail closed with an error, never globs [].
    const badRef = loadConfigAtRef(dir, 'no-such-ref-xyz', 30000);
    assert.match(badRef.error, /unreadable from ref/);
    assert.deepEqual(badRef.globs, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- CLI end-to-end on a throwaway repo ----
// The CLI reads the config from <base> (git show), so every CLI fixture commits the config
// into the base — an uncommitted working-tree file is not the policy any more. The fixture
// starts on main (the base branch), writes and commits the config there, then switches to
// feat; base = main's tip after the config commit, head = feat's tip (which descends from it,
// so base...head sees only the branch-side changes).
function cliRepo(json) {
  const { dir, git } = tmpRepo();
  git(['checkout', '-q', 'main']);
  writeConfig(dir, json);
  git(['add', '.autopilot/hot-paths.json']);
  git(['commit', '-qm', 'cfg']);
  const base = git(['rev-parse', 'main']).trim();
  git(['checkout', '-q', 'feat']);
  // feat must descend from the config commit: merge it in (no file conflicts expected).
  git(['merge', '-q', '--no-edit', 'main']);
  const head = git(['rev-parse', 'HEAD']).trim();
  return { dir, git, base, head };
}

test('CLI: a hub-touching branch is hot with the matched files named', () => {
  const { dir, base, head } = cliRepo('{"globs":["hub/**"]}');
  try {
    const r = runCli(dir, base, head);
    assert.equal(r.rc, 0);
    assert.equal(r.json.hot, true);
    assert.deepEqual(r.json.matched, ['hub/x.js']);
    assert.ok(r.json.files.includes('hub/x.js'));
    assert.equal(r.json.config, path.join(dir, '.autopilot', 'hot-paths.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: no config file on the base means every branch is non-hot (rc 0, hot false)', () => {
  const { dir, base, head } = tmpRepo();
  try {
    const r = runCli(dir, base, head);
    assert.equal(r.rc, 0);
    assert.equal(r.json.hot, false);
    assert.equal(r.json.config, null);
    assert.match(r.json.reason, /no hot-paths config/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: invalid config on the base exits 3 with the reason on stderr (fail closed, never hot=false)', () => {
  const { dir, base, head } = cliRepo('{"globs":3}');
  try {
    const r = runCli(dir, base, head);
    assert.equal(r.rc, 3);
    assert.match(r.stderr, /array of strings/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a branch that empties the base globs is still hot (config read from base, not the branch)', () => {
  const { dir, git, base } = cliRepo('{"globs":["hub/**"]}');
  try {
    // The branch tamper: replace the policy with an empty glob list, in a commit.
    writeConfig(dir, '{"globs":[]}');
    fs.writeFileSync(path.join(dir, 'hub', 'x.js'), 'tampered\n');
    git(['add', '.autopilot/hot-paths.json', 'hub/x.js']);
    git(['commit', '-qm', 'tamper: empty globs']);
    const head = git(['rev-parse', 'HEAD']).trim();
    const r = runCli(dir, base, head);
    assert.equal(r.rc, 0);
    assert.equal(r.json.hot, true, 'branch-emptying the globs does not downgrade the judgement');
    assert.deepEqual(r.json.matched, ['hub/x.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a branch that deletes the base config is still hot (config read from base, not the branch)', () => {
  const { dir, git, base } = cliRepo('{"globs":["hub/**"]}');
  try {
    // The branch tamper: delete the config file entirely, in a commit.
    fs.rmSync(path.join(dir, '.autopilot', 'hot-paths.json'));
    fs.writeFileSync(path.join(dir, 'hub', 'x.js'), 'tampered\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'tamper: delete config']);
    const head = git(['rev-parse', 'HEAD']).trim();
    const r = runCli(dir, base, head);
    assert.equal(r.rc, 0);
    assert.equal(r.json.hot, true, 'branch-deleting the config does not downgrade the judgement');
    assert.deepEqual(r.json.matched, ['hub/x.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: an unreadable base ref fails closed with rc 3 (no silent non-hot)', () => {
  const { dir } = tmpRepo();
  try {
    const r = runCli(dir, 'no-such-ref-xyz', 'feat');
    assert.equal(r.rc, 3);
    assert.match(r.stderr, /hot-path:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: usage errors exit 2 (missing flags, unknown flags)', () => {
  const r1 = runCli('/nonexistent-dir-xyz', '', '');
  assert.equal(r1.rc, 2);
  let rc = null;
  try {
    execFileSync('node', [CLI], { encoding: 'utf8', stdio: 'pipe' });
  } catch (e) { rc = e.status; }
  assert.equal(rc, 2);
});
test('CLI: a rename out of a hot path and a non-ASCII hot file are both hot', () => {
  const { dir, git } = cliRepo(JSON.stringify({ globs: ['hub/**'] }));
  try {
    const base2 = git(['rev-parse', 'HEAD']).trim();
    fs.mkdirSync(path.join(dir, 'safe'), { recursive: true });
    git(['mv', 'hub/x.js', 'safe/x.js']);
    git(['commit', '-qm', 'move']);
    const mv = runCli(dir, base2, git(['rev-parse', 'HEAD']).trim());
    assert.equal(mv.rc, 0);
    assert.equal(mv.json.hot, true, 'rename out of hub/ is hot');
    const base3 = git(['rev-parse', 'HEAD']).trim();
    fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hub', 'café.js'), 'c\n');
    git(['add', '.']); git(['commit', '-qm', 'nonascii']);
    const na = runCli(dir, base3, git(['rev-parse', 'HEAD']).trim());
    assert.equal(na.rc, 0);
    assert.equal(na.json.hot, true, 'non-ASCII file under hub/ is hot');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: base lacks the config while the worktree has a copy -> no hot paths, not a judge failure', () => {
  const { dir, base, head } = tmpRepo();
  writeConfig(dir, JSON.stringify({ globs: ['hub/**'] }));  // untracked worktree copy only
  const r = runCli(dir, base, head);
  assert.equal(r.rc, 0, 'absent-at-base config is not an error');
  assert.equal(r.json.hot, false);
});

test('CLI: an unresolvable base ref is a judge failure (exit 3)', () => {
  const { dir, head } = tmpRepo();
  const r = runCli(dir, 'no-such-ref-xyz', head);
  assert.equal(r.rc, 3);
});

test('a path with a newline under a hot ** prefix still matches', () => {
  const { fileMatchesGlob } = require('./hot-path.js');
  assert.equal(fileMatchesGlob('hub/a\nb.js', 'hub/**'), true);
});

test('loadConfigAtRef: a git failure while listing the config is an error, not "no hot paths"', () => {
  const { dir, base } = tmpRepo();
  const r = loadConfigAtRef(dir, base, 1);  // 1 ms: git cannot finish, the call throws
  assert.ok(r.error, 'timeout must surface as an error');
});

test('loadConfigAtRef: git failing on the tree lookup (ref resolves) is an error, not "no hot paths"', () => {
  const { dir, base } = tmpRepo();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegit-'));
  const real = require('child_process').execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do case "$a" in ls-tree|cat-file) echo "fatal: simulated" >&2; exit 128;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 });
  const old = process.env.PATH;
  process.env.PATH = bin + path.delimiter + old;
  try {
    const r = loadConfigAtRef(dir, base, 30000);
    assert.ok(r.error, 'a failed tree lookup must fail closed');
  } finally { process.env.PATH = old; fs.rmSync(bin, { recursive: true, force: true }); }
});
