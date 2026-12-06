'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'gate-receipt.js');
const G = ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...a) => spawnSync('git', [...G, ...a], { cwd, encoding: 'utf8', timeout: 30000 });

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-receipt-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', origin);
  git(root, 'init', '-q', '-b', 'develop', work);
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'commit', '-q', '--allow-empty', '-m', 'base');
  const sha = git(work, 'rev-parse', 'HEAD').stdout.trim();
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, 'state'), HOME: root };
  return { root, origin, work, sha, env };
}
const run = (sb, args) => spawnSync(process.execPath, [SCRIPT, ...args, '--repo', sb.work], { encoding: 'utf8', env: sb.env, timeout: 30000 });
const originNote = (sb) => git(sb.origin, 'notes', '--ref=merge-gate-receipts', 'show', sb.sha).stdout.trim();

test('green receipt is a note on origin and a state file', () => {
  const sb = sandbox();
  const r = run(sb, ['--sha', sb.sha, '--result', 'green']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(originNote(sb));
  assert.strictEqual(j.sha, sb.sha);
  assert.strictEqual(j.result, 'green');
  assert.match(j.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const f = path.join(sb.root, 'state', 'autopilot-dev', 'merge-gate-receipts', `${sb.sha}.json`);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).result, 'green');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('a red receipt for the same sha replaces the green one', () => {
  const sb = sandbox();
  run(sb, ['--sha', sb.sha, '--result', 'green']);
  const r = run(sb, ['--sha', sb.sha, '--result', 'red']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(originNote(sb)).result, 'red');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('notes pushed from another clone are kept (merge, not overwrite)', () => {
  const sb = sandbox();
  const other = path.join(sb.root, 'other');
  git(sb.root, 'clone', '-q', sb.origin, other);
  git(other, 'commit', '-q', '--allow-empty', '-m', 'second');
  const sha2 = git(other, 'rev-parse', 'HEAD').stdout.trim();
  spawnSync(process.execPath, [SCRIPT, '--sha', sha2, '--result', 'green', '--repo', other], { encoding: 'utf8', env: sb.env, timeout: 30000 });
  const r = run(sb, ['--sha', sb.sha, '--result', 'green']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(git(sb.origin, 'notes', '--ref=merge-gate-receipts', 'show', sha2).status, 0);
  assert.strictEqual(git(sb.origin, 'notes', '--ref=merge-gate-receipts', 'show', sb.sha).status, 0);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('negative control: bad result and unknown sha are refused and write nothing', () => {
  const sb = sandbox();
  assert.strictEqual(run(sb, ['--sha', sb.sha, '--result', 'maybe']).status, 2);
  assert.strictEqual(run(sb, ['--sha', 'deadbeef', '--result', 'green']).status, 2);
  // an option without a value must not fall back to cwd or another default: exit 2 and nothing written
  for (const bad of [['--sha', sb.sha, '--result', 'green', '--repo'], ['--sha', sb.sha, '--result', 'green', '--repo', ''], ['--sha', '--result', 'green']]) {
    const r = spawnSync(process.execPath, [SCRIPT, ...bad], { encoding: 'utf8', env: sb.env, cwd: sb.work, timeout: 30000 });
    assert.strictEqual(r.status, 2, bad.join(' '));
  }
  assert.strictEqual(fs.existsSync(path.join(sb.root, 'state')), false);
  assert.notStrictEqual(git(sb.origin, 'notes', '--ref=merge-gate-receipts', 'show', sb.sha).status, 0);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('red receipt lands on refs/notes/merge-gate-receipts (the rollout-train reader ref) and in the file; the old ref stays empty', () => {
  const sb = sandbox();
  const r = run(sb, ['--sha', sb.sha, '--result', 'red']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(originNote(sb)).result, 'red');
  assert.strictEqual(JSON.parse(git(sb.work, 'notes', '--ref=merge-gate-receipts', 'show', sb.sha).stdout).result, 'red');
  const f = path.join(sb.root, 'state', 'autopilot-dev', 'merge-gate-receipts', `${sb.sha}.json`);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).result, 'red');
  // negative control: the pre-rename ref must not carry the receipt (a reader on the old name would see none)
  assert.notStrictEqual(git(sb.origin, 'notes', '--ref=gate-receipts-full', 'show', sb.sha).status, 0);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

test('the notes commit is authored by the gated commit\'s committer, never the merge-gate@localhost placeholder (pre-push test-identity gate refuses it)', () => {
  const sb = sandbox();
  const r = run(sb, ['--sha', sb.sha, '--result', 'green']);
  assert.strictEqual(r.status, 0, r.stderr);
  const who = git(sb.origin, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'refs/notes/merge-gate-receipts').stdout.trim();
  assert.strictEqual(who, 't <t@example.com>|t <t@example.com>');
  fs.rmSync(sb.root, { recursive: true, force: true });
});
