'use strict';
// hot-path.test.js — unit tests for scripts/lib/hot-path.js (Q2a, Fleet-Task
// 01M9QPJQM1JGF05B7GGF2VV2PF). Covers the pure glob/judge core, the config loader
// (absent file = all non-hot, invalid = hard error), and the CLI end-to-end against a
// throwaway git repo. No real fleet, no real config dir is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { globToRegex, fileMatchesGlob, matchFiles, loadConfig, judge } = require('./hot-path.js');
const CLI = path.join(__dirname, 'hot-path.js');

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-path-test-'));
  const git = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git(['init', '-q', '.']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).trim();
  git(['checkout', '-q', '-b', 'feat']);
  fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hub', 'x.js'), 'x\n');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'y.md'), 'y\n');
  git(['add', '.']);
  git(['commit', '-qm', 'feat']);
  const head = git(['rev-parse', 'HEAD']).trim();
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

// ---- config loader ----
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

// ---- CLI end-to-end on a throwaway repo ----
test('CLI: a hub-touching branch is hot with the matched files named', () => {
  const { dir, base, head } = tmpRepo();
  try {
    writeConfig(dir, '{"globs":["hub/**"]}');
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

test('CLI: no config file means every branch is non-hot (rc 0, hot false)', () => {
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

test('CLI: invalid config exits 3 with the reason on stderr (fail closed, never hot=false)', () => {
  const { dir, base, head } = tmpRepo();
  try {
    writeConfig(dir, '{"globs":3}');
    const r = runCli(dir, base, head);
    assert.equal(r.rc, 3);
    assert.match(r.stderr, /array of strings/);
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
  const { dir, git } = tmpRepo();
  writeConfig(dir, JSON.stringify({ globs: ['hub/**'] }));
  git(['add', '.']); git(['commit', '-qm', 'cfg']);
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
});
