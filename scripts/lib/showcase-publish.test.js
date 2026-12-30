'use strict';

require('./test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/lib/showcase-publish.test.js
// The fake publisher lives under $TMPDIR (os.tmpdir()) and is injected through
// SHOWCASE_PUBLISH_BIN / the `run` injection point — never a real publish.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const showcase = require('./showcase-publish');

function fakeBin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-publish-bin-'));
  const bin = path.join(dir, 'showcase-publish');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return bin;
}

function tempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-publish-test-'));
}

test('no showcase/ change -> skipped, publisher never called', () => {
  let calls = 0;
  const result = showcase.publishShowcase({
    repo: tempRepo(),
    mergeSha: 'a'.repeat(40),
    changedFiles: ['scripts/x.js', 'docs/y.md'],
    env: { SHOWCASE_PUBLISH_BIN: '/nonexistent/showcase-publish' },
    run: () => { calls += 1; return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.deepStrictEqual(result, { status: 'skipped' });
  assert.strictEqual(calls, 0);
});

test('showcase/ change -> publisher called once with the showcase/ root', () => {
  const repo = tempRepo();
  const calls = [];
  const bin = fakeBin();
  const result = showcase.publishShowcase({
    repo,
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/SHOWCASE.json', 'showcase/pages/index.html'],
    env: { SHOWCASE_PUBLISH_BIN: bin, PORTAL_URL: 'https://portal.example' },
    run: (argv, opts) => {
      calls.push({ argv, opts });
      return { status: 0, stdout: 'published /open/0123456789abcdef0123456789abcdef\n', stderr: '' };
    },
  });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].argv[0], bin);
  assert.strictEqual(calls[0].argv[1], path.join(repo, 'showcase'));
  assert.strictEqual(calls[0].opts.env.PORTAL_URL, 'https://portal.example');
  assert.strictEqual(result.status, 'published');
  assert.strictEqual(result.url, '/open/0123456789abcdef0123456789abcdef');
  assert.deepStrictEqual(result.dirs, ['showcase']);
});

test('subdirectory with SHOWCASE.json -> publisher called with the subdirectory', () => {
  const repo = tempRepo();
  fs.mkdirSync(path.join(repo, 'showcase', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'showcase', 'demo', 'SHOWCASE.json'), '{}');
  const calls = [];
  const result = showcase.publishShowcase({
    repo,
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/demo/pages/index.html'],
    env: { SHOWCASE_PUBLISH_BIN: fakeBin() },
    run: (argv) => { calls.push(argv); return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.deepStrictEqual(calls.map((c) => c[1]), [path.join(repo, 'showcase', 'demo')]);
  assert.deepStrictEqual(result.dirs, ['showcase/demo']);
});

test('subdirectory without SHOWCASE.json -> falls back to the showcase/ root, deduplicated', () => {
  const repo = tempRepo();
  const calls = [];
  const result = showcase.publishShowcase({
    repo,
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/assets/a.png', 'showcase/SHOWCASE.json'],
    env: { SHOWCASE_PUBLISH_BIN: fakeBin() },
    run: (argv) => { calls.push(argv); return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(result.dirs, ['showcase']);
});

test('missing publisher -> publisher_missing with explicit detail, does not throw', () => {
  const result = showcase.publishShowcase({
    repo: tempRepo(),
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/SHOWCASE.json'],
    env: { SHOWCASE_PUBLISH_BIN: '/nonexistent/showcase-publish' },
    run: () => { throw new Error('must not be called'); },
  });
  assert.strictEqual(result.status, 'publisher_missing');
  assert.match(result.detail, /SHOWCASE_PUBLISH_BIN is not an executable file: \/nonexistent\/showcase-publish/);
});

test('publisher exit 1 -> failed with the original stderr verbatim', () => {
  const repo = tempRepo();
  const result = showcase.publishShowcase({
    repo,
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/SHOWCASE.json'],
    env: { SHOWCASE_PUBLISH_BIN: fakeBin() },
    run: () => ({ status: 1, stdout: '', stderr: 'line one\nERROR: portal 503 認證失敗 (verbatim)\n' }),
  });
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.detail.includes('ERROR: portal 503 認證失敗 (verbatim)'));
  assert.deepStrictEqual(result.dirs, ['showcase']);
});

test('changedFilesForMerge diffs first parent against the merge commit with -z', () => {
  const mergeSha = 'b'.repeat(40);
  const seen = [];
  const files = showcase.changedFilesForMerge({
    repo: '/repo',
    mergeSha,
    git: (args) => {
      seen.push(args);
      return { status: 0, stdout: 'showcase/展示.html\0scripts/x.js\0', stderr: '' };
    },
  });
  assert.deepStrictEqual(seen, [['diff', '--name-only', '-z', `${mergeSha}^1`, mergeSha]]);
  assert.deepStrictEqual(files, ['showcase/展示.html', 'scripts/x.js']);
});

test('changedFilesForMerge does not compare the two parents (target-side showcase/ edit must not republish)', () => {
  const seen = [];
  showcase.changedFilesForMerge({
    repo: '/repo',
    mergeSha: 'c'.repeat(40),
    git: (args) => { seen.push(args); return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.ok(!seen[0].some((a) => a.endsWith('^2')), `must not diff ^2: ${JSON.stringify(seen)}`);
});

test('publisher failure keeps the full stderr, not just the last 20 lines', () => {
  const lines = Array.from({ length: 25 }, (_, i) => `line-${String(i + 1).padStart(2, '0')}`);
  const result = showcase.publishShowcase({
    repo: tempRepo(),
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/SHOWCASE.json'],
    env: { SHOWCASE_PUBLISH_BIN: fakeBin() },
    run: () => ({ status: 1, stdout: '', stderr: `${lines.join('\n')}\n` }),
  });
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.detail.includes('line-01'), 'first line must survive');
  assert.ok(result.detail.includes('line-25'), 'last line must survive');
});

test('publisher failure keeps both stdout and stderr diagnostics', () => {
  const result = showcase.publishShowcase({
    repo: tempRepo(),
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/SHOWCASE.json'],
    env: { SHOWCASE_PUBLISH_BIN: fakeBin() },
    run: () => ({ status: 1, stdout: 'diagnostic context from stdout\n', stderr: 'ERROR: portal 503\n' }),
  });
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.detail.includes('diagnostic context from stdout'), 'stdout diagnostic must survive');
  assert.ok(result.detail.includes('ERROR: portal 503'), 'stderr diagnostic must survive');
});

test('showcase skill states auto-generated progress and completed-results-only, in both copies', () => {
  for (const rel of ['skills/showcase/SKILL.md', 'platforms/codex/plugin/skills/showcase/SKILL.md']) {
    const text = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
    assert.match(text, /進度由單子自動產生/, rel);
    assert.match(text, /席位不手寫進度/, rel);
    assert.match(text, /只發完成結果/, rel);
    assert.match(text, /最多三項/, rel);
  }
});

test('PORTAL_* unset in env -> not injected, so the publisher reads client.toml itself', () => {
  const repo = tempRepo();
  let seenEnv;
  showcase.publishShowcase({
    repo,
    mergeSha: 'a'.repeat(40),
    changedFiles: ['showcase/SHOWCASE.json'],
    env: { SHOWCASE_PUBLISH_BIN: fakeBin() },
    run: (_argv, opts) => { seenEnv = opts.env; return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.ok(!('PORTAL_URL' in seenEnv));
  assert.ok(!('PORTAL_INTAKE_ADDRESS' in seenEnv));
});
